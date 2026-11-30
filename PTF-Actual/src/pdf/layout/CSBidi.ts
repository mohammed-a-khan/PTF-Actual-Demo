/**
 * Right-to-left text (DESIGN.md M5b): PDFs draw Arabic, Hebrew and Persian in visual order (left to right on the
 * page). Logical order is rebuilt with our implementation of the core of the Unicode Bidirectional Algorithm
 * (UAX #9): bidi classes, the weak rules W1–W7, the neutral rules N1–N2, the implicit levels I1–I2 and the reordering
 * L2 (bidiLevels, reorder: logical → visual). Visual → logical for PDF text is done on the runs of the drawn line
 * (visualToLogical below). Explicit embedding controls are rare in PDF content and are not interpreted.
 * Bidi classes come from Unicode properties available to JavaScript (script and general category); the classes that
 * need finer data (ES, ET, CS, NSM) are listed explicitly.
 */

type Cls = 'L' | 'R' | 'AL' | 'EN' | 'AN' | 'ES' | 'ET' | 'CS' | 'NSM' | 'WS' | 'ON' | 'B';

const RTL_R = /[\p{Script=Hebrew}߀-߿ࠀ-ࣿיִ-ﭏ]/u;
const RTL_AL = /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}]/u;
const NSM = /\p{Mn}|\p{Me}/u;
const LETTER = /[\p{L}\p{Mc}]/u;

export function bidiClass(ch: string): Cls {
    const c = ch.codePointAt(0)!;
    if (c >= 0x30 && c <= 0x39) return 'EN';
    if (c === 0x0a || c === 0x0d || c === 0x1c || c === 0x1d || c === 0x1e || c === 0x85 || c === 0x2029) return 'B';
    if (c === 0x20 || c === 0x09 || c === 0x0c || (c >= 0x2000 && c <= 0x200a) || c === 0x3000) return 'WS';
    if (c === 0x2b || c === 0x2d || c === 0x207a || c === 0x207b || c === 0x208a || c === 0x208b || c === 0x2212 || c === 0xfe62 || c === 0xfe63 || c === 0xff0b || c === 0xff0d) return 'ES';
    if (c === 0x23 || c === 0x24 || c === 0x25 || (c >= 0xa2 && c <= 0xa5) || c === 0xb0 || c === 0xb1 || c === 0x2030 || c === 0x2031 || (c >= 0x20a0 && c <= 0x20cf) || c === 0x066a) return 'ET';
    if (c === 0x2c || c === 0x2e || c === 0x2f || c === 0x3a || c === 0xa0 || c === 0x060c || c === 0x202f || c === 0x2044 || c === 0xfe50 || c === 0xfe52 || c === 0xfe55 || c === 0xff0c || c === 0xff0e || c === 0xff0f || c === 0xff1a) return 'CS';
    if (c >= 0x0660 && c <= 0x0669) return 'AN';
    if (c === 0x066b || c === 0x066c) return 'AN';
    if (c >= 0x06f0 && c <= 0x06f9) return 'EN';
    if (NSM.test(ch)) return 'NSM';
    if (RTL_AL.test(ch)) return LETTER.test(ch) || (c >= 0x0600 && c <= 0x06ff) ? 'AL' : 'ON';
    if (RTL_R.test(ch)) return 'R';
    if (LETTER.test(ch) || /\p{Nd}/u.test(ch)) return 'L';
    return 'ON';
}

const hasRtl = (s: string) => /[֐-ࣿיִ-﷿ﹰ-﻿]/.test(s);

/** Embedding levels of a line (paragraph level 0 = LTR, 1 = RTL). */
export function bidiLevels(chars: string[], paragraph: 0 | 1): number[] {
    const t: Cls[] = chars.map(bidiClass);
    const sos: Cls = paragraph ? 'R' : 'L';
    // W1: NSM takes the class of the previous character (sos at the start).
    for (let i = 0; i < t.length; i++) if (t[i] === 'NSM') t[i] = i ? t[i - 1] : sos;
    // W2: EN after AL (looking back to the last strong) becomes AN.
    let lastStrong: Cls = sos;
    for (let i = 0; i < t.length; i++) {
        if (t[i] === 'L' || t[i] === 'R' || t[i] === 'AL') lastStrong = t[i];
        else if (t[i] === 'EN' && lastStrong === 'AL') t[i] = 'AN';
    }
    // W3: AL → R.
    for (let i = 0; i < t.length; i++) if (t[i] === 'AL') t[i] = 'R';
    // W4: a single ES between EN → EN; a single CS between two numbers of the same kind → that kind.
    for (let i = 1; i + 1 < t.length; i++) {
        if (t[i] === 'ES' && t[i - 1] === 'EN' && t[i + 1] === 'EN') t[i] = 'EN';
        else if (t[i] === 'CS' && t[i - 1] === 'EN' && t[i + 1] === 'EN') t[i] = 'EN';
        else if (t[i] === 'CS' && t[i - 1] === 'AN' && t[i + 1] === 'AN') t[i] = 'AN';
    }
    // W5: a sequence of ET next to EN becomes EN.
    for (let i = 0; i < t.length; i++) {
        if (t[i] !== 'ET') continue;
        let j = i; while (j < t.length && t[j] === 'ET') j++;
        if ((i > 0 && t[i - 1] === 'EN') || (j < t.length && t[j] === 'EN')) for (let k = i; k < j; k++) t[k] = 'EN';
        i = j - 1;
    }
    // W6: remaining separators and terminators → ON.
    for (let i = 0; i < t.length; i++) if (t[i] === 'ES' || t[i] === 'ET' || t[i] === 'CS') t[i] = 'ON';
    // W7: EN after L (or sos L) → L.
    lastStrong = sos;
    for (let i = 0; i < t.length; i++) {
        if (t[i] === 'L' || t[i] === 'R') lastStrong = t[i];
        else if (t[i] === 'EN' && lastStrong === 'L') t[i] = 'L';
    }
    // N1/N2: neutrals between the same direction take it (EN/AN count as R); otherwise the embedding direction.
    const strongOf = (c: Cls): 'L' | 'R' | null => (c === 'L' ? 'L' : c === 'R' || c === 'EN' || c === 'AN' ? 'R' : null);
    for (let i = 0; i < t.length; i++) {
        if (strongOf(t[i]) !== null) continue;
        let j = i; while (j < t.length && strongOf(t[j]) === null) j++;
        const before = i ? strongOf(t[i - 1])! : (paragraph ? 'R' : 'L');
        const after = j < t.length ? strongOf(t[j])! : (paragraph ? 'R' : 'L');
        const dir = before === after ? before : (paragraph ? 'R' : 'L');
        for (let k = i; k < j; k++) t[k] = dir;
        i = j - 1;
    }
    // I1/I2.
    return t.map((c) => (paragraph === 0 ? (c === 'R' ? 1 : c === 'AN' || c === 'EN' ? 2 : 0) : (c === 'L' || c === 'EN' || c === 'AN' ? 2 : 1)));
}

/** L2: reverse every run at each level from the highest down to the lowest odd level. */
export function reorder<T>(items: T[], levels: number[]): T[] {
    const out = items.slice(), lv = levels.slice();
    const max = Math.max(0, ...lv);
    const minOdd = Math.min(...lv.filter((l) => l % 2 === 1), Infinity);
    for (let level = max; level >= (minOdd === Infinity ? max + 1 : minOdd); level--) {
        for (let i = 0; i < out.length; i++) {
            if (lv[i] < level) continue;
            let j = i; while (j < out.length && lv[j] >= level) j++;
            out.splice(i, j - i, ...out.slice(i, j).reverse());
            lv.splice(i, j - i, ...lv.slice(i, j).reverse());
            i = j;
        }
    }
    return out;
}

/**
 * Text drawn in visual order → logical order. Lines without right-to-left characters are returned as they are.
 *
 * A visual line is a sequence of runs: right-to-left letters, left-to-right "islands" (Latin letters and numbers,
 * with the separators inside them: "INV-7781", "4,250.75", "2026-11-23") and neutrals (spaces, punctuation) between
 * them. In a right-to-left paragraph the logical order is the runs in reverse, each right-to-left or neutral run read
 * backwards and each island kept as drawn. In a left-to-right paragraph only the right-to-left stretches (with any
 * numbers inside them) are reversed. The paragraph direction is the majority of strong characters.
 *
 * (Reversing the drawn string and computing embedding levels on it — the UAX #9 path above — puts the classes of an
 * island in the wrong order and flips "INV-7781" to "7781-INV"; that is why the runs are taken from the visual line.)
 */
export function visualToLogical(s: string): string {
    if (!hasRtl(s)) return s;
    const chars = [...s];
    const cls = chars.map(bidiClass);
    let r = 0, l = 0;
    for (const k of cls) { if (k === 'R' || k === 'AL') r++; else if (k === 'L') l++; }
    const rtlPara = r >= l;
    // Islands: maximal stretches of L/EN/AN that may contain separators (ES, ET, CS, ON other than space) and single
    // spaces, as long as they end on L/EN/AN.
    const strongLtr = (k: Cls) => k === 'L' || k === 'EN' || k === 'AN';
    type Run = { kind: 'rtl' | 'ltr' | 'neutral'; chars: string[] };
    const runs: Run[] = [];
    let i = 0;
    while (i < chars.length) {
        const k = cls[i];
        if (strongLtr(k)) {
            let j = i + 1, lastStrong = i;
            while (j < chars.length) {
                const kj = cls[j];
                if (strongLtr(kj)) { lastStrong = j; j++; continue; }
                if ((kj === 'ES' || kj === 'ET' || kj === 'CS' || kj === 'ON' || kj === 'NSM' || (kj === 'WS' && !rtlPara)) && j + 1 < chars.length) { j++; continue; }
                break;
            }
            runs.push({ kind: 'ltr', chars: chars.slice(i, lastStrong + 1) });
            i = lastStrong + 1;
            continue;
        }
        const kind: Run['kind'] = k === 'R' || k === 'AL' || k === 'NSM' ? 'rtl' : 'neutral';
        const last = runs[runs.length - 1];
        if (last && last.kind === kind) last.chars.push(chars[i]); else runs.push({ kind, chars: [chars[i]] });
        i++;
    }
    if (rtlPara) return runs.reverse().map((x) => (x.kind === 'ltr' ? x.chars : x.chars.slice().reverse()).join('')).join('');
    // Left-to-right paragraph: reverse each right-to-left stretch (rtl runs with the neutrals and islands between
    // them), keep the rest.
    const out: string[] = [];
    for (let a = 0; a < runs.length; a++) {
        if (runs[a].kind !== 'rtl') { out.push(runs[a].chars.join('')); continue; }
        let b = a;
        for (let c = a + 1; c < runs.length; c++) { if (runs[c].kind === 'rtl') b = c; else if (runs[c].kind === 'ltr' && !runs[c].chars.every((ch) => /\p{N}|[.,:\/\-]/u.test(ch))) break; }
        out.push(runs.slice(a, b + 1).reverse().map((x) => (x.kind === 'ltr' ? x.chars : x.chars.slice().reverse()).join('')).join(''));
        a = b;
    }
    return out.join('');
}
