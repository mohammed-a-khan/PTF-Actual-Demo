/**
 * The document model (L2) over the object store: catalog, version, language, page tree, metadata (Info and XMP),
 * outline, page labels, annotations, attachments, forms and JavaScript (detected, never run), the file /ID, and
 * whether the file is linearized. Pages are read up front (geometry only); their content is the interpreter's job.
 */
import { CSPdfError, CSPdfWarnings } from '../api/CSPdfErrors';
import { CSPdfBudget, CSPdfOptions, CSPdfOptionsInput, resolveOptions } from '../api/CSPdfOptions';
import { CSObjectStore } from '../store/CSObjectStore';
import { CSPdfLexer } from '../syntax/CSPdfLexer';
import { CSPdfObjectParser } from '../syntax/CSPdfObjectParser';
import { PdfDict, PdfName, PdfStream, PdfString } from '../syntax/CSPdfObjects';
import { AnnotationInfo, readAnnotations } from './CSAnnotations';
import { CSContentInterpreter, PageContent } from '../content/CSContentInterpreter';
import { CSFontFactory, FontInfo } from '../fonts/CSFont';
import { buildLines, buildRulings, buildSpans, buildWords, CSLine, CSRulings, CSSpan, CSWord, toLogicalOrder } from '../layout/CSLayout';
import { apply, CSGlyph, CSImagePlacement, Matrix, mul } from '../content/CSContentInterpreter';
import { CSNavigation, OutlineItem } from './CSNavigation';
import { PageNode, readPageTree } from './CSPageTree';
import { parsePdfDate, textOf } from './CSTextStrings';
import { nameTreeEntries } from './CSTrees';
import { readXmp, xmpText, XmpInfo } from './CSXmpMetadata';

export interface DocumentInfo {
    title: string | null; author: string | null; subject: string | null; keywords: string | null;
    creator: string | null; producer: string | null; creationDate: string | null; modDate: string | null; trapped: string | null;
    /** Every Info entry, decoded as text where it is a string. */
    raw: Record<string, string | number | boolean | null>;
}

export interface PageLayout { glyphs: CSGlyph[]; spans: CSSpan[]; lines: CSLine[]; words: CSWord[]; rulings: CSRulings; images: CSImagePlacement[] }
export interface PageLayoutJson {
    spans: CSSpan[]; lines: CSLine[]; words: CSWord[]; rulings: CSRulings; images: CSImagePlacement[];
    glyphs: Array<{ u: string; code: number; x: number; y: number; adv: number; fs: number; f: string; src: string }> | null;
}

/** Layout in top-left view coordinates (rotation applied, y down). */
function toTopLeft(l: PageLayout, vt: Matrix): PageLayout {
    const p = (x: number, y: number) => apply(vt, x, y);
    const g = l.glyphs.map((x) => { const [a, b] = p(x.x, x.y); return { ...x, x: a, y: b, m: mul(x.m, vt) }; });
    const spans = l.spans.map((s) => { const [a, b] = p(s.x, s.y); return { ...s, x: a, y: b, transform: mul(s.transform, vt) }; });
    const lines = l.lines.map((s) => { const [a, b] = p(s.x, s.y); return { ...s, x: a, y: b }; });
    const words = l.words.map((s) => { const [a, b] = p(s.x, s.y); return { ...s, x: a, y: b }; });
    const box = (x: number, y: number, w: number, h: number) => { const a = p(x, y), b = p(x + w, y + h); return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1]) }; };
    const images = l.images.map((i) => ({ ...i, ...box(i.x, i.y, i.w, i.h) }));
    const fills = l.rulings.fills.map((f) => ({ ...f, ...box(f.x, f.y, f.w, f.h) }));
    // Rulings stay horizontal/vertical only for 0/180; for 90/270 they swap.
    const segs = [...l.rulings.horizontal.map((h) => ({ a: p(h.x1, h.y), b: p(h.x2, h.y), width: h.width, color: h.color })), ...l.rulings.vertical.map((v) => ({ a: p(v.x, v.y1), b: p(v.x, v.y2), width: v.width, color: v.color }))];
    const horizontal = segs.filter((s) => Math.abs(s.a[1] - s.b[1]) < 0.01).map((s) => ({ x1: Math.min(s.a[0], s.b[0]), x2: Math.max(s.a[0], s.b[0]), y: s.a[1], width: s.width, color: s.color }));
    const vertical = segs.filter((s) => Math.abs(s.a[0] - s.b[0]) < 0.01).map((s) => ({ x: s.a[0], y1: Math.min(s.a[1], s.b[1]), y2: Math.max(s.a[1], s.b[1]), width: s.width, color: s.color }));
    return { glyphs: g, spans, lines, words, images, rulings: { horizontal, vertical, fills } };
}

export interface DocumentJson {
    document: {
        pdfVersion: string; pageCount: number; linearized: boolean; encryption: import('../security/CSStandardSecurity').EncryptionInfo | null; id: [string, string] | null;
        info: DocumentInfo; xmp: Omit<XmpInfo, 'description' | 'keywords'> | null; lang: string | null; outline: OutlineItem[];
        pageLabels: string[] | null; attachments: Attachment[]; hasForms: boolean; hasJavaScript: boolean;
    };
    pages: Array<Pick<PageNode, 'number' | 'width' | 'height' | 'rotation' | 'mediaBox' | 'cropBox' | 'userUnit' | 'viewTransform'> & { label: string | null; annotations: AnnotationInfo[] } & Partial<PageLayoutJson>>;
    fonts: FontInfo[];
    warnings: import('../api/CSPdfErrors').CSPdfWarning[];
}

const round = (n: number) => Math.round(n * 1000) / 1000 + 0;

export interface Attachment { name: string; file: string | null; size: number | null; mime: string | null; description: string | null }

export class CSPdfDocument {
    readonly store: CSObjectStore;
    readonly options: CSPdfOptions;
    readonly catalog: PdfDict;
    readonly pages: PageNode[];
    readonly nav: CSNavigation;
    private xmpCache?: XmpInfo | null;
    readonly fonts: CSFontFactory;
    private readonly contentCache = new Map<number, PageContent>();

    private constructor(buf: Buffer, o: CSPdfOptionsInput) {
        this.options = resolveOptions(o);
        const warnings = new CSPdfWarnings(this.options.strict);
        const budget = new CSPdfBudget(this.options.limits);
        this.store = CSObjectStore.open(buf, { warnings, budget, ...(this.options.password !== undefined ? { password: this.options.password } : {}) });
        const cat = this.store.resolve(this.store.trailer.get('Root'));
        if (!(cat instanceof PdfDict)) throw new CSPdfError('CORRUPT_UNRECOVERABLE', 'The document catalog is missing.');
        this.catalog = cat;
        this.pages = readPageTree(this.store, cat.get('Pages'), warnings);
        const index = new Map<string, number>();
        for (const p of this.pages) if (p.ref) index.set(p.ref.key, p.number);
        this.nav = new CSNavigation(this.store, cat, index, warnings);
        this.fonts = new CSFontFactory(this.store, warnings);
    }

    static open(buf: Buffer, o: CSPdfOptionsInput = {}): CSPdfDocument { return new CSPdfDocument(buf, o); }

    get warnings(): CSPdfWarnings { return this.store.warnings; }

    /** The header version, raised by the catalog's /Version (§7.2.2, incremental updates). */
    get version(): string {
        const v = this.store.get(this.catalog, 'Version');
        const cat = v instanceof PdfName ? v.name : null;
        const h = this.store.headerVersion;
        if (cat && /^\d\.\d$/.test(cat) && (!h || Number(cat) > Number(h))) return cat;
        return h;
    }

    get lang(): string | null { return textOf(this.store.get(this.catalog, 'Lang')); }

    /** The first object of a linearized file carries /Linearized (§F.2). */
    get linearized(): boolean {
        const lx = new CSPdfLexer(this.store.buf, this.store.headerOffset + 5);
        lx.next(); // the version token
        const start = lx.peek().start;
        try {
            const o = new CSPdfObjectParser(this.store.buf, 0, new CSPdfWarnings()).parseIndirect(start);
            return o.value instanceof PdfDict && o.value.has('Linearized');
        } catch { return false; }
    }

    /** The two parts of the trailer /ID, as hex. */
    get id(): [string, string] | null {
        const v = this.store.resolve(this.store.trailer.get('ID'));
        if (!Array.isArray(v) || v.length < 2) return null;
        const [a, b] = v.map((x) => this.store.resolve(x));
        return a instanceof PdfString && b instanceof PdfString ? [a.bytes.toString('hex'), b.bytes.toString('hex')] : null;
    }

    info(): DocumentInfo {
        const d = this.store.resolve(this.store.trailer.get('Info'));
        const raw: DocumentInfo['raw'] = {};
        if (d instanceof PdfDict) for (const k of d.keys()) {
            const v = this.store.get(d, k);
            raw[k] = v instanceof PdfString || v instanceof PdfName ? textOf(v) : typeof v === 'number' || typeof v === 'boolean' ? v : null;
        }
        const s = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : null);
        const date = (k: string) => {
            const v = s(k);
            if (v === null) return null;
            const p = parsePdfDate(v);
            if (!p?.iso) this.warnings.add('DATE_INVALID', `Info /${k} "${v}" is not a date`);
            return p?.iso ?? null;
        };
        return { title: s('Title'), author: s('Author'), subject: s('Subject'), keywords: s('Keywords'), creator: s('Creator'), producer: s('Producer'),
            creationDate: date('CreationDate'), modDate: date('ModDate'), trapped: s('Trapped'), raw };
    }

    xmp(): XmpInfo | null {
        if (this.xmpCache !== undefined) return this.xmpCache;
        this.xmpCache = null;
        const m = this.store.get(this.catalog, 'Metadata');
        if (m instanceof PdfStream) {
            try { this.xmpCache = readXmp(xmpText(this.store.decode(m).data)); }
            catch (e) { if (e instanceof CSPdfError && e.code === 'LIMIT_EXCEEDED') throw e; this.warnings.add('XMP_INVALID', `The XMP metadata could not be read (${(e as Error).message})`); }
        }
        return this.xmpCache;
    }

    outline(): OutlineItem[] { return this.nav.outline(); }
    pageLabels(): string[] | null { return this.nav.pageLabels(this.pages.length); }

    page(n: number): PageNode {
        const p = this.pages[n - 1];
        if (!p) throw new RangeError(`Page ${n} does not exist (the document has ${this.pages.length}).`);
        return p;
    }

    /** The page's content interpreted: glyphs, stroked path pieces, filled rectangles, images (user space). */
    content(n: number): PageContent {
        const cached = this.contentCache.get(n);
        if (cached) return cached;
        const p = this.page(n);
        const c = this.store.get(p.dict, 'Contents');
        const parts = Array.isArray(c) ? c.map((x) => this.store.resolve(x)) : [c];
        const bufs: Buffer[] = [];
        for (const s of parts) {
            if (!(s instanceof PdfStream)) continue;
            try { bufs.push(this.store.decode(s).data, Buffer.from('\n')); }
            catch (e) { if (e instanceof CSPdfError && e.code === 'LIMIT_EXCEEDED') throw e; this.warnings.add('FILTER_PARTIAL', `A content stream of page ${n} cannot be decoded (${(e as Error).message})`, { page: n }); }
        }
        const it = new CSContentInterpreter(this.store, this.fonts, this.warnings, this.store.budget, n);
        it.run(Buffer.concat(bufs), p.resources);
        this.contentCache.set(n, it.out);
        return it.out;
    }

    /** Spans, lines, words and rulings of a page (layout, L5). Coordinates as the options say. */
    layout(n: number): PageLayout {
        const c = this.content(n);
        const spans = buildSpans(c.glyphs, this.options.layout);
        const lines = buildLines(spans, this.options.layout);
        const words = buildWords(spans, c.glyphs);
        toLogicalOrder(spans, words, lines);
        const out: PageLayout = { glyphs: c.glyphs, spans, lines, words, rulings: buildRulings(c.strokes, c.fills), images: c.images };
        return this.options.coordinates === 'top-left' ? toTopLeft(out, this.page(n).viewTransform) : out;
    }

    /** Plain text in reading order: lines top to bottom; pages separated by a form feed. */
    text(pages?: number[]): string {
        const list = pages ?? this.pages.map((p) => p.number);
        return list.map((n) => {
            const spans = buildSpans(this.content(n).glyphs.filter((g) => g.renderMode !== 7), this.options.layout);
            const l = buildLines(spans, this.options.layout);
            toLogicalOrder([], [], l);
            return l.map((x) => x.text).join('\n');
        }).join('\n\f');
    }

    /** Every font used so far, with what is known about it. */
    fontInfos(): FontInfo[] { return this.fonts.all().map((f) => { f.finishQuality(); return f.info; }); }

    annotations(n: number): AnnotationInfo[] { return readAnnotations(this.store, this.page(n).dict, this.nav); }

    attachments(): Attachment[] {
        const names = this.store.get(this.catalog, 'Names');
        if (!(names instanceof PdfDict)) return [];
        return nameTreeEntries(this.store, names.get('EmbeddedFiles')).map(([name, spec]) => {
            const fs = this.store.resolve(spec);
            const d = fs instanceof PdfDict ? fs : new PdfDict();
            const ef = this.store.get(d, 'EF');
            const stream = ef instanceof PdfDict ? this.store.get(ef, 'UF') ?? this.store.get(ef, 'F') : undefined;
            let size: number | null = null, mime: string | null = null;
            if (stream instanceof PdfStream) {
                const params = this.store.get(stream.dict, 'Params');
                const sz = params instanceof PdfDict ? this.store.get(params, 'Size') : undefined;
                size = typeof sz === 'number' ? sz : null;
                const st = stream.dict.get('Subtype');
                mime = st instanceof PdfName ? st.name : null;
            }
            return { name: textOf(name === '' ? null : new PdfString(Buffer.from(name, 'latin1'))) ?? name, file: this.nav.fileName(fs), size, mime, description: textOf(this.store.get(d, 'Desc')) };
        });
    }

    /** An AcroForm with at least one field. */
    get hasForms(): boolean {
        const af = this.store.get(this.catalog, 'AcroForm');
        const f = af instanceof PdfDict ? this.store.get(af, 'Fields') : undefined;
        return Array.isArray(f) && f.length > 0;
    }

    /**
     * The document section and page geometry of the JSON contract (DESIGN.md §6). Page content (spans, lines,
     * rulings, images) is added by the content interpreter and layout layers.
     */
    toJson(): DocumentJson {
        return { document: this.documentJson(), pages: this.pages.map((p) => this.pageJson(p.number)), fonts: this.fontInfos(), warnings: this.warnings.list };
    }

    /** The document section of the JSON contract (no page content is interpreted). */
    documentJson(): DocumentJson['document'] {
        const labels = this.pageLabels();
        const xmp = this.options.include.xmp ? this.xmp() : null;
        return {
            pdfVersion: this.version, pageCount: this.pages.length, linearized: this.linearized,
            encryption: this.store.security?.info ?? null, id: this.id, info: this.info(),
            xmp: xmp ? { raw: xmp.raw, title: xmp.title, creator: xmp.creator, createDate: xmp.createDate, modifyDate: xmp.modifyDate, producer: xmp.producer, creatorTool: xmp.creatorTool } : null,
            lang: this.lang,
            outline: this.options.include.outline ? this.outline() : [],
            pageLabels: labels, attachments: this.attachments(), hasForms: this.hasForms, hasJavaScript: this.hasJavaScript,
        };
    }

    /** One page of the JSON contract; its content only when the page is selected (or `force`). */
    pageJson(n: number, force = false): DocumentJson['pages'][number] {
        const p = this.page(n);
        const labels = this.labelsCache ??= this.pageLabels();
        return {
            number: p.number, label: labels ? labels[p.number - 1] : null, width: round(p.width), height: round(p.height), rotation: p.rotation,
            mediaBox: p.mediaBox.map(round) as PageNode['mediaBox'], cropBox: p.cropBox.map(round) as PageNode['cropBox'], userUnit: p.userUnit,
            viewTransform: p.viewTransform.map(round) as PageNode['viewTransform'],
            annotations: this.options.include.annotations ? this.annotations(p.number) : [],
            ...this.pageContentJson(p.number, force),
        };
    }
    private labelsCache?: string[] | null;

    private selected(n: number): boolean {
        const p = this.options.pages;
        return p === 'all' ? true : Array.isArray(p) ? p.includes(n) : n >= p.from && n <= p.to;
    }

    private pageContentJson(n: number, force = false): Partial<PageLayoutJson> {
        const inc = this.options.include;
        if (!(force || this.selected(n)) || !(inc.spans || inc.lines || inc.words || inc.glyphs || inc.rulings)) return {};
        const l = this.layout(n);
        const r = (v: number) => Math.round(v * 1000) / 1000 + 0;
        return {
            ...(inc.spans ? { spans: l.spans.map((s) => ({ ...s, x: r(s.x), y: r(s.y), width: r(s.width), height: r(s.height), fontSize: r(s.fontSize), transform: s.transform.map(r) as Matrix })) } : {}),
            ...(inc.lines ? { lines: l.lines.map((x) => ({ ...x, x: r(x.x), y: r(x.y), width: r(x.width), gapBelow: x.gapBelow === null ? null : r(x.gapBelow) })) } : {}),
            ...(inc.words ? { words: l.words.map((w) => ({ ...w, x: r(w.x), y: r(w.y), width: r(w.width) })) } : {}),
            glyphs: inc.glyphs ? l.glyphs.map((g) => ({ u: g.u, code: g.code, x: r(g.x), y: r(g.y), adv: r(g.adv), fs: r(g.fs), f: g.fontId, src: g.src })) : null,
            ...(inc.rulings ? { rulings: l.rulings } : {}),
            images: l.images,
        };
    }

    /** Document-level JavaScript: the /JavaScript name tree, or an /OpenAction of type JavaScript. */
    get hasJavaScript(): boolean {
        const names = this.store.get(this.catalog, 'Names');
        if (names instanceof PdfDict && nameTreeEntries(this.store, names.get('JavaScript'), 1).length) return true;
        return this.nav.action(this.catalog.get('OpenAction'))?.type === 'JavaScript';
    }
}
