/**
 * The keys between tables (foreign keys) and the unique columns: what generated, masked and restored data must
 * keep. Catalogue queries of each database, run read-only through the Database screen's connection; names are
 * parameters, never pasted into SQL.
 */
import type { DbType } from '../db/connections';

export interface ForeignKey { name: string; table: string; columns: string[]; refTable: string; refColumns: string[] }
export interface TableConstraints { foreignKeys: ForeignKey[]; unique: string[][] }

/** Rows: constraint_name, kind ('F' foreign key, 'U' unique, 'P' primary key), table_name, column_name, ref_table, ref_column, position. */
export function constraintsSql(type: DbType | string, schema: string): [string, unknown[]] | null {
    switch (type) {
        case 'postgresql': return [`SELECT con.conname AS constraint_name, CASE con.contype WHEN 'f' THEN 'F' WHEN 'u' THEN 'U' ELSE 'P' END AS kind,
  cl.relname AS table_name, a.attname AS column_name, rcl.relname AS ref_table, ra.attname AS ref_column, k.n AS position
FROM pg_constraint con
JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_namespace ns ON ns.oid = cl.relnamespace
CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, n)
JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
LEFT JOIN pg_class rcl ON rcl.oid = con.confrelid
LEFT JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = con.confkey[k.n]
WHERE con.contype IN ('f', 'u', 'p') AND ns.nspname = ?
ORDER BY 1, 7`, [schema]];
        case 'mysql': return [`SELECT k.constraint_name AS constraint_name, CASE t.constraint_type WHEN 'FOREIGN KEY' THEN 'F' WHEN 'UNIQUE' THEN 'U' ELSE 'P' END AS kind,
  k.table_name AS table_name, k.column_name AS column_name, k.referenced_table_name AS ref_table, k.referenced_column_name AS ref_column, k.ordinal_position AS position
FROM information_schema.key_column_usage k
JOIN information_schema.table_constraints t ON t.constraint_schema = k.constraint_schema AND t.constraint_name = k.constraint_name AND t.table_name = k.table_name
WHERE k.table_schema = DATABASE() AND t.constraint_type IN ('FOREIGN KEY', 'UNIQUE', 'PRIMARY KEY')
ORDER BY 1, 3, 7`, []];
        case 'sqlserver': return [`SELECT fk.name AS constraint_name, 'F' AS kind, tp.name AS table_name, cp.name AS column_name, tr.name AS ref_table, cr.name AS ref_column, fkc.constraint_column_id AS position
FROM sys.foreign_keys fk
JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
JOIN sys.tables tp ON tp.object_id = fkc.parent_object_id JOIN sys.columns cp ON cp.object_id = fkc.parent_object_id AND cp.column_id = fkc.parent_column_id
JOIN sys.tables tr ON tr.object_id = fkc.referenced_object_id JOIN sys.columns cr ON cr.object_id = fkc.referenced_object_id AND cr.column_id = fkc.referenced_column_id
WHERE SCHEMA_NAME(tp.schema_id) = ?
UNION ALL
SELECT i.name, CASE WHEN i.is_primary_key = 1 THEN 'P' ELSE 'U' END, t.name, c.name, NULL, NULL, ic.key_ordinal
FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
JOIN sys.tables t ON t.object_id = i.object_id JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE (i.is_unique_constraint = 1 OR i.is_primary_key = 1 OR (i.is_unique = 1 AND i.has_filter = 0)) AND SCHEMA_NAME(t.schema_id) = ?
ORDER BY 1, 7`, [schema, schema]];
        case 'oracle': return [`SELECT c.constraint_name, CASE c.constraint_type WHEN 'R' THEN 'F' WHEN 'U' THEN 'U' ELSE 'P' END AS kind,
  cc.table_name, cc.column_name, rc.table_name AS ref_table, rcc.column_name AS ref_column, cc.position
FROM user_constraints c JOIN user_cons_columns cc ON cc.constraint_name = c.constraint_name
LEFT JOIN user_constraints rc ON rc.constraint_name = c.r_constraint_name
LEFT JOIN user_cons_columns rcc ON rcc.constraint_name = c.r_constraint_name AND rcc.position = cc.position
WHERE c.constraint_type IN ('R', 'U', 'P') ORDER BY 1, 7`, []];
        default: return null;
    }
}

const pick = (r: Record<string, unknown>, k: string) => r[k] ?? r[k.toUpperCase()] ?? r[k.toLowerCase()];

/** Catalogue rows → per table: its foreign keys and unique column sets (the primary key among them). */
export function toConstraints(rows: Array<Record<string, unknown>>): Record<string, TableConstraints> {
    const by = new Map<string, { kind: string; table: string; cols: string[]; ref: string; refCols: string[] }>();
    for (const r of rows) {
        const name = String(pick(r, 'constraint_name') ?? ''), table = String(pick(r, 'table_name') ?? '');
        const k = `${table}\u0000${name}`;
        let c = by.get(k);
        if (!c) { c = { kind: String(pick(r, 'kind') ?? ''), table, cols: [], ref: String(pick(r, 'ref_table') ?? ''), refCols: [] }; by.set(k, c); }
        c.cols.push(String(pick(r, 'column_name') ?? ''));
        const rc = pick(r, 'ref_column');
        if (rc !== null && rc !== undefined) c.refCols.push(String(rc));
    }
    const out: Record<string, TableConstraints> = {};
    const of = (t: string) => (out[t] ??= { foreignKeys: [], unique: [] });
    for (const [k, c] of by) {
        if (c.kind === 'F') of(c.table).foreignKeys.push({ name: k.split('\u0000')[1], table: c.table, columns: c.cols, refTable: c.ref, refColumns: c.refCols });
        else of(c.table).unique.push(c.cols);
    }
    return out;
}

/**
 * Tables in an order where every table comes after the tables it points to (parents first). A cycle (two
 * tables pointing at each other, or a table at itself) is broken where it is met and said.
 */
export function parentsFirst(tables: string[], c: Record<string, TableConstraints>): { order: string[]; cycles: string[] } {
    const set = new Set(tables), order: string[] = [], state = new Map<string, 'doing' | 'done'>(), cycles: string[] = [];
    const visit = (t: string, path: string[]) => {
        if (state.get(t) === 'done') return;
        if (state.get(t) === 'doing') { cycles.push([...path.slice(path.indexOf(t)), t].join(' → ')); return; }
        state.set(t, 'doing');
        for (const fk of c[t]?.foreignKeys ?? []) if (set.has(fk.refTable) && fk.refTable !== t) visit(fk.refTable, [...path, t]);
        state.set(t, 'done');
        order.push(t);
    };
    for (const t of tables) visit(t, []);
    return { order, cycles: [...new Set(cycles)] };
}

/** The tables that point to these (directly or not): what a restore or a delete must also handle. */
export function dependents(tables: string[], c: Record<string, TableConstraints>): string[] {
    const out = new Set<string>();
    const walk = (t: string) => { for (const [child, tc] of Object.entries(c)) if (!out.has(child) && !tables.includes(child) && tc.foreignKeys.some((f) => f.refTable === t && child !== t)) { out.add(child); walk(child); } };
    for (const t of tables) walk(t);
    return [...out];
}
