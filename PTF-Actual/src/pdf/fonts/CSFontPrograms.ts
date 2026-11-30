/**
 * Embedded font programs, read only as far as text extraction needs (glyph names, code → glyph, advance widths):
 *  - TrueType / OpenType (OpenType spec): table directory; cmap formats 0, 4, 6, 12; post formats 1, 2, 3; hmtx/hhea
 *    advances; head unitsPerEm; OS/2 weight; an OpenType wrapper around CFF ("OTTO") hands its CFF table on.
 *  - CFF (Adobe TN #5176): INDEX/DICT structures, charset formats 0/1/2, encoding formats 0/1 with supplements,
 *    whether it is CID-keyed (ROS).
 *  - Type 1 (Adobe Type 1 spec): the cleartext /Encoding (StandardEncoding or "dup code /name put" entries).
 * Every read is bounds-checked: a damaged program yields what could be read, never an exception out of here.
 */
import { CFF_STANDARD_STRINGS, MAC_GLYPH_NAMES } from './CSEncodings';

export interface TrueTypeInfo {
    numGlyphs: number;
    unitsPerEm: number;
    /** cmap subtables found: "platform,encoding" → code → glyph id. */
    cmaps: Map<string, Map<number, number>>;
    /** glyph id → name (post table). */
    glyphNames: string[];
    /** glyph id → advance width in font units. */
    advances: number[];
    weight?: number;
    /** An OpenType font with CFF outlines carries its CFF data here. */
    cff?: Buffer;
    /** GSUB read backwards: a substituted glyph → the glyphs it came from (single, alternate, ligature lookups). */
    gsubSources?: Map<number, number[]>;
}

const u16 = (b: Buffer, o: number) => (o + 2 <= b.length ? b.readUInt16BE(o) : 0);
const i16 = (b: Buffer, o: number) => (o + 2 <= b.length ? b.readInt16BE(o) : 0);
const u32 = (b: Buffer, o: number) => (o + 4 <= b.length ? b.readUInt32BE(o) : 0);

export function readTrueType(b: Buffer): TrueTypeInfo | null {
    try { return readTrueTypeUnsafe(b); } catch { return null; }
}

function readTrueTypeUnsafe(font: Buffer): TrueTypeInfo | null {
    let b = font;
    const tag0 = b.toString('latin1', 0, 4);
    // A TrueType collection: the first font.
    if (tag0 === 'ttcf') { const off = u32(b, 12); b = b.subarray(off); }
    const tag = b.toString('latin1', 0, 4);
    if (!(tag === '\x00\x01\x00\x00' || tag === 'true' || tag === 'OTTO' || tag === 'typ1')) return null;
    const n = u16(b, 4);
    const tables = new Map<string, { off: number; len: number }>();
    for (let i = 0; i < n && 12 + i * 16 + 16 <= b.length; i++) {
        const r = 12 + i * 16;
        const off = u32(b, r + 8), len = u32(b, r + 12);
        // Offsets are relative to the start of the font file (also inside a collection).
        const base = b === font ? 0 : font.length - b.length;
        if (off >= base && off - base + len <= b.length + base) tables.set(b.toString('latin1', r, r + 4), { off: off - (tag0 === 'ttcf' ? 0 : 0), len });
    }
    const tbl = (t: string) => { const x = tables.get(t); return x && x.off + x.len <= font.length ? font.subarray(x.off, x.off + x.len) : x && x.off < font.length ? font.subarray(x.off) : null; };
    const info: TrueTypeInfo = { numGlyphs: 0, unitsPerEm: 1000, cmaps: new Map(), glyphNames: [], advances: [] };
    const maxp = tbl('maxp'); if (maxp) info.numGlyphs = u16(maxp, 4);
    const head = tbl('head'); if (head) info.unitsPerEm = u16(head, 18) || 1000;
    const os2 = tbl('OS/2'); if (os2) info.weight = u16(os2, 4);
    const cff = tbl('CFF '); if (cff) info.cff = cff;
    const gsub = tbl('GSUB'); if (gsub) { try { info.gsubSources = readGsubSources(gsub); } catch { /* damaged: ignored */ } }
    // cmap
    const cmap = tbl('cmap');
    if (cmap) {
        const count = u16(cmap, 2);
        for (let i = 0; i < count; i++) {
            const pid = u16(cmap, 4 + i * 8), eid = u16(cmap, 6 + i * 8), off = u32(cmap, 8 + i * 8);
            const m = readCmapSubtable(cmap, off);
            if (m && !info.cmaps.has(`${pid},${eid}`)) info.cmaps.set(`${pid},${eid}`, m);
        }
    }
    // post
    const post = tbl('post');
    if (post) {
        const fmt = u32(post, 0);
        if (fmt === 0x00010000) info.glyphNames = MAC_GLYPH_NAMES.slice();
        else if (fmt === 0x00020000) {
            const ng = u16(post, 32);
            const idx: number[] = [];
            for (let i = 0; i < ng; i++) idx.push(u16(post, 34 + i * 2));
            const strings: string[] = [];
            let p = 34 + ng * 2;
            while (p < post.length) { const len = post[p]; strings.push(post.toString('latin1', p + 1, p + 1 + len)); p += 1 + len; }
            info.glyphNames = idx.map((k) => (k < 258 ? MAC_GLYPH_NAMES[k] : strings[k - 258] ?? ''));
        }
        // Format 3: no names.
    }
    // hmtx
    const hhea = tbl('hhea'), hmtx = tbl('hmtx');
    if (hhea && hmtx) {
        const nh = u16(hhea, 34);
        let last = 0;
        for (let i = 0; i < Math.max(nh, info.numGlyphs); i++) {
            if (i < nh) last = u16(hmtx, i * 4);
            info.advances.push(last);
        }
    }
    return info;
}

/** Coverage table (OpenType common table formats 1 and 2): coverage index → glyph id. */
function coverage(t: Buffer, off: number): number[] {
    const fmt = u16(t, off), out: number[] = [];
    if (fmt === 1) { const n = u16(t, off + 2); for (let i = 0; i < n && i < 65536; i++) out.push(u16(t, off + 4 + i * 2)); }
    else if (fmt === 2) {
        const n = u16(t, off + 2);
        for (let r = 0; r < n && r < 65536; r++) {
            const p = off + 4 + r * 6, start = u16(t, p), end = u16(t, p + 2), idx = u16(t, p + 4);
            for (let g = start; g <= end && g - start < 65536; g++) out[idx + (g - start)] = g;
        }
    }
    return out;
}

/**
 * GSUB (OpenType) read backwards for text extraction: single (1), alternate (3) and ligature (4) substitutions,
 * also inside extension lookups (7). The result: output glyph → source glyphs (one for 1/3, the components for 4).
 * The first source found is kept (fonts list the plain forms first).
 */
export function readGsubSources(t: Buffer): Map<number, number[]> {
    const out = new Map<number, number[]>();
    const add = (g: number, src: number[]) => { if (g && !out.has(g) && !(src.length === 1 && src[0] === g)) out.set(g, src); };
    const lookupList = u16(t, 8);
    const n = u16(t, lookupList);
    for (let i = 0; i < n && i < 4096; i++) {
        const lk = lookupList + u16(t, lookupList + 2 + i * 2);
        let type = u16(t, lk);
        const subCount = u16(t, lk + 4);
        for (let k = 0; k < subCount && k < 4096; k++) {
            let st = lk + u16(t, lk + 6 + k * 2);
            if (type === 7) { const ext = u16(t, st + 2); st = st + u32(t, st + 4); type = ext; }
            const fmt = u16(t, st);
            if (type === 1) {
                const cov = coverage(t, st + u16(t, st + 2));
                if (fmt === 1) { const delta = i16(t, st + 4); cov.forEach((g) => add((g + delta) & 0xffff, [g])); }
                else if (fmt === 2) cov.forEach((g, ci) => add(u16(t, st + 6 + ci * 2), [g]));
            } else if (type === 3 && fmt === 1) {
                const cov = coverage(t, st + u16(t, st + 2));
                cov.forEach((g, ci) => { const set = st + u16(t, st + 6 + ci * 2); const c = u16(t, set); for (let a = 0; a < c && a < 256; a++) add(u16(t, set + 2 + a * 2), [g]); });
            } else if (type === 4 && fmt === 1) {
                const cov = coverage(t, st + u16(t, st + 2));
                cov.forEach((first, ci) => {
                    const set = st + u16(t, st + 6 + ci * 2);
                    const lc = u16(t, set);
                    for (let l = 0; l < lc && l < 1024; l++) {
                        const lig = set + u16(t, set + 2 + l * 2);
                        const glyph = u16(t, lig), comps = u16(t, lig + 2);
                        const src = [first];
                        for (let c = 1; c < comps && c < 64; c++) src.push(u16(t, lig + 4 + (c - 1) * 2));
                        add(glyph, src);
                    }
                });
            }
            type = u16(t, lk); // restore after an extension
        }
    }
    return out;
}

/** The text of a glyph through its cmap reverse map, then GSUB sources (recursively, depth-limited). */
export function glyphText(gid: number, direct: (g: number) => string, gsub: Map<number, number[]> | undefined, depth = 0): string {
    const d = direct(gid);
    if (d || !gsub || depth > 8) return d;
    const src = gsub.get(gid);
    if (!src) return '';
    const parts = src.map((g) => glyphText(g, direct, gsub, depth + 1));
    return parts.every((p) => p) ? parts.join('') : '';
}

function readCmapSubtable(t: Buffer, off: number): Map<number, number> | null {
    if (off >= t.length) return null;
    const fmt = u16(t, off);
    const m = new Map<number, number>();
    switch (fmt) {
        case 0: for (let c = 0; c < 256; c++) { const g = t[off + 6 + c]; if (g) m.set(c, g); } return m;
        case 4: {
            const segX2 = u16(t, off + 6);
            const ends = off + 14, starts = ends + segX2 + 2, deltas = starts + segX2, ranges = deltas + segX2;
            for (let s = 0; s < segX2; s += 2) {
                const end = u16(t, ends + s), start = u16(t, starts + s), delta = i16(t, deltas + s), ro = u16(t, ranges + s);
                if (start > end) continue;
                for (let c = start; c <= end && c !== 0xffff; c++) {
                    let g: number;
                    if (ro === 0) g = (c + delta) & 0xffff;
                    else { const gi = ranges + s + ro + (c - start) * 2; g = u16(t, gi); if (g) g = (g + delta) & 0xffff; }
                    if (g) m.set(c, g);
                }
            }
            return m;
        }
        case 6: {
            const first = u16(t, off + 6), count = u16(t, off + 8);
            for (let i = 0; i < count; i++) { const g = u16(t, off + 10 + i * 2); if (g) m.set(first + i, g); }
            return m;
        }
        case 12: {
            const groups = u32(t, off + 12);
            for (let i = 0; i < groups && i < 100_000; i++) {
                const p = off + 16 + i * 12;
                const s = u32(t, p), e = u32(t, p + 4), g = u32(t, p + 8);
                for (let c = s; c <= e && c - s < 65536; c++) m.set(c, g + (c - s));
            }
            return m;
        }
        default: return null;
    }
}

// ---- CFF
export interface CffInfo {
    /** glyph id → name (name-keyed fonts). */
    glyphNames: string[];
    /** glyph id → CID (CID-keyed fonts). */
    gidToCid: number[];
    cidKeyed: boolean;
    /** code → glyph id from the font's own encoding (name-keyed; empty when it uses the standard encoding). */
    encoding: Map<number, number>;
    standardEncoding: boolean;
    numGlyphs: number;
    fontName: string;
}

function index(b: Buffer, p: number): { items: Buffer[]; end: number } {
    const count = u16(b, p);
    if (count === 0) return { items: [], end: p + 2 };
    const offSize = b[p + 2];
    if (offSize < 1 || offSize > 4) throw new Error('bad offSize');
    const readOff = (i: number) => { let v = 0; for (let k = 0; k < offSize; k++) v = v * 256 + b[p + 3 + i * offSize + k]; return v; };
    const dataStart = p + 3 + (count + 1) * offSize - 1;
    const items: Buffer[] = [];
    for (let i = 0; i < count; i++) {
        const s = dataStart + readOff(i), e = dataStart + readOff(i + 1);
        if (e < s || e > b.length) throw new Error('bad index');
        items.push(b.subarray(s, e));
    }
    return { items, end: dataStart + readOff(count) };
}

/** A CFF DICT: operator (12 x as 1200 + x) → operands. */
function dict(b: Buffer): Map<number, number[]> {
    const out = new Map<number, number[]>();
    let ops: number[] = [];
    let i = 0;
    while (i < b.length) {
        const v = b[i];
        if (v <= 21) {
            let op = v; i++;
            if (v === 12) { op = 1200 + b[i]; i++; }
            out.set(op, ops); ops = [];
        } else if (v === 28) { ops.push(b.readInt16BE(i + 1)); i += 3; }
        else if (v === 29) { ops.push(b.readInt32BE(i + 1)); i += 5; }
        else if (v === 30) {
            // A real number: nibbles.
            let s = ''; i++;
            const nib = '0123456789.EE?-';
            outer: for (; i < b.length; i++) {
                for (const n of [b[i] >> 4, b[i] & 15]) {
                    if (n === 15) { i++; break outer; }
                    s += n === 12 ? 'E-' : nib[n];
                }
            }
            ops.push(Number(s) || 0);
        } else if (v >= 32 && v <= 246) { ops.push(v - 139); i++; }
        else if (v >= 247 && v <= 250) { ops.push((v - 247) * 256 + b[i + 1] + 108); i += 2; }
        else if (v >= 251 && v <= 254) { ops.push(-(v - 251) * 256 - b[i + 1] - 108); i += 2; }
        else i++;
    }
    return out;
}

export function readCff(b: Buffer): CffInfo | null {
    try {
        const hdrSize = b[2];
        const names = index(b, hdrSize);
        const tops = index(b, names.end);
        const strings = index(b, tops.end);
        const sid = (n: number) => (n < CFF_STANDARD_STRINGS.length ? CFF_STANDARD_STRINGS[n] : n >= 391 ? strings.items[n - 391]?.toString('latin1') ?? '' : `sid${n}`);
        const top = dict(tops.items[0] ?? Buffer.alloc(0));
        const charStringsOff = top.get(17)?.[0];
        const nGlyphs = charStringsOff ? u16(b, charStringsOff) : 0;
        const cidKeyed = top.has(1230);
        const charsetOff = top.get(15)?.[0] ?? 0;
        const encodingOff = top.get(16)?.[0] ?? 0;
        const charset: number[] = [0]; // gid 0 is .notdef / CID 0
        if (charsetOff > 2) {
            const fmt = b[charsetOff];
            let p = charsetOff + 1;
            if (fmt === 0) { while (charset.length < nGlyphs && p + 1 < b.length) { charset.push(u16(b, p)); p += 2; } }
            else if (fmt === 1 || fmt === 2) {
                while (charset.length < nGlyphs && p < b.length) {
                    const first = u16(b, p); const left = fmt === 1 ? b[p + 2] : u16(b, p + 2);
                    p += fmt === 1 ? 3 : 4;
                    for (let k = 0; k <= left && charset.length < nGlyphs; k++) charset.push(first + k);
                }
            }
        } else {
            // Predefined charsets: ISOAdobe (0) is SIDs 1..228 in order; Expert sets are not resolved by name.
            for (let g = 1; g < nGlyphs; g++) charset.push(charsetOff === 0 && g < 229 ? g : 0);
        }
        const info: CffInfo = { glyphNames: [], gidToCid: [], cidKeyed, encoding: new Map(), standardEncoding: encodingOff === 0, numGlyphs: nGlyphs, fontName: names.items[0]?.toString('latin1') ?? '' };
        if (cidKeyed) info.gidToCid = charset;
        else info.glyphNames = charset.map((s, g) => (g === 0 ? '.notdef' : sid(s)));
        if (!cidKeyed && encodingOff > 1) {
            const fmt = b[encodingOff] & 0x7f, hasSupp = (b[encodingOff] & 0x80) !== 0;
            let p = encodingOff + 1;
            if (fmt === 0) { const n = b[p++]; for (let g = 1; g <= n; g++) info.encoding.set(b[p++], g); }
            else if (fmt === 1) {
                const nr = b[p++]; let g = 1;
                for (let r = 0; r < nr; r++) { const first = b[p], left = b[p + 1]; p += 2; for (let k = 0; k <= left; k++) info.encoding.set(first + k, g++); }
            }
            if (hasSupp) {
                const ns = b[p++];
                for (let k = 0; k < ns; k++) {
                    const code = b[p], s = u16(b, p + 1); p += 3;
                    const g = charset.indexOf(s);
                    if (g > 0) info.encoding.set(code, g);
                }
            }
        }
        return info;
    } catch { return null; }
}

// ---- Type 1 (cleartext part)
/** The built-in encoding of an embedded Type 1 program: null for StandardEncoding (or when it cannot be read). */
export function readType1Encoding(b: Buffer): Map<number, string> | null {
    const head = b.subarray(0, Math.min(b.length, 64 * 1024)).toString('latin1');
    const i = head.indexOf('/Encoding');
    if (i < 0) return null;
    const after = head.slice(i, i + 64);
    if (/\/Encoding\s+StandardEncoding\s+def/.test(after)) return null;
    const m = new Map<number, string>();
    const end = head.indexOf('readonly def', i) >= 0 ? head.indexOf('readonly def', i) : head.indexOf('eexec', i);
    const part = head.slice(i, end > 0 ? end : undefined);
    for (const x of part.matchAll(/dup\s+(\d+)\s*\/([^\s/\[\]{}()<>]+)\s+put/g)) m.set(Number(x[1]), x[2]);
    return m.size ? m : null;
}
