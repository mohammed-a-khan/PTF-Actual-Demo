/**
 * Data states of a test environment: a snapshot keeps the rows of chosen tables; restoring it puts the tables back
 * exactly (their rows deleted, children first, then the snapshot's rows inserted, parents first) in one
 * transaction where the database allows it, so a failure changes nothing. "What changed" compares the tables now
 * with the snapshot (rows added, removed and changed, by primary key): what a test run did to the data.
 * Never on a protected environment.
 */
import type { DbType } from '../db/connections';
import type { Cell, Column } from '../db/cellTypes';
import { quoteName } from '../db/ddl';
import { insertScript } from '../db/inserts';
import type { TableConstraints } from './constraints';
import { parentsFirst } from './constraints';
import { compareRows, CompareResult } from '../db/compare';

export interface SnapshotTable { schema: string; name: string; columns: Column[]; keys: string[]; rows: Cell[][]; truncated: boolean; serial?: string[] }
export interface DataSnapshot { name: string; project: string; env: string; alias: string; type: DbType | string; createdAt: string; by: string; note?: string; tables: SnapshotTable[] }

/** Rows kept per table at most (a test data state, not a backup). */
export const SNAPSHOT_MAX_ROWS = 100_000;

export const tableName = (type: DbType | string, schema: string, name: string) => (schema && type !== 'mysql' && type !== 'oracle' ? `${quoteName(type, schema)}.${quoteName(type, name)}` : quoteName(type, name));

/**
 * The requests that put the snapshot back. One request (one transaction) on PostgreSQL and SQL Server; on MySQL
 * the statements one by one inside START TRANSACTION / COMMIT (the same connection); on Oracle one PL/SQL block.
 */
export function restorePlan(s: DataSnapshot, c: Record<string, TableConstraints>): { requests: string[]; statements: number; atomic: boolean; order: string[]; notes: string[] } {
    const t = s.type;
    const byName = new Map(s.tables.map((x) => [x.name, x]));
    const { order, cycles } = parentsFirst(s.tables.map((x) => x.name), c);
    const notes: string[] = [];
    if (cycles.length) notes.push(`Tables point at each other (${cycles.join('; ')}): the order may fail on their keys.`);
    const truncated = s.tables.filter((x) => x.truncated).map((x) => x.name);
    if (truncated.length) throw new Error(`The snapshot holds only part of ${truncated.join(', ')} (more than ${SNAPSHOT_MAX_ROWS} rows): it cannot restore them.`);
    const stmts: string[] = [];
    for (const name of [...order].reverse()) { const x = byName.get(name)!; stmts.push(`DELETE FROM ${tableName(t, x.schema, x.name)}`); }
    for (const name of order) {
        const x = byName.get(name)!;
        if (!x.rows.length) continue;
        const target = tableName(t, x.schema, x.name);
        // One INSERT per chunk of rows (each built on its own: a value can never split a statement).
        const per = t === 'sqlserver' ? 1000 : 500;
        const body: string[] = [];
        const warnings = new Set<string>();
        for (let k = 0; k < x.rows.length; k += per) {
            const ins = insertScript(t, x.columns, x.rows.slice(k, k + per), { table: target, rowsPerStatement: per });
            body.push(ins.sql.trim().replace(/;\s*$/, ''));
            ins.warnings.forEach((w) => warnings.add(w));
        }
        const ins = { warnings: [...warnings] };
        if (t === 'sqlserver') {
            const obj = `${x.schema || 'dbo'}.${x.name}`.replace(/'/g, "''");
            stmts.push(`IF OBJECTPROPERTY(OBJECT_ID(N'${obj}'), 'TableHasIdentity') = 1 SET IDENTITY_INSERT ${target} ON`);
            stmts.push(...body);
            stmts.push(`IF OBJECTPROPERTY(OBJECT_ID(N'${obj}'), 'TableHasIdentity') = 1 SET IDENTITY_INSERT ${target} OFF`);
        } else stmts.push(...body);
        for (const w of ins.warnings) if (!notes.includes(w)) notes.push(w);
    }
    // PostgreSQL: the sequences of serial / identity columns continue after the restored keys.
    if (t === 'postgresql') for (const x of s.tables) for (const col of x.serial ?? []) {
        const lit = `'${tableName(t, x.schema, x.name).replace(/'/g, "''")}'`;
        stmts.push(`SELECT setval(pg_get_serial_sequence(${lit}, '${col.replace(/'/g, "''")}'), COALESCE((SELECT MAX(${quoteName(t, col)}) FROM ${tableName(t, x.schema, x.name)}), 0) + 1, false)`);
    }
    if (t === 'postgresql') return { requests: [stmts.join(';\n') + ';'], statements: stmts.length, atomic: true, order, notes };
    if (t === 'sqlserver') return { requests: [`SET XACT_ABORT ON;\nBEGIN TRANSACTION;\n${stmts.join(';\n')};\nCOMMIT TRANSACTION;`], statements: stmts.length, atomic: true, order, notes };
    if (t === 'oracle') return { requests: [`BEGIN\n${stmts.map((x) => `EXECUTE IMMEDIATE '${x.replace(/'/g, "''")}';`).join('\n')}\nEND;`], statements: stmts.length, atomic: true, order, notes };
    if (t === 'mysql') return { requests: ['START TRANSACTION', ...stmts, 'COMMIT'], statements: stmts.length, atomic: true, order, notes: [...notes, 'MySQL runs the statements one by one in one transaction (the connection must not be a pool: DB_<ALIAS>_POOL_SIZE unset or 1).'] };
    throw new Error(`Snapshots are for SQL databases (not ${t}).`);
}

const asRows = (x: { columns: Column[]; rows: Cell[][] }) => x.rows.map((r) => Object.fromEntries(x.columns.map((c, i) => [c.name, (r[i] as { v?: unknown } | null)?.v ?? r[i]])));

/** What changed in each table since the snapshot (by primary key; tables without one: rows in order). */
export function changesSince(s: DataSnapshot, now: Record<string, { columns: Column[]; rows: Cell[][] }>): Array<{ table: string; added: number; removed: number; changed: number; same: boolean; result: CompareResult }> {
    return s.tables.map((x) => {
        const cur = now[x.name] ?? { columns: x.columns, rows: [] };
        const result = compareRows(asRows(x), asRows(cur), { ...(x.keys.length ? { keys: x.keys } : {}), maxDifferences: 50 });
        return { table: x.name, added: result.extraInTarget.length, removed: result.missingInTarget.length, changed: result.rowsDiffering, same: result.passed, result };
    });
}

/** A safe file name for a snapshot. */
export const snapshotSlug = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
