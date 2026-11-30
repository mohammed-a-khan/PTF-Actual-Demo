import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { alertFor, checkPage, CheckResult, failingStreak, MonitorDef, MonitorResults, MonitorScheduler, monitorStats, readMonitorDefs, validMonitor, writeMonitorDefs } from '../src/monitor/synthetic';

const DEF: MonitorDef = { id: 'm1abc', name: 'Shop home', kind: 'page', project: 'shop', env: 'qa', everyMinutes: 5, enabled: true, page: { url: 'http://127.0.0.1/' }, alert: { kind: 'teams', secret: 'HOOK', after: 2 } };
const c = (at: string, ok: boolean, ms = 100, error?: string): CheckResult => ({ at, ok, ms, ...(error ? { error } : {}) });

test('a monitor as given: checked, nothing taken silently', () => {
    const p = ['shop'];
    assert.throws(() => validMonitor({ kind: 'page', project: 'shop', env: 'qa', everyMinutes: 5, page: { url: 'http://x/' } }, p), /name/);
    assert.throws(() => validMonitor({ name: 'a', kind: 'page', project: 'nope', env: 'qa', everyMinutes: 5, page: { url: 'http://x/' } }, p), /No framework project/);
    assert.throws(() => validMonitor({ name: 'a', kind: 'page', project: 'shop', env: 'qa', everyMinutes: 5, page: { url: 'ftp://x/' } }, p), /http\(s\) address/);
    assert.throws(() => validMonitor({ name: 'a', kind: 'scenarios', project: 'shop', env: 'qa', everyMinutes: 5, scenarios: {} }, p), /tags, features or scenarios/);
    assert.throws(() => validMonitor({ name: 'a', kind: 'scenarios', project: 'shop', env: 'qa', everyMinutes: 2, scenarios: { tags: '@m' } }, p), /every 5 minutes/);
    assert.throws(() => validMonitor({ name: 'a', kind: 'page', project: 'shop', env: 'qa', everyMinutes: 5, page: { url: 'http://x/' }, alert: { secret: 'https://hooks.example/abc' } }, p), /never the address itself/);
    const d = validMonitor({ name: ' Home ', kind: 'page', project: 'shop', env: 'qa', everyMinutes: 1, page: { url: 'http://x/', expectText: 'Welcome' }, alert: { kind: 'slack', secret: '{env:MON_HOOK}', after: 3 } }, p);
    assert.equal(d.name, 'Home');
    assert.deepEqual(d.alert, { kind: 'slack', secret: '{env:MON_HOOK}', after: 3 });
});

test('alerts: at the Nth failure in a row (not before, not again), and once when it recovers', () => {
    assert.equal(alertFor(DEF, [], c('t1', false, 0, 'HTTP 500')), null, 'one failure: often the network');
    assert.match(alertFor(DEF, [c('t1', false)], c('t2', false, 0, 'HTTP 500'))!, /^❌ Shop home is failing \(2 checks in a row, qa\): HTTP 500/);
    assert.equal(alertFor(DEF, [c('t1', false), c('t2', false)], c('t3', false)), null, 'no repeat while it stays down');
    assert.match(alertFor(DEF, [c('t1', false), c('t2', false), c('t3', false)], c('t4', true))!, /^✅ Shop home recovered \(qa\) after 3 failed checks/);
    assert.equal(alertFor(DEF, [c('t1', false)], c('t2', true)), null, 'a single blip that was never alerted: no recovery message');
    assert.equal(failingStreak([c('a', true), c('b', false), c('c', false)]), 2);
});

test('uptime, response times and incidents over a period', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');
    const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
    const checks = [c(at(60 * 30), false, 0, 'old'), c(at(50), true, 100), c(at(40), false, 0, 'HTTP 503'), c(at(35), false, 0, 'HTTP 503'), c(at(30), true, 300), c(at(20), true, 200), c(at(10), false, 0, 'timeout')];
    const s = monitorStats(checks, 86_400_000, now);
    assert.equal(s.checks, 6, 'the 30-hour-old check is outside the day');
    assert.equal(s.uptime, 50);
    assert.equal(s.p50, 200);
    assert.equal(s.p95, 300);
    assert.deepEqual(s.incidents.map((i) => [i.checks, i.error, !!i.to]), [[1, 'timeout', false], [2, 'HTTP 503', true]]);
});

test('page checks in a browser: status, text, time; a screenshot of a failure; the page measured', { timeout: 60_000 }, async (t) => {
    let pw: unknown;
    try { pw = require('playwright'); } catch { t.skip('Playwright is not installed'); return; }
    let mode = 'up';
    const s = http.createServer((q, r) => {
        if (mode === 'down') { r.writeHead(503, { 'Content-Type': 'text/html' }); r.end('<h1>Maintenance</h1>'); return; }
        r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<!doctype html><title>Shop</title><h1>Welcome to the shop</h1><p>Today\'s offers</p>');
    });
    const port = await new Promise<number>((res) => s.listen(0, '127.0.0.1', () => res((s.address() as { port: number }).port)));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-mon-'));
    try {
        const ok = await checkPage(pw, { url: `http://127.0.0.1:${port}/`, expectText: 'welcome TO the shop' });
        assert.equal(ok.ok, true, ok.error);
        assert.equal(ok.status, 200);
        assert.ok(ok.vitals && typeof ok.vitals.ttfb === 'number' && typeof ok.vitals.fcp === 'number', JSON.stringify(ok.vitals));
        const missing = await checkPage(pw, { url: `http://127.0.0.1:${port}/`, expectText: 'Sign in' }, { shotFile: path.join(dir, '1.png') });
        assert.equal(missing.error, '"Sign in" is not on the page');
        assert.equal(missing.shot, '1.png');
        assert.ok(fs.statSync(path.join(dir, '1.png')).size > 1000);
        mode = 'down';
        assert.equal((await checkPage(pw, { url: `http://127.0.0.1:${port}/` })).error, 'HTTP 503');
        assert.equal((await checkPage(pw, { url: `http://127.0.0.1:${port}/`, expectStatus: 503 })).ok, true);
        // A port nothing listens on.
        const free = await new Promise<number>((res) => { const x = http.createServer(); x.listen(0, '127.0.0.1', () => { const p = (x.address() as { port: number }).port; x.close(() => res(p)); }); });
        const gone = await checkPage(pw, { url: `http://127.0.0.1:${free}/` }, { timeoutMs: 5000 });
        assert.equal(gone.ok, false);
        assert.match(gone.error!, /ERR_CONNECTION_REFUSED/);
    } finally { await new Promise<void>((res) => s.close(() => res())); }
});

test('the scheduler: due monitors run, each check kept, the alert sent to the webhook after two failures and on recovery', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-monrepo-'));
    const posts: string[] = [];
    const hook = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { posts.push(JSON.parse(b).text); r.writeHead(200); r.end(); }); });
    const port = await new Promise<number>((res) => hook.listen(0, '127.0.0.1', () => res((hook.address() as { port: number }).port)));
    try {
        writeMonitorDefs(repo, [DEF, { ...DEF, id: 'm2off', name: 'Off', enabled: false }]);
        assert.equal(readMonitorDefs(repo).length, 2);
        const results = new MonitorResults(path.join(repo, '.git', 'cs-studio', 'monitors'));
        let next: boolean[] = [false, false, false, true];
        let now = Date.parse('2026-06-15T12:00:00Z');
        const sched = new MonitorScheduler({ repoRoot: repo, results, now: () => now, webhook: () => `http://127.0.0.1:${port}/hook`, run: async () => { const ok = next.shift()!; return { at: new Date(now).toISOString(), ok, ms: 50, ...(ok ? {} : { error: 'HTTP 500' }) }; } });
        assert.deepEqual(sched.due().map((d) => d.id), ['m1abc'], 'switched-off monitors do not run');
        for (let i = 0; i < 4; i++) { await sched.runNow(DEF); now += 5 * 60_000; }
        const kept = results.list('m1abc', 30 * 86_400_000, now);
        assert.deepEqual(kept.map((x) => x.ok), [false, false, false, true]);
        assert.equal(posts.length, 2);
        assert.match(posts[0], /failing \(2 checks in a row/);
        assert.match(posts[1], /recovered/);
        assert.equal(kept[1].alert, 'Alert sent (200).');
        // Not due again until its interval has passed since the last check.
        now = Date.parse(kept[3].at) + 60_000;
        assert.deepEqual(sched.due().map((d) => d.id), []);
        now += 5 * 60_000;
        assert.deepEqual(sched.due().map((d) => d.id), ['m1abc']);
        // No alert address: said on the check.
        next = [false, false];
        const s2 = new MonitorScheduler({ repoRoot: repo, results, webhook: () => undefined, run: async () => ({ at: new Date().toISOString(), ok: next.shift()!, ms: 1, error: 'x' }) });
        results.remove('m1abc');
        await s2.runNow(DEF);
        assert.equal((await s2.runNow(DEF)).alert, 'No alert address: HOOK is not set.');
        assert.throws(() => results.folder('../x'), /Unknown monitor/);
    } finally { await new Promise<void>((res) => hook.close(() => res())); }
});
