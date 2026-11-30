/** The scheduled load tests without the Studio open: `cs-test-studio load-scheduler`. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { newScenario } from '../src/load/scenario';
import { newCollection, newRequest } from '../src/api/model';
import { runGit } from '../src/git/run';
import { backgroundScheduler, LoadScheduler, lockFileOf } from '../src/load/schedule';

const CLI = ['cli.js', 'cli.ts'].map((f) => path.join(__dirname, '..', 'src', f)).find((f) => fs.existsSync(f))!;

test('the background scheduler runs a due load test into the Studio\'s history; the Studio leaves the schedules to it', { timeout: 120_000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsched-'));
    let hits = 0;
    const app = http.createServer((_q, r) => { hits++; setTimeout(() => r.end('ok'), 3); });
    const port = await new Promise<number>((res) => app.listen(0, '127.0.0.1', () => res((app.address() as net.AddressInfo).port)));
    const dir = path.join(tmp, 'repo');
    let child: ReturnType<typeof spawn> | undefined;
    try {
        await runGit(['init', '-q', '-b', 'main', dir], { cwd: tmp });
        const w = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
        w('config/shop/common/common.env', 'PROJECT_NAME=shop\n');
        w('config/shop/environments/qa.env', `ENVIRONMENT=qa\nAPI_URL=http://127.0.0.1:${port}\n`);
        const c = { ...newCollection('Shop'), baseUrl: '{config:API_URL}' };
        c.items = [{ ...newRequest('Home', 'home'), url: '/' }];
        w('test/shop/api/shop.collection.json', JSON.stringify(c));
        w('test/shop/load/nightly.load.json', JSON.stringify({ ...newScenario('Nightly', 'test/shop/api/shop.collection.json'), requests: ['home'], thinkTime: { min: 0, max: 0 }, slas: [{ target: '*', errorRate: 1 }], policy: { type: 'constant', users: 1, duration: 2 } }));
        const schedules = path.join(dir, '.git', 'cs-studio', 'load-schedules.json');
        // Due now: a one-off a few seconds ago (as the Studio saves it, with `next` set).
        const at = new Date(Date.now() - 5_000).toISOString();
        w('.git/cs-studio/load-schedules.json', JSON.stringify([{ id: 'n1', file: 'test/shop/load/nightly.load.json', env: 'qa', enabled: true, kind: 'once', at, next: at }]));
        let out = '';
        child = spawn(process.execPath, [CLI, 'load-scheduler', '--repo', dir, '--every-ms', '1000'], { stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout!.on('data', (c) => { out += c; });
        child.stderr!.on('data', (c) => { out += c; });
        const runsDir = path.join(dir, '.git', 'cs-studio', 'load-runs');
        for (let i = 0; i < 400 && !(fs.existsSync(runsDir) && fs.readdirSync(runsDir).some((f) => f.endsWith('.json'))); i++) {
            if (i === 20) {
                // While it runs: its lock is there, and the Studio's own scheduler starts nothing.
                assert.ok(backgroundScheduler(schedules), 'the lock names a live process');
                let started = 0;
                await new LoadScheduler(schedules, async () => { started++; return 'x'; }).tick();
                assert.equal(started, 0, 'the Studio leaves the schedules to the background scheduler');
            }
            await new Promise((r) => setTimeout(r, 100));
        }
        const files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
        assert.equal(files.length, 1, out);
        const run = JSON.parse(fs.readFileSync(path.join(runsDir, files[0]), 'utf8'));
        assert.equal(run.name, 'Nightly'); assert.equal(run.passed, true); assert.ok(run.result.total.count > 10 && hits >= run.result.total.count, `${run.result.total.count} / ${hits}`);
        const list = JSON.parse(fs.readFileSync(schedules, 'utf8'));
        assert.equal(list[0].enabled, false, 'a one-off is done'); assert.ok(list[0].last?.runId);
        // Stopped: the lock goes, and the Studio takes the schedules back.
        child.kill('SIGTERM');
        await new Promise((r) => child!.once('exit', r));
        assert.equal(fs.existsSync(lockFileOf(schedules)), false);
        assert.equal(backgroundScheduler(schedules), null);
        assert.match(out, /Nightly|nightly\.load\.json: passed/);
    } finally { child?.kill(); app.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
