/**
 * A pdfjs-compatible face over the engine (DESIGN.md §7, VERIFICATION-DESIGN.md §3): the small part of the pdfjs API
 * the report-validation module uses, so its code works unchanged on the native engine.
 *
 *  - getDocument({ data, password }).promise → a document with numPages, getPage, getMetadata, getAttachments,
 *    getPermissions, getOutline, getPageLabels, getOptionalContentConfig, getJSActions, fingerprints, destroy/cleanup.
 *  - Pages: view, rotate, getViewport, getTextContent (one item per text-showing operator, as pdfjs does with
 *    disableCombineTextItems, split again at column-sized gaps), getAnnotations, getOperatorList (image paints only,
 *    with OPS and page.objs for their sizes). render() is not provided by the engine (no rasteriser): callers that
 *    need pixels use their renderer (see CSPdfDocumentProvider).
 *  - Text items keep pdfjs's fields and meaning (PDF user space, y up; fontName an opaque id). New optional fields:
 *    baseFont, bold, italic, color.
 */
import { CSPdfOptionsInput } from '../api/CSPdfOptions';
import { CSGlyph } from '../content/CSContentInterpreter';
import { CSPdfDocument } from '../document/CSPdfDocument';
import { textOf } from '../document/CSTextStrings';
import { OutlineItem } from '../document/CSNavigation';
import { nameTreeEntries } from '../document/CSTrees';
import { PdfDict, PdfStream } from '../syntax/CSPdfObjects';
import { actualTextInVisual, normalizeText } from './CSLayout';
import { visualToLogical } from './CSBidi';

/** pdfjs's operator ids for the image paints the inventory check looks for. */
export const OPS = { paintImageMaskXObject: 83, paintImageXObject: 85, paintInlineImageXObject: 86 };
const ANNOTATION_TYPES: Record<string, number> = { Text: 1, Link: 2, FreeText: 3, Line: 4, Square: 5, Circle: 6, Polygon: 7, PolyLine: 8, Highlight: 9, Underline: 10,
    Squiggly: 11, StrikeOut: 12, Stamp: 13, Caret: 14, Ink: 15, Popup: 16, FileAttachment: 17, Sound: 18, Movie: 19, Widget: 20, Screen: 21, PrinterMark: 22, TrapNet: 23, Watermark: 24, '3D': 25, Redact: 26 };
const FIELD_TYPES: Record<string, string> = { text: 'Tx', checkbox: 'Btn', radio: 'Btn', button: 'Btn', choice: 'Ch', signature: 'Sig', unknown: '' };
const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;

export interface CompatTextItem {
    str: string; dir: string; transform: number[]; width: number; height: number; fontName: string; hasEOL: boolean;
    baseFont?: string; bold?: boolean; italic?: boolean; color?: string | null;
}

/** pdfjs-style items: glyphs of one showing operator, split again at column gaps; spaces inserted for word gaps. */
export function compatItems(doc: CSPdfDocument, n: number, o: { cellGap?: number; wordGap?: number } = {}): CompatTextItem[] {
    // Invisible clip-only text, and glyphs with no Unicode at all (pdfjs leaves those out; the native JSON keeps them).
    // Also text drawn outside the visible page (overflowing a cell, off the crop box): it cannot be seen.
    const [cx0, cy0, cx1, cy1] = doc.page(n).cropBox;
    const visible = (g: CSGlyph) => g.x >= cx0 - 1 && g.x <= cx1 + 1 && g.y >= cy0 - 1 && g.y <= cy1 + 1;
    const glyphs = doc.content(n).glyphs.filter((g) => g.renderMode !== 7 && !(g.src === 'unknown' && g.u === '\ufffd') && visible(g));
    const fonts = new Map(doc.fontInfos().map((f) => [f.id, f]));
    const cellGap = o.cellGap ?? doc.options.layout.cellGap, wordGap = o.wordGap ?? 0.102;
    const items: CompatTextItem[] = [];
    let run: CSGlyph[] = [];
    const flush = () => {
        // Leading and trailing white-space glyphs do not count for the item's position and width (as in pdfjs:
        // report servers right-align numbers by drawing spaces in front of them).
        const ws = (g: CSGlyph) => /^\s$/.test(g.u) && g.actualText === null;
        let i0 = 0, i1 = run.length;
        while (i0 < i1 && ws(run[i0])) i0++;
        while (i1 > i0 && ws(run[i1 - 1])) i1--;
        run = run.slice(i0, i1);
        if (!run.length) return;
        const g0 = run[0], r = g0.rot * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
        const along = (g: CSGlyph) => g.x * c + g.y * s;
        let str = '', end = along(g0);
        let lastActual: number | string | null = null;
        for (const g of run) {
            const a = along(g);
            if (str && a - end > wordGap * (g.fs || 1) && !str.endsWith(' ') && g.u !== ' ') str += ' ';
            if (g.actualText !== null) { const id = g.actualId ?? g.actualText; if (id !== lastActual) str += actualTextInVisual(g.actualText); lastActual = id; }
            else { str += g.u; lastActual = null; }
            end = Math.max(end, a + g.adv);
        }
        const text = normalizeText(str, RTL.test(str));
        const f = fonts.get(g0.fontId);
        items.push({ str: RTL.test(text) ? visualToLogical(text) : text, dir: RTL.test(text) ? 'rtl' : 'ltr', transform: g0.m.slice(), width: end - along(g0), height: g0.fs,
            fontName: `g_d0_f${g0.fontId.replace(/^F/, '')}`, hasEOL: false, ...(f ? { baseFont: f.baseFont, bold: f.bold, italic: f.italic } : {}), color: g0.color });
        run = [];
    };
    // Text flows across showing operators, as in pdfjs: white-space glyphs only open a gap, and an item ends at a
    // font change, a new baseline, a backwards jump or a gap wider than a cell gap (0.6 em); smaller gaps above
    // 0.102 em (pdfjs's tracking-space limit) become one space inside the item.
    let last: CSGlyph | null = null;
    for (const g of glyphs) {
        const ws = /^\s$/.test(g.u) && g.actualText === null;
        const p = last;
        if (p && run.length) {
            const r = p.rot * Math.PI / 180;
            const gap = (g.x - p.x) * Math.cos(r) + (g.y - p.y) * Math.sin(r) - p.adv;
            const across = -(g.x - p.x) * Math.sin(r) + (g.y - p.y) * Math.cos(r);
            const em = p.fs || 1;
            const wide = gap > cellGap * em && Math.abs(across) <= em && g.rot === p.rot;
            if (g.fontId !== p.fontId || g.fs !== p.fs || g.rot !== p.rot || Math.abs(across) > em || gap < -0.2 * em || gap > cellGap * em) {
                flush(); last = null;
                // pdfjs marks a wide gap on the same baseline with a white-space item spanning it.
                if (wide && !ws) { const m = p.m.slice(); m[4] = p.x + p.adv * Math.cos(r); m[5] = p.y + p.adv * Math.sin(r);
                    items.push({ str: ' ', dir: 'ltr', transform: m, width: gap, height: p.fs, fontName: `g_d0_f${p.fontId.replace(/^F/, '')}`, hasEOL: false, color: p.color }); }
            }
        }
        if (ws) continue;
        run.push(g); last = g;
    }
    flush();
    // hasEOL: the last item on each baseline.
    for (let i = 0; i < items.length; i++) {
        const a = items[i], b = items[i + 1];
        if (!b || Math.abs(b.transform[5] - a.transform[5]) > 0.25 * (a.height || 1)) a.hasEOL = true;
    }
    return items;
}

function outline(items: OutlineItem[]): unknown[] {
    return items.map((i) => ({ title: i.title, dest: i.dest ? (i.dest.name ?? [i.dest.page, i.dest.fit, ...i.dest.params]) : null, url: i.url, unsafeUrl: i.url ?? undefined,
        bold: !!i.bold, italic: !!i.italic, color: i.color ?? null, count: undefined, items: outline(i.children) }));
}

export class CSPdfJsCompatDocument {
    readonly numPages: number;
    readonly fingerprints: string[];
    constructor(readonly doc: CSPdfDocument) {
        this.numPages = doc.pages.length;
        const id = doc.id;
        this.fingerprints = id ? [id[0], id[1]] : [];
    }

    async getPage(n: number) { return new CSPdfJsCompatPage(this.doc, n); }

    async getMetadata() {
        const i = this.doc.info(), x = this.doc.xmp();
        const raw = i.raw;
        const info: Record<string, unknown> = { ...raw, PDFFormatVersion: this.doc.version, IsLinearized: this.doc.linearized, IsAcroFormPresent: this.doc.hasForms,
            IsXFAPresent: (() => { const af = this.doc.store.get(this.doc.catalog, 'AcroForm'); return af instanceof PdfDict && af.has('XFA'); })(),
            IsCollectionPresent: this.doc.catalog.has('Collection'), Language: this.doc.lang, EncryptFilterName: this.doc.store.security ? 'Standard' : null };
        const all: Record<string, string> = {};
        if (x) for (const [k, v] of [['dc:title', x.title], ['dc:creator', x.creator], ['dc:description', x.description], ['xmp:createdate', x.createDate], ['xmp:modifydate', x.modifyDate],
            ['xmp:creatortool', x.creatorTool], ['pdf:producer', x.producer], ['pdf:keywords', x.keywords]] as Array<[string, string | null]>) if (v) all[k] = v;
        return { info, metadata: x ? { getAll: () => all, get: (k: string) => all[k.toLowerCase()] ?? null, getRaw: () => x.raw, has: (k: string) => k.toLowerCase() in all } : null, contentLength: this.doc.store.buf.length };
    }

    async getAttachments() {
        const names = this.doc.store.get(this.doc.catalog, 'Names');
        if (!(names instanceof PdfDict)) return null;
        const out: Record<string, { filename: string; content: Uint8Array; description?: string | null }> = {};
        for (const [key, spec] of nameTreeEntries(this.doc.store, names.get('EmbeddedFiles'))) {
            const fs = this.doc.store.resolve(spec);
            if (!(fs instanceof PdfDict)) continue;
            const ef = this.doc.store.get(fs, 'EF');
            const s = ef instanceof PdfDict ? this.doc.store.get(ef, 'UF') ?? this.doc.store.get(ef, 'F') : undefined;
            let content = new Uint8Array(0);
            if (s instanceof PdfStream) { try { content = new Uint8Array(this.doc.store.decode(s).data); } catch { /* empty */ } }
            const filename = this.doc.nav.fileName(fs) ?? key;
            out[filename] = { filename, content, description: textOf(this.doc.store.get(fs, 'Desc')) };
        }
        return Object.keys(out).length ? out : null;
    }

    /** pdfjs PermissionFlag values that are allowed, or null when the document is not encrypted. */
    async getPermissions() {
        const sec = this.doc.store.security;
        if (!sec) return null;
        const p = sec.info.permissions;
        return [[p.print, 4], [p.modify, 8], [p.copy, 16], [p.annotate, 32], [p.fillForms, 256], [p.extract, 512], [p.assemble, 1024], [p.printHighRes, 2048]].filter(([ok]) => ok).map(([, v]) => v as number);
    }

    async getOutline() { const o = this.doc.outline(); return o.length ? outline(o) : null; }
    async getPageLabels() { return this.doc.pageLabels(); }

    async getOptionalContentConfig() {
        const props = this.doc.store.get(this.doc.catalog, 'OCProperties');
        const groups = new Map<string, { name: string; visible: boolean }>();
        const ocgs = props instanceof PdfDict ? this.doc.store.get(props, 'OCGs') : undefined;
        if (Array.isArray(ocgs)) for (const ref of ocgs) {
            const g = this.doc.store.resolve(ref);
            if (g instanceof PdfDict) groups.set(String((ref as { key?: string }).key ?? groups.size), { name: textOf(this.doc.store.get(g, 'Name')) ?? '', visible: true });
        }
        return { getGroups: () => groups, getOrder: () => [...groups.keys()] };
    }

    /** Document-level JavaScript source (reported, never run): /OpenAction and the /JavaScript name tree. */
    async getJSActions() {
        const out: Record<string, string[]> = {};
        const js = (a: unknown): string | null => {
            const d = this.doc.store.resolve(a as never);
            if (!(d instanceof PdfDict) || d.name('S') !== 'JavaScript') return null;
            const v = this.doc.store.get(d, 'JS');
            if (v instanceof PdfStream) { try { return this.doc.store.decode(v).data.toString('latin1'); } catch { return ''; } }
            return textOf(v);
        };
        const open = js(this.doc.catalog.get('OpenAction'));
        if (open !== null) out.OpenAction = [open];
        const names = this.doc.store.get(this.doc.catalog, 'Names');
        if (names instanceof PdfDict) for (const [k, v] of nameTreeEntries(this.doc.store, names.get('JavaScript'))) { const s = js(v); if (s !== null) (out[k] ??= []).push(s); }
        return Object.keys(out).length ? out : null;
    }

    cleanup(): void { /* nothing held outside the document */ }
    async destroy(): Promise<void> { /* nothing to release */ }
}

export class CSPdfJsCompatPage {
    readonly view: number[];
    readonly rotate: number;
    /** Image sizes for getOperatorList consumers (page.objs.get(name)). */
    readonly objs = { get: (name: string) => this.imageInfo.get(name) };
    private imageInfo = new Map<string, { width?: number; height?: number; colorSpace?: { name?: string } }>();
    constructor(private readonly doc: CSPdfDocument, readonly pageNumber: number) {
        const p = doc.page(pageNumber);
        this.view = p.cropBox.slice();
        this.rotate = p.rotation;
    }

    getViewport(o: { scale?: number; rotation?: number } = {}) {
        const scale = o.scale ?? 1, p = this.doc.page(this.pageNumber);
        const vt = p.viewTransform.map((v) => v * scale);
        return { width: p.width * scale, height: p.height * scale, scale, rotation: (o.rotation ?? p.rotation) % 360, transform: vt, viewBox: this.view.slice() };
    }

    async getTextContent(_o?: unknown) {
        const items = compatItems(this.doc, this.pageNumber);
        const styles: Record<string, { fontFamily: string; ascent: number; descent: number; vertical: boolean }> = {};
        for (const f of this.doc.fontInfos()) styles[`g_d0_f${f.id.replace(/^F/, '')}`] = { fontFamily: f.monospace ? 'monospace' : 'sans-serif', ascent: f.ascent, descent: f.descent, vertical: false };
        return { items, styles };
    }

    async getAnnotations() {
        return this.doc.annotations(this.pageNumber).map((a) => ({
            subtype: a.subtype, annotationType: ANNOTATION_TYPES[a.subtype] ?? 0, rect: a.rect, contents: a.contents ?? '', id: a.id,
            url: a.url ?? undefined, unsafeUrl: a.url ?? undefined, dest: a.dest ? (a.dest.name ?? [a.dest.page, a.dest.fit, ...a.dest.params]) : undefined,
            action: a.action?.named ?? a.action?.type, hidden: a.hidden,
            ...(a.field ? { fieldName: a.field.name, fieldType: FIELD_TYPES[a.field.type] ?? '', fieldValue: a.field.value, readOnly: a.field.readOnly, required: a.field.required,
                checkBox: a.field.type === 'checkbox', radioButton: a.field.type === 'radio', pushButton: a.field.type === 'button' } : {}),
            ...(a.file ? { file: { filename: a.file } } : {}),
        }));
    }

    /** Image paints only (enough for the image inventory); sizes through page.objs. */
    async getOperatorList() {
        const fnArray: number[] = [], argsArray: unknown[][] = [];
        this.doc.content(this.pageNumber).images.forEach((im, i) => {
            const name = `img_p${this.pageNumber - 1}_${i + 1}`;
            fnArray.push(im.inline ? OPS.paintInlineImageXObject : OPS.paintImageXObject);
            argsArray.push([name, im.pxW, im.pxH]);
            this.imageInfo.set(name, { ...(im.pxW !== null ? { width: im.pxW } : {}), ...(im.pxH !== null ? { height: im.pxH } : {}) });
        });
        return { fnArray, argsArray };
    }

    render(): never { throw new Error('The CS PDF engine does not render pages to pixels; this check renders through its own renderer.'); }
    cleanup(): void { /* nothing to release */ }
}

/** getDocument() as pdfjs has it, plus OPS. */
export function createPdfJsCompat(o: CSPdfOptionsInput = {}) {
    return {
        OPS,
        getDocument(src: { data: Uint8Array; password?: string; verbosity?: number }) {
            const promise = (async () => new CSPdfJsCompatDocument(CSPdfDocument.open(Buffer.from(src.data.buffer, src.data.byteOffset, src.data.byteLength),
                { ...o, ...(src.password !== undefined ? { password: src.password } : {}) })))();
            return { promise };
        },
    };
}
