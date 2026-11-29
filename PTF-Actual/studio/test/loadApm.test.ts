/** APM tools as monitors: Dynatrace, Datadog and AppDynamics read through their query APIs; the run's start and end sent to them as events. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import * as net from 'net';
import { LoadEngine } from '../src/load/engine';
import { newScenario, LoadScenario } from '../src/load/scenario';
import { apmValue, validMonitor } from '../src/load/monitor';
import { newRequest } from '../src/api/model';

test('the answers of the APM query APIs: the last value of each series, added up; none: null', () => {
    assert.equal(apmValue('dynatrace', { result: [{ data: [{ values: [100, null, 140, null] }, { values: [10] }] }] }), 150);
    assert.equal(apmValue('datadog', { series: [{ pointlist: [[1, 3], [2, 4.5], [3, null]] }] }), 4.5);
    assert.equal(apmValue('appdynamics', [{ metricName: 'x', metricValues: [{ value: 80 }, { value: 87 }] }]), 87);
    assert.equal(apmValue('appdynamics', [{ metricName: 'METRIC DATA NOT FOUND', metricValues: [] }]), null);
    assert.equal(apmValue('dynatrace', { result: [] }), null);
    assert.equal(validMonitor({ name: 'DT', kind: 'dynatrace', url: 'https://abc.live.dynatrace.com' }), 'DT: a metric selector');
    assert.equal(validMonitor({ name: 'AppD', kind: 'appdynamics', url: 'https://x.saas.appdynamics.com', selector: 'A|B' }), 'AppD: the AppDynamics application');
    assert.equal(validMonitor({ name: 'DD', kind: 'datadog', url: 'https://api.datadoghq.com', selector: 'avg:system.cpu.user{*}', events: true }), null);
});

test('a run reads Dynatrace, Datadog and AppDynamics, sends them its start and end, and says when a token is refused', { timeout: 60_000 }, async () => {
    const events: Array<{ tool: string; body: string; url: string }> = [];
    const seen: Record<string, string> = {};
    const apm = http.createServer((q, r) => {
        let body = '';
        q.on('data', (c) => { body += c; });
        q.on('end', () => {
            const u = new URL(q.url!, 'http://x');
            const json = (x: unknown, status = 200) => { r.writeHead(status, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(x)); };
            if (u.pathname === '/api/v2/metrics/query') { seen.dt = `${q.headers.authorization} ${u.searchParams.get('metricSelector')}`; return json({ result: [{ data: [{ values: [120000, 150000] }] }] }); }
            if (u.pathname === '/api/v2/events/ingest') { events.push({ tool: 'dynatrace', body, url: q.url! }); return json({ reportCount: 1 }, 201); }
            if (u.pathname === '/api/v1/query') {
                if (q.headers['dd-api-key'] !== 'dd-key') return json({ errors: ['Forbidden'] }, 403);
                seen.dd = `${q.headers['dd-application-key']} ${u.searchParams.get('query')}`; return json({ series: [{ pointlist: [[1, 11], [2, 12.5]] }] });
            }
            if (u.pathname === '/api/v1/events') { events.push({ tool: 'datadog', body, url: q.url! }); return json({ status: 'ok' }, 202); }
            if (u.pathname === '/controller/rest/applications/Shop/metric-data') { seen.appd = `${q.headers.authorization} ${u.searchParams.get('metric-path')}`; return json([{ metricValues: [{ value: 87 }] }]); }
            if (u.pathname === '/controller/rest/applications/Shop/events') { events.push({ tool: 'appdynamics', body: u.searchParams.get('summary') ?? '', url: q.url! }); return json({}); }
            json({ error: 'not here' }, 404);
        });
    });
    const app = http.createServer((_q, r) => setTimeout(() => r.end('ok'), 5));
    const listen = (s: http.Server) => new Promise<number>((res) => s.listen(0, '127.0.0.1', () => res((s.address() as net.AddressInfo).port)));
    const [ap, pp] = [await listen(apm), await listen(app)];
    try {
        const base = `http://127.0.0.1:${ap}`;
        const run = (ddKey: string) => {
            const sc: LoadScenario = { ...newScenario('Checkout', 'test/p/api/a.collection.json'), thinkTime: { min: 0, max: 0 }, slas: [], policy: { type: 'constant', users: 1, duration: 2 }, monitorEvery: 1,
                monitors: [
                    { name: 'DT response time', kind: 'dynatrace', url: base, selector: 'builtin:service.response.time:avg', headers: [{ key: 'Authorization', value: 'Api-Token {env:DT_API_TOKEN}' }], scale: 0.001, unit: 'ms', events: true },
                    { name: 'DD CPU', kind: 'datadog', url: base, selector: 'avg:system.cpu.user{service:shop}', headers: [{ key: 'DD-API-KEY', value: '{env:DD_API_KEY}' }, { key: 'DD-APPLICATION-KEY', value: '{env:DD_APP_KEY}' }], events: true },
                    { name: 'AppD response', kind: 'appdynamics', url: base, application: 'Shop', selector: 'Overall Application Performance|Average Response Time (ms)', headers: [{ key: 'Authorization', value: 'Bearer {env:APPD_TOKEN}' }], events: true },
                ] };
            return new LoadEngine({ scenario: sc, collection: { baseUrl: `http://127.0.0.1:${pp}`, auth: { type: 'none' } }, requests: [{ ...newRequest('Home', 'home'), url: '/', checks: [] }],
                values: { vars: {}, config: {}, env: { DT_API_TOKEN: 'dt-token', DD_API_KEY: ddKey, DD_APP_KEY: 'dd-app', APPD_TOKEN: 'appd-token' } }, rows: [] }).run();
        };
        const r = await run('dd-key');
        const series = (name: string) => r.monitors.find((m) => m.name === name)!;
        assert.ok(series('DT response time').points.length > 0, JSON.stringify(series('DT response time')));
        assert.equal(series('DT response time').points.at(-1)!.v, 150, 'the last value, µs to ms');
        assert.equal(series('DD CPU').points.at(-1)!.v, 12.5);
        assert.equal(series('AppD response').points.at(-1)!.v, 87);
        assert.equal(seen.dt, 'Api-Token dt-token builtin:service.response.time:avg', 'the token from the environment, never in the file');
        assert.equal(seen.dd, 'dd-app avg:system.cpu.user{service:shop}');
        assert.equal(seen.appd, 'Bearer appd-token Overall Application Performance|Average Response Time (ms)');
        // Start and end, once each per tool; the end carries the results.
        for (const tool of ['dynatrace', 'datadog', 'appdynamics']) assert.equal(events.filter((e) => e.tool === tool).length, 2, `${tool}: ${JSON.stringify(events)}`);
        const dtEnd = JSON.parse(events.filter((e) => e.tool === 'dynatrace')[1].body);
        assert.equal(dtEnd.eventType, 'CUSTOM_INFO'); assert.match(dtEnd.title, /Load test "Checkout" finished/); assert.match(dtEnd.properties['load.summary'], /requests, 0\.00% errors, p95 \d+ ms, completed/);
        assert.match(JSON.parse(events.filter((e) => e.tool === 'datadog')[0].body).title, /Load test "Checkout" started/);
        assert.match(events.filter((e) => e.tool === 'appdynamics')[1].body, /finished/);
        // A refused token: the monitor says so; the run itself is not failed by it.
        events.length = 0;
        const bad = await run('wrong');
        assert.match(bad.monitors.find((m) => m.name === 'DD CPU')!.error ?? '', /HTTP 403: not allowed \(check the token header/);
        assert.equal(bad.total.errors, 0);
    } finally { apm.close(); app.close(); }
});
