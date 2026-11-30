import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { FaultProxy, ruleMatches, validRule } from '../src/fault/proxy';

async function service() {
    const s = http.createServer((q, r) => {
        let b = ''; q.on('data', (d) => { b += d; });
        q.on('end', () => {
            if (q.url === '/big') { r.writeHead(200, { 'Content-Type': 'text/plain' }); r.end('x'.repeat(40 * 1024)); return; }
            r.writeHead(200, { 'Content-Type': 'application/json', 'X-Service': 'real' }); r.end(JSON.stringify({ path: q.url, method: q.method, body: b, host: q.headers.host }));
        });
    });
    const port = await new Promise<number>((res) => s.listen(0, '127.0.0.1', () => res((s.address() as { port: number }).port)));
    return { port, close: () => new Promise<void>((res) => s.close(() => res())) };
}
const get = async (url: string, o: RequestInit & { timeoutMs?: number } = {}) => {
    const t0 = Date.now();
    try { const r = await fetch(url, { ...o, signal: AbortSignal.timeout(o.timeoutMs ?? 5000) }); return { status: r.status, text: await r.text(), headers: r.headers, ms: Date.now() - t0 }; }
    catch (e) { return { error: (e as Error).name === 'TimeoutError' ? 'timeout' : String((e as Error).cause ?? (e as Error).message), ms: Date.now() - t0 }; }
};

test('rules: which requests, values within limits', () => {
    assert.equal(ruleMatches({ method: 'POST', path: '/orders/*' }, 'post', '/orders/17?x=1'), true);
    assert.equal(ruleMatches({ method: 'POST', path: '/orders/*' }, 'GET', '/orders/17'), false);
    assert.equal(ruleMatches({ path: '/^\\/v\\d\\/pay/' }, 'GET', '/v2/pay'), true);
    assert.deepEqual(validRule({ path: '/pay', latencyMs: 300, jitterMs: 100, error: { rate: 0.2, status: 502 }, resetRate: 0.05 }), { path: '/pay', latencyMs: 300, jitterMs: 100, error: { rate: 0.2, status: 502 }, resetRate: 0.05 });
    assert.throws(() => validRule({ error: { rate: 2 } }), /share from 0 to 1/);
    assert.throws(() => validRule({ error: { rate: 0.5, status: 200 } }), /400 to 599/);
    assert.throws(() => validRule({ latencyMs: -5 }), /whole milliseconds/);
});

test('the proxy in front of a real service: passes on, delays, errors, resets, hangs, throttles, by rule', { timeout: 60_000 }, async () => {
    const svc = await service();
    let n = 0;
    // A fixed sequence of "random" numbers: each fault happens when its roll is below its share.
    const p = new FaultProxy({ id: 'f1', name: 'Orders', target: `http://127.0.0.1:${svc.port}`, port: 0, rules: [
        { path: '/slow', latencyMs: 400 },
        { path: '/flaky', error: { rate: 0.5, status: 503 } },
        { path: '/cut', resetRate: 1 },
        { path: '/hang', hangRate: 1 },
        { path: '/big', bandwidthKbps: 40 },
    ] }, () => (n++ % 2 === 0 ? 0.1 : 0.9));
    await p.start();
    try {
        const ok = await get(`${p.address}/orders?x=1`, { method: 'POST', body: 'hello' });
        assert.ok('status' in ok && ok.status === 200);
        const j = JSON.parse((ok as { text: string }).text);
        assert.deepEqual([j.path, j.method, j.body, j.host], ['/orders?x=1', 'POST', 'hello', `127.0.0.1:${svc.port}`], 'passed on unchanged, to the real host');
        const slow = await get(`${p.address}/slow`);
        assert.ok(slow.ms >= 380, `delayed ${slow.ms} ms`);
        const f1 = await get(`${p.address}/flaky`), f2 = await get(`${p.address}/flaky`);
        const statuses = [f1, f2].map((x) => ('status' in x ? x.status : 0)).sort();
        assert.deepEqual(statuses, [200, 503], 'half the requests fail');
        const cut = await get(`${p.address}/cut`);
        assert.ok('error' in cut, 'the connection was cut');
        const hang = await get(`${p.address}/hang`, { timeoutMs: 700 });
        assert.equal((hang as { error: string }).error, 'timeout');
        const big = await get(`${p.address}/big`);
        assert.ok('status' in big && big.text!.length === 40 * 1024 && big.ms >= 700, `40 KB at 40 KB/s took ${big.ms} ms`);
        assert.deepEqual({ ...p.stats, since: '' }, { requests: 7, passed: 4, delayed: 1, errors: 1, resets: 1, hangs: 1, throttled: 1, upstreamErrors: 0, since: '' });
    } finally { await p.stop(); await svc.close(); }
    // The service gone: a clear 502.
    const q = new FaultProxy({ id: 'f2', name: 'x', target: `http://127.0.0.1:${svc.port}`, port: 0, rules: [] });
    await q.start();
    try {
        const r = await get(`${q.address}/x`);
        assert.ok('status' in r && r.status === 502 && /cannot be reached/.test(r.text));
        assert.equal(q.stats.upstreamErrors, 1);
    } finally { await q.stop(); }
});
