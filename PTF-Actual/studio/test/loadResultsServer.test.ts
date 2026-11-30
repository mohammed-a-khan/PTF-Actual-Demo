/** The team's load results on a server: tokens with roles; the Studio and the CLI publish and read through the same client as a folder. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { createResultsServer, teamStore } from '../src/load/resultsServer';
import { LoadEngine, UserPath } from '../src/load/engine';
import { newScenario } from '../src/load/scenario';
import type { LoadRunDetail } from '../src/load/runs';

const W = 'write-token-0123456789abcdef', R = 'read-token-0123456789abcdef';

async function aRun(): Promise<LoadRunDetail> {
    const path0: UserPath = { async start() { return { async iteration(measure) { await measure('x', 'Home', async () => { await new Promise((r) => setTimeout(r, 2)); return null; }); }, async close() { /* */ } }; }, async dispose() { /* */ } };
    const sc = { ...newScenario('Checkout', 'test/shop/api/shop.collection.json'), thinkTime: { min: 0, max: 0 }, slas: [], policy: { type: 'constant' as const, users: 1, duration: 1 } };
    const result = await new LoadEngine({ scenario: sc, collection: { baseUrl: '', auth: { type: 'none' } }, requests: [], values: { vars: {}, config: {}, env: {} }, rows: [], userPath: path0 }).run();
    return { id: 'r1', scenario: 'test/shop/load/checkout.load.json', name: 'Checkout', project: 'shop', env: 'qa', startedAt: result.startedAt, state: 'finished', maxUsers: 1, duration: 1, definition: sc, result } as unknown as LoadRunDetail;
}

test('results server: write tokens publish, read tokens list and read, others are refused; the folder layout is the team folder\'s', { timeout: 60_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'results-'));
    assert.throws(() => createResultsServer({ dir, readTokens: [], writeTokens: [] }), /write token/);
    const server = createResultsServer({ dir, readTokens: [R], writeTokens: [W] });
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)));
    const url = `http://127.0.0.1:${port}`;
    try {
        const run = await aRun();
        const t = await teamStore(url, W).publish(run, { user: 'ana', machine: 'pc1' });
        assert.match(t.file, /^shop\/checkout\/.+\.json$/);
        assert.equal(t.by.user, 'ana'); assert.equal(t.summary.requests, run.result!.total.count);
        // Stored as a team folder is: a folder store reads the same files.
        assert.equal((await teamStore(dir).list()).length, 1);
        const reader = teamStore(url, R);
        const list = await reader.list({ project: 'shop' });
        assert.deepEqual(list.map((x) => [x.name, x.passed]), [['Checkout', true]]);
        const back = await reader.read(list[0].file);
        assert.equal(back.result!.total.count, run.result!.total.count);
        await assert.rejects(() => reader.publish(run), /This token may read only/);
        await assert.rejects(() => teamStore(url, 'wrong-token-0123456789abcdef').list(), /A valid token is needed/);
        await assert.rejects(() => reader.read('../../etc/passwd'), /Not a shared run/);
        assert.throws(() => teamStore(url), /needs a token/);
    } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
