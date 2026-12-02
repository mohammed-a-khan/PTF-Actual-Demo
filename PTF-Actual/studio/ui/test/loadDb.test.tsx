import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { dbUsersCollection } from '../src/loadDb';

test('database users: statements become SQL requests on the connection, each a named row; problems said before saving', () => {
    const r = dbUsersCollection('Orders DB', 'orders', [{ name: 'Find orders', sql: ' SELECT * FROM orders WHERE customer_id = {{customerId}} ', contains: '"rowCount"' }, { name: '', sql: 'EXEC dbo.Totals' }, { name: '', sql: '' }]);
    assert.deepEqual(r.problems, []);
    const items = r.collection!.items as Array<{ name: string; url: string; checks: unknown[]; ws: { protocol: string; steps: Array<{ kind: string; text: string }> } }>;
    assert.deepEqual(items.map((i) => [i.name, i.url, i.ws.protocol, i.ws.steps.map((x) => x.kind)]), [['Find orders', 'db://ORDERS', 'sql', ['send', 'expect']], ['Statement 2', 'db://ORDERS', 'sql', ['send']]]);
    assert.equal(items[0].ws.steps[0].text, 'SELECT * FROM orders WHERE customer_id = {{customerId}}');
    assert.deepEqual(items[0].checks, [], 'no HTTP status check on a statement');
    assert.match(dbUsersCollection('x', '', [{ name: 'a', sql: 'select 1' }]).problems[0], /connection/);
    assert.match(dbUsersCollection('x', 'A', [{ name: 'a', sql: '' }]).problems[0], /write its SQL/);
    assert.match(dbUsersCollection('x', 'A', [{ name: 'a', sql: '1' }, { name: 'a', sql: '2' }]).problems[0], /named "a"/);
});

test('database users: a value of one statement kept for the next ones', () => {
    const r = dbUsersCollection('Orders', 'SHOP', [{ name: 'New order', sql: "INSERT INTO orders(customer_id) VALUES (1) RETURNING id", keep: { column: 'id', as: 'orderId' } }, { name: 'Read it', sql: 'SELECT * FROM orders WHERE id = {{orderId}}' }]);
    assert.deepEqual(r.problems, []);
    const first = (r.collection!.items[0] as { ws: { steps: Array<{ kind: string; text: string; save?: { path: string; variable: string } }> } }).ws.steps;
    assert.deepEqual(first[1], { kind: 'expect', text: '', timeoutMs: 30000, save: { path: '$.rows[0].id', variable: 'orderId' } });
    assert.match(dbUsersCollection('x', 'A', [{ name: 'a', sql: 'select {{orderId}}' }, { name: 'b', sql: 'select 1', keep: { column: 'id', as: 'orderId' } }]).problems[0], /uses \{\{orderId\}\} before statement 2 keeps it/);
    assert.match(dbUsersCollection('x', 'A', [{ name: 'a', sql: 'select 1', keep: { column: 'id x', as: 'v' } }]).problems[0], /column name/);
});
