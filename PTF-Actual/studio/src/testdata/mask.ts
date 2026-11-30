/**
 * Personal data out of copied rows: find the columns that hold it (by name and by their values: e-mails, phone
 * numbers, card numbers that pass the Luhn check, IBANs, national ids, IP addresses, birth dates…) and replace
 * the values so the data stays usable for tests:
 *   pseudonym   a realistic fake of the same kind (a name for a name, an e-mail for an e-mail). The same input
 *               always gives the same fake (keyed hash), so the same customer is the same fake in every table
 *               and joins still work.
 *   digits      the same shape, other digits (phone, account and card numbers; a card keeps passing the Luhn check)
 *   shift-date  moved by a fixed number of days per value (ages and orders of events stay about the same)
 *   redact      ****, keeping the length
 *   null / fixed / keep
 * The key (CS_DATA_MASK_KEY or the Studio secret DATA_MASK_KEY) makes the fakes the team's: the same key gives the
 * same fakes on every computer; without it a key is made for this computer.
 */
import * as crypto from 'crypto';
import { CITIES, FIRST, LAST, STREETS } from './generate';

export type PiiKind = 'email' | 'first name' | 'last name' | 'full name' | 'phone' | 'street' | 'city' | 'postcode' | 'birth date' | 'national id' | 'card' | 'iban' | 'ip' | 'username' | 'secret' | 'free text';
export type MaskStrategy = 'pseudonym' | 'digits' | 'shift-date' | 'redact' | 'null' | 'fixed' | 'keep';
export interface MaskRule { column: string; strategy: MaskStrategy; kind?: PiiKind; value?: string }
export interface PiiColumn { column: string; kind: PiiKind; why: string; strategy: MaskStrategy; share?: number }

const NAME_RULES: Array<{ re: RegExp; kind: PiiKind }> = [
    { re: /e_?mail/i, kind: 'email' },
    { re: /(^|_)(first|given|fore)_?name/i, kind: 'first name' },
    { re: /(^|_)(last|sur|family)_?name/i, kind: 'last name' },
    { re: /(^|_)(full_?name|customer_?name|contact_?name|person_?name|employee_?name|holder|cardholder|beneficiary)($|_)|^name$/i, kind: 'full name' },
    { re: /phone|mobile|(^|_)tel($|_)|fax/i, kind: 'phone' },
    { re: /street|address|addr_?line/i, kind: 'street' },
    { re: /(^|_)city|town/i, kind: 'city' },
    { re: /(^|_)(zip|post_?code|postal_?code)/i, kind: 'postcode' },
    { re: /birth|(^|_)dob($|_)/i, kind: 'birth date' },
    { re: /ssn|social_?sec|national_?(id|ins)|nino|passport|tax_?id|(^|_)nin($|_)|aadhaar|pan_?no/i, kind: 'national id' },
    { re: /card_?(no|num)|(^|_)pan($|_)|credit_?card|cc_?num/i, kind: 'card' },
    { re: /iban|account_?(no|num)|bank_?acc/i, kind: 'iban' },
    { re: /(^|_)ip(_?addr(ess)?)?($|_)/i, kind: 'ip' },
    { re: /user_?name|login(_?name)?$/i, kind: 'username' },
    { re: /password|passwd|pwd|secret|api_?key|token/i, kind: 'secret' },
    { re: /note|comment|remark|free_?text|message/i, kind: 'free text' },
];

/** Luhn check (card numbers). */
export function luhn(digits: string): boolean {
    let sum = 0, dbl = false;
    for (let i = digits.length - 1; i >= 0; i--) { let d = digits.charCodeAt(i) - 48; if (d < 0 || d > 9) return false; if (dbl) { d *= 2; if (d > 9) d -= 9; } sum += d; dbl = !dbl; }
    return digits.length >= 12 && sum % 10 === 0;
}
const VALUE_RULES: Array<{ kind: PiiKind; test: (v: string) => boolean }> = [
    { kind: 'email', test: (v) => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v) },
    { kind: 'card', test: (v) => { const d = v.replace(/[\s-]/g, ''); return /^\d{13,19}$/.test(d) && luhn(d); } },
    { kind: 'iban', test: (v) => /^[A-Z]{2}\d{2}[A-Z0-9 ]{11,30}$/.test(v.trim()) },
    { kind: 'phone', test: (v) => /^\+?[\d ()-]{8,18}$/.test(v.trim()) && (v.match(/\d/g) ?? []).length >= 8 },
    { kind: 'ip', test: (v) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(v.trim()) },
    { kind: 'national id', test: (v) => /^\d{3}-\d{2}-\d{4}$/.test(v.trim()) || /^[A-CEGHJ-PR-TW-Z]{2}\d{6}[A-D]$/i.test(v.trim()) },
];
const DEFAULT_STRATEGY: Record<PiiKind, MaskStrategy> = {
    email: 'pseudonym', 'first name': 'pseudonym', 'last name': 'pseudonym', 'full name': 'pseudonym', phone: 'digits', street: 'pseudonym', city: 'pseudonym', postcode: 'digits',
    'birth date': 'shift-date', 'national id': 'digits', card: 'digits', iban: 'digits', ip: 'pseudonym', username: 'pseudonym', secret: 'redact', 'free text': 'redact',
};

/** The columns that look personal: by their name, or by most of their sample values. */
export function findPii(columns: Array<{ name: string; type?: string }>, sample: Array<Record<string, unknown>>): PiiColumn[] {
    const out: PiiColumn[] = [];
    for (const c of columns) {
        const byName = NAME_RULES.find((r) => r.re.test(c.name));
        // A "name" column of products, a "status" note…: names alone are a hint; numbers are never a name.
        if (byName && !(/int|numeric|decimal|float|bool|bit/i.test(c.type ?? '') && !['phone', 'card', 'iban', 'national id', 'postcode'].includes(byName.kind))) {
            out.push({ column: c.name, kind: byName.kind, why: `its name (${c.name})`, strategy: DEFAULT_STRATEGY[byName.kind] });
            continue;
        }
        const vals = sample.map((r) => r[c.name]).filter((v): v is string | number => (typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '').map(String);
        if (vals.length < 1) continue;
        for (const r of VALUE_RULES) {
            const n = vals.filter(r.test).length;
            if (n / vals.length >= 0.6) { out.push({ column: c.name, kind: r.kind, why: `${Math.round((n / vals.length) * 100)}% of the sample values look like ${r.kind === 'iban' ? 'IBANs' : `${r.kind}s`}`, strategy: DEFAULT_STRATEGY[r.kind], share: n / vals.length }); break; }
        }
    }
    return out;
}

/** The masking key: the team's (same fakes everywhere), or one made for this computer. */
export function maskKey(team: string | undefined, localFile: string, fs: { existsSync(p: string): boolean; readFileSync(p: string, e: 'utf8'): string; writeFileSync(p: string, d: string, o?: { mode?: number }): void; mkdirSync(p: string, o: { recursive: true }): void }, dirname: (p: string) => string): string {
    if (team && team.length >= 16) return team;
    if (fs.existsSync(localFile)) return fs.readFileSync(localFile, 'utf8').trim();
    const k = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(dirname(localFile), { recursive: true });
    fs.writeFileSync(localFile, k, { mode: 0o600 });
    return k;
}

export class Masker {
    constructor(private key: string) {}
    /** A number in [0, n) from the value (the same value, the same number). */
    private h(kind: string, v: string, salt = ''): Buffer { return crypto.createHmac('sha256', this.key).update(`${kind}\u0000${salt}\u0000${v}`).digest(); }
    private n(kind: string, v: string, n: number, salt = ''): number { return this.h(kind, v, salt).readUInt32BE(0) % n; }

    /** Digits replaced, the rest kept (separators, letters of a postcode, the country of an IBAN); cards keep their Luhn check. */
    digits(v: string, kind = 'digits'): string {
        const h = this.h(kind, v);
        let i = 0;
        const body = kind === 'iban' ? v.slice(4) : v;
        let out = body.replace(/\d/g, () => String(h[(i++) % h.length] % 10));
        if (kind === 'iban') out = v.slice(0, 4) + out;
        if (kind === 'card') {
            const d = out.replace(/\D/g, '');
            if (d.length >= 12) {
                // Fix the last digit so the number passes the Luhn check again.
                const head = d.slice(0, -1);
                let check = 0;
                for (let c = 0; c <= 9; c++) if (luhn(head + c)) { check = c; break; }
                let seen = 0; const total = d.length;
                out = out.replace(/\d/g, (x) => (++seen === total ? String(check) : x));
            }
        }
        return out;
    }

    shiftDate(v: unknown, days = 180): unknown {
        const s = String(v);
        const d = v instanceof Date ? v : new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00Z` : s);
        if (Number.isNaN(d.getTime())) return v;
        const shift = this.n('date', s, days * 2 + 1) - days || 1;
        const x = new Date(d.getTime() + shift * 86_400_000);
        return /^\d{4}-\d{2}-\d{2}$/.test(s) ? x.toISOString().slice(0, 10) : v instanceof Date ? x : x.toISOString();
    }

    pseudonym(v: string, kind: PiiKind): string {
        const f = FIRST[this.n('first', v, FIRST.length)], l = LAST[this.n('last', v, LAST.length)];
        const num = this.n('num', v, 9000) + 1000;
        switch (kind) {
            case 'email': { const dom = /@/.test(v) ? 'example.com' : 'example.com'; return `${f}.${l}${num}@${dom}`.toLowerCase(); }
            case 'first name': return f;
            case 'last name': return l;
            case 'full name': return `${f} ${l}`;
            case 'street': return `${this.n('house', v, 250) + 1} ${STREETS[this.n('street', v, STREETS.length)]}`;
            case 'city': return CITIES[this.n('city', v, CITIES.length)];
            case 'ip': return `10.${this.n('a', v, 256)}.${this.n('b', v, 256)}.${this.n('c', v, 254) + 1}`;
            case 'username': return `${f[0]}${l}${num}`.toLowerCase();
            default: return `${f} ${l}`;
        }
    }

    /** One value by its rule (null stays null). */
    value(v: unknown, rule: MaskRule): unknown {
        if (v === null || v === undefined || rule.strategy === 'keep') return v;
        const s = v instanceof Date ? v.toISOString() : String(v);
        switch (rule.strategy) {
            case 'null': return null;
            case 'fixed': return rule.value ?? '';
            case 'redact': return '*'.repeat(Math.min(Math.max(s.length, 4), 64));
            case 'shift-date': return this.shiftDate(v);
            case 'digits': { const out = this.digits(s, rule.kind === 'card' ? 'card' : rule.kind === 'iban' ? 'iban' : rule.kind ?? 'digits'); return typeof v === 'number' ? Number(out) : out; }
            case 'pseudonym': return this.pseudonym(s, rule.kind ?? 'full name');
        }
        return v;
    }

    rows(rows: Array<Record<string, unknown>>, rules: MaskRule[]): Array<Record<string, unknown>> {
        const by = new Map(rules.map((r) => [r.column, r]));
        return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, by.has(k) ? this.value(v, by.get(k)!) : v])));
    }
}
