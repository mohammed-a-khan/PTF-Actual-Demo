/**
 * Examples rows as the framework reads them (CSDataProvider): the JSON Examples line, its JSON path,
 * its filter (AND / OR, =, !=, <>, >, <, >=, <=, ~ contains, : in-list; columns case-insensitive;
 * numbers compared as numbers), and classic | a | b | tables. Pure apart from reading the data file.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface ExamplesSpec { type?: string; source: string; path?: string; filter?: string; sheet?: string }
export type Row = Record<string, string>;

/** The JSON on an "Examples: {...}" line (undefined when the line holds none). */
export function parseExamplesLine(rest: string): ExamplesSpec | undefined {
    const t = rest.trim();
    if (!t.startsWith('{')) return undefined;
    try {
        const j = JSON.parse(t) as Record<string, unknown>;
        if (typeof j.source !== 'string') return undefined;
        const s = (k: string) => (typeof j[k] === 'string' ? (j[k] as string) : undefined);
        return { source: j.source, ...(s('type') ? { type: s('type') } : {}), ...(s('path') ? { path: s('path') } : {}), ...(s('filter') ? { filter: s('filter') } : {}), ...(s('sheet') ? { sheet: s('sheet') } : {}) };
    } catch {
        // Older single-line forms that are not strict JSON: pick the keys out.
        const pick = (k: string) => new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`).exec(t)?.[1];
        const source = pick('source');
        if (!source) return undefined;
        return { source, ...(pick('type') ? { type: pick('type') } : {}), ...(pick('path') ? { path: pick('path') } : {}), ...(pick('filter') ? { filter: pick('filter') } : {}) };
    }
}

/** The framework's filter: OR (| or " OR ") of conditions, else AND (&, ; or " AND "). */
export function applyRowFilter(rows: Row[], filter: string | undefined): Row[] {
    const f = (filter ?? '').trim();
    if (!f) return rows;
    if (f.includes('|') || /\s+OR\s+/i.test(f)) {
        const any = f.split(/\||\s+OR\s+/i).map((x) => x.trim()).filter(Boolean);
        return rows.filter((r) => any.some((e) => matches(r, e)));
    }
    const all = f.split(/[&;]|\s+AND\s+/i).map((x) => x.trim()).filter(Boolean);
    return all.length ? rows.filter((r) => all.every((e) => matches(r, e))) : rows;
}

function matches(row: Row, expr: string): boolean {
    const ops: Array<[RegExp, string]> = [[/>=/, '>='], [/<=/, '<='], [/!=|<>/, '!='], [/=/, '='], [/>/, '>'], [/</, '<'], [/~/, '~'], [/:/, ':']];
    let col = '', op = '', want = '';
    for (const [re, name] of ops) {
        const m = re.exec(expr);
        if (!m) continue;
        col = expr.slice(0, m.index).trim(); op = name; want = expr.slice(m.index + m[0].length).trim();
        break;
    }
    if (!op) return true; // not a condition: the framework skips it
    const key = Object.keys(row).find((k) => k.toLowerCase() === col.toLowerCase());
    if (key === undefined) return false;
    const have = String(row[key] ?? '');
    const a = Number(have), b = Number(want);
    const num = have.trim() !== '' && want !== '' && !isNaN(a) && !isNaN(b);
    switch (op) {
        case '=': return num ? a === b : have.toLowerCase() === want.toLowerCase();
        case '!=': return num ? a !== b : have.toLowerCase() !== want.toLowerCase();
        case '>': return num ? a > b : have > want;
        case '<': return num ? a < b : have < want;
        case '>=': return num ? a >= b : have >= want;
        case '<=': return num ? a <= b : have <= want;
        case '~': return have.toLowerCase().includes(want.toLowerCase());
        case ':': return want.split(',').map((v) => v.trim().toLowerCase()).includes(have.toLowerCase());
        default: return true;
    }
}

/** A JSON path as the framework uses it: $, $.a.b, $.a[*], $[*] (anything else: the whole value). */
export function selectPath(json: unknown, p: string | undefined): unknown {
    if (!p || p === '$') return json;
    let cur: unknown = json;
    for (const part of p.replace(/^\$\.?/, '').split('.').filter(Boolean)) {
        const m = /^([^[\]]*)(\[\*\]|\[(\d+)\])?$/.exec(part);
        if (!m) return json;
        if (m[1]) cur = (cur as Record<string, unknown> | undefined)?.[m[1]];
        if (m[3] !== undefined) cur = Array.isArray(cur) ? cur[Number(m[3])] : undefined;
    }
    return cur;
}

const asRows = (v: unknown): Row[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : [])
    .filter((r) => r && typeof r === 'object' && !Array.isArray(r))
    .map((r) => Object.fromEntries(Object.entries(r as Record<string, unknown>).map(([k, x]) => [k, x === null || x === undefined ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x)])));

/** CSV with a header line (quoted fields, "" inside quotes). */
export function csvRows(text: string): Row[] {
    const out: string[][] = [];
    let row: string[] = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; continue; }
        if (c === '"') q = true;
        else if (c === ',') { row.push(cell); cell = ''; }
        else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x !== '')) out.push(row); row = []; }
        else cell += c;
    }
    row.push(cell); if (row.some((x) => x !== '')) out.push(row);
    const [head, ...rest] = out;
    return head ? rest.map((r) => Object.fromEntries(head.map((h, k) => [h.trim(), (r[k] ?? '').trim()]))) : [];
}

/** Every row of a data-driven scenario's Examples (JSON or CSV file), filtered as the framework filters them. */
export function loadExampleRows(workspaceRoot: string, spec: ExamplesSpec | undefined): { rows: Row[]; total: number; problem?: string } {
    if (!spec) return { rows: [], total: 0 };
    const abs = path.isAbsolute(spec.source) ? spec.source : path.resolve(workspaceRoot, spec.source);
    if (!fs.existsSync(abs)) return { rows: [], total: 0, problem: `Data file not found: ${spec.source}` };
    try {
        const text = fs.readFileSync(abs, 'utf-8');
        const kind = (spec.type ?? path.extname(abs).slice(1)).toLowerCase();
        let all: Row[];
        if (kind === 'csv') all = csvRows(text);
        else if (kind === 'json') all = asRows(selectPath(JSON.parse(text), spec.path));
        else return { rows: [], total: 0, problem: `${kind || 'this'} data files are not read here (JSON and CSV are)` };
        return { rows: applyRowFilter(all, spec.filter), total: all.length };
    } catch (e) {
        return { rows: [], total: 0, problem: `Could not read ${spec.source}: ${(e as Error).message}` };
    }
}

/** A classic Examples table (its lines, | a | b |): the rows by the header's names. */
export function tableRows(lines: string[]): Row[] {
    const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
    const [head, ...rest] = lines.filter((l) => l.trim().startsWith('|')).map(cells);
    return head ? rest.map((r) => Object.fromEntries(head.map((h, k) => [h, r[k] ?? '']))) : [];
}
