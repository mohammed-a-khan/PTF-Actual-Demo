/** Browser users with network emulation: the browser itself applies latency and bandwidth (Chromium); other browsers are refused. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { LoadEngine } from '../src/load/engine';
import { newScenario, WanProfile } from '../src/load/scenario';
import { loadPlaywright } from '../src/load/browserPath';

test('browser users: network emulation slows every request of the page in the browser; Firefox is refused, not ignored', { timeout: 180_000 }, async (t) => {
    const root = process.env.CS_FRAMEWORK_PROJECT ?? '';
    try { if (!root || !fs.existsSync(path.join(root, 'node_modules'))) throw new Error('no project'); loadPlaywright(root); } catch { t.skip('Playwright of a project is needed: set CS_FRAMEWORK_PROJECT'); return; }
    const app = http.createServer((q, r) => {
        if (q.url === '/big.js') { r.writeHead(200, { 'Content-Type': 'text/javascript' }); r.end(`/* ${'x'.repeat(60_000)} */`); return; }
        r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<html><body><h1>Shop</h1><script src="/big.js"></script></body></html>');
    });
    const port = await new Promise<number>((res) => app.listen(0, '127.0.0.1', () => res((app.address() as net.AddressInfo).port)));
    const run = (wan?: WanProfile, browser: 'chromium' | 'firefox' = 'chromium') => new LoadEngine({
        scenario: { ...newScenario('b', 'test/p/api/a.collection.json'), browserPath: 'test/p/load/s.browser.json', thinkTime: { min: 0, max: 0 }, slas: [], policy: { type: 'constant', users: 1, duration: 4 }, iterationsPerUser: 2, ...(wan ? { wan } : {}) },
        collection: { baseUrl: '', auth: { type: 'none' } }, requests: [], values: { vars: {}, config: {}, env: {} }, rows: [],
        browser: { def: { format: 'cs-studio-browser-path/1', name: 'Open', startUrl: `http://127.0.0.1:${port}/`, browser, signIn: [], actions: [] }, projectRoot: root, headless: true } }).run();
    const open = (r: Awaited<ReturnType<typeof run>>) => r.transactions.find((x) => x.name.startsWith('Open '))!;
    try {
        const plain = await run();
        const far = await run({ latencyMs: 250 });
        // Two round trips at least (the page, then its script), each 250 ms more.
        assert.equal(far.total.errors, 0, JSON.stringify(far.transactions.map((x) => x.topErrors)));
        assert.ok(open(far).avg >= open(plain).avg + 450, `latency: ${open(plain).avg} → ${open(far).avg} ms`);
        // 60 kB at 400 kbit/s: about 1.2 s more.
        const thin = await run({ bandwidthKbps: 400 });
        assert.ok(open(thin).avg >= open(plain).avg + 900, `bandwidth: ${open(plain).avg} → ${open(thin).avg} ms`);
        // Firefox: refused when a user starts (said, never silently ignored).
        const ff = await run({ latencyMs: 100 }, 'firefox');
        const start = ff.transactions.find((x) => x.name === 'Start a user');
        assert.match(start?.topErrors?.[0]?.message ?? JSON.stringify(ff.transactions), /Network emulation works with Chromium browser users only/);
    } finally { app.close(); }
});
