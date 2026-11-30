/**
 * Cross-reference data (ISO 32000-1 §7.5.4–7.5.8): classic tables, cross-reference streams, the /Prev chain of
 * incremental updates (newest entries win, loops guarded), hybrid files (/XRefStm), and the recovery scan used when
 * the cross-reference data is missing or wrong.
 */
import { CSPdfError, CSPdfWarnings } from '../api/CSPdfErrors';
import { CSPdfBudget } from '../api/CSPdfOptions';
import { decodeStream } from '../filters/CSPdfFilterChain';
import { CSPdfLexer } from '../syntax/CSPdfLexer';
import { CSPdfObjectParser } from '../syntax/CSPdfObjectParser';
import { PdfDict, PdfStream } from '../syntax/CSPdfObjects';

export type XrefEntry =
    | { type: 'free' }
    | { type: 'offset'; offset: number; gen: number }
    | { type: 'objstm'; stream: number; index: number };

export interface XrefData { entries: Map<number, XrefEntry>; trailer: PdfDict; /** Offsets of the sections read, newest first. */ sections: number[] }

const STARTXREF = Buffer.from('startxref');

/** The offset after the last "startxref" (searched in the last 1 KB, then the whole file). */
export function findStartXref(buf: Buffer, warnings: CSPdfWarnings): number | null {
    const tailStart = Math.max(0, buf.length - 1024);
    let at = buf.lastIndexOf(STARTXREF);
    if (at < 0) return null;
    if (at < tailStart) warnings.add('STARTXREF_SEARCHED', '"startxref" is not in the last 1024 bytes; found further back', { offset: at });
    const lx = new CSPdfLexer(buf, at + STARTXREF.length, warnings);
    const t = lx.next();
    return t.t === 'num' && t.int && t.v >= 0 ? t.v : null;
}

/** Read the whole /Prev chain starting at `offset`. Throws when the first section cannot be read. */
export function readXrefChain(buf: Buffer, first: number, o: { warnings: CSPdfWarnings; budget: CSPdfBudget; headerOffset: number }): XrefData {
    const entries = new Map<number, XrefEntry>();
    const visited = new Set<number>();
    const sections: number[] = [];
    let trailer: PdfDict | null = null;
    let next: number | null = first;
    while (next !== null) {
        if (visited.has(next)) { o.warnings.add('XREF_LOOP', `The /Prev chain loops back to offset ${next}`, { offset: next }); break; }
        visited.add(next);
        let section: { entries: Map<number, XrefEntry>; trailer: PdfDict };
        try { section = readSection(buf, next, o); }
        catch (e) {
            // A wrong offset is often off by the junk before %PDF-.
            if (o.headerOffset > 0 && !visited.has(next + o.headerOffset)) {
                try { section = readSection(buf, next + o.headerOffset, o); } catch { if (!trailer) throw e; o.warnings.add('XREF_ENTRY_INVALID', `An older cross-reference section at ${next} could not be read`, { offset: next }); break; }
            } else { if (!trailer) throw e; o.warnings.add('XREF_ENTRY_INVALID', `An older cross-reference section at ${next} could not be read`, { offset: next }); break; }
        }
        sections.push(next);
        // Newest wins: an older section only fills numbers not yet seen.
        for (const [n, e] of section.entries) if (!entries.has(n)) entries.set(n, e);
        if (!trailer) trailer = section.trailer;
        else for (const k of section.trailer.keys()) if (!trailer.has(k) && k !== 'Prev' && k !== 'XRefStm') trailer.set(k, section.trailer.get(k)!);
        const prev = section.trailer.get('Prev');
        next = typeof prev === 'number' && Number.isInteger(prev) && prev >= 0 ? prev : null;
        o.budget.checkObjects(entries.size);
    }
    return { entries, trailer: trailer!, sections };
}

function readSection(buf: Buffer, offset: number, o: { warnings: CSPdfWarnings; budget: CSPdfBudget }): { entries: Map<number, XrefEntry>; trailer: PdfDict } {
    if (offset < 0 || offset >= buf.length) throw new CSPdfError('CORRUPT_UNRECOVERABLE', `The cross-reference offset ${offset} is outside the file.`, { offset });
    const lx = new CSPdfLexer(buf, offset, o.warnings);
    const t = lx.next();
    if (t.t === 'kw' && t.v === 'xref') return readTable(buf, lx, o);
    if (t.t === 'kw' && t.v.startsWith('xref')) { lx.pos = t.start + 4; return readTable(buf, lx, o); } // "xref0 5" glued
    // A cross-reference stream: "n g obj << /Type /XRef … >> stream".
    const p = new CSPdfObjectParser(buf, 0, o.warnings);
    const obj = p.parseIndirect(offset);
    if (!(obj.value instanceof PdfStream) || obj.value.dict.name('Type') !== 'XRef') throw new CSPdfError('SYNTAX_ERROR', `No cross-reference table or stream at offset ${offset}.`, { offset });
    const section = readXrefStream(obj.value, o, `${obj.num} ${obj.gen}`);
    return section;
}

/** A classic table: "xref", subsections "start count" + 20-byte entries (read as tokens), then "trailer << >>". */
function readTable(buf: Buffer, lx: CSPdfLexer, o: { warnings: CSPdfWarnings; budget: CSPdfBudget }): { entries: Map<number, XrefEntry>; trailer: PdfDict } {
    const entries = new Map<number, XrefEntry>();
    let firstSub = true;
    for (;;) {
        const t = lx.next();
        if (t.t === 'kw' && t.v === 'trailer') break;
        if (t.t === 'eof') throw new CSPdfError('SYNTAX_ERROR', 'A cross-reference table without "trailer".', { offset: t.start });
        if (t.t !== 'num') { o.warnings.add('XREF_ENTRY_INVALID', 'Unexpected text in a cross-reference table', { offset: t.start }); continue; }
        const c = lx.next();
        if (c.t !== 'num') throw new CSPdfError('SYNTAX_ERROR', 'A cross-reference subsection header without a count.', { offset: t.start });
        let start = t.v;
        // An entry takes at least 5 bytes ("0 0 n"): a count beyond what is left is a damaged header.
        let count = c.v;
        const fits = Math.floor((buf.length - lx.pos) / 5);
        if (count > fits) { o.warnings.add('XREF_ENTRY_INVALID', `A cross-reference subsection claims ${count} entries; at most ${fits} fit in the rest of the file`, { offset: t.start }); count = fits; }
        o.budget.checkObjects(entries.size + count);
        const rows: Array<{ off: number; gen: number; kind: string }> = [];
        for (let i = 0; i < count; i++) {
            const peek = lx.peek();
            if (peek.t === 'eof' || (peek.t === 'kw' && peek.v === 'trailer')) {
                o.warnings.add('XREF_ENTRY_INVALID', `A cross-reference subsection holds ${i} of its ${count} entries`, { offset: t.start });
                break;
            }
            const a = lx.next(), b = lx.next(), k = lx.next();
            if (a.t !== 'num' || b.t !== 'num' || k.t !== 'kw' || (k.v !== 'n' && k.v !== 'f')) {
                o.warnings.add('XREF_ENTRY_INVALID', `Cross-reference entry ${start + i} is malformed`, { offset: a.start });
                // Resynchronise: skip to the next line.
                lx.pos = a.start; while (lx.pos < buf.length && buf[lx.pos] !== 10 && buf[lx.pos] !== 13) lx.pos++;
                rows.push({ off: 0, gen: 0, kind: 'f' });
                continue;
            }
            rows.push({ off: a.v, gen: b.v, kind: k.v });
        }
        // A first subsection starting at 1 whose first entry is the free head (65535 f): it should start at 0.
        if (firstSub && start === 1 && rows[0]?.kind === 'f' && rows[0].gen === 65535) {
            o.warnings.add('XREF_SUBSECTION_SHIFTED', 'The first cross-reference subsection starts at 1 but holds object 0: read from 0', { offset: t.start });
            start = 0;
        }
        firstSub = false;
        rows.forEach((r, i) => {
            const n = start + i;
            if (entries.has(n)) return;
            entries.set(n, r.kind === 'n' ? { type: 'offset', offset: r.off, gen: r.gen } : { type: 'free' });
        });
    }
    const p = new CSPdfObjectParser(buf, lx.pos, o.warnings);
    const trailer = p.parseValue();
    if (!(trailer instanceof PdfDict)) throw new CSPdfError('SYNTAX_ERROR', 'The trailer is not a dictionary.', { offset: lx.pos });
    // Hybrid file: the /XRefStm stream holds the objects that are in object streams.
    const xs = trailer.get('XRefStm');
    if (typeof xs === 'number' && xs > 0 && xs < buf.length) {
        try {
            const obj = new CSPdfObjectParser(buf, 0, o.warnings).parseIndirect(xs);
            if (obj.value instanceof PdfStream) {
                const s = readXrefStream(obj.value, o, `${obj.num} ${obj.gen}`);
                for (const [n, e] of s.entries) { const cur = entries.get(n); if (!cur || cur.type === 'free') entries.set(n, e); }
            }
        } catch { o.warnings.add('XREF_ENTRY_INVALID', `The /XRefStm stream at ${xs} could not be read`, { offset: xs }); }
    }
    return { entries, trailer };
}

/** A cross-reference stream (§7.5.8): /W widths (big-endian), /Index (default [0 Size]), types 0/1/2. */
export function readXrefStream(s: PdfStream, o: { warnings: CSPdfWarnings; budget: CSPdfBudget }, ref: string): { entries: Map<number, XrefEntry>; trailer: PdfDict } {
    const d = s.dict;
    const W = d.get('W');
    if (!Array.isArray(W) || W.length < 3 || W.some((w) => typeof w !== 'number' || w < 0 || w > 8)) throw new CSPdfError('SYNTAX_ERROR', 'A cross-reference stream with a bad /W.', { objectRef: ref });
    const [w0, w1, w2] = W as number[];
    // Cross-reference streams are never encrypted.
    const data = decodeStream(s.raw, d, { warnings: o.warnings, budget: o.budget, objectRef: ref }).data;
    const size = d.number('Size') ?? 0;
    const idx = d.get('Index');
    const ranges: number[] = Array.isArray(idx) && idx.length >= 2 && idx.every((x) => typeof x === 'number') ? idx as number[] : [0, size];
    const entries = new Map<number, XrefEntry>();
    const rowLen = w0 + w1 + w2;
    let p = 0;
    const field = (w: number): number => { let v = 0; for (let i = 0; i < w; i++) v = v * 256 + (data[p++] ?? 0); return v; };
    for (let r = 0; r + 1 < ranges.length; r += 2) {
        const start = ranges[r], count = ranges[r + 1];
        o.budget.checkObjects(entries.size + count);
        for (let i = 0; i < count; i++) {
            if (p + rowLen > data.length) { o.warnings.add('XREF_ENTRY_INVALID', 'A cross-reference stream shorter than its /Index says', { objectRef: ref }); return { entries, trailer: d }; }
            const type = w0 === 0 ? 1 : field(w0);
            const f2 = field(w1), f3 = field(w2);
            const n = start + i;
            if (entries.has(n)) continue;
            if (type === 0) entries.set(n, { type: 'free' });
            else if (type === 1) entries.set(n, { type: 'offset', offset: f2, gen: w2 === 0 ? 0 : f3 });
            else if (type === 2) entries.set(n, { type: 'objstm', stream: f2, index: f3 });
            // Other types are reserved: treated as null objects (§7.5.8.3).
        }
    }
    return { entries, trailer: d };
}

export interface RecoveryResult { offsets: Map<number, { offset: number; gen: number }>; trailers: PdfDict[]; xrefStreams: number[] }

/** Scan the whole file for "n g obj" headers (the last definition wins) and every trailer. */
export function scanObjects(buf: Buffer, o: { warnings: CSPdfWarnings; budget: CSPdfBudget }): RecoveryResult {
    const offsets = new Map<number, { offset: number; gen: number }>();
    const trailers: PdfDict[] = [];
    const xrefStreams: number[] = [];
    const OBJ = Buffer.from('obj');
    const TRAILER = Buffer.from('trailer');
    let i = 0, n = 0;
    while ((i = buf.indexOf(OBJ, i)) >= 0) {
        if ((++n & 0xfff) === 0) o.budget.checkTime();
        const after = buf[i + 3];
        // "obj" as a whole keyword: preceded by white-space, followed by a delimiter or white-space (not "endobj").
        const before = buf[i - 1];
        if (!(before === 32 || before === 10 || before === 13 || before === 9 || before === 0 || before === 12) || (after !== undefined && !(after === 32 || after === 10 || after === 13 || after === 9 || after === 60 || after === 47 || after === 91 || after === 37 || after === 40))) { i += 3; continue; }
        // Back over "num ws gen ws".
        let j = i - 1;
        while (j >= 0 && (buf[j] === 32 || buf[j] === 10 || buf[j] === 13 || buf[j] === 9 || buf[j] === 0 || buf[j] === 12)) j--;
        let g = j; while (g >= 0 && buf[g] >= 48 && buf[g] <= 57) g--;
        if (g === j) { i += 3; continue; }
        let k = g; while (k >= 0 && (buf[k] === 32 || buf[k] === 10 || buf[k] === 13 || buf[k] === 9 || buf[k] === 0 || buf[k] === 12)) k--;
        if (k === g) { i += 3; continue; }
        let s = k; while (s >= 0 && buf[s] >= 48 && buf[s] <= 57) s--;
        if (s === k || (s >= 0 && !(buf[s] === 32 || buf[s] === 10 || buf[s] === 13 || buf[s] === 9 || buf[s] === 0 || buf[s] === 12 || buf[s] === 62 || buf[s] === 41 || buf[s] === 93 || buf[s] === 37))) { i += 3; continue; }
        const num = Number(buf.toString('latin1', s + 1, k + 1));
        const gen = Number(buf.toString('latin1', g + 1, j + 1));
        if (Number.isSafeInteger(num) && Number.isSafeInteger(gen) && gen < 65536) offsets.set(num, { offset: s + 1, gen });
        o.budget.checkObjects(offsets.size);
        i += 3;
    }
    let t = 0;
    while ((t = buf.indexOf(TRAILER, t)) >= 0) {
        try {
            const d = new CSPdfObjectParser(buf, t + TRAILER.length, o.warnings).parseValue();
            if (d instanceof PdfDict) trailers.push(d);
        } catch { /* skip */ }
        t += TRAILER.length;
    }
    // Cross-reference streams carry trailer keys too.
    const XREF = Buffer.from('/XRef');
    for (const [num, e] of offsets) {
        // Only objects whose dictionary mentions /XRef (looked for in the first bytes).
        const w = buf.indexOf(XREF, e.offset);
        if (w < 0 || w - e.offset > 2048) continue;
        try {
            const obj = new CSPdfObjectParser(buf, 0, new CSPdfWarnings()).parseIndirect(e.offset);
            if (obj.value instanceof PdfStream && obj.value.dict.name('Type') === 'XRef') { trailers.push(obj.value.dict); xrefStreams.push(num); }
        } catch { /* not readable */ }
    }
    return { offsets, trailers, xrefStreams };
}
