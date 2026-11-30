/**
 * Realistic rows for a table, from its columns: each column's value follows its name (an e-mail, a first name, a
 * city, a price, a birth date, a status…) and its type and size (numbers with their scale, text cut at its length,
 * dates, UUIDs, booleans). Keys stay valid: a foreign key takes the parent table's existing keys, a primary or
 * unique column gets values not used yet, a column the database fills (identity, sequence, default now) is left
 * to it. Low-variety text columns (status, type, country code) take the values the table already has.
 * Seeded: the same seed gives the same rows (a test that fails can be run again on the same data).
 */
import type { DbColumnInfo } from '../db/schema';
import type { ForeignKey } from './constraints';

/** A small, fast seeded random generator (mulberry32). */
export function seeded(seed: number): () => number {
    let a = seed >>> 0;
    return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export const FIRST = ['Aisha', 'Ben', 'Carlos', 'Dana', 'Elif', 'Farid', 'Grace', 'Hiro', 'Ines', 'Jonas', 'Kavya', 'Liam', 'Maya', 'Noah', 'Olga', 'Priya', 'Quentin', 'Rosa', 'Samir', 'Tara', 'Umar', 'Vera', 'Wei', 'Ximena', 'Yusuf', 'Zoe', 'Amara', 'Bruno', 'Chloe', 'Diego', 'Emma', 'Fatima', 'Gabriel', 'Hana', 'Ivan', 'Julia', 'Kofi', 'Lena', 'Mateo', 'Nadia'];
export const LAST = ['Adams', 'Bakker', 'Chen', 'Diaz', 'Eriksen', 'Fischer', 'Garcia', 'Haddad', 'Ito', 'Jensen', 'Kim', 'Lopez', 'Moreau', 'Nowak', 'Okafor', 'Patel', 'Quinn', 'Rossi', 'Silva', 'Tanaka', 'Usman', 'Varga', 'Weber', 'Xu', 'Yilmaz', 'Zhang', 'Andersen', 'Brown', 'Costa', 'Dubois', 'Evans', 'Fernandes', 'Gupta', 'Hughes', 'Ivanova', 'Johnson', 'Khan', 'Larsen', 'Martin', 'Nguyen'];
export const CITIES = ['Springfield', 'Riverton', 'Lakeside', 'Hillview', 'Maple Grove', 'Fairhaven', 'Brookfield', 'Oakdale', 'Westport', 'Clearwater', 'Ashford', 'Greenville', 'Northbridge', 'Kingsbury', 'Elmwood', 'Stonebridge', 'Redcliff', 'Bayside', 'Pinecrest', 'Millbrook'];
export const STREETS = ['High Street', 'Station Road', 'Church Lane', 'Park Avenue', 'Mill Road', 'Victoria Street', 'Green Lane', 'Main Street', 'Kings Road', 'Queens Way', 'Bridge Street', 'Oak Avenue', 'Elm Close', 'Market Place', 'School Lane'];
const COUNTRIES = ['United Kingdom', 'Germany', 'France', 'Spain', 'Italy', 'Netherlands', 'Sweden', 'Canada', 'Australia', 'India', 'Japan', 'Brazil', 'Mexico', 'United States', 'Ireland'];
const COUNTRY_CODES = ['GB', 'DE', 'FR', 'ES', 'IT', 'NL', 'SE', 'CA', 'AU', 'IN', 'JP', 'BR', 'MX', 'US', 'IE'];
const COMPANIES = ['Northwind', 'Bluebird', 'Summit', 'Evergreen', 'Lighthouse', 'Silverline', 'Brightpath', 'Ironwood', 'Clearview', 'Redwood', 'Harbor', 'Keystone'];
const SUFFIX = ['Ltd', 'Group', 'Trading', 'Systems', 'Partners', 'Labs', 'Supplies', 'Services'];
const WORDS = ['notebook', 'lamp', 'chair', 'kettle', 'backpack', 'monitor', 'blanket', 'bottle', 'headphones', 'mug', 'desk', 'charger', 'umbrella', 'jacket', 'speaker', 'camera', 'wallet', 'pen', 'clock', 'plant'];
const ADJ = ['classic', 'compact', 'deluxe', 'eco', 'smart', 'travel', 'premium', 'mini', 'ergonomic', 'vintage', 'wireless', 'foldable'];
const LOREM = 'the quick review of each order shows that delivery was on time and the customer asked for a gift wrap with a short note for the next visit'.split(' ');
const DOMAINS = ['example.com', 'example.org', 'example.net', 'test.example'];

export interface GenColumn extends DbColumnInfo { /** Values to choose from (the table's own, for low-variety columns). */ choices?: Array<string | number | boolean | null> }
export interface GenTable {
    table: string;
    columns: GenColumn[];
    foreignKeys?: ForeignKey[];
    unique?: string[][];
    /** Existing keys of the parent tables, per foreign key name: the values a child may point to. */
    parentKeys?: Record<string, Array<Array<string | number>>>;
    /** Values already in the unique / key columns (to avoid). */
    taken?: Record<string, Array<string | number>>;
    /** The largest number in each numeric key column (new keys start after it). */
    maxOf?: Record<string, number>;
}
export interface GenOptions {
    rows: number;
    seed?: number;
    /** Share of NULLs in columns that allow them (0 to 1, default 0). */
    nullRate?: number;
    /** Values fixed by the person for some columns (each row), e.g. { status: 'NEW' }. */
    fixed?: Record<string, string | number | boolean | null>;
    /** Columns to leave to the database (and leave out of the rows). */
    skip?: string[];
    /** Today, for dates relative to it (tests: a fixed day). */
    now?: Date;
}
export type GenValue = string | number | boolean | null;
export interface GenResult {
    columns: string[];
    rows: GenValue[][];
    /** How each column is filled (shown before writing). */
    how: Record<string, string>;
    /** Left to the database (identity, sequence, defaults). */
    skipped: Array<{ column: string; why: string }>;
    warnings: string[];
}

const low = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
const typeOf = (t: string) => t.toLowerCase();
/** The size a text column allows (varchar(40) → 40), or Infinity. */
export function maxLen(type: string): number { const m = /\((\d+)\)/.exec(type); return m && /char|text|string|varchar|nvarchar/i.test(type) ? Number(m[1]) : Infinity; }
function scaleOf(type: string): { p: number; s: number } | null { const m = /(?:numeric|decimal|number)\s*\((\d+)\s*,\s*(\d+)\)/i.exec(type); return m ? { p: Number(m[1]), s: Number(m[2]) } : null; }
const isInt = (t: string) => /\b(tinyint|smallint|mediumint|int|integer|bigint|serial|bigserial|int2|int4|int8)\b/i.test(t) || /^number$/i.test(t.trim()) || /number\(\d+(,\s*0)?\)/i.test(t);
const isNum = (t: string) => isInt(t) || /numeric|decimal|money|float|double|real|number/i.test(t);
const isBool = (t: string) => /^(bool|boolean|bit)$/i.test(t.trim()) || /^bit\(1\)|tinyint\(1\)/i.test(t);
const isDate = (t: string) => /date|time/i.test(t) && !/update|zone_name/i.test(t);
const isUuid = (t: string) => /uuid|uniqueidentifier/i.test(t);
const isJson = (t: string) => /json/i.test(t);
const isBinary = (t: string) => /bytea|binary|blob|image|raw/i.test(t) && !/varchar/i.test(t);

/** Does the database fill this column itself (identity, sequence, generated)? */
export function databaseFills(c: DbColumnInfo): string | null {
    const d = (c.default ?? '').toLowerCase();
    if (/nextval\(|identity|auto_increment|generated|newid\(|newsequentialid\(|gen_random_uuid\(|uuid_generate/.test(d)) return 'filled by the database';
    if (/^(serial|bigserial|smallserial)/i.test(c.type)) return 'filled by the database';
    return null;
}

/** How a column is filled, from its name, then its type. */
export function kindOf(name: string, type: string): string {
    const n = low(name), t = typeOf(type);
    if (isBool(t)) return 'boolean';
    if (isUuid(t)) return 'uuid';
    if (isJson(t)) return 'json';
    if (isBinary(t)) return 'binary';
    if (isDate(t) && !/^(varchar|char|text|nvarchar)/.test(t)) {
        if (/birth|dob|born/.test(n)) return 'birth date';
        if (/expir|due|valid_to|end|until|deadline|renew/.test(n)) return 'future date';
        return 'past date';
    }
    if (/e_?mail/.test(n)) return 'email';
    if (/(^|_)(first|given|fore)_?name/.test(n)) return 'first name';
    if (/(^|_)(last|sur|family)_?name/.test(n)) return 'last name';
    if (/(^|_)(full_?name|customer_?name|contact_?name|person|owner|author|employee_?name)($|_)/.test(n) || n === 'name' && !isNum(t)) return 'full name';
    if (/user_?name|login|handle|nick/.test(n)) return 'username';
    if (/phone|mobile|tel|fax/.test(n)) return 'phone';
    if (/(^|_)(zip|post_?code|postal)/.test(n)) return 'postcode';
    if (/country_?code|iso2|country_iso/.test(n)) return 'country code';
    if (/country/.test(n)) return 'country';
    if (/city|town/.test(n)) return 'city';
    if (/state|region|province|county/.test(n) && !/status/.test(n)) return 'region';
    if (/street|address|addr/.test(n)) return 'street';
    if (/company|organi[sz]ation|employer|vendor|supplier|merchant/.test(n)) return 'company';
    if (/url|website|link|homepage/.test(n)) return 'url';
    if (/ip_?addr|(^|_)ip($|_)/.test(n)) return 'ip';
    if (/password|pwd|passwd|hash|secret|salt|token/.test(n)) return 'hash';
    if (/currency/.test(n)) return 'currency';
    if (/(^|_)(sku|code|ref|reference|number|no)($|_)/.test(n) && !isNum(t)) return 'code';
    if (/title|product|item|name/.test(n) && !isNum(t)) return 'product';
    if (/desc|note|comment|remark|text|message|body|summary/.test(n)) return 'sentence';
    if (/status|state|type|kind|category|level|tier|priority|role|gender/.test(n)) return 'category';
    if (isNum(t)) {
        if (/price|amount|total|cost|fee|balance|salary|value|sum|tax|discount|paid/.test(n)) return 'money';
        if (/qty|quantity|count|stock|units|items/.test(n)) return 'quantity';
        if (/age/.test(n) && isInt(t)) return 'age';
        if (/year/.test(n)) return 'year';
        if (/percent|pct|rate|ratio/.test(n)) return 'percent';
        if (/lat/.test(n)) return 'latitude';
        if (/lon|lng/.test(n)) return 'longitude';
        if (/rating|score|stars/.test(n)) return 'rating';
        return isInt(t) ? 'integer' : 'decimal';
    }
    if (/^(varchar|char|text|nvarchar|nchar|character|string|clob|ntext|varchar2|nvarchar2)/.test(t)) return 'words';
    return 'words';
}

const pad = (n: number, w: number) => String(n).padStart(w, '0');
const isoDate = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
const isoTime = (d: Date) => d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');

export function generateRows(t: GenTable, o: GenOptions): GenResult {
    const rnd = seeded(o.seed ?? 1);
    const pickOf = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
    const now = o.now ?? new Date();
    const warnings: string[] = [];
    const skipped: GenResult['skipped'] = [];
    const how: Record<string, string> = {};
    const fkCols = new Map<string, { fk: ForeignKey; index: number }>();
    for (const fk of t.foreignKeys ?? []) fk.columns.forEach((c, i) => fkCols.set(c, { fk, index: i }));
    const uniqueSets = (t.unique ?? []).filter((u) => u.length === 1).map((u) => u[0]);
    const keyCols = new Set([...t.columns.filter((c) => c.key).map((c) => c.name), ...uniqueSets]);
    const cols: GenColumn[] = [];
    for (const c of t.columns) {
        if (o.skip?.includes(c.name)) { skipped.push({ column: c.name, why: 'left out by you' }); continue; }
        if (o.fixed && c.name in o.fixed) { cols.push(c); how[c.name] = `always ${JSON.stringify(o.fixed[c.name])}`; continue; }
        const fills = databaseFills(c);
        if (fills && !fkCols.has(c.name)) { skipped.push({ column: c.name, why: fills }); continue; }
        // A time the database stamps (now(), CURRENT_TIMESTAMP, GETDATE()): left to it unless the column is a key.
        if (c.default && !keyCols.has(c.name) && !fkCols.has(c.name) && /now\(|current_(timestamp|date|time)|getdate|getutcdate|sysdate|systimestamp|localtimestamp|sysdatetime/i.test(c.default.trim()) && !c.choices?.length) {
            skipped.push({ column: c.name, why: `its default ${c.default.slice(0, 40)}` }); continue;
        }
        cols.push(c);
    }
    // Values already taken in key / unique columns, and the next free number.
    const taken = new Map<string, Set<string>>();
    for (const k of keyCols) taken.set(k, new Set((t.taken?.[k] ?? []).map(String)));
    const next = new Map<string, number>();
    for (const k of keyCols) next.set(k, Math.max(0, t.maxOf?.[k] ?? 0) + 1);
    // Rows of a composite foreign key take one parent row (all its columns together).
    const fkPick = new Map<string, number>();

    const value = (c: GenColumn, row: number): GenValue => {
        if (o.fixed && c.name in o.fixed) return o.fixed[c.name];
        const f = fkCols.get(c.name);
        if (f) {
            const keys = t.parentKeys?.[f.fk.name] ?? [];
            if (!keys.length) { if (c.nullable) return null; throw new Error(`${c.name} points to ${f.fk.refTable}, which has no rows: generate rows for ${f.fk.refTable} first (or together with this table).`); }
            const k = `${f.fk.name}#${row}`;
            if (!fkPick.has(k)) fkPick.set(k, Math.floor(rnd() * keys.length));
            return keys[fkPick.get(k)!][f.index];
        }
        if (c.nullable && !keyCols.has(c.name) && (o.nullRate ?? 0) > 0 && rnd() < (o.nullRate ?? 0)) return null;
        if (c.choices?.length) return pickOf(c.choices);
        const kind = kindOf(c.name, c.type);
        const max = maxLen(c.type);
        const cut = (s: string) => (s.length > max ? s.slice(0, max) : s);
        const first = pickOf(FIRST), last = pickOf(LAST);
        switch (kind) {
            case 'boolean': return rnd() < 0.5;
            case 'uuid': { const h = () => Math.floor(rnd() * 16).toString(16); const s = Array.from({ length: 32 }, h).join(''); return `${s.slice(0, 8)}-${s.slice(8, 12)}-4${s.slice(13, 16)}-${'89ab'[int(0, 3)]}${s.slice(17, 20)}-${s.slice(20, 32)}`; }
            case 'json': return JSON.stringify({ source: 'test data', n: int(1, 1000) });
            case 'binary': return null;
            case 'birth date': return isoDate(new Date(Date.UTC(now.getUTCFullYear() - int(18, 80), int(0, 11), int(1, 28))));
            case 'future date': { const d = new Date(now.getTime() + int(1, 365) * 86_400_000 + int(0, 86_399) * 1000); return /^date$/i.test(c.type.trim()) ? isoDate(d) : isoTime(d); }
            case 'past date': { const d = new Date(now.getTime() - int(1, 365) * 86_400_000 - int(0, 86_399) * 1000); return /^date$/i.test(c.type.trim()) ? isoDate(d) : isoTime(d); }
            case 'email': return cut(`${first}.${last}${int(1, 999)}@${pickOf(DOMAINS)}`.toLowerCase());
            case 'first name': return cut(first);
            case 'last name': return cut(last);
            case 'full name': return cut(`${first} ${last}`);
            case 'username': return cut(`${first[0]}${last}${int(1, 99)}`.toLowerCase());
            case 'phone': return cut(`+44 7${int(100, 999)} ${int(100000, 999999)}`);
            case 'postcode': return cut(`${pickOf(['AB', 'BN', 'CF', 'DE', 'EH', 'GL', 'KT', 'LS', 'NE', 'OX'])}${int(1, 20)} ${int(1, 9)}${'ABDEFGHJLNPQRSTUWXYZ'[int(0, 19)]}${'ABDEFGHJLNPQRSTUWXYZ'[int(0, 19)]}`);
            case 'country': return cut(pickOf(COUNTRIES));
            case 'country code': return cut(pickOf(COUNTRY_CODES));
            case 'city': return cut(pickOf(CITIES));
            case 'region': return cut(pickOf(['North', 'South', 'East', 'West', 'Central']));
            case 'street': return cut(`${int(1, 250)} ${pickOf(STREETS)}`);
            case 'company': return cut(`${pickOf(COMPANIES)} ${pickOf(SUFFIX)}`);
            case 'url': return cut(`https://www.${pickOf(COMPANIES).toLowerCase()}.example/${pickOf(WORDS)}`);
            case 'ip': return `10.${int(0, 255)}.${int(0, 255)}.${int(1, 254)}`;
            case 'hash': return cut(Array.from({ length: 64 }, () => Math.floor(rnd() * 16).toString(16)).join(''));
            case 'currency': return cut(pickOf(['GBP', 'EUR', 'USD', 'JPY', 'INR', 'CAD']));
            case 'code': return cut(`${pickOf(['AB', 'CX', 'KT', 'MZ', 'PR', 'SL'])}-${int(1000, 9999)}`);
            case 'product': return cut(`${pickOf(ADJ)} ${pickOf(WORDS)}`.replace(/^./, (x) => x.toUpperCase()));
            case 'sentence': { const n = int(5, 12), s = int(0, LOREM.length - n); return cut(LOREM.slice(s, s + n).join(' ').replace(/^./, (x) => x.toUpperCase()) + '.'); }
            case 'category': return cut(pickOf(['NEW', 'ACTIVE', 'PENDING', 'CLOSED']));
            case 'money': { const sc = scaleOf(c.type)?.s ?? 2; return Number((int(100, 99999) / 100).toFixed(Math.min(sc, 2))); }
            case 'quantity': return int(1, 20);
            case 'age': return int(18, 90);
            case 'year': return int(now.getUTCFullYear() - 20, now.getUTCFullYear());
            case 'percent': return Number((rnd() * 100).toFixed(scaleOf(c.type)?.s ?? 2));
            case 'latitude': return Number((rnd() * 180 - 90).toFixed(6));
            case 'longitude': return Number((rnd() * 360 - 180).toFixed(6));
            case 'rating': return int(1, 5);
            case 'integer': return int(1, /smallint|int2|tinyint/i.test(c.type) ? 100 : 100000);
            case 'decimal': { const sc = scaleOf(c.type); const v = rnd() * 10000; return Number(v.toFixed(sc ? Math.min(sc.s, 6) : 2)); }
            default: { const w = `${pickOf(ADJ)} ${pickOf(WORDS)}`; return cut(w); }
        }
    };

    const rows: GenValue[][] = [];
    for (let r = 0; r < o.rows; r++) {
        const row: GenValue[] = [];
        for (const c of cols) {
            let v = value(c, r);
            if (keyCols.has(c.name) && !fkCols.has(c.name) && !(o.fixed && c.name in o.fixed)) {
                const seen = taken.get(c.name)!;
                if (typeof v === 'number' && isInt(c.type)) { v = next.get(c.name)!; next.set(c.name, v + 1); }
                else {
                    // Text keys: a suffix until the value is free.
                    let tries = 0; let base = v === null ? `${c.name}` : String(v); let x = base;
                    while (seen.has(x) && tries < 10_000) { tries++; const suffix = `-${tries}`; const max = maxLen(c.type); x = (base.length + suffix.length > max ? base.slice(0, max - suffix.length) : base) + suffix; }
                    if (seen.has(x)) throw new Error(`No free value for the unique column ${c.name}.`);
                    v = x; base = x;
                }
                seen.add(String(v));
            }
            row.push(v);
        }
        rows.push(row);
    }
    for (const c of cols) {
        if (how[c.name]) continue;
        const f = fkCols.get(c.name);
        how[c.name] = f ? `a key of ${f.fk.refTable} (${(t.parentKeys?.[f.fk.name] ?? []).length} to choose from)`
            : c.choices?.length ? `one of the table's values (${c.choices.slice(0, 4).map((x) => JSON.stringify(x)).join(', ')}${c.choices.length > 4 ? '…' : ''})`
                : keyCols.has(c.name) && isInt(c.type) ? `new numbers from ${(t.maxOf?.[c.name] ?? 0) + 1}`
                    : `${kindOf(c.name, c.type)}${keyCols.has(c.name) ? ' (unique)' : ''}`;
        if (kindOf(c.name, c.type) === 'binary' && !fkCols.has(c.name)) warnings.push(`${c.name}: binary values are left empty (NULL).`);
    }
    return { columns: cols.map((c) => c.name), rows, how, skipped, warnings };
}

/** Text columns whose values are few (status, type, codes): worth reading the table's own values. */
export function wantsChoices(c: DbColumnInfo): boolean {
    if (c.key || isBool(c.type) || isDate(c.type) || isUuid(c.type) || isJson(c.type) || isBinary(c.type)) return false;
    const k = kindOf(c.name, c.type);
    return k === 'category' || k === 'currency' || k === 'country code' || k === 'region' || (k === 'words' && maxLen(c.type) <= 20);
}
