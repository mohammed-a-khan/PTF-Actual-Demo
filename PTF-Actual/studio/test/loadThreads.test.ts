/** One computer, several worker threads: each runs its share of the users; live and final numbers merged exactly. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { LoadRuns, workerCount } from '../src/load/runs';
import { newScenario, LoadScenario } from '../src/load/scenario';
import { newRequest } from '../src/api/model';

const WORKER = ['worker.ts', 'worker.js'].map((f) => path.join(__dirname, '..', 'src', 'load', f)).find((f) => fs.existsSync(f))!;
const sc = (p: Partial<LoadScenario>): LoadScenario => ({ ...newScenario('t', 'test/p/api/a.collection.json'), thinkTime: { min: 0, max: 0 }, slas: [], ...p });

test('worker threads: how many (auto by users and cores); one when the user path shares between users', () => {
    assert.deepEqual(workerCount(sc({}), 8), { n: 1 });
    assert.deepEqual(workerCount(sc({ workers: 4 }), 8), { n: 4 });
    assert.deepEqual(workerCount(sc({ workers: 'auto', policy: { type: 'constant', users: 1000, duration: 10 } }), 8), { n: 5 }, '1000 users: one thread per 200');
    assert.deepEqual(workerCount(sc({ workers: 'auto', policy: { type: 'constant', users: 5000, duration: 10 } }), 4), { n: 3 }, 'at most the cores less one');
    const shared = workerCount(sc({ workers: 4, logic: { actions: [{ kind: 'rendezvous', name: 'pay', users: 2, timeoutMs: 1000 }] } as LoadScenario['logic'] }), 8);
    assert.equal(shared.n, 1); assert.match(shared.note!, /rendezvous or queues/);
});

test('a run in 3 worker threads: every user served, numbers merged exactly, stopped together', { timeout: 90_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-'));
    let hits = 0;
    const app = http.createServer((q, r) => { hits++; setTimeout(() => r.end('ok'), 20); });
    const port = await new Promise<number>((res) => app.listen(0, '127.0.0.1', () => res((app.address() as net.AddressInfo).port)));
    try {
        const runs = new LoadRuns(dir, WORKER);
        const def = sc({ workers: 3, policy: { type: 'constant', users: 6, duration: 2 } });
        const req = { ...newRequest('Home', 'home'), url: '/', checks: [] };
        const info = runs.start({ scenarioFile: 'test/p/load/t.load.json', project: 'p', env: 'qa', definition: def,
            input: { scenario: def, collection: { baseUrl: `http://127.0.0.1:${port}`, auth: { type: 'none' } }, requests: [req], values: { vars: {}, config: {}, env: {} }, rows: [] } });
        let sawLive = false;
        for (let i = 0; i < 300 && runs.runningAll().length; i++) {
            const d = runs.get(info.id);
            if (d?.live && d.live.users === 6) { sawLive = true; assert.match(d.live.approximate ?? '', /3 worker threads/); }
            await new Promise((r) => setTimeout(r, 100));
        }
        const d = runs.get(info.id)!;
        assert.equal(d.state, 'finished', d.message);
        assert.equal(d.workers, 3);
        assert.ok(sawLive, 'the live view had the 6 users of the 3 threads');
        const r = d.result!;
        assert.equal(r.stopReason, 'completed');
        assert.equal(r.total.errors, 0, JSON.stringify(r.transactions.map((t) => t.topErrors)));
        // Every request the system answered is counted once; the merged percentiles come from the threads' histograms.
        assert.ok(Math.abs(r.total.count - hits) <= 6, `${r.total.count} counted, ${hits} answered`);
        assert.ok(r.total.count > 6 * 2 * 20, `6 users for 2 s at ~20 ms: ${r.total.count}`);
        assert.ok(r.total.p50 >= 19 && r.total.p50 < 200, `p50 ${r.total.p50}`);
        // Stop reaches every thread.
        const again = runs.start({ scenarioFile: 'test/p/load/t.load.json', project: 'p', env: 'qa', definition: { ...def, policy: { type: 'constant', users: 6, duration: 30 } },
            input: { scenario: { ...def, policy: { type: 'constant', users: 6, duration: 30 } }, collection: { baseUrl: `http://127.0.0.1:${port}`, auth: { type: 'none' } }, requests: [req], values: { vars: {}, config: {}, env: {} }, rows: [] } });
        await new Promise((r) => setTimeout(r, 1500));
        runs.stop(again.id);
        for (let i = 0; i < 200 && runs.runningAll().length; i++) await new Promise((r) => setTimeout(r, 100));
        assert.equal(runs.get(again.id)!.result!.stopReason, 'stopped');
        assert.ok(runs.get(again.id)!.result!.elapsed < 10, `stopped early in every thread: ${runs.get(again.id)!.result!.elapsed} s`);
    } finally { app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
