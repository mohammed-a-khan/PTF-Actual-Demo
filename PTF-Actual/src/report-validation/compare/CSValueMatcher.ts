/**
 * Values are equal when they mean the same thing, whatever the formatting (owner decision, VERIFICATION-DESIGN §11):
 *   1250 = $1,250.00 = 1 250,00 € (when the decimal comma is clear) = (1,250.00)→ -1250 only with the sign
 *   2026-03-04 = 03/04/2026 = Mar 4, 2026 = 4 March 2026 = 2026-03-04T00:00:00Z
 *   Yes = Y = true = checked = On (form check boxes)
 *   "Paid  in full" = "PAID IN FULL" (case only when caseSensitive)
 */
import type { CompareOptions } from './CSCompareTypes';

const NULLS = new Set(['', '-', '--', 'n/a', 'na', 'null', 'none', 'nil', '(blank)', '(null)', 'undefined']);
const TRUE = new Set(['true', 'yes', 'y', 'on', 'checked', 'x', '✓', '✔', '☑', 'selected']);
const FALSE = new Set(['false', 'no', 'n', 'off', 'unchecked', '☐', 'unselected']);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export function cleanText(s: unknown): string {
    if (s === null || s === undefined) return '';
    if (s instanceof Date) return isoOfDate(s);
    return String(s).normalize('NFKC').replace(/[  -​ 　]/g, ' ').replace(/\s+/g, ' ').trim();
}

function isoOfDate(d: Date): string {
    if (Number.isNaN(d.getTime())) return '';
    const iso = d.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.replace(/\.000Z$/, 'Z');
}

/** A number, if the text is one (currency, thousands separators, accounting negatives, percent, decimal comma). */
export function parseNumber(raw: string): number | null {
    let s = cleanText(raw);
    if (!s || !/\d/.test(s) || /[a-z]{2,}/i.test(s.replace(/\b(usd|eur|gbp|inr|aud|cad|chf|jpy|cr|dr)\b/gi, ''))) return null;
    let sign = 1;
    const paren = /^\((.*)\)$/.exec(s);
    if (paren) { sign = -1; s = paren[1]; }
    if (/\bdr\b/i.test(s) || /-\s*$/.test(s)) { sign = -sign; }
    s = s.replace(/\b(usd|eur|gbp|inr|aud|cad|chf|jpy|cr|dr)\b/gi, '').replace(/[$£€¥₹¢₽₩%\s']/g, '').replace(/-\s*$/, '');
    if (s.startsWith('-')) { sign = -sign; s = s.slice(1); }
    if (s.startsWith('+')) s = s.slice(1);
    // 1.234.567,89 or 1234,5 (decimal comma): the last separator is a comma followed by 1–2 digits, or dots group thousands.
    // Dots group thousands only when that is certain: two or more groups (1.234.567) or a decimal comma after them
    // (1.234,56). A single "1.234" stays a decimal number, as in English and ISO notation.
    if (/^\d{1,3}(\.\d{3}){2,}(,\d+)?$/.test(s) || /^\d{1,3}(\.\d{3})+,\d+$/.test(s) || /^\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
    if (!/^\d*\.?\d+(e[+-]?\d+)?$/i.test(s)) return null;
    const n = Number(s) * sign;
    return Number.isFinite(n) ? n : null;
}

/** An ISO date (yyyy-mm-dd) plus time (hh:mm[:ss]) when present, if the text is a date. */
export function parseDate(raw: string, dayFirst = false): { date: string; time: string | null } | null {
    const s = cleanText(raw).toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, '$1');
    if (!s || s.length > 40) return null;
    const pad = (n: number) => String(n).padStart(2, '0');
    const ok = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1000 && y <= 9999;
    const year = (y: string) => (y.length === 2 ? 2000 + Number(y) - (Number(y) > 69 ? 100 : 0) : Number(y));
    let rest = '';
    let ymd: [number, number, number] | null = null;
    let m: RegExpExecArray | null;
    if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)(.*)$/.exec(s))) { ymd = [+m[1], +m[2], +m[3]]; rest = m[4]; }
    else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)(.*)$/.exec(s))) {
        const a = +m[1], b = +m[2], y = year(m[3]);
        ymd = a > 12 ? [y, b, a] : b > 12 ? [y, a, b] : dayFirst ? [y, b, a] : [y, a, b];
        rest = m[4];
    } else if ((m = /^(\d{1,2})[\s\-/.]*([a-z]{3,9})\.?[\s\-/.,]*(\d{4}|\d{2})(?!\d)(.*)$/.exec(s)) && MONTHS.includes(m[2].slice(0, 3))) {
        ymd = [year(m[3]), MONTHS.indexOf(m[2].slice(0, 3)) + 1, +m[1]]; rest = m[4];
    } else if ((m = /^(?:[a-z]+,?\s+)?([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})(.*)$/.exec(s)) && MONTHS.includes(m[1].slice(0, 3))) {
        ymd = [+m[3], MONTHS.indexOf(m[1].slice(0, 3)) + 1, +m[2]]; rest = m[4];
    }
    if (!ymd || !ok(...ymd)) return null;
    const date = `${ymd[0]}-${pad(ymd[1])}-${pad(ymd[2])}`;
    rest = rest.replace(/^[\st,]+/, '');
    if (!rest) return { date, time: null };
    const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(am|pm)?\s*(z|[+-]\d{2}:?\d{2}|utc|gmt)?$/.exec(rest);
    if (!t) return null;
    let h = +t[1];
    if (t[4] === 'pm' && h < 12) h += 12;
    if (t[4] === 'am' && h === 12) h = 0;
    const sec = t[3] ? +t[3] : 0;
    return { date, time: h === 0 && +t[2] === 0 && sec === 0 && !t[4] ? null : `${pad(h)}:${t[2]}:${pad(sec)}` };
}

export type MatchHow = 'text' | 'number' | 'date' | 'boolean' | 'empty';
export interface MatchResult { equal: boolean; how: MatchHow; note?: string }

const fold = (s: string, o: CompareOptions) => (o.caseSensitive ? s : s.toLowerCase());

/** Do two values mean the same? The expected side may be a number or date from a database or spreadsheet. */
export function valuesMatch(expected: unknown, actual: unknown, o: CompareOptions = {}): MatchResult {
    const e = cleanText(expected), a = cleanText(actual);
    const en = NULLS.has(e.toLowerCase()), an = NULLS.has(a.toLowerCase());
    if (en || an) return { equal: en && an, how: 'empty' };
    if (fold(e, o) === fold(a, o)) return { equal: true, how: 'text' };
    const el = e.toLowerCase(), al = a.toLowerCase();
    if ((TRUE.has(el) || FALSE.has(el)) && (TRUE.has(al) || FALSE.has(al) || al === '1' || al === '0'))
        return { equal: TRUE.has(el) === (TRUE.has(al) || al === '1'), how: 'boolean' };
    if ((TRUE.has(al) || FALSE.has(al)) && (el === '1' || el === '0')) return { equal: TRUE.has(al) === (el === '1'), how: 'boolean' };
    const ed = parseDate(e, o.dayFirst), ad = parseDate(a, o.dayFirst);
    if (ed && ad) {
        const equal = ed.date === ad.date && (!ed.time || !ad.time || ed.time === ad.time);
        return { equal, how: 'date', note: equal ? undefined : `dates differ: ${ed.date}${ed.time ? ' ' + ed.time : ''} vs ${ad.date}${ad.time ? ' ' + ad.time : ''}` };
    }
    const enm = parseNumber(e), anm = parseNumber(a);
    if (enm !== null && anm !== null) {
        const tol = (o.numberTolerance ?? 0) + 1e-9 * Math.max(1, Math.abs(enm));
        const equal = Math.abs(enm - anm) <= tol;
        // 12.5% printed for an expected 0.125 (a ratio stored in the database)
        if (!equal && /%\s*$/.test(a) && Math.abs(enm * 100 - anm) <= tol * 100) return { equal: true, how: 'number', note: 'ratio shown as percent' };
        return { equal, how: 'number', note: equal ? undefined : `difference ${+(anm - enm).toFixed(10)}` };
    }
    // Text: the same words, ignoring punctuation spacing (e.g. "Smith ,John" vs "Smith, John").
    const words = (s: string) => fold(s, o).replace(/\s*([,.;:!?)\]}])/g, '$1').replace(/([(\[{])\s*/g, '$1');
    return { equal: words(e) === words(a), how: 'text' };
}

/** A comparison key for a value (rows are matched on it): numbers and dates in a canonical form, text folded. */
export function valueKey(v: unknown, o: CompareOptions = {}): string {
    const s = cleanText(v);
    if (NULLS.has(s.toLowerCase())) return '';
    const d = parseDate(s, o.dayFirst);
    if (d) return `d:${d.date}`;
    const n = parseNumber(s);
    if (n !== null) return `n:${+n.toFixed(9)}`;
    return `s:${fold(s, o)}`;
}

/** Column and label names: case, spaces and punctuation do not matter ("Invoice No.", "INVOICE_NO", "invoiceNo"). */
export function nameKey(s: string): string {
    return cleanText(s).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
