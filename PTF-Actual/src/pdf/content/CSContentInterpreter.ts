/**
 * The content interpreter (L4, §8 and §9): runs a page's content streams and emits glyphs, path pieces and image
 * placements in user space (PDF points, origin bottom-left).
 *
 *  - Graphics state: q Q cm w J j M d ri i gs (line width and the extended state's font / line width).
 *  - Colour: CS cs SC SCN sc scn G g RG rg K k → an RGB hex (DeviceGray/RGB/CMYK, ICCBased by its N, Indexed, Cal*,
 *    Separation/DeviceN through a Type 2 tint function or a grey approximation; patterns have no single colour).
 *  - Text: BT ET Tc Tw Tz TL Tf Tr Ts Td TD Tm T* Tj TJ ' " — each glyph placed by §9.4.4:
 *      Trm = [Tfs·Th 0 0 Tfs 0 Trise] × Tm × CTM
 *      tx = ((w0 − Tj/1000)·Tfs + Tc + Tw)·Th   (Tw only for a single-byte code 32), vertical: ty = (w1 − Tj/1000)·Tfs + Tc + Tw
 *  - Paths: m l c v y h re, painted by S s f F f* B B* b b* (n discards; W W* only clip): stroked segments, filled rectangles.
 *  - XObjects: Do runs Form XObjects (their /Matrix, their /Resources or the parent's; a recursion guard) and records
 *    images (placement, filter, size). Inline images (BI ID EI) are skipped safely and recorded.
 *  - Marked content: BMC BDC EMC (MCID, /ActualText), MP DP; BX EX: unknown operators inside are ignored.
 */
import { CSPdfError, CSPdfWarnings } from '../api/CSPdfErrors';
import { CSPdfBudget } from '../api/CSPdfOptions';
import { textOf } from '../document/CSTextStrings';
import { CSFont, CSFontFactory, UnicodeSource } from '../fonts/CSFont';
import { CSObjectStore } from '../store/CSObjectStore';
import { CSPdfObjectParser } from '../syntax/CSPdfObjectParser';
import { PdfDict, PdfKeyword, PdfName, PdfPrimitive, PdfRef, PdfStream, PdfString } from '../syntax/CSPdfObjects';

export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** m × n (row vectors, as in §8.3.4). */
export const mul = (m: Matrix, n: Matrix): Matrix => [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
export const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export interface CSGlyph {
    /** Unicode text of the glyph (U+FFFD when unknown). */
    u: string;
    code: number;
    src: UnicodeSource;
    /** Baseline origin, user space. */
    x: number; y: number;
    /** The glyph's own advance (width) along the baseline, user space. */
    adv: number;
    /** Effective font size: |Trm column 2| (§9.4.4). */
    fs: number;
    /** Baseline direction in degrees (0 = left to right). */
    rot: number;
    fontId: string;
    color: string | null;
    renderMode: number;
    mcid: number | null;
    actualText: string | null;
    /** Which /ActualText span the glyph belongs to (a counter per page), so its text is emitted once per span. */
    actualId?: number;
    /** Trm of the glyph. */
    m: Matrix;
    vertical?: boolean;
    /** Which text-showing operator (Tj, TJ, ', ") drew the glyph: a counter per page. */
    op: number;
}

export interface CSPathPiece { x1: number; y1: number; x2: number; y2: number; width: number; color: string | null }
export interface CSFillRect { x: number; y: number; w: number; h: number; color: string | null }
export interface CSImagePlacement { x: number; y: number; w: number; h: number; filter: string | null; bpc: number | null; pxW: number | null; pxH: number | null; inline: boolean }

export interface PageContent { glyphs: CSGlyph[]; strokes: CSPathPiece[]; fills: CSFillRect[]; images: CSImagePlacement[] }

interface ColorState { space: ColorSpace; comps: number[] }
type ColorSpace = { kind: 'gray' | 'rgb' | 'cmyk' | 'lab' | 'pattern' | 'unknown'; n: number }
    | { kind: 'indexed'; n: 1; base: ColorSpace; hival: number; lookup: Buffer }
    | { kind: 'separation'; n: number; alt: ColorSpace; tint: ((t: number[]) => number[]) | null };

interface GState {
    ctm: Matrix; lineWidth: number; fill: ColorState; stroke: ColorState;
    font: CSFont | null; fontSize: number; charSpace: number; wordSpace: number; hScale: number; leading: number; rise: number; renderMode: number;
}

const GRAY: ColorSpace = { kind: 'gray', n: 1 };
const RGB: ColorSpace = { kind: 'rgb', n: 3 };
const CMYK: ColorSpace = { kind: 'cmyk', n: 4 };

const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((c) => Math.round(clamp01(c) * 255).toString(16).padStart(2, '0')).join('')}`;

export function colorToHex(c: ColorState, depth = 0): string | null {
    const s = c.space, v = c.comps;
    if (depth > 4) return null;
    switch (s.kind) {
        case 'gray': return hex(v[0] ?? 0, v[0] ?? 0, v[0] ?? 0);
        case 'rgb': return hex(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0);
        case 'cmyk': { const [cy = 0, m = 0, y = 0, k = 0] = v; return hex((1 - cy) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)); }
        case 'indexed': {
            const i = Math.max(0, Math.min(s.hival, Math.round(v[0] ?? 0)));
            const n = s.base.n;
            const comps = Array.from({ length: n }, (_, k) => (s.lookup[i * n + k] ?? 0) / 255);
            return colorToHex({ space: s.base, comps }, depth + 1);
        }
        case 'separation': {
            if (s.tint) { try { return colorToHex({ space: s.alt, comps: s.tint(v) }, depth + 1); } catch { /* fall through */ } }
            const t = v.reduce((a, b) => Math.max(a, b), 0);
            return hex(1 - t, 1 - t, 1 - t);
        }
        default: return null;
    }
}

export class CSContentInterpreter {
    readonly out: PageContent = { glyphs: [], strokes: [], fills: [], images: [] };
    private gs: GState;
    private readonly stack: GState[] = [];
    private tm: Matrix = IDENTITY;
    private tlm: Matrix = IDENTITY;
    private readonly marked: Array<{ mcid: number | null; actualText: string | null; id?: number }> = [];
    private actualSeq = 0;
    private readonly formStack = new Set<string>();
    private ops = 0;
    private showOp = 0;
    private inTJ = false;
    // The current path, in user space.
    private path: Array<{ pts: Array<[number, number]>; closed: boolean; rect?: boolean }> = [];

    constructor(private readonly store: CSObjectStore, private readonly fonts: CSFontFactory, private readonly warnings: CSPdfWarnings,
        private readonly budget: CSPdfBudget, private readonly page: number, base: Matrix = IDENTITY) {
        this.gs = { ctm: base, lineWidth: 1, fill: { space: GRAY, comps: [0] }, stroke: { space: GRAY, comps: [0] }, font: null, fontSize: 0,
            charSpace: 0, wordSpace: 0, hScale: 1, leading: 0, rise: 0, renderMode: 0 };
    }

    /** Run one or more content streams (a page's /Contents array is one stream, joined). */
    run(data: Buffer, resources: PdfDict | null, depth = 0): void {
        const p = new CSPdfObjectParser(data, 0, new CSPdfWarnings(), 64);
        const operands: PdfPrimitive[] = [];
        let compat = 0;
        for (;;) {
            let o: ReturnType<CSPdfObjectParser['parseObject']>;
            try { o = p.parseObject(); } catch (e) { if (e instanceof CSPdfError && e.code === 'LIMIT_EXCEEDED' && (e as { limit?: string }).limit !== 'maxDepth') throw e; operands.length = 0; continue; }
            if (o === undefined) break;
            if (!(o instanceof PdfKeyword)) { if (operands.length < 64) operands.push(o); continue; }
            if ((++this.ops & 0x3ff) === 0) this.budget.checkTime();
            const op = o.word;
            if (op === 'BI') { this.inlineImage(p, data); operands.length = 0; continue; }
            if (op === 'BX') compat++;
            else if (op === 'EX') compat = Math.max(0, compat - 1);
            try { this.op(op, operands, resources, depth, compat > 0); }
            catch (e) {
                if (e instanceof CSPdfError && e.code === 'LIMIT_EXCEEDED') throw e;
                this.warnings.add('UNEXPECTED_TOKEN', `Operator ${op}: ${(e as Error).message}`, { page: this.page });
            }
            operands.length = 0;
        }
    }

    private n(v: PdfPrimitive | undefined, d = 0): number { return typeof v === 'number' && Number.isFinite(v) ? v : d; }

    private op(op: string, a: PdfPrimitive[], res: PdfDict | null, depth: number, compat: boolean): void {
        const g = this.gs;
        const num = (i: number, d = 0) => this.n(a[i], d);
        switch (op) {
            // Graphics state
            case 'q': this.stack.push({ ...g, fill: { ...g.fill, comps: [...g.fill.comps] }, stroke: { ...g.stroke, comps: [...g.stroke.comps] } }); if (this.stack.length > 256) this.stack.shift(); return;
            case 'Q': if (this.stack.length) this.gs = this.stack.pop()!; return;
            case 'cm': if (a.length >= 6) g.ctm = mul([num(0), num(1), num(2), num(3), num(4), num(5)], g.ctm); return;
            case 'w': g.lineWidth = num(0, 1); return;
            case 'J': case 'j': case 'M': case 'd': case 'ri': case 'i': return;
            case 'gs': return this.extGState(a[0], res);
            // Colour
            case 'g': g.fill = { space: GRAY, comps: [num(0)] }; return;
            case 'G': g.stroke = { space: GRAY, comps: [num(0)] }; return;
            case 'rg': g.fill = { space: RGB, comps: [num(0), num(1), num(2)] }; return;
            case 'RG': g.stroke = { space: RGB, comps: [num(0), num(1), num(2)] }; return;
            case 'k': g.fill = { space: CMYK, comps: [num(0), num(1), num(2), num(3)] }; return;
            case 'K': g.stroke = { space: CMYK, comps: [num(0), num(1), num(2), num(3)] }; return;
            case 'cs': case 'CS': {
                const space = this.colorSpace(a[0], res);
                const init = space.kind === 'cmyk' ? [0, 0, 0, 1] : space.kind === 'separation' ? new Array(space.n).fill(1) : new Array(space.n).fill(0);
                if (op === 'cs') g.fill = { space, comps: init }; else g.stroke = { space, comps: init };
                return;
            }
            case 'sc': case 'scn': g.fill = { space: g.fill.space, comps: a.filter((x): x is number => typeof x === 'number') }; return;
            case 'SC': case 'SCN': g.stroke = { space: g.stroke.space, comps: a.filter((x): x is number => typeof x === 'number') }; return;
            // Text state
            case 'BT': this.tm = IDENTITY; this.tlm = IDENTITY; return;
            case 'ET': return;
            case 'Tc': g.charSpace = num(0); return;
            case 'Tw': g.wordSpace = num(0); return;
            case 'Tz': g.hScale = num(0, 100) / 100; return;
            case 'TL': g.leading = num(0); return;
            case 'Ts': g.rise = num(0); return;
            case 'Tr': g.renderMode = Math.max(0, Math.min(7, Math.floor(num(0)))); return;
            case 'Tf': {
                const fr = res ? this.store.get(res, 'Font') : undefined;
                const fd = fr instanceof PdfDict && a[0] instanceof PdfName ? fr.get(a[0].name) : undefined;
                g.font = fd !== undefined ? this.fonts.get(fd) : null;
                if (!g.font) this.warnings.add('UNEXPECTED_TOKEN', `Font ${a[0] instanceof PdfName ? `/${a[0].name}` : '?'} is not in the page resources`, { page: this.page });
                g.fontSize = num(1);
                return;
            }
            case 'Td': this.tlm = mul([1, 0, 0, 1, num(0), num(1)], this.tlm); this.tm = this.tlm; return;
            case 'TD': g.leading = -num(1); this.tlm = mul([1, 0, 0, 1, num(0), num(1)], this.tlm); this.tm = this.tlm; return;
            case 'Tm': if (a.length >= 6) { this.tlm = [num(0), num(1), num(2), num(3), num(4), num(5)]; this.tm = this.tlm; } return;
            case 'T*': this.nextLine(); return;
            case 'Tj': if (a[0] instanceof PdfString) this.show(a[0].bytes); return;
            case "'": this.nextLine(); if (a[0] instanceof PdfString) this.show(a[0].bytes); return;
            case '"': g.wordSpace = num(0); g.charSpace = num(1); this.nextLine(); if (a[2] instanceof PdfString) this.show(a[2].bytes); return;
            case 'TJ': {
                const arr = a[0];
                if (!Array.isArray(arr)) return;
                this.inTJ = true;
                const first = ++this.showOp;
                for (const x of arr) {
                    if (x instanceof PdfString) this.show(x.bytes);
                    else if (typeof x === 'number') this.adjust(x);
                }
                this.inTJ = false;
                void first;
                return;
            }
            // Paths
            case 'm': this.path.push({ pts: [this.pt(num(0), num(1))], closed: false }); return;
            case 'l': { const s = this.path[this.path.length - 1]; if (s) s.pts.push(this.pt(num(0), num(1))); return; }
            case 'c': { const s = this.path[this.path.length - 1]; if (s) s.pts.push(this.pt(num(4), num(5))); return; }
            case 'v': case 'y': { const s = this.path[this.path.length - 1]; if (s) s.pts.push(this.pt(num(2), num(3))); return; }
            case 'h': { const s = this.path[this.path.length - 1]; if (s) s.closed = true; return; }
            case 're': {
                const x = num(0), y = num(1), w = num(2), h = num(3);
                this.path.push({ pts: [this.pt(x, y), this.pt(x + w, y), this.pt(x + w, y + h), this.pt(x, y + h)], closed: true, rect: true });
                return;
            }
            case 'S': case 's': if (op === 's') this.closeLast(); this.paint(true, false); return;
            case 'f': case 'F': case 'f*': this.paint(false, true); return;
            case 'B': case 'B*': this.paint(true, true); return;
            case 'b': case 'b*': this.closeLast(); this.paint(true, true); return;
            case 'n': this.path = []; return;
            case 'W': case 'W*': return;
            // XObjects, marked content
            case 'Do': return this.xobject(a[0], res, depth);
            case 'BMC': this.marked.push({ mcid: null, actualText: null }); return;
            case 'BDC': {
                let props: PdfPrimitive | undefined = a[1];
                if (props instanceof PdfName && res) { const pr = this.store.get(res, 'Properties'); props = pr instanceof PdfDict ? this.store.get(pr, props.name) : undefined; }
                const d = this.store.resolve(props);
                const mcid = d instanceof PdfDict ? this.store.get(d, 'MCID') : undefined;
                const at = d instanceof PdfDict ? textOf(this.store.get(d, 'ActualText')) : null;
                this.marked.push({ mcid: typeof mcid === 'number' ? mcid : null, actualText: at, ...(at !== null ? { id: ++this.actualSeq } : {}) });
                return;
            }
            case 'EMC': this.marked.pop(); return;
            case 'MP': case 'DP': case 'BX': case 'EX': case 'd0': case 'd1': case 'sh': case 'EI': case 'ID': return;
            default:
                if (!compat) this.warnings.add('UNEXPECTED_TOKEN', `Unknown operator "${op.slice(0, 20)}"`, { page: this.page });
        }
    }

    private nextLine() { this.tlm = mul([1, 0, 0, 1, 0, -this.gs.leading], this.tlm); this.tm = this.tlm; }

    private pt(x: number, y: number): [number, number] { return apply(this.gs.ctm, x, y); }
    private closeLast() { const s = this.path[this.path.length - 1]; if (s) s.closed = true; }

    /** Text space displacement by a TJ number (thousandths of a unit of text space, scaled by font size). */
    private adjust(n: number) {
        const g = this.gs;
        const d = (-n / 1000) * g.fontSize;
        if (g.font?.vertical) this.tm = mul([1, 0, 0, 1, 0, d], this.tm);
        else this.tm = mul([1, 0, 0, 1, d * g.hScale, 0], this.tm);
    }

    private show(bytes: Buffer) {
        const g = this.gs;
        const font = g.font;
        if (!font) return;
        const mc = [...this.marked].reverse();
        const mcid = mc.find((m) => m.mcid !== null)?.mcid ?? null;
        const am = mc.find((m) => m.actualText !== null);
        const actualText = am?.actualText ?? null;
        const fm = font.fontMatrix;
        const type3Scale = font.info.subtype === 'Type3' ? Math.hypot(fm[2], fm[3]) / 0.001 : 1;
        const color = colorToHex(g.renderMode === 1 || g.renderMode === 5 ? g.stroke : g.fill);
        const op = this.inTJ ? this.showOp : ++this.showOp;
        for (const d of font.decode(bytes)) {
            const trm = mul(mul([g.fontSize * g.hScale, 0, 0, g.fontSize, 0, g.rise], this.tm), g.ctm);
            let ox = 0, oy = 0;
            if (font.vertical && d.vertical) { ox = -d.vertical.vx; oy = -d.vertical.vy; }
            const [x, y] = apply(trm, ox, oy);
            const fs = Math.hypot(trm[2], trm[3]) * type3Scale;
            const adv = Math.hypot(trm[0], trm[1]) * (font.vertical && d.vertical ? Math.abs(d.vertical.w1) : d.width);
            this.out.glyphs.push({ u: d.unicode, code: d.code, src: d.src, x, y, adv, fs, rot: Math.atan2(trm[1], trm[0]) * 180 / Math.PI,
                fontId: font.info.id, color, renderMode: g.renderMode, mcid, actualText, ...(am?.id !== undefined ? { actualId: am.id } : {}), m: trm, op, ...(font.vertical ? { vertical: true } : {}) });
            const tw = d.wordSpace ? g.wordSpace : 0;
            if (font.vertical && d.vertical) this.tm = mul([1, 0, 0, 1, 0, d.vertical.w1 * g.fontSize + g.charSpace + tw], this.tm);
            else this.tm = mul([1, 0, 0, 1, (d.width * g.fontSize + g.charSpace + tw) * g.hScale, 0], this.tm);
        }
    }

    private paint(stroke: boolean, fill: boolean) {
        const g = this.gs;
        const lw = g.lineWidth * Math.sqrt(Math.abs(g.ctm[0] * g.ctm[3] - g.ctm[1] * g.ctm[2]));
        if (stroke) {
            const color = colorToHex(g.stroke);
            for (const s of this.path) {
                const pts = s.closed ? [...s.pts, s.pts[0]] : s.pts;
                for (let i = 1; i < pts.length; i++) this.out.strokes.push({ x1: pts[i - 1][0], y1: pts[i - 1][1], x2: pts[i][0], y2: pts[i][1], width: lw, color });
            }
        }
        if (fill) {
            const color = colorToHex(g.fill);
            for (const s of this.path) {
                if (s.pts.length !== 4 && !(s.pts.length === 5 && s.pts[4][0] === s.pts[0][0] && s.pts[4][1] === s.pts[0][1])) continue;
                const xs = s.pts.slice(0, 4).map((p) => p[0]), ys = s.pts.slice(0, 4).map((p) => p[1]);
                // Axis-aligned only: two distinct x and two distinct y values.
                const ux = new Set(xs.map((v) => v.toFixed(3))), uy = new Set(ys.map((v) => v.toFixed(3)));
                if (ux.size > 2 || uy.size > 2) continue;
                const x = Math.min(...xs), y = Math.min(...ys);
                this.out.fills.push({ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y, color });
            }
        }
        this.path = [];
    }

    private extGState(name: PdfPrimitive | undefined, res: PdfDict | null) {
        if (!(name instanceof PdfName) || !res) return;
        const egs = this.store.get(res, 'ExtGState');
        const d = egs instanceof PdfDict ? this.store.get(egs, name.name) : undefined;
        if (!(d instanceof PdfDict)) return;
        const lw = this.store.get(d, 'LW');
        if (typeof lw === 'number') this.gs.lineWidth = lw;
        const f = this.store.get(d, 'Font');
        if (Array.isArray(f) && f.length === 2) { this.gs.font = this.fonts.get(f[0]); this.gs.fontSize = this.n(this.store.resolve(f[1])); }
    }

    colorSpace(v: PdfPrimitive | undefined, res: PdfDict | null, depth = 0): ColorSpace {
        if (depth > 8) return { kind: 'unknown', n: 1 };
        let x = this.store.resolve(v);
        if (x instanceof PdfName) {
            switch (x.name) {
                case 'DeviceGray': case 'G': case 'CalGray': return GRAY;
                case 'DeviceRGB': case 'RGB': case 'CalRGB': return RGB;
                case 'DeviceCMYK': case 'CMYK': return CMYK;
                case 'Pattern': return { kind: 'pattern', n: 0 };
            }
            const cs = res ? this.store.get(res, 'ColorSpace') : undefined;
            const named = cs instanceof PdfDict ? this.store.get(cs, x.name) : undefined;
            if (named === undefined) return { kind: 'unknown', n: 1 };
            x = named;
        }
        if (x instanceof PdfName) return this.colorSpace(x, null, depth + 1);
        if (!Array.isArray(x) || !(x[0] instanceof PdfName)) return { kind: 'unknown', n: 1 };
        const fam = x[0].name;
        switch (fam) {
            case 'CalGray': return GRAY;
            case 'CalRGB': return RGB;
            case 'Lab': return { kind: 'lab', n: 3 };
            case 'ICCBased': {
                const s = this.store.resolve(x[1]);
                const n = s instanceof PdfStream ? this.n(this.store.get(s.dict, 'N'), 3) : 3;
                return n === 1 ? GRAY : n === 4 ? CMYK : RGB;
            }
            case 'Indexed': case 'I': {
                const base = this.colorSpace(x[1], res, depth + 1);
                const hival = this.n(this.store.resolve(x[2]));
                const lk = this.store.resolve(x[3]);
                const lookup = lk instanceof PdfString ? lk.bytes : lk instanceof PdfStream ? (() => { try { return this.store.decode(lk).data; } catch { return Buffer.alloc(0); } })() : Buffer.alloc(0);
                return { kind: 'indexed', n: 1, base, hival, lookup };
            }
            case 'Separation': case 'DeviceN': {
                const names = this.store.resolve(x[1]);
                const n = fam === 'Separation' ? 1 : Array.isArray(names) ? names.length : 1;
                const alt = this.colorSpace(x[2], res, depth + 1);
                return { kind: 'separation', n, alt, tint: this.function(x[3]) };
            }
            case 'Pattern': return { kind: 'pattern', n: 0 };
            default: return { kind: 'unknown', n: 1 };
        }
    }

    /** Type 2 (exponential interpolation) functions; others are approximated by the caller. */
    private function(v: PdfPrimitive | undefined): ((t: number[]) => number[]) | null {
        const f = this.store.resolve(v);
        const d = f instanceof PdfStream ? f.dict : f instanceof PdfDict ? f : null;
        if (!d || this.store.get(d, 'FunctionType') !== 2) return null;
        const arr = (k: string, def: number[]) => { const x = this.store.get(d, k); return Array.isArray(x) && x.every((y) => typeof y === 'number') ? x as number[] : def; };
        const c0 = arr('C0', [0]), c1 = arr('C1', [1]);
        const N = this.n(this.store.get(d, 'N'), 1);
        return (t) => { const x = clamp01(t[0] ?? 0); return c0.map((a, i) => a + Math.pow(x, N) * ((c1[i] ?? 1) - a)); };
    }

    private xobject(name: PdfPrimitive | undefined, res: PdfDict | null, depth: number) {
        if (!(name instanceof PdfName) || !res) return;
        const xo = this.store.get(res, 'XObject');
        const raw = xo instanceof PdfDict ? xo.get(name.name) : undefined;
        const s = this.store.resolve(raw);
        if (!(s instanceof PdfStream)) return;
        const sub = s.dict.name('Subtype');
        if (sub === 'Image') {
            const [x0, y0] = apply(this.gs.ctm, 0, 0), [x1, y1] = apply(this.gs.ctm, 1, 1), [x2, y2] = apply(this.gs.ctm, 1, 0), [x3, y3] = apply(this.gs.ctm, 0, 1);
            const xs = [x0, x1, x2, x3], ys = [y0, y1, y2, y3];
            const f = this.store.get(s.dict, 'Filter');
            const filter = f instanceof PdfName ? f.name : Array.isArray(f) && f.length ? (this.store.resolve(f[f.length - 1]) as PdfName)?.name ?? null : null;
            const bpc = this.store.get(s.dict, 'BitsPerComponent'), w = this.store.get(s.dict, 'Width'), h = this.store.get(s.dict, 'Height');
            this.out.images.push({ x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys),
                filter, bpc: typeof bpc === 'number' ? bpc : null, pxW: typeof w === 'number' ? w : null, pxH: typeof h === 'number' ? h : null, inline: false });
            return;
        }
        if (sub !== 'Form') return;
        const key = raw instanceof PdfRef ? raw.key : `d${depth}:${name.name}`;
        if (this.formStack.has(key) || depth > 32) { this.warnings.add('UNEXPECTED_TOKEN', `Form XObject ${key} draws itself; stopped`, { page: this.page }); return; }
        this.formStack.add(key);
        const saved = this.stack.length;
        this.op('q', [], res, depth, false);
        const m = this.store.get(s.dict, 'Matrix');
        if (Array.isArray(m) && m.length === 6 && m.every((v) => typeof v === 'number')) this.gs.ctm = mul(m as Matrix, this.gs.ctm);
        const r = this.store.get(s.dict, 'Resources');
        const savedTm = this.tm, savedTlm = this.tlm;
        try { this.run(this.store.decode(s, raw instanceof PdfRef ? raw.key : undefined).data, r instanceof PdfDict ? r : res, depth + 1); }
        finally {
            this.formStack.delete(key);
            while (this.stack.length > saved) this.gs = this.stack.pop()!;
            this.tm = savedTm; this.tlm = savedTlm;
        }
    }

    /** BI <dict> ID <data> EI: the data is skipped (by /L or /Length when given, else up to a delimited "EI"). */
    private inlineImage(p: CSPdfObjectParser, data: Buffer) {
        // The dictionary runs from after BI to a white-space-delimited "ID"; it is parsed on its own so the parser
        // never looks ahead into the binary data.
        const isWs = (c: number | undefined) => c === undefined || c === 32 || c === 10 || c === 13 || c === 9 || c === 0 || c === 12;
        const from = p.pos;
        let id = -1;
        for (let i = from; i < data.length - 1; i++) if (data[i] === 0x49 && data[i + 1] === 0x44 && isWs(data[i - 1]) && isWs(data[i + 2])) { id = i; break; }
        if (id < 0) { p.seek(data.length); return; }
        const d = new PdfDict();
        const dp = new CSPdfObjectParser(data.subarray(from, id), 0, new CSPdfWarnings(), 16);
        for (let i = 0; i < 64; i++) {
            const k = dp.parseObject();
            if (k === undefined) break;
            if (k instanceof PdfName) { const v = dp.parseObject(); if (v !== undefined && !(v instanceof PdfKeyword)) d.set(k.name, v); }
        }
        // One white-space byte after ID, then the data.
        let start = id + 2;
        if (data[start] === 13 && data[start + 1] === 10) start += 2; else if (start < data.length) start++;
        const L = d.get('L') ?? d.get('Length');
        let end = -1;
        if (typeof L === 'number' && L >= 0 && start + L <= data.length) end = start + L;
        else {
            for (let i = start; i < data.length - 1; i++) {
                if (data[i] === 0x45 && data[i + 1] === 0x49 && isWs(data[i - 1]) && isWs(data[i + 2])) { end = i; break; }
            }
            if (end < 0) end = data.length;
        }
        const after = data.indexOf('EI', end, 'latin1');
        p.seek(after >= 0 ? after + 2 : data.length);
        const [x0, y0] = apply(this.gs.ctm, 0, 0), [x1, y1] = apply(this.gs.ctm, 1, 1);
        const n = (k1: string, k2: string) => { const v = d.get(k1) ?? d.get(k2); return typeof v === 'number' ? v : null; };
        const f = d.get('F') ?? d.get('Filter');
        this.out.images.push({ x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0),
            filter: f instanceof PdfName ? f.name : null, bpc: n('BPC', 'BitsPerComponent'), pxW: n('W', 'Width'), pxH: n('H', 'Height'), inline: true });
    }
}
