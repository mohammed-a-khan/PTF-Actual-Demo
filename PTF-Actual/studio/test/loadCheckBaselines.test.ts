import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { checkSlas, newScenario, validScenario, validSla } from '../src/load/scenario';
import { BASELINES, baselineChanges, baselineSettings } from '../src/load/baselines';
import { checkUserPath } from '../src/load/check';
import { newRequest } from '../src/api/model';

test('industry baselines: every new scenario starts on the API baseline, each level says where it comes from', () => {
    const sc = newScenario('Checkout', 'test/p/api/shop.collection.json');
    assert.deepEqual(sc.baseline?.kind, 'api');
    assert.deepEqual(sc.thinkTime, { min: 1000, max: 1000 });
    assert.equal(sc.timeout, 60_000);
    assert.deepEqual(sc.policy, { type: 'ramp', users: 10, duration: 1800, rampUp: 180, rampDown: 180 });
    const p95 = sc.slas.find((s) => s.p95 !== undefined)!;
    assert.equal(p95.p95, 1000); assert.equal(p95.warn?.p95, 500); assert.match(p95.basis!, /Apdex/);
    assert.equal(sc.slas.find((s) => s.errorRate !== undefined)!.errorRate, 1);
    assert.doesNotThrow(() => validScenario({ ...sc, collection: 'test/p/api/shop.collection.json' }));
    assert.deepEqual(baselineChanges(sc as never), []);
    // Changing a level or the think time is reported; the number of users is not a baseline setting.
    assert.deepEqual(baselineChanges({ ...sc, policy: { ...sc.policy, users: 500 } } as never), []);
    assert.deepEqual(baselineChanges({ ...sc, thinkTime: { min: 0, max: 0 }, slas: [{ target: '*', p95: 3000 }] } as never), ['service levels', 'think time']);
    // Every baseline is valid as service levels, warnings never beyond the failing level.
    for (const k of ['api', 'browser', 'db'] as const) {
        for (const s of BASELINES[k].slas) assert.equal(validSla(s as never), null, `${k} ${s.target}`);
        assert.ok(BASELINES[k].why.length >= 5 && BASELINES[k].why.every((w) => w.basis && w.evidence));
    }
    // Browser users: Core Web Vitals at the 75th percentile, Google's "good" as the warning and "poor" as the failure.
    const lcp = baselineSettings('browser').slas.find((s) => s.target === 'cwv:lcp:*')!;
    assert.equal(lcp.p75, 4000); assert.equal(lcp.warn?.p75, 2500);
    assert.throws(() => validScenario({ ...sc, baseline: { kind: 'mainframe' } } as never), /baseline/);
});

test('service levels on every page together (cwv:<vital>:*): worst page at p75, warning vs failure, not measured is not a failure', () => {
    const tx = [
        { id: 'cwv:lcp:Home', name: 'LCP Home', count: 20, errorRate: 0, avg: 1800, p75: 2100, p95: 2600 },
        { id: 'cwv:lcp:Cart', name: 'LCP Cart', count: 20, errorRate: 0, avg: 2600, p75: 3100, p95: 3900 },
        { id: 'step1', name: 'Open', count: 20, errorRate: 0, avg: 900, p95: 1500 },
    ];
    const slas = baselineSettings('browser').slas.filter((s) => s.target === 'cwv:lcp:*' || s.target === 'cwv:inp:*');
    const [lcp, inp] = checkSlas(slas as never, tx, { errorRate: 0, avg: 900, p95: 1500 });
    assert.equal(lcp.level, 'warning', 'Cart LCP p75 3.1 s: over "good" 2.5 s, under "poor" 4 s');
    assert.equal(inp.level, 'pass'); assert.match(inp.details.join(' '), /Not measured/);
    const bad = checkSlas([{ target: 'cwv:lcp:*', p75: 3000 }], tx, { errorRate: 0, avg: 0, p95: 0 })[0];
    assert.equal(bad.level, 'fail');
});

test('check user path: one user runs the path once; each request shows what was sent, received, validated, saved and used (and from where)', async () => {
    let calls = 0;
    const s = http.createServer((req, res) => {
        calls++;
        let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
            if (req.url === '/login') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ token: 'T-' + JSON.parse(b).user })); return; }
            if (req.url?.startsWith('/orders')) { res.statusCode = req.headers.authorization === 'Bearer T-asha' ? 200 : 401; res.setHeader('content-type', 'application/json'); res.end('{"items":[1,2]}'); return; }
            res.statusCode = 404; res.end();
        });
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as { port: number }).port;
    try {
        const login = { ...newRequest('Login', 'login'), method: 'POST' as const, url: '/login', body: { mode: 'json' as const, text: '{"user":"{{user}}"}' }, extract: [{ from: 'json' as const, path: '$.token', variable: 'token' }] };
        const orders = { ...newRequest('Orders', 'orders'), url: '/orders?region={{region}}', auth: { type: 'bearer' as const, token: '{{token}}' }, checks: [{ kind: 'status' as const, value: '200' }, { kind: 'jsonExists' as const, target: '$.missing' }] };
        const sc = { ...newScenario('Orders', 'test/p/api/x.collection.json'), data: { file: 'd.csv', mode: 'sequential' as const } };
        const r = await checkUserPath({ scenario: sc, collection: { baseUrl: `http://127.0.0.1:${port}`, auth: { type: 'none' } } as never, requests: [login, orders], values: { vars: { region: 'eu' }, config: {}, env: {} }, rows: [{ user: 'asha' }, { user: 'ravi' }] } as never, { timeoutMs: 5000 });
        assert.equal(calls, 2, 'once, not a load test');
        assert.equal(r.rows, 2); assert.deepEqual(r.row, { user: 'asha' });
        const [a, b] = r.steps;
        assert.equal(a.ok, true); assert.equal(a.response?.status, 200);
        assert.deepEqual(a.used, [{ name: 'user', value: 'asha', from: 'data' }]);
        assert.deepEqual(a.extracted, [{ variable: 'token', found: true, value: 'T-asha' }]);
        assert.match(a.request!.body!, /asha/);
        assert.equal(b.response?.status, 200, 'the saved token was used');
        assert.deepEqual(b.used?.map((u) => `${u.name}:${u.from}`).sort(), ['region:configuration', 'token:saved']);
        assert.equal(b.ok, false, 'a validation failed');
        assert.deepEqual(b.checks?.map((c) => c.pass), [true, false]);
        assert.equal(r.ok, false);
        assert.ok(r.notes.some((n) => /Think time skipped/.test(n)));
    } finally { s.close(); }
});

test('CLS service levels read as Google writes them (a score, not milliseconds)', () => {
    const tx = [{ id: 'cwv:cls:Home', name: 'CLS Home', count: 10, errorRate: 0, avg: 120, p75: 180, p95: 300 }];
    const [r] = checkSlas([{ target: 'cwv:cls:*', p75: 250, warn: { p75: 100 } }], tx, { errorRate: 0, avg: 0, p95: 0 });
    assert.equal(r.level, 'warning'); assert.equal(r.name, 'CLS on every page');
    assert.deepEqual(r.details, ['p75 0.18 > 0.1 (warning)']);
});
