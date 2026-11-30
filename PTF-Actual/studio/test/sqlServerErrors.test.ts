import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

/** The framework's SQL Server adapter, from the built framework the Studio uses (skipped without one). */
function adapter(): any {
    const dir = process.env.CS_STUDIO_FRAMEWORK_DIR;
    const file = dir ? path.join(dir, 'dist', 'database', 'adapters', 'SQLServerAdapter.js') : '';
    if (!file || !fs.existsSync(file)) return null;
    return new (require(file).CSSQLServerAdapter)();
}

/** A Windows-authentication (msnodesqlv8) connection that calls back as the driver does: once per result and per error, `more` until the last. */
const direct = (calls: Array<[unknown, unknown[] | null, boolean]>) => ({
    _isDirect: true,
    instance: { query: (_sql: string, cb: (e: unknown, r: unknown[] | null, more: boolean) => void) => { for (const c of calls) setImmediate(() => cb(...c)); } },
});
const odbc = (number: number, text: string, sqlstate: string) => ({ message: `[Microsoft][ODBC Driver 17 for SQL Server][SQL Server]${text}`, code: number, sqlstate });

test('a missing table on Windows authentication: the database reason, not the follow-on message', async (t) => {
    const a = adapter();
    if (!a) { t.skip('set CS_STUDIO_FRAMEWORK_DIR to a built framework'); return; }
    const missing = odbc(208, "Invalid object name 'dbo.no_such_table'.", '42S02');
    const prepared = odbc(8180, 'Statement(s) could not be prepared.', '42000');
    for (const order of [[missing, prepared], [prepared, missing]]) {
        const e = await a.query(direct([[order[0], null, true], [order[1], null, false]]), 'SELECT * FROM dbo.no_such_table').then(() => null, (x: Error) => x);
        assert.ok(e, 'the query failed');
        assert.match(e.message, /^SQL Server Error: \[Microsoft\]\[ODBC Driver 17 for SQL Server\]\[SQL Server\]Invalid object name 'dbo\.no_such_table'\.\n.*could not be prepared\.\nSQL: SELECT \* FROM dbo\.no_such_table$/);
        assert.equal(e.number, 208);
    }
    // Read only: the batch's first results are the SET / BEGIN TRANSACTION statements; the error comes after them.
    const late = await a.query(direct([[null, [], true], [null, [], true], [missing, null, false]]), 'SET XACT_ABORT ON; BEGIN TRANSACTION; SELECT * FROM dbo.no_such_table').then(() => null, (x: Error) => x);
    assert.match(late?.message ?? 'no error', /Invalid object name/);
    // Rows: the result that has them, not the empty one before it.
    const ok = await a.query(direct([[null, [], true], [null, [{ id: 1, name: 'Ana' }], true], [null, [], false]]), 'SET NOCOUNT ON; SELECT id, name FROM customers');
    assert.deepEqual([ok.rows, ok.fields.map((f: { name: string }) => f.name)], [[{ id: 1, name: 'Ana' }], ['id', 'name']]);
});

test('the mssql driver throws the last error: the earlier ones (the reason) come first', (t) => {
    const a = adapter();
    if (!a) { t.skip('set CS_STUDIO_FRAMEWORK_DIR to a built framework'); return; }
    const e = a.parseQueryError({ message: 'The statement has been terminated.', number: 3621, precedingErrors: [{ message: "Invalid object name 'orders_old'.", number: 208 }] }, 'INSERT INTO orders_old SELECT 1');
    assert.equal(e.message, "SQL Server Error: Invalid object name 'orders_old'.\nThe statement has been terminated.\nSQL: INSERT INTO orders_old SELECT 1");
    assert.equal(e.number, 208);
    assert.equal(a.parseQueryError({ message: "Incorrect syntax near 'FORM'.", number: 102 }, 'SELECT * FORM t').message, "SQL Server Error: Incorrect syntax near 'FORM'.\nSQL: SELECT * FORM t");
});
