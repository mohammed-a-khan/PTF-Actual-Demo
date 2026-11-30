import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { columnsOf as cellColumns, toCell } from '../src/db/cells';
import { parentsFirst, toConstraints } from '../src/testdata/constraints';
import { generateRows, kindOf, maxLen } from '../src/testdata/generate';
import { findPii, luhn, Masker } from '../src/testdata/mask';
import { restorePlan } from '../src/testdata/snapshot';
import { DbPort, generate, maskedCopy, restoreSnapshot, sampleRows, snapshotChanges, takeSnapshot, writeRows } from '../src/testdata/service';

const NOW = new Date('2026-06-15T12:00:00Z');

test('column kinds from names and types', () => {
    assert.equal(kindOf('email', 'varchar(200)'), 'email');
    assert.equal(kindOf('CustomerEmail', 'nvarchar(100)'), 'email');
    assert.equal(kindOf('first_name', 'varchar(50)'), 'first name');
    assert.equal(kindOf('full_name', 'varchar(120)'), 'full name');
    assert.equal(kindOf('total', 'numeric(10,2)'), 'money');
    assert.equal(kindOf('qty', 'integer'), 'quantity');
    assert.equal(kindOf('date_of_birth', 'date'), 'birth date');
    assert.equal(kindOf('expires_at', 'timestamp'), 'future date');
    assert.equal(kindOf('placed_at', 'timestamp without time zone'), 'past date');
    assert.equal(kindOf('status', 'varchar(20)'), 'category');
    assert.equal(kindOf('sku', 'varchar(20)'), 'code');
    assert.equal(kindOf('name', 'varchar(100)'), 'full name');
    assert.equal(kindOf('is_active', 'boolean'), 'boolean');
    assert.equal(kindOf('id', 'uuid'), 'uuid');
    assert.equal(maxLen('character varying(20)'), 20);
    assert.equal(maxLen('integer'), Infinity);
});

test('generated rows: realistic, sized, seeded, keys unique and new, parents\' keys, choices, database-filled columns left out', () => {
    const t = {
        table: 'orders',
        columns: [
            { name: 'id', type: 'integer', nullable: false, key: true, default: "nextval('orders_id_seq'::regclass)" },
            { name: 'ref', type: 'varchar(8)', nullable: false, key: false },
            { name: 'customer_id', type: 'integer', nullable: false, key: false },
            { name: 'status', type: 'varchar(20)', nullable: false, key: false, default: "'new'::character varying", choices: ['new', 'paid'] },
            { name: 'total', type: 'numeric(10,2)', nullable: false, key: false },
            { name: 'email', type: 'varchar(12)', nullable: true, key: false },
            { name: 'placed_at', type: 'timestamp', nullable: false, key: false, default: 'now()' },
        ],
        foreignKeys: [{ name: 'orders_customer_fk', table: 'orders', columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] }],
        unique: [['ref']],
        parentKeys: { orders_customer_fk: [[7], [9]] },
        taken: { ref: ['AB-1000'] },
    };
    const a = generateRows(t, { rows: 50, seed: 42, now: NOW });
    assert.deepEqual(a.columns, ['ref', 'customer_id', 'status', 'total', 'email']);
    assert.deepEqual(a.skipped.map((s) => s.column), ['id', 'placed_at']);
    const col = (n: string) => a.rows.map((r) => r[a.columns.indexOf(n)]);
    assert.ok(col('customer_id').every((v) => v === 7 || v === 9));
    assert.ok(col('status').every((v) => v === 'new' || v === 'paid'));
    assert.ok(col('total').every((v) => typeof v === 'number' && v >= 1 && v <= 1000 && Number((v as number).toFixed(2)) === v));
    assert.ok(col('email').every((v) => typeof v === 'string' && v.length <= 12), 'cut at the column size');
    const refs = col('ref') as string[];
    assert.equal(new Set(refs).size, refs.length, 'unique');
    assert.ok(!refs.includes('AB-1000') && refs.every((r) => r.length <= 8));
    assert.deepEqual(generateRows(t, { rows: 50, seed: 42, now: NOW }).rows, a.rows, 'the same seed: the same rows');
    assert.notDeepEqual(generateRows(t, { rows: 50, seed: 43, now: NOW }).rows, a.rows);
    assert.match(a.how.customer_id, /a key of customers \(2 to choose from\)/);
    // An integer key the database does not fill: new numbers after the largest.
    const b = generateRows({ table: 'x', columns: [{ name: 'code', type: 'integer', nullable: false, key: true }], maxOf: { code: 41 } }, { rows: 3 });
    assert.deepEqual(b.rows, [[42], [43], [44]]);
    // A required key to a table with no rows.
    assert.throws(() => generateRows({ ...t, parentKeys: {} }, { rows: 1 }), /points to customers, which has no rows/);
    // Fixed values and nulls.
    const c = generateRows(t, { rows: 20, seed: 1, fixed: { status: 'paid' }, nullRate: 1 });
    assert.ok(c.rows.every((r) => r[c.columns.indexOf('status')] === 'paid' && r[c.columns.indexOf('email')] === null));
});

test('foreign keys: parents first, cycles said', () => {
    const c = toConstraints([
        { constraint_name: 'o_c', kind: 'F', table_name: 'orders', column_name: 'customer_id', ref_table: 'customers', ref_column: 'id' },
        { constraint_name: 'l_o', kind: 'F', table_name: 'lines', column_name: 'order_id', ref_table: 'orders', ref_column: 'id' },
        { constraint_name: 'c_e', kind: 'U', table_name: 'customers', column_name: 'email', ref_table: null, ref_column: null },
    ]);
    assert.deepEqual(parentsFirst(['lines', 'customers', 'orders'], c).order, ['customers', 'orders', 'lines']);
    assert.deepEqual(c.customers.unique, [['email']]);
    const cyc = toConstraints([
        { constraint_name: 'a_b', kind: 'F', table_name: 'a', column_name: 'b_id', ref_table: 'b', ref_column: 'id' },
        { constraint_name: 'b_a', kind: 'F', table_name: 'b', column_name: 'a_id', ref_table: 'a', ref_column: 'id' },
    ]);
    assert.equal(parentsFirst(['a', 'b'], cyc).cycles.length, 1);
});

test('personal data: found by name and by value; masked consistently, in shape, cards still valid', () => {
    const sample = [
        { id: 1, contact: 'ana.silva@example.org', note: 'call after 5', card: '4111 1111 1111 1111', mob: '+44 7700 900123', iban: 'GB29NWBK60161331926819', product: 'Lamp' },
        { id: 2, contact: 'ben.k@example.org', note: 'vip', card: '5500 0000 0000 0004', mob: '+44 7700 900456', iban: 'DE89370400440532013000', product: 'Mug' },
    ];
    const pii = findPii(Object.keys(sample[0]).map((name) => ({ name, type: name === 'id' ? 'integer' : 'varchar(50)' })), sample);
    assert.deepEqual(pii.map((p) => [p.column, p.kind]), [['contact', 'email'], ['note', 'free text'], ['card', 'card'], ['mob', 'phone'], ['iban', 'iban']]);
    assert.match(pii[0].why, /100% of the sample values look like emails/);
    const m = new Masker('team-key-0123456789abcdef');
    const rules = pii.map((p) => ({ column: p.column, strategy: p.strategy, kind: p.kind }));
    const out = m.rows(sample, rules);
    assert.notEqual(out[0].contact, sample[0].contact);
    assert.match(String(out[0].contact), /^[a-z]+\.[a-z]+\d{4}@example\.com$/);
    assert.equal(m.rows(sample, rules)[0].contact, out[0].contact, 'the same value: the same fake (joins keep working)');
    assert.notEqual(new Masker('another-key-0123456789').rows(sample, rules)[0].contact, out[0].contact, 'another key: other fakes');
    assert.match(String(out[0].card), /^\d{4} \d{4} \d{4} \d{4}$/);
    assert.ok(luhn(String(out[0].card).replace(/\D/g, '')), 'a masked card still passes the Luhn check');
    assert.notEqual(out[0].card, sample[0].card);
    assert.match(String(out[0].mob), /^\+\d\d \d{4} \d{6}$/);
    assert.equal(String(out[0].iban).slice(0, 2), 'GB');
    assert.equal(out[0].note, '************');
    assert.equal(out[0].product, 'Lamp', 'not personal: kept');
    assert.equal(out[0].id, 1);
    const d = m.value('1980-05-17', { column: 'dob', strategy: 'shift-date' }) as string;
    assert.match(d, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Math.abs(Date.parse(d) - Date.parse('1980-05-17')) <= 180 * 86_400_000 && d !== '1980-05-17');
    assert.equal(m.value(null, { column: 'x', strategy: 'pseudonym' }), null);
});

test('restore plans: delete children first, insert parents first, one transaction', () => {
    const snap = {
        name: 's', project: 'p', env: 'qa', alias: 'SHOP', createdAt: '', by: 'me', type: 'postgresql',
        tables: [
            { schema: 'public', name: 'orders', columns: [{ name: 'id', type: 'int4' }, { name: 'customer_id', type: 'int4' }], keys: ['id'], rows: [[1, 1]], truncated: false, serial: ['id'] },
            { schema: 'public', name: 'customers', columns: [{ name: 'id', type: 'int4' }, { name: 'name', type: 'text' }], keys: ['id'], rows: [[1, "O'Hara"]], truncated: false },
        ],
    };
    const c = toConstraints([{ constraint_name: 'o_c', kind: 'F', table_name: 'orders', column_name: 'customer_id', ref_table: 'customers', ref_column: 'id' }]);
    const pg = restorePlan(snap, c);
    assert.equal(pg.requests.length, 1);
    const sql = pg.requests[0];
    assert.ok(sql.indexOf('DELETE FROM "public"."orders"') < sql.indexOf('DELETE FROM "public"."customers"'));
    assert.ok(sql.indexOf('INSERT INTO "public"."customers"') < sql.indexOf('INSERT INTO "public"."orders"'));
    assert.match(sql, /'O''Hara'/);
    assert.match(sql, /setval\(pg_get_serial_sequence\('"public"\."orders"', 'id'\)/);
    const ms = restorePlan({ ...snap, type: 'sqlserver' }, c);
    assert.match(ms.requests[0], /^SET XACT_ABORT ON;\nBEGIN TRANSACTION;/);
    assert.match(ms.requests[0], /TableHasIdentity'\) = 1 SET IDENTITY_INSERT \[public\]\.\[customers\] ON/);
    assert.match(ms.requests[0], /COMMIT TRANSACTION;$/);
    const my = restorePlan({ ...snap, type: 'mysql' }, c);
    assert.deepEqual([my.requests[0], my.requests[my.requests.length - 1]], ['START TRANSACTION', 'COMMIT']);
    assert.match(restorePlan({ ...snap, type: 'oracle' }, c).requests[0], /^BEGIN\nEXECUTE IMMEDIATE 'DELETE FROM "orders"';/);
    assert.throws(() => restorePlan({ ...snap, tables: [{ ...snap.tables[0], truncated: true }] }, c), /holds only part of orders/);
});

/** PostgreSQL of the lab (a schema of its own), as the Studio's port: ? parameters, cells. */
async function labDb(t: { skip(m: string): void }): Promise<{ db: DbPort; schema: string; end: () => Promise<void> } | null> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let pg: any;
    try { pg = require('pg'); } catch { t.skip('the pg driver is not installed'); return null; }
    const client = new pg.Client({ host: process.env.CS_TEST_PG_HOST ?? '127.0.0.1', port: 5432, user: process.env.CS_TEST_PG_USER ?? 'shop_reader', password: process.env.CS_TEST_PG_PASSWORD ?? 'lab-only-pass', database: process.env.CS_TEST_PG_DB ?? 'shoplab', connectionTimeoutMillis: 3000 });
    try { await client.connect(); } catch { t.skip('no PostgreSQL for the test (CS_TEST_PG_*)'); return null; }
    const schema = `td_${Date.now().toString(36)}`;
    await client.query(`CREATE SCHEMA ${schema};
CREATE TABLE ${schema}.customers (id serial PRIMARY KEY, email varchar(200) NOT NULL UNIQUE, full_name varchar(120) NOT NULL, phone varchar(30), date_of_birth date, created_at timestamp NOT NULL DEFAULT now());
CREATE TABLE ${schema}.orders (id serial PRIMARY KEY, customer_id int NOT NULL REFERENCES ${schema}.customers(id), status varchar(20) NOT NULL DEFAULT 'new', total numeric(10,2) NOT NULL CHECK (total >= 0), placed_at timestamp NOT NULL DEFAULT now());
INSERT INTO ${schema}.customers (email, full_name, phone, date_of_birth) VALUES ('ana.silva@example.org', 'Ana Silva', '+44 7700 900123', '1985-03-02'), ('ben.okafor@example.org', 'Ben Okafor', '+44 7700 900456', '1990-11-20');
INSERT INTO ${schema}.orders (customer_id, status, total) VALUES (1, 'new', 10.50), (1, 'paid', 99.99), (2, 'shipped', 5.00);`);
    const db: DbPort = {
        type: 'postgresql',
        query: async (sql, params = [], o = {}) => {
            let i = 0;
            const text = params.length ? sql.replace(/\?/g, () => `$${++i}`) : sql;
            const res = await client.query(text, params.length ? params : undefined);
            const last = Array.isArray(res) ? res[res.length - 1] : res;
            const rows = (last.rows ?? []) as Array<Record<string, unknown>>;
            const columns = cellColumns({ fields: last.fields, rows });
            const max = o.maxRows ?? 500;
            return { columns, rows: rows.slice(0, max).map((r) => columns.map((c) => toCell(r[c.name]))), total: rows.length, truncated: rows.length > max };
        },
    };
    return { db, schema, end: async () => { await client.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined); await client.end(); } };
}

test('on PostgreSQL: generate (preview and write, children point to the new parents), masked copy, snapshot, what changed, restore', { timeout: 60_000 }, async (t) => {
    const lab = await labDb(t);
    if (!lab) return;
    const { db, schema } = lab;
    try {
        // Preview: nothing written.
        const pre = await generate(db, schema, [{ table: 'orders', rows: 5 }, { table: 'customers', rows: 3 }], { seed: 7, now: NOW });
        assert.deepEqual(pre.order, ['customers', 'orders']);
        const cust = pre.tables[0].result;
        assert.deepEqual(cust.skipped.map((s) => s.column).sort(), ['created_at', 'id']);
        assert.ok(cust.rows.every((r) => /@/.test(String(r[cust.columns.indexOf('email')]))));
        const ord = pre.tables[1].result;
        assert.ok(ord.rows.every((r) => ['new', 'paid', 'shipped'].includes(String(r[ord.columns.indexOf('status')]))), 'the table\'s own statuses');
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM ${schema}.customers`)).rows[0][0], 2);

        // A snapshot before writing.
        const { snapshot } = await takeSnapshot(db, { name: 'before', project: 'shop', env: 'qa', alias: 'SHOP', createdAt: NOW.toISOString(), by: 'me' }, schema, ['customers', 'orders']);
        assert.deepEqual(snapshot.tables.map((x) => [x.name, x.rows.length, x.keys.join()]), [['customers', 2, 'id'], ['orders', 3, 'id']]);
        assert.deepEqual(snapshot.tables[0].serial, ['id']);

        // Write: customers first; orders point to the customers there now, the new ones included.
        const w = await generate(db, schema, [{ table: 'customers', rows: 4 }, { table: 'orders', rows: 20 }], { seed: 8, write: true, now: NOW });
        assert.deepEqual(w.inserted, { customers: 4, orders: 20 });
        const ids = (await db.query(`SELECT DISTINCT customer_id FROM ${schema}.orders WHERE id > 3`, [], { maxRows: 100 })).rows.map((r) => Number(r[0]));
        assert.ok(ids.some((x) => x > 2), `some new orders belong to new customers (${ids})`);

        // What changed since the snapshot.
        const ch = await snapshotChanges(db, snapshot);
        assert.deepEqual(ch.map((x) => [x.table, x.added, x.removed, x.changed]), [['customers', 4, 0, 0], ['orders', 20, 0, 0]]);
        await db.query(`UPDATE ${schema}.orders SET status = 'cancelled' WHERE id = 2`, [], { mode: 'change' });
        assert.equal((await snapshotChanges(db, snapshot))[1].changed, 1);

        // Personal data in customers, masked.
        const s = await sampleRows(db, schema, 'customers', 10);
        const pii = findPii(s.columns, s.rows);
        assert.deepEqual(pii.map((p) => p.column).sort(), ['date_of_birth', 'email', 'full_name', 'phone']);
        const masked = await maskedCopy(db, schema, 'customers', pii.map((p) => ({ column: p.column, strategy: p.strategy, kind: p.kind })), new Masker('team-key-0123456789abcdef'), { rows: 100 });
        assert.equal(masked.total, 6);
        assert.ok(masked.rows.every((r) => !String(r.email).endsWith('@example.org') || !/ana\.silva|ben\.okafor/.test(String(r.email))));
        // Written into another table (another environment's copy).
        await db.query(`CREATE TABLE ${schema}.customers_copy (LIKE ${schema}.customers)`, [], { mode: 'change' });
        await writeRows(db, schema, 'customers_copy', masked.columns, masked.rows, { replace: true });
        const copy = (await db.query(`SELECT full_name FROM ${schema}.customers_copy ORDER BY id`, [], { maxRows: 10 })).rows.map((r) => r[0]);
        assert.equal(copy.length, 6);
        assert.ok(!copy.includes('Ana Silva'));

        // Restore: back to the two customers and three orders, sequences after the keys.
        const r = await restoreSnapshot(db, snapshot);
        assert.equal(r.rows, 5);
        assert.ok((await snapshotChanges(db, snapshot)).every((x) => x.same));
        await db.query(`INSERT INTO ${schema}.customers (email, full_name) VALUES ('new@example.com', 'New One')`, [], { mode: 'change' });
        assert.equal((await db.query(`SELECT max(id) FROM ${schema}.customers`)).rows[0][0], 3, 'the sequence continues after the restored keys');
        // A failing restore changes nothing (one transaction).
        const bad = { ...snapshot, tables: snapshot.tables.map((x) => (x.name === 'orders' ? { ...x, rows: [...x.rows, [99, 999, 'new', '1.00', { $t: 'date' as const, v: NOW.toISOString() }]] } : x)) };
        await assert.rejects(restoreSnapshot(db, bad), /foreign key/i);
        assert.equal((await db.query(`SELECT count(*)::int FROM ${schema}.customers`)).rows[0][0], 3, 'nothing changed by the failed restore');
    } finally { await lab.end(); }
});
