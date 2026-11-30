/**
 * Any data → ExpectedData. These converters have no framework dependencies; the BDD steps feed them from files,
 * databases, API responses, the UI and saved scenario values.
 *
 *   object      { "Invoice No": "INV-1", "Total": 1250, "Lines": [ {..}, {..} ] }
 *                 scalar → field (label = key), array of objects → table (name = key), array of scalars → text
 *                 reserved: _contains / _presence (text that must appear), _notContains, _tables { name: rows[] },
 *                 _options (CompareOptions), { "expected": .., "readFrom": .. } (the older test-data shape)
 *   rows        [{..}, {..}] (CSV, Excel, database, API array) → one table; two columns named
 *                 label/field/name/key + value/expected → fields instead
 *   data table  | Column A | Column B | (Gherkin) → a table; | label | value | → fields
 */
import type { CompareOptions, CompareTable, ExpectedData } from './CSCompareTypes';
import { cleanText, nameKey } from './CSValueMatcher';

const LABEL_COLS = new Set(['label', 'field', 'name', 'key', 'pdflabel', 'fieldname', 'item']);
const VALUE_COLS = new Set(['value', 'expected', 'expectedvalue', 'val']);

export function emptyExpected(source: string): ExpectedData { return { source, fields: [], tables: [], contains: [], notContains: [] }; }

export function mergeExpected(a: ExpectedData, b: ExpectedData): ExpectedData {
    return { source: [a.source, b.source].filter(Boolean).join(' + '), fields: [...a.fields, ...b.fields], tables: [...a.tables, ...b.tables], contains: [...a.contains, ...b.contains], notContains: [...(a.notContains ?? []), ...(b.notContains ?? [])] };
}

const str = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return cleanText(v);
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
};

const isRowArray = (v: unknown): v is Record<string, unknown>[] => Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === 'object' && !Array.isArray(x) && !(x instanceof Date));

/** Rows (objects) → a table, or fields when the rows are label/value pairs. */
export function expectedFromRows(rows: Record<string, unknown>[], name: string, source = name): ExpectedData {
    const e = emptyExpected(source);
    if (!rows.length) { e.tables.push({ name, columns: [], rows: [] }); return e; }
    const columns: string[] = [];
    for (const r of rows) for (const k of Object.keys(r)) if (!columns.includes(k)) columns.push(k);
    const lc = columns.find((c) => LABEL_COLS.has(nameKey(c))), vc = columns.find((c) => VALUE_COLS.has(nameKey(c)));
    if (columns.length === 2 && lc && vc) {
        for (const r of rows) if (cleanText(str(r[lc]))) e.fields.push({ label: cleanText(str(r[lc])), value: str(r[vc]) });
        return e;
    }
    e.tables.push({ name, columns, rows: rows.map((r) => columns.map((c) => str(r[c]))) });
    return e;
}

/** A Gherkin data table (first row = header). */
export function expectedFromDataTable(raw: string[][], name: string, source = 'data table'): ExpectedData {
    if (!raw.length) return emptyExpected(source);
    const [head, ...body] = raw;
    const objects = body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
    return expectedFromRows(objects, name, source);
}

/** A JSON/YAML object (or array) → fields, tables and text. Returns the _options block too. */
export function expectedFromObject(data: unknown, source: string, name = source): { expected: ExpectedData; options: CompareOptions } {
    const e = emptyExpected(source);
    let options: CompareOptions = {};
    if (isRowArray(data)) return { expected: expectedFromRows(data, name, source), options };
    if (Array.isArray(data)) { e.contains.push(...data.map(str).filter((s) => cleanText(s))); return { expected: e, options }; }
    if (!data || typeof data !== 'object') throw new Error(`${source}: expected an object or an array, got ${typeof data}`);
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
        if (k === '_contains' || k === '_presence') { e.contains.push(...(Array.isArray(v) ? v : [v]).map(str)); continue; }
        if (k === '_notContains' || k === '_absent') { e.notContains!.push(...(Array.isArray(v) ? v : [v]).map(str)); continue; }
        if (k === '_options') { options = (v ?? {}) as CompareOptions; continue; }
        if (k === '_tables' && v && typeof v === 'object') {
            for (const [tn, rows] of Object.entries(v as Record<string, unknown>)) if (Array.isArray(rows)) e.tables.push(...expectedFromRows(rows as Record<string, unknown>[], tn, source).tables);
            continue;
        }
        if (k.startsWith('_')) continue;
        if (isRowArray(v)) { e.tables.push(...expectedFromRows(v, k, source).tables); continue; }
        if (Array.isArray(v)) { e.contains.push(...v.map(str).filter((s) => cleanText(s))); continue; }
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            const o = v as Record<string, unknown>;
            if ('expected' in o) { e.fields.push({ label: k, value: str(o['expected']) }); continue; }
            // A nested group ("Customer": { "Name": .., "City": .. }): its keys are labels too.
            for (const [k2, v2] of Object.entries(o)) if (v2 === null || typeof v2 !== 'object' || v2 instanceof Date) e.fields.push({ label: k2, value: str(v2) });
            continue;
        }
        e.fields.push({ label: k, value: str(v) });
    }
    return { expected: e, options };
}

/** Pick a value inside an object by a simple path: "data.items", "$.invoice.lines[0]", "items[*]". */
export function atPath(data: unknown, p?: string): unknown {
    if (!p || p === '$' || p === '.') return data;
    const parts = p.replace(/^\$\.?/, '').split(/\.|\[(\d+|\*)\]/).filter((x) => x !== undefined && x !== '');
    let cur: unknown = data;
    for (const part of parts) {
        if (cur === null || cur === undefined) return undefined;
        if (part === '*') continue;
        cur = /^\d+$/.test(part) && Array.isArray(cur) ? cur[Number(part)] : (cur as Record<string, unknown>)[part];
    }
    return cur;
}

/** Make sure the table name is something a reader recognises in the report. */
export function renameTables(e: ExpectedData, name: string): ExpectedData {
    return { ...e, tables: e.tables.map((t: CompareTable, i) => ({ ...t, name: e.tables.length > 1 ? `${name} (${t.name || i + 1})` : name })) };
}
