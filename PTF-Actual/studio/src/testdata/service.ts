/**
 * Test data on a database connection: rows generated from the schema, masked copies of real-like rows, and
 * snapshots of a data state (save, restore, what changed). Everything goes through one small port (a query with
 * read or change mode), so it runs on the Database screen's connections (the framework's drivers) and on a plain
 * driver in tests.
 */
import type { DbType } from '../db/connections';
import type { Cell, Column } from '../db/cellTypes';
import { columnsSql, DbColumnInfo, toColumns } from '../db/schema';
import { quoteName } from '../db/ddl';
import { insertScript } from '../db/inserts';
import { constraintsSql, dependents, parentsFirst, TableConstraints, toConstraints } from './constraints';
import { databaseFills, generateRows, GenOptions, GenResult, GenValue, wantsChoices } from './generate';
import { Masker, MaskRule } from './mask';
import { changesSince, DataSnapshot, restorePlan, SNAPSHOT_MAX_ROWS, SnapshotTable, tableName } from './snapshot';

export interface QueryResult { columns: Column[]; rows: Cell[][]; total: number; truncated: boolean }
export interface DbPort {
    type: DbType | string;
    query(sql: string, params?: unknown[], o?: { mode?: 'read' | 'change'; maxRows?: number }): Promise<QueryResult>;
}

/** A cell as a plain value (dates as their ISO text, big numbers as text). */
export const plain = (c: Cell): string | number | boolean | null => (c === null || typeof c !== 'object' ? c : c.v);
const objects = (r: QueryResult) => r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c.name, plain(row[i])])));

export async function columnsOf(db: DbPort, schema: string, table: string): Promise<DbColumnInfo[]> {
    const q = columnsSql(db.type, schema, table);
    if (!q) throw new Error(`Test data is for SQL databases (not ${db.type}).`);
    const r = await db.query(q[0], q[1], { maxRows: 5000 });
    const cols = toColumns(objects(r));
    if (!cols.length) throw new Error(`No table ${schema ? `${schema}.` : ''}${table} (or no columns visible to this login).`);
    return cols;
}

export async function constraintsOf(db: DbPort, schema: string): Promise<Record<string, TableConstraints>> {
    const q = constraintsSql(db.type, schema);
    if (!q) return {};
    return toConstraints(objects(await db.query(q[0], q[1], { maxRows: 100_000 })));
}

const tn = (db: DbPort, schema: string, t: string) => tableName(db.type, schema, t);
const limitSql = (db: DbPort, sql: string, n: number) => (db.type === 'sqlserver' ? sql.replace(/^SELECT( DISTINCT)?/i, (m) => `${m} TOP ${n}`) : db.type === 'oracle' ? `${sql} FETCH FIRST ${n} ROWS ONLY` : `${sql} LIMIT ${n}`);

export interface GeneratePlan { table: string; rows: number; result: GenResult; insertedKeys?: boolean }

/**
 * Rows for each table (parents first). With write, each table's rows are inserted before the next table is
 * generated, so children point to the parents just made (keys the database gives included).
 */
export async function generate(db: DbPort, schema: string, ask: Array<{ table: string; rows: number; fixed?: GenOptions['fixed']; skip?: string[] }>, o: { seed?: number; nullRate?: number; write?: boolean; now?: Date } = {}): Promise<{ tables: GeneratePlan[]; order: string[]; notes: string[]; inserted: Record<string, number> }> {
    if (!ask.length) throw new Error('Choose a table.');
    const cons = await constraintsOf(db, schema);
    const { order, cycles } = parentsFirst(ask.map((a) => a.table), cons);
    const notes: string[] = cycles.length ? [`Tables point at each other (${cycles.join('; ')}): a key may be left empty or fail.`] : [];
    const out: GeneratePlan[] = [];
    const inserted: Record<string, number> = {};
    // Keys of the parents generated in this batch (preview: shown as if they were inserted).
    const madeKeys = new Map<string, Array<Record<string, GenValue>>>();
    let seed = o.seed ?? Date.now() % 100000;
    for (const table of order) {
        const a = ask.find((x) => x.table === table)!;
        const n = Math.max(1, Math.min(10_000, Math.floor(a.rows) || 10));
        const columns = await columnsOf(db, schema, table);
        const tc = cons[table] ?? { foreignKeys: [], unique: [] };
        // Few-valued text columns: the table's own values.
        for (const c of columns.filter(wantsChoices)) {
            const r = await db.query(limitSql(db, `SELECT DISTINCT ${quoteName(db.type, c.name)} AS v FROM ${tn(db, schema, table)} WHERE ${quoteName(db.type, c.name)} IS NOT NULL`, 31), [], { maxRows: 31 });
            if (r.rows.length && r.rows.length <= 30) (c as DbColumnInfo & { choices?: GenValue[] }).choices = r.rows.map((x) => plain(x[0]) as GenValue);
        }
        // Values already in the key and unique columns.
        const keyCols = [...new Set([...columns.filter((c) => c.key).map((c) => c.name), ...tc.unique.filter((u) => u.length === 1).map((u) => u[0])])];
        const taken: Record<string, Array<string | number>> = {}, maxOf: Record<string, number> = {};
        for (const k of keyCols) {
            const r = await db.query(`SELECT ${quoteName(db.type, k)} AS v FROM ${tn(db, schema, table)}`, [], { maxRows: 200_000 });
            taken[k] = r.rows.map((x) => plain(x[0]) as string | number).filter((v) => v !== null);
            const nums = taken[k].map(Number).filter(Number.isFinite);
            if (nums.length) maxOf[k] = Math.max(...nums);
        }
        // The keys a child may point to: the parent's rows now (after inserting the parents of this batch).
        const parentKeys: Record<string, Array<Array<string | number>>> = {};
        for (const fk of tc.foreignKeys) {
            const r = await db.query(limitSql(db, `SELECT ${fk.refColumns.map((c) => quoteName(db.type, c)).join(', ')} FROM ${tn(db, schema, fk.refTable)}`, 5000), [], { maxRows: 5000 });
            const keys = r.rows.map((row) => row.map((x) => plain(x) as string | number));
            if (!o.write) for (const m of madeKeys.get(fk.refTable) ?? []) if (fk.refColumns.every((c) => m[c] !== undefined && m[c] !== null)) keys.push(fk.refColumns.map((c) => m[c] as string | number));
            parentKeys[fk.name] = keys;
        }
        const result = generateRows({ table, columns, foreignKeys: tc.foreignKeys, unique: tc.unique, parentKeys, taken, maxOf }, { rows: n, seed: seed++, ...(o.nullRate ? { nullRate: o.nullRate } : {}), ...(a.fixed ? { fixed: a.fixed } : {}), ...(a.skip ? { skip: a.skip } : {}), ...(o.now ? { now: o.now } : {}) });
        madeKeys.set(table, result.rows.map((r) => Object.fromEntries(result.columns.map((c, i) => [c, r[i]]))));
        if (!o.write && tc.foreignKeys.some((fk) => order.includes(fk.refTable) && columns.some((c) => fk.refColumns.includes(c.name) && databaseFills(c)))) notes.push(`${table}: its keys to ${tc.foreignKeys.filter((fk) => order.includes(fk.refTable)).map((f) => f.refTable).join(', ')} are chosen from the rows there now; when written, from the new rows too.`);
        if (o.write) {
            const cols: Column[] = result.columns.map((c) => ({ name: c, type: columns.find((x) => x.name === c)?.type ?? '' }));
            for (let k = 0; k < result.rows.length; k += 500) {
                const ins = insertScript(db.type, cols, result.rows.slice(k, k + 500) as Cell[][], { table: tn(db, schema, table), rowsPerStatement: db.type === 'sqlserver' ? 500 : 500 });
                try { await db.query(ins.sql.trim().replace(/;\s*$/, ''), [], { mode: 'change' }); }
                catch (e) { throw new Error(`${table}: ${(e as Error).message.split('\n')[0]}${Object.keys(inserted).length ? ` (already written: ${Object.entries(inserted).map(([t, c]) => `${c} rows in ${t}`).join(', ')})` : ''}`); }
            }
            inserted[table] = result.rows.length;
        }
        out.push({ table, rows: n, result });
    }
    return { tables: out, order, notes, inserted };
}

/** A sample of a table's rows (for finding personal data, and for a masked copy). */
export async function sampleRows(db: DbPort, schema: string, table: string, n: number): Promise<{ columns: Column[]; rows: Array<Record<string, unknown>>; cells: Cell[][] }> {
    const r = await db.query(limitSql(db, `SELECT * FROM ${tn(db, schema, table)}`, n), [], { maxRows: n });
    return { columns: r.columns, rows: objects(r), cells: r.rows };
}

/** A table's rows masked: the rows, and the INSERT script for another environment's table. */
export async function maskedCopy(db: DbPort, schema: string, table: string, rules: MaskRule[], masker: Masker, o: { rows: number }): Promise<{ columns: Column[]; rows: Array<Record<string, unknown>>; total: number }> {
    const s = await sampleRows(db, schema, table, Math.max(1, Math.min(100_000, o.rows)));
    return { columns: s.columns, rows: masker.rows(s.rows, rules), total: s.rows.length };
}

/** Write rows into a table (another environment's): optionally emptying it first, in one transaction where possible. */
export async function writeRows(db: DbPort, schema: string, table: string, columns: Column[], rows: Array<Record<string, unknown>>, o: { replace?: boolean } = {}): Promise<{ written: number }> {
    const target = tn(db, schema, table);
    const cells = rows.map((r) => columns.map((c) => { const v = r[c.name]; return (v instanceof Date ? { $t: 'date', v: v.toISOString() } : v ?? null) as Cell; }));
    const parts: string[] = [];
    if (o.replace) parts.push(`DELETE FROM ${target}`);
    for (let k = 0; k < cells.length; k += 500) parts.push(insertScript(db.type, columns, cells.slice(k, k + 500), { table: target, rowsPerStatement: 500 }).sql.trim().replace(/;\s*$/, ''));
    if (db.type === 'postgresql') await db.query(parts.join(';\n') + ';', [], { mode: 'change' });
    else if (db.type === 'sqlserver') await db.query(`SET XACT_ABORT ON;\nBEGIN TRANSACTION;\n${parts.join(';\n')};\nCOMMIT TRANSACTION;`, [], { mode: 'change' });
    else for (const p of parts) await db.query(p, [], { mode: 'change' });
    return { written: rows.length };
}

export async function takeSnapshot(db: DbPort, head: Omit<DataSnapshot, 'tables' | 'type'>, schema: string, tables: string[]): Promise<{ snapshot: DataSnapshot; notes: string[] }> {
    if (!tables.length) throw new Error('Choose the tables to keep.');
    const cons = await constraintsOf(db, schema);
    const deps = dependents(tables, cons);
    const notes = deps.length ? [`Rows in ${deps.join(', ')} point to these tables: restoring removes rows they may need. Add them to the snapshot to restore them together.`] : [];
    const out: SnapshotTable[] = [];
    for (const t of tables) {
        const columns = await columnsOf(db, schema, t);
        const r = await db.query(`SELECT * FROM ${tn(db, schema, t)}`, [], { maxRows: SNAPSHOT_MAX_ROWS });
        out.push({ schema, name: t, columns: r.columns.length ? r.columns : columns.map((c) => ({ name: c.name, type: c.type })), keys: columns.filter((c) => c.key).map((c) => c.name), rows: r.rows, truncated: r.truncated || r.total > SNAPSHOT_MAX_ROWS, serial: columns.filter((c) => /nextval\(|identity/i.test(c.default ?? '')).map((c) => c.name) });
        if (out[out.length - 1].truncated) notes.push(`${t} has more than ${SNAPSHOT_MAX_ROWS} rows: the snapshot keeps only part of it and cannot restore it.`);
    }
    return { snapshot: { ...head, type: db.type, tables: out }, notes };
}

export async function restoreSnapshot(db: DbPort, s: DataSnapshot): Promise<{ statements: number; order: string[]; notes: string[]; rows: number }> {
    if (s.type !== db.type) throw new Error(`The snapshot is of a ${s.type} database; this connection is ${db.type}.`);
    const cons = await constraintsOf(db, s.tables[0]?.schema ?? '');
    const plan = restorePlan(s, cons);
    if (db.type === 'mysql') {
        try { for (const r of plan.requests) await db.query(r, [], { mode: 'change' }); }
        catch (e) { await db.query('ROLLBACK', [], { mode: 'change' }).catch(() => undefined); throw e; }
    } else for (const r of plan.requests) await db.query(r, [], { mode: 'change' });
    return { statements: plan.statements, order: plan.order, notes: plan.notes, rows: s.tables.reduce((a, t) => a + t.rows.length, 0) };
}

export async function snapshotChanges(db: DbPort, s: DataSnapshot) {
    const now: Record<string, { columns: Column[]; rows: Cell[][] }> = {};
    for (const t of s.tables) { const r = await db.query(`SELECT * FROM ${tn(db, t.schema, t.name)}`, [], { maxRows: SNAPSHOT_MAX_ROWS }); now[t.name] = { columns: r.columns, rows: r.rows }; }
    return changesSince(s, now).map(({ result, ...x }) => ({ ...x, examples: { added: result.extraInTarget.slice(0, 10), removed: result.missingInTarget.slice(0, 10), changed: result.differences.slice(0, 20) } }));
}
