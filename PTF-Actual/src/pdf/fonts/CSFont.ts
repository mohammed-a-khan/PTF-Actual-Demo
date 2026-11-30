/**
 * Fonts (§9.5–9.10): a font dictionary becomes a CSFont that cuts a string's bytes into character codes and gives
 * each its Unicode text, its width and where the Unicode came from (unicodeSource):
 *
 *   toUnicode   the font's ToUnicode CMap
 *   cmap        a predefined UCS-2 / UTF-16 CMap (the code is the text)
 *   glyphName   the glyph name (encoding + /Differences, or the font program's names) via the Adobe Glyph List
 *   fontProgram the embedded font's own Unicode cmap
 *   unknown     nothing usable: U+FFFD
 *
 * Widths: /Widths (FirstChar..LastChar), /MissingWidth, the Core-14 metrics for standard fonts and their usual aliases,
 * the embedded font's advances; CID fonts /W and /DW (vertical /W2, /DW2). Type 3: /Widths × FontMatrix.
 */
import { CSPdfWarnings } from '../api/CSPdfErrors';
import { CORE14_METRICS } from '../data/core14-metrics.data';
import { CSObjectStore } from '../store/CSObjectStore';
import { PdfDict, PdfName, PdfPrimitive, PdfRef, PdfStream } from '../syntax/CSPdfObjects';
import { CSCMap, identityCMap, parseCMap } from './CSCMapParser';
import { Encoding, namedEncoding, STANDARD } from './CSEncodings';
import { CffInfo, glyphText, readCff, readTrueType, readType1Encoding, TrueTypeInfo } from './CSFontPrograms';
import { glyphNameToUnicode } from './CSGlyphNames';
import { textOf } from '../document/CSTextStrings';
import { collectionUnicode, CjkEncoding, predefinedCMap } from './CSCjk';

export type UnicodeSource = 'toUnicode' | 'cmap' | 'glyphName' | 'fontProgram' | 'unknown';

export interface DecodedGlyph {
    code: number;
    /** Bytes the code took (1 for simple fonts; 1–4 for Type 0). */
    bytes: number;
    unicode: string;
    src: UnicodeSource;
    /** Horizontal advance in text space units per 1 unit of font size (glyph width / 1000, or × FontMatrix for Type 3). */
    width: number;
    /** Tw applies: a single-byte code 32 (§9.3.3). */
    wordSpace: boolean;
    /** Vertical writing: the vertical advance and the position vector (text space, per unit of font size). */
    vertical?: { w1: number; vx: number; vy: number };
}

export interface FontInfo {
    id: string;
    baseFont: string;
    rawBaseFont: string;
    subtype: string;
    embedded: boolean;
    encoding: string | null;
    hasToUnicode: boolean;
    bold: boolean;
    italic: boolean;
    monospace: boolean;
    ascent: number;
    descent: number;
    unicodeQuality: 'exact' | 'inferred' | 'partial' | 'unknown';
}

/** Standard 14 names and the names their usual stand-ins use (§9.6.2.2, Annex D; Windows font names). */
function core14Name(base: string, flags: number, weightBold: boolean): string | null {
    const s = base.replace(/^[A-Z]{6}\+/, '');
    if (CORE14_METRICS[s]) return s;
    const lower = s.toLowerCase().replace(/[\s_-]/g, '');
    const bold = weightBold || /bold|black|heavy|semibold|demi/.test(lower);
    const italic = /italic|oblique/.test(lower) || (flags & 64) !== 0;
    const pick = (family: 'Helvetica' | 'Times' | 'Courier') => {
        if (family === 'Times') return bold && italic ? 'Times-BoldItalic' : bold ? 'Times-Bold' : italic ? 'Times-Italic' : 'Times-Roman';
        const o = family === 'Helvetica' ? 'Oblique' : 'Oblique';
        return bold && italic ? `${family}-Bold${o}` : bold ? `${family}-Bold` : italic ? `${family}-${o}` : family;
    };
    if (/^(helvetica|arial|liberationsans|arimo|nimbussans)/.test(lower)) return pick('Helvetica');
    if (/^(times|timesnewroman|liberationserif|tinos|nimbusroman)/.test(lower)) return pick('Times');
    if (/^(courier|couriernew|liberationmono|cousine|nimbusmono)/.test(lower)) return pick('Courier');
    if (/^symbol/.test(lower)) return 'Symbol';
    if (/^(zapfdingbats|dingbats)/.test(lower)) return 'ZapfDingbats';
    return null;
}

/** A ToUnicode value that is not well-formed UTF-16 (a lone surrogate: a producer bug) is not used. */
const wellFormed = (u: string) => !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(u);

const num = (v: PdfPrimitive | undefined, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export abstract class CSFont {
    info: FontInfo;
    /** For Type 3: glyph space → text space. Other fonts: [0.001 0 0 0.001 0 0]. */
    fontMatrix: number[] = [0.001, 0, 0, 0.001, 0, 0];
    vertical = false;
    protected toUnicode: CSCMap | null = null;
    private stats = { known: 0, unknown: 0 };
    /** Type 3 only: the glyph procedures and resources. */
    type3?: { charProcs: PdfDict | null; resources: PdfDict | null };

    constructor(protected readonly store: CSObjectStore, readonly dict: PdfDict, id: string, protected readonly warnings: CSPdfWarnings) {
        const raw = (() => { const b = store.get(dict, 'BaseFont'); return b instanceof PdfName ? b.name : ''; })();
        const subtype = dict.name('Subtype') ?? 'Unknown';
        this.info = { id, baseFont: raw.replace(/^[A-Z]{6}\+/, ''), rawBaseFont: raw, subtype, embedded: false, encoding: null, hasToUnicode: false,
            bold: false, italic: false, monospace: false, ascent: 0, descent: 0, unicodeQuality: 'unknown' };
        const tu = store.get(dict, 'ToUnicode');
        if (tu instanceof PdfStream) {
            try { this.toUnicode = parseCMap(store.decode(tu).data, warnings); this.info.hasToUnicode = this.toUnicode.unicode.size > 0 || this.toUnicode.identity; }
            catch (e) { warnings.add('UNEXPECTED_TOKEN', `Font ${id}: its ToUnicode CMap cannot be read (${(e as Error).message})`); }
        } else if (tu instanceof PdfName && /^Identity/.test(tu.name)) {
            // /ToUnicode /Identity-H: not a mapping (sometimes written instead of a CMap); ignored.
        }
    }

    abstract decode(bytes: Buffer): DecodedGlyph[];

    /** Record how a glyph's Unicode was found (for unicodeQuality). */
    protected count(g: DecodedGlyph): DecodedGlyph { if (g.src === 'unknown') this.stats.unknown++; else this.stats.known++; return g; }

    /** The font-level quality from what was decoded so far. */
    finishQuality(): FontInfo['unicodeQuality'] {
        const { known, unknown } = this.stats;
        this.info.unicodeQuality = known + unknown === 0 ? (this.info.hasToUnicode ? 'exact' : 'inferred')
            : unknown === 0 ? (this.info.hasToUnicode ? 'exact' : 'inferred') : known === 0 ? 'unknown' : 'partial';
        return this.info.unicodeQuality;
    }

    protected descriptorFacts(fd: PdfDict | null, core: string | null) {
        const flags = fd ? num(this.store.get(fd, 'Flags'), 0) : 0;
        const weight = fd ? num(this.store.get(fd, 'FontWeight'), 0) : 0;
        const angle = fd ? num(this.store.get(fd, 'ItalicAngle'), 0) : 0;
        const name = this.info.baseFont.toLowerCase();
        this.info.bold = weight >= 600 || (flags & (1 << 18)) !== 0 || /bold|black|heavy|semibold|demibold|,bold/.test(name);
        this.info.italic = (flags & (1 << 6)) !== 0 || angle !== 0 || /italic|oblique/.test(name);
        const afm = core ? CORE14_METRICS[core] : undefined;
        this.info.monospace = (flags & 1) !== 0 || !!afm?.fixedPitch;
        const asc = fd ? this.store.get(fd, 'Ascent') : undefined, desc = fd ? this.store.get(fd, 'Descent') : undefined;
        this.info.ascent = typeof asc === 'number' && asc !== 0 ? asc / 1000 : (afm?.ascent ?? 750) / 1000;
        this.info.descent = typeof desc === 'number' && desc !== 0 ? desc / 1000 : (afm?.descent ?? -250) / 1000;
        return flags;
    }

    protected program(fd: PdfDict | null): { tt?: TrueTypeInfo; cff?: CffInfo; type1?: Map<number, string> | null } {
        if (!fd) return {};
        const out: { tt?: TrueTypeInfo; cff?: CffInfo; type1?: Map<number, string> | null } = {};
        const read = (key: string) => { const s = this.store.get(fd, key); if (!(s instanceof PdfStream)) return null; try { return { data: this.store.decode(s).data, sub: s.dict.name('Subtype') }; } catch { return null; } };
        const f2 = read('FontFile2');
        if (f2) { this.info.embedded = true; out.tt = readTrueType(f2.data) ?? undefined; }
        const f3 = read('FontFile3');
        if (f3) {
            this.info.embedded = true;
            if (f3.sub === 'OpenType') { out.tt = readTrueType(f3.data) ?? undefined; if (out.tt?.cff) out.cff = readCff(out.tt.cff) ?? undefined; }
            else out.cff = readCff(f3.data) ?? undefined;
        }
        const f1 = read('FontFile');
        if (f1) { this.info.embedded = true; out.type1 = readType1Encoding(f1.data); }
        return out;
    }
}

// ---- Simple fonts: Type1, MMType1, TrueType, Type3
export class CSSimpleFont extends CSFont {
    private readonly names: Encoding = [];
    private readonly widths = new Map<number, number>();
    private missingWidth = 0;
    private core: string | null = null;
    private tt?: TrueTypeInfo;
    private cff?: CffInfo;
    private symbolic = false;

    constructor(store: CSObjectStore, dict: PdfDict, id: string, warnings: CSPdfWarnings) {
        super(store, dict, id, warnings);
        const sub = this.info.subtype;
        const fd = (() => { const d = store.get(dict, 'FontDescriptor'); return d instanceof PdfDict ? d : null; })();
        const flagsRaw = fd ? num(store.get(fd, 'Flags'), 0) : 0;
        this.core = sub === 'Type3' ? null : core14Name(this.info.rawBaseFont, flagsRaw, fd ? num(store.get(fd, 'FontWeight'), 0) >= 600 : false);
        const flags = this.descriptorFacts(fd, this.core);
        this.symbolic = (flags & 4) !== 0 && (flags & 32) === 0;
        const prog = this.program(fd);
        this.tt = prog.tt; this.cff = prog.cff;
        if (sub === 'Type3') {
            const fm = store.get(dict, 'FontMatrix');
            if (Array.isArray(fm) && fm.length === 6 && fm.every((x) => typeof x === 'number')) this.fontMatrix = fm as number[];
            const cp = store.get(dict, 'CharProcs'), res = store.get(dict, 'Resources');
            this.type3 = { charProcs: cp instanceof PdfDict ? cp : null, resources: res instanceof PdfDict ? res : null };
        }
        // Encoding: base, then /Differences.
        const enc = store.get(dict, 'Encoding');
        let base: Encoding | null = null;
        if (enc instanceof PdfName) { base = namedEncoding(enc.name); this.info.encoding = enc.name; }
        else if (enc instanceof PdfDict) { const be = enc.name('BaseEncoding'); base = namedEncoding(be); this.info.encoding = be ?? 'Differences'; }
        if (!base) base = this.builtinEncoding(prog.type1);
        for (let c = 0; c < 256; c++) if (base[c]) this.names[c] = base[c];
        if (enc instanceof PdfDict) {
            const diffs = store.get(enc, 'Differences');
            if (Array.isArray(diffs)) {
                let code = 0;
                for (const d of diffs) {
                    const v = store.resolve(d);
                    if (typeof v === 'number') code = Math.floor(v);
                    else if (v instanceof PdfName && code >= 0 && code < 256) this.names[code++] = v.name;
                }
            }
        }
        // Widths.
        const first = num(store.get(dict, 'FirstChar'), 0);
        const w = store.get(dict, 'Widths');
        if (Array.isArray(w)) w.forEach((x, i) => { const v = store.resolve(x); if (typeof v === 'number') this.widths.set(first + i, v); });
        if (fd) this.missingWidth = num(store.get(fd, 'MissingWidth'), 0);
    }

    /** No /Encoding: the font's own (embedded program, Symbol/ZapfDingbats metrics) or StandardEncoding. */
    private builtinEncoding(type1: Map<number, string> | null | undefined): Encoding {
        if (this.core === 'Symbol' || this.core === 'ZapfDingbats') return namedEncoding(this.core === 'Symbol' ? 'SymbolSetEncoding' : 'ZapfDingbatsEncoding')!;
        if (type1) { const e: Encoding = []; for (const [c, n] of type1) e[c] = n; return e; }
        if (this.cff && !this.cff.standardEncoding && this.cff.encoding.size) { const e: Encoding = []; for (const [c, g] of this.cff.encoding) e[c] = this.cff.glyphNames[g]; return e; }
        // A symbolic TrueType font has no names: its cmap is used directly.
        if (this.tt && this.symbolic) return [];
        return STANDARD;
    }

    private unicodeOf(code: number): { u: string; src: UnicodeSource } {
        const tu = this.toUnicode?.toUnicode(code, 1);
        if (tu !== undefined && tu !== '' && wellFormed(tu)) return { u: tu, src: 'toUnicode' };
        const name = this.names[code];
        if (name) { const u = glyphNameToUnicode(name); if (u) return { u, src: 'glyphName' }; }
        // The embedded font: a TrueType cmap (Unicode subtable reversed; symbolic 3,0 / 1,0 → post names).
        if (this.tt) {
            const gid = this.ttGlyph(code, name);
            if (gid) {
                const u = this.ttUnicodeOfGid(gid);
                if (u) return { u, src: 'fontProgram' };
            }
        }
        if (this.cff && name === undefined) {
            const g = this.cff.encoding.get(code);
            const n = g !== undefined ? this.cff.glyphNames[g] : undefined;
            const u = n ? glyphNameToUnicode(n) : '';
            if (u) return { u, src: 'fontProgram' };
        }
        return { u: '�', src: 'unknown' };
    }

    /** Code → glyph id in an embedded TrueType font (§9.6.6.4). */
    private ttGlyph(code: number, name: string | undefined): number {
        const t = this.tt!;
        const c30 = t.cmaps.get('3,0'), c10 = t.cmaps.get('1,0'), c31 = t.cmaps.get('3,1');
        if (c30) return c30.get(code) ?? c30.get(0xf000 + code) ?? c30.get(0xf100 + code) ?? c30.get(0xf200 + code) ?? 0;
        if (c10) return c10.get(code) ?? 0;
        if (c31 && name) { const u = glyphNameToUnicode(name); if (u) return c31.get(u.codePointAt(0)!) ?? 0; }
        if (c31) return c31.get(code) ?? 0;
        return 0;
    }

    private reverse31?: Map<number, string>;
    private ttUnicodeOfGid(gid: number): string {
        const t = this.tt!;
        if (!this.reverse31) {
            this.reverse31 = new Map();
            const m = t.cmaps.get('3,10') ?? t.cmaps.get('3,1') ?? t.cmaps.get('0,3') ?? t.cmaps.get('0,4');
            if (m) for (const [cp, g] of m) if (!this.reverse31.has(g)) this.reverse31.set(g, String.fromCodePoint(cp));
        }
        const direct = (g: number) => { const r = this.reverse31!.get(g); if (r) return r; const n = t.glyphNames[g]; return n ? glyphNameToUnicode(n) : ''; };
        return glyphText(gid, direct, t.gsubSources);
    }

    private widthOf(code: number): number {
        const w = this.widths.get(code);
        if (w !== undefined) return w;
        if (this.widths.size && this.missingWidth) return this.missingWidth;
        if (this.core) {
            const name = this.names[code];
            const afm = CORE14_METRICS[this.core];
            if (name && afm.widths[name] !== undefined) return afm.widths[name];
        }
        if (this.missingWidth) return this.missingWidth;
        if (this.tt && this.tt.advances.length) {
            const gid = this.ttGlyph(code, this.names[code]);
            if (gid && this.tt.advances[gid] !== undefined) return (this.tt.advances[gid] * 1000) / this.tt.unitsPerEm;
        }
        return 0;
    }

    decode(bytes: Buffer): DecodedGlyph[] {
        const out: DecodedGlyph[] = [];
        for (const code of bytes) {
            const { u, src } = this.unicodeOf(code);
            const w = this.widthOf(code);
            out.push(this.count({ code, bytes: 1, unicode: u, src, width: this.info.subtype === 'Type3' ? w * this.fontMatrix[0] : w / 1000, wordSpace: code === 32 }));
        }
        return out;
    }
}

// ---- Type 0 (composite) fonts
const UCS2 = /^Uni(?:JIS|GB|CNS|KS)-(?:UCS2|UTF16)(?:-HW)?-[HV]$/;

export class CSType0Font extends CSFont {
    private cmap: CSCMap;
    private ucs: 'UCS2' | 'UTF16' | null = null;
    private readonly w = new Map<number, number>();
    private readonly wRanges: Array<{ lo: number; hi: number; w: number }> = [];
    private dw = 1000;
    private readonly w2 = new Map<number, [number, number, number]>();
    private dw2: [number, number] = [880, -1000];
    private cidToGid: Buffer | null = null;
    private tt?: TrueTypeInfo;
    private cff?: CffInfo;
    private reverse?: Map<number, string>;
    collection: string | null = null;
    unknownCMap = false;
    private cjk: CjkEncoding | null = null;

    constructor(store: CSObjectStore, dict: PdfDict, id: string, warnings: CSPdfWarnings) {
        super(store, dict, id, warnings);
        const enc = store.get(dict, 'Encoding');
        if (enc instanceof PdfName) {
            this.info.encoding = enc.name;
            if (enc.name === 'Identity-H' || enc.name === 'Identity-V') this.cmap = identityCMap(enc.name.endsWith('V'));
            else if (UCS2.test(enc.name)) {
                this.ucs = enc.name.includes('UTF16') ? 'UTF16' : 'UCS2';
                this.cmap = identityCMap(enc.name.endsWith('V'));
                if (this.ucs === 'UTF16') this.cmap.codespace = [{ bytes: 2, low: 0, high: 0xd7ff }, { bytes: 2, low: 0xe000, high: 0xffff }, { bytes: 4, low: 0xd800dc00, high: 0xdbffdfff }];
            } else {
                // A predefined legacy CMap (Shift-JIS, GBK, Big5, UHC …) from the CJK tables.
                this.cmap = identityCMap(enc.name.endsWith('-V'));
                this.cjk = predefinedCMap(enc.name);
                if (this.cjk) this.cmap.vertical = this.cjk.vertical;
                else { this.unknownCMap = true; warnings.add('UNEXPECTED_TOKEN', `Font ${id}: the predefined CMap ${enc.name} is not known; codes are read as 2-byte CIDs`); }
            }
        } else if (enc instanceof PdfStream) {
            this.cmap = parseCMap(store.decode(enc).data, warnings);
            this.info.encoding = this.cmap.name || 'embedded CMap';
            const use = store.get(enc.dict, 'UseCMap');
            if (use instanceof PdfName && /^Identity/.test(use.name)) this.cmap.identity = true;
        } else { this.cmap = identityCMap(false); this.info.encoding = null; }
        this.vertical = this.cmap.vertical;
        const kids = store.get(dict, 'DescendantFonts');
        const cid = Array.isArray(kids) ? store.resolve(kids[0]) : undefined;
        const cd = cid instanceof PdfDict ? cid : new PdfDict();
        const sysInfo = store.get(cd, 'CIDSystemInfo');
        if (sysInfo instanceof PdfDict) {
            this.collection = `${textOf(store.get(sysInfo, 'Registry')) ?? ''}-${textOf(store.get(sysInfo, 'Ordering')) ?? ''}`;
        }
        const ordering = this.collection?.replace(/^Adobe-/, '') ?? this.cjk?.ordering ?? '';
        this.collectionUnicode = collectionUnicode(this.cjk?.ordering ?? ordering);
        const fd = (() => { const d = store.get(cd, 'FontDescriptor'); return d instanceof PdfDict ? d : null; })();
        this.descriptorFacts(fd, null);
        const prog = this.program(fd);
        this.tt = prog.tt; this.cff = prog.cff;
        this.dw = num(store.get(cd, 'DW'), 1000);
        const W = store.get(cd, 'W');
        if (Array.isArray(W)) {
            for (let i = 0; i < W.length;) {
                const a = store.resolve(W[i]), b = store.resolve(W[i + 1]);
                if (typeof a !== 'number') { i++; continue; }
                if (Array.isArray(b)) { b.forEach((x, k) => { const v = store.resolve(x); if (typeof v === 'number') this.w.set(a + k, v); }); i += 2; }
                else { const c = store.resolve(W[i + 2]); if (typeof b === 'number' && typeof c === 'number') this.wRanges.push({ lo: a, hi: b, w: c }); i += 3; }
            }
        }
        const DW2 = store.get(cd, 'DW2');
        if (Array.isArray(DW2) && DW2.length === 2 && DW2.every((x) => typeof x === 'number')) this.dw2 = DW2 as [number, number];
        const W2 = store.get(cd, 'W2');
        if (Array.isArray(W2)) {
            for (let i = 0; i < W2.length;) {
                const a = store.resolve(W2[i]), b = store.resolve(W2[i + 1]);
                if (typeof a !== 'number') { i++; continue; }
                if (Array.isArray(b)) { for (let k = 0; k + 2 < b.length + 0 && k / 3 < 65536; k += 3) this.w2.set(a + k / 3, [num(store.resolve(b[k]), 0), num(store.resolve(b[k + 1]), 0), num(store.resolve(b[k + 2]), 0)]); i += 2; }
                else { const [w1, vx, vy] = [W2[i + 2], W2[i + 3], W2[i + 4]].map((x) => num(store.resolve(x), 0)); if (typeof b === 'number') for (let c = a; c <= b && c - a < 65536; c++) this.w2.set(c, [w1, vx, vy]); i += 5; }
            }
        }
        const map = store.get(cd, 'CIDToGIDMap');
        if (map instanceof PdfStream) { try { this.cidToGid = store.decode(map).data; } catch { /* identity */ } }
    }

    private width(cid: number): number {
        const w = this.w.get(cid);
        if (w !== undefined) return w;
        for (const r of this.wRanges) if (cid >= r.lo && cid <= r.hi) return r.w;
        return this.dw;
    }

    private gid(cid: number): number {
        if (this.cidToGid) { const i = cid * 2; return i + 1 < this.cidToGid.length ? (this.cidToGid[i] << 8) | this.cidToGid[i + 1] : 0; }
        if (this.cff?.cidKeyed) { const g = this.cff.gidToCid.indexOf(cid); return g < 0 ? 0 : g; }
        return cid;
    }

    private fromProgram(cid: number): string {
        const g = this.gid(cid);
        if (this.tt) {
            if (!this.reverse) {
                this.reverse = new Map();
                const m = this.tt.cmaps.get('3,10') ?? this.tt.cmaps.get('3,1') ?? this.tt.cmaps.get('0,3') ?? this.tt.cmaps.get('0,4');
                if (m) for (const [cp, gg] of m) if (!this.reverse.has(gg) && cp !== 0xfffd) this.reverse.set(gg, String.fromCodePoint(cp));
            }
            const tt = this.tt, rev = this.reverse;
            const direct = (gg: number) => { const r = rev.get(gg); if (r) return r; const n = tt.glyphNames[gg]; return n ? glyphNameToUnicode(n) : ''; };
            const u = glyphText(g, direct, tt.gsubSources);
            if (u) return u;
        }
        if (this.cff && !this.cff.cidKeyed) { const n = this.cff.glyphNames[g]; if (n) return glyphNameToUnicode(n); }
        return '';
    }

    /** A hook for the CJK layer: CID → Unicode through the CID collection (Adobe-Japan1, -GB1, -CNS1, -Korea1). */
    collectionUnicode: ((cid: number) => string | undefined) | null = null;

    decode(bytes: Buffer): DecodedGlyph[] {
        const out: DecodedGlyph[] = [];
        for (const { code, bytes: n } of this.cjk ? cjkCodes(bytes, this.cjk.lead) : this.cmap.codes(bytes)) {
            const cid = this.cjk ? this.cjk.toCid(code) ?? 0 : this.cmap.toCid(code, n) ?? (this.ucs ? 0 : code);
            let u: string | undefined, src: UnicodeSource = 'unknown';
            const tu = this.toUnicode?.toUnicode(code, n);
            if (tu !== undefined && tu !== '' && wellFormed(tu)) { u = tu; src = 'toUnicode'; }
            else if (this.ucs) { u = n === 4 ? String.fromCharCode(code >>> 16, code & 0xffff) : String.fromCharCode(code); src = 'cmap'; }
            else {
                const p = this.fromProgram(cid);
                if (p) { u = p; src = 'fontProgram'; }
                else { const c = this.collectionUnicode?.(cid); if (c) { u = c; src = 'cmap'; } }
            }
            const g: DecodedGlyph = { code, bytes: n, unicode: u ?? '�', src, width: this.width(cid) / 1000, wordSpace: n === 1 && code === 32 };
            if (this.vertical) {
                const v = this.w2.get(cid);
                const w1 = v ? v[0] : this.dw2[1];
                const vx = v ? v[1] : this.width(cid) / 2, vy = v ? v[2] : this.dw2[0];
                g.vertical = { w1: w1 / 1000, vx: vx / 1000, vy: vy / 1000 };
            }
            out.push(this.count(g));
        }
        return out;
    }
}

/** Cut a legacy-encoded byte string: a lead byte starts a 2-byte code. */
function* cjkCodes(b: Buffer, lead: Set<number>): Generator<{ code: number; bytes: number }> {
    for (let i = 0; i < b.length;) {
        if (lead.has(b[i]) && i + 1 < b.length) { yield { code: (b[i] << 8) | b[i + 1], bytes: 2 }; i += 2; }
        else { yield { code: b[i], bytes: 1 }; i += 1; }
    }
}

/** Fonts are built once per dictionary (by reference when indirect) and cached. */
export class CSFontFactory {
    private readonly cache = new Map<string, CSFont>();
    private readonly byDict = new Map<PdfDict, CSFont>();
    private n = 0;
    constructor(private readonly store: CSObjectStore, private readonly warnings: CSPdfWarnings) {}

    get(v: PdfPrimitive | undefined): CSFont | null {
        const key = v instanceof PdfRef ? v.key : null;
        if (key && this.cache.has(key)) return this.cache.get(key)!;
        const d = this.store.resolve(v);
        if (!(d instanceof PdfDict)) return null;
        if (this.byDict.has(d)) return this.byDict.get(d)!;
        const id = `F${++this.n}`;
        let f: CSFont;
        try { f = d.name('Subtype') === 'Type0' ? new CSType0Font(this.store, d, id, this.warnings) : new CSSimpleFont(this.store, d, id, this.warnings); }
        catch (e) {
            if ((e as { code?: string }).code === 'LIMIT_EXCEEDED') throw e;
            this.warnings.add('UNEXPECTED_TOKEN', `Font ${key ?? id} cannot be read (${(e as Error).message}); its text is reported as unknown`);
            f = new CSSimpleFont(this.store, new PdfDict(), id, this.warnings);
        }
        if (key) this.cache.set(key, f);
        this.byDict.set(d, f);
        return f;
    }

    all(): CSFont[] { return [...this.byDict.values()]; }
}
