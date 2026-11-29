import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { checkAgainstSpec, compareResponse, contractFromExchanges, diffSpecs, shapeRules, verifyPact } from '../src/contract/contract';

const ORDERS = JSON.stringify({ id: 17, status: 'paid', total: 31.5, items: [{ sku: 'AB-1', qty: 2 }], customer: { name: 'Ana' } });

test('a contract from what the consumer sent and got: shapes, not values; secrets and repeats left out', () => {
    const p = contractFromExchanges('shop-web', 'orders-api', [
        { name: 'Get an order', method: 'GET', url: 'https://api.example.com/v1/orders/17?expand=items', requestHeaders: { Authorization: 'Bearer ••••', Accept: 'application/json' }, status: 200, responseHeaders: { 'Content-Type': 'application/json; charset=utf-8', 'X-Trace': 'abc' }, responseBody: ORDERS },
        { name: 'Get an order again', method: 'GET', url: 'https://api.example.com/v1/orders/17?expand=items', requestHeaders: {}, status: 200, responseHeaders: {}, responseBody: ORDERS },
        { name: 'Create an order', method: 'POST', url: 'https://api.example.com/v1/orders', requestHeaders: { 'Content-Type': 'application/json' }, requestBody: '{"sku":"AB-1","qty":2}', status: 201, responseHeaders: { 'Content-Type': 'application/json', Location: '/v1/orders/18' }, responseBody: '{"id":18}' },
    ], { baseUrl: 'https://api.example.com/v1' });
    assert.equal(p.metadata.pactSpecification.version, '3.0.0');
    assert.equal(p.interactions.length, 2, 'the same request and answer once');
    const get = p.interactions[0];
    assert.deepEqual(get.request, { method: 'GET', path: '/orders/17', query: 'expand=items', headers: { Accept: 'application/json' } });
    assert.deepEqual(get.response.headers, { 'Content-Type': 'application/json' });
    assert.deepEqual(Object.keys(get.response.matchingRules!.body!).sort(), ['$.customer.name', '$.id', '$.items', '$.items[*].qty', '$.items[*].sku', '$.status', '$.total']);
    assert.deepEqual(get.response.matchingRules!.body!['$.items'].matchers, [{ match: 'type', min: 1 }]);
    assert.deepEqual(p.interactions[1].request.body, { sku: 'AB-1', qty: 2 });
    assert.equal(p.interactions[1].response.headers!.Location, '/v1/orders/18');
    assert.deepEqual(shapeRules({ 'odd key': 1 }), { "$['odd key']": { matchers: [{ match: 'type' }] } });
});

test('comparing an answer with the contract: other values pass, a missing field, another type, a status or header do not', () => {
    const p = contractFromExchanges('c', 'p', [{ name: 'o', method: 'GET', url: 'http://x/orders/17', requestHeaders: {}, status: 200, responseHeaders: { 'Content-Type': 'application/json' }, responseBody: ORDERS }]);
    const want = p.interactions[0].response;
    const ok = { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: { id: 99, status: 'new', total: 5, items: [{ sku: 'ZZ', qty: 1 }, { sku: 'YY', qty: 3 }], customer: { name: 'Ben' }, extra: true } };
    assert.deepEqual(compareResponse(want, ok), []);
    assert.deepEqual(compareResponse(want, { ...ok, body: { ...ok.body, total: '5.00' } }), ['$.total is string, expected number']);
    const noName = { ...ok, body: { ...ok.body, customer: {} } };
    assert.deepEqual(compareResponse(want, noName), ['$.customer.name is missing']);
    assert.deepEqual(compareResponse(want, { ...ok, body: { ...ok.body, items: [{ sku: 'A' }] } }), ['$.items[*].qty is missing']);
    assert.deepEqual(compareResponse(want, { ...ok, body: { ...ok.body, items: [] } }), ['$.items has 0 items, expected at least 1']);
    assert.deepEqual(compareResponse(want, { ...ok, status: 404, headers: {} }), ['status 404, expected 200', 'header Content-Type is missing']);
});

test('verifying a provider: each interaction replayed against it', async () => {
    let version = 1;
    const s = http.createServer((q, r) => {
        if (q.url === '/v1/orders/17?expand=items') { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(version === 1 ? JSON.stringify({ id: 17, status: 'shipped', total: 9.5, items: [{ sku: 'X', qty: 1 }], customer: { name: 'Zoe' } }) : JSON.stringify({ id: '17', status: 'shipped', items: [{ sku: 'X', qty: 1 }], customer: { name: 'Zoe' } })); return; }
        r.writeHead(404); r.end();
    });
    const port = await new Promise<number>((res) => s.listen(0, '127.0.0.1', () => res((s.address() as { port: number }).port)));
    try {
        const p = contractFromExchanges('shop-web', 'orders-api', [{ name: 'Get an order', method: 'GET', url: 'https://api.example.com/v1/orders/17?expand=items', requestHeaders: {}, status: 200, responseHeaders: { 'Content-Type': 'application/json' }, responseBody: ORDERS }, { name: 'Gone', method: 'GET', url: 'https://api.example.com/v1/legacy', requestHeaders: {}, status: 200, responseHeaders: {}, responseBody: '{"ok":true}' }], { baseUrl: 'https://api.example.com' });
        const send = async (r: { method: string; url: string; headers: Record<string, string>; body?: string }) => {
            const t0 = Date.now();
            const res = await fetch(r.url, { method: r.method, headers: r.headers, ...(r.body ? { body: r.body } : {}) });
            const headers: Record<string, string> = {}; res.headers.forEach((v, k) => { headers[k] = v; });
            return { status: res.status, headers, body: await res.text(), ms: Date.now() - t0 };
        };
        const v1 = await verifyPact(p, `http://127.0.0.1:${port}`, send);
        assert.deepEqual(v1.results.map((x) => [x.request, x.ok]), [['GET /v1/orders/17?expand=items', true], ['GET /v1/legacy', false]]);
        assert.deepEqual(v1.results[1].problems, ['status 404, expected 200', '$.ok is missing']);
        version = 2;
        const v2 = await verifyPact(p, `http://127.0.0.1:${port}`, send);
        assert.equal(v2.passed, false);
        assert.deepEqual(v2.results[0].problems, ['$.id is string, expected number', '$.total is missing']);
    } finally { await new Promise<void>((res) => s.close(() => res())); }
});

const SPEC_V1 = `openapi: 3.0.3
info: { title: Orders, version: '1' }
servers: [{ url: 'https://api.example.com/v1' }]
paths:
  /orders/{id}:
    get:
      parameters:
        - { name: id, in: path, required: true, schema: { type: integer } }
        - { name: expand, in: query, schema: { type: string } }
      responses:
        '200':
          description: ok
          content: { application/json: { schema: { $ref: '#/components/schemas/Order' } } }
        '404': { description: missing }
  /orders:
    post:
      requestBody:
        content: { application/json: { schema: { type: object, required: [sku], properties: { sku: { type: string }, qty: { type: integer }, note: { type: string } } } } }
      responses:
        '201': { description: created, content: { application/json: { schema: { type: object, properties: { id: { type: integer } } } } } }
  /legacy:
    get:
      responses: { '200': { description: ok } }
components:
  schemas:
    Order:
      type: object
      required: [id, status]
      properties:
        id: { type: integer }
        status: { type: string, enum: [new, paid, shipped] }
        total: { type: number }
        items: { type: array, items: { type: object, properties: { sku: { type: string }, qty: { type: integer } } } }
        customer: { type: object, properties: { name: { type: string } } }
`;

test('a contract against the provider\'s OpenAPI: operations, documented statuses, schemas', () => {
    const p = contractFromExchanges('c', 'p', [
        { name: 'Get an order', method: 'GET', url: 'https://api.example.com/v1/orders/17', requestHeaders: {}, status: 200, responseHeaders: {}, responseBody: ORDERS },
        { name: 'Bad status', method: 'GET', url: 'https://api.example.com/v1/orders/18', requestHeaders: {}, status: 200, responseHeaders: {}, responseBody: '{"id":"18","status":"lost"}' },
        { name: 'Unknown', method: 'DELETE', url: 'https://api.example.com/v1/orders/17', requestHeaders: {}, status: 204, responseHeaders: {} },
        { name: 'Create', method: 'POST', url: 'https://api.example.com/v1/orders', requestHeaders: {}, requestBody: '{"qty":"two"}', status: 201, responseHeaders: {}, responseBody: '{"id":19}' },
    ]);
    const r = checkAgainstSpec(p, SPEC_V1);
    assert.deepEqual(r[0].problems, []);
    assert.ok(r[1].problems.some((x) => /answer: .*id.*integer/.test(x)) && r[1].problems.some((x) => /status.*allowed values|must be equal to one of/.test(x)), r[1].problems.join(' | '));
    assert.deepEqual(r[2].problems, ['no such operation in the spec']);
    assert.ok(r[3].problems.some((x) => /request: .*sku/.test(x)) && r[3].problems.some((x) => /request: .*qty.*integer/.test(x)), r[3].problems.join(' | '));
});

test('two versions of an OpenAPI: changes that break consumers, and the ones that do not', () => {
    const v2 = SPEC_V1
        .replace("        - { name: expand, in: query, schema: { type: string } }", "        - { name: expand, in: query, schema: { type: string } }\n        - { name: region, in: query, required: true, schema: { type: string } }")
        .replace("        total: { type: number }\n", "        currency: { type: string }\n")
        .replace("status: { type: string, enum: [new, paid, shipped] }", "status: { type: string, enum: [new, paid, shipped, returned] }")
        .replace("id: { type: integer }\n        status", "id: { type: string }\n        status")
        .replace("required: [sku], properties: { sku: { type: string }, qty: { type: integer }, note: { type: string } }", "required: [sku, qty], properties: { sku: { type: string }, qty: { type: integer } }")
        .replace("  /legacy:\n    get:\n      responses: { '200': { description: ok } }\n", "  /health:\n    get:\n      responses: { '200': { description: ok } }\n");
    const d = diffSpecs(SPEC_V1, v2);
    const b = d.filter((x) => x.kind === 'breaking').map((x) => `${x.where}: ${x.what}`);
    for (const want of [
        'GET /orders/{id}: new required query parameter region',
        'GET /orders/{id} 200.id: type integer → string',
        'GET /orders/{id} 200.total: removed from the answer',
        'GET /orders/{id} 200.status: new value "returned" (consumers may not know it)',
        'POST /orders request.qty: now required in the request',
        'POST /orders request.note: no longer accepted in the request',
        'GET /legacy: operation removed',
    ]) assert.ok(b.includes(want), `${want}\n in ${b.join('\n ')}`);
    const c = d.filter((x) => x.kind === 'change').map((x) => `${x.where}: ${x.what}`);
    assert.ok(c.includes('GET /orders/{id} 200.currency: added to the answer') && c.includes('GET /health: operation added'), c.join(' | '));
    assert.deepEqual(diffSpecs(SPEC_V1, SPEC_V1), []);
});
