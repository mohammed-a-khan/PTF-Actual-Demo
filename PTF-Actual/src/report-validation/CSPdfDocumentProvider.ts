/**
 * The one place the report-validation module opens a PDF (VERIFICATION-DESIGN.md §3.2).
 *
 *   REPORT_PDF_ENGINE=native   the CS PDF engine (src/pdf) through its pdfjs-compatible face
 *   REPORT_PDF_ENGINE=pdfjs    pdfjs-dist 4.x, as before (rollback)
 *   REPORT_PDF_ENGINE=dual     both: pdfjs results are used, and the text-item differences are written to
 *                              <REPORT_PDF_ENGINE_DIFF_DIR or cwd>/report-validation/engine-diff.json
 *   (not set)                  pdfjs when it is installed (unchanged behaviour), else the native engine
 *
 * Checks that need page pixels (barcode, visual regression) ask with { render: true }: the engine has no rasteriser,
 * so they always get pdfjs (and a clear error when it is not installed).
 */
import * as fs from 'fs';
import * as path from 'path';

export type ReportPdfEngine = 'native' | 'pdfjs' | 'dual';

export interface PdfLibrary {
    getDocument(src: { data: Uint8Array; password?: string; verbosity?: number }): { promise: Promise<any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    OPS?: Record<string, number>;
    version?: string;
    engine: 'native' | 'pdfjs';
}

let pdfjsModule: Promise<PdfLibrary | null> | null = null;

async function loadPdfjs(): Promise<PdfLibrary | null> {
    pdfjsModule ??= (async () => {
        try {
            // eslint-disable-next-line @typescript-eslint/no-implied-eval
            const dynamicImport = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<PdfLibrary & { version?: string }>;
            const mod = await dynamicImport('pdfjs-dist/legacy/build/pdf.mjs');
            return { getDocument: mod.getDocument, OPS: mod.OPS, version: mod.version, engine: 'pdfjs' as const };
        } catch { return null; }
    })();
    return pdfjsModule;
}

function loadNative(): PdfLibrary {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createPdfJsCompat } = require('../pdf/layout/CSPdfJsCompat') as typeof import('../pdf/layout/CSPdfJsCompat');
    return { ...createPdfJsCompat(), engine: 'native' };
}

/** The configured engine (REPORT_PDF_ENGINE), or null for the default. */
export function configuredEngine(): ReportPdfEngine | null {
    const v = String(process.env['REPORT_PDF_ENGINE'] ?? '').trim().toLowerCase();
    return v === 'native' || v === 'pdfjs' || v === 'dual' ? v : null;
}

/** The library to open PDFs with, per REPORT_PDF_ENGINE (see the file header). */
export async function loadPdfLibrary(o: { render?: boolean } = {}): Promise<PdfLibrary> {
    const engine = configuredEngine();
    if (o.render || engine === 'pdfjs' || engine === 'dual') {
        const p = await loadPdfjs();
        if (p) return p;
        throw new Error(o.render
            ? 'This check renders pages to pixels, which needs pdfjs-dist 4.x (the CS PDF engine reads PDFs but does not rasterise them): npm install pdfjs-dist@4.10.38 --save-exact.'
            : `REPORT_PDF_ENGINE=${engine} needs pdfjs-dist 4.x: npm install pdfjs-dist@4.10.38 --save-exact (or use REPORT_PDF_ENGINE=native).`);
    }
    if (engine === 'native') return loadNative();
    return (await loadPdfjs()) ?? loadNative();
}

/** Open a PDF with the configured library (the shape callers already use: a pdfjs-like document). */
export async function openPdfDocument(data: Uint8Array, o: { render?: boolean; password?: string } = {}) {
    const lib = await loadPdfLibrary(o);
    return lib.getDocument({ data, verbosity: 0, ...(o.password !== undefined ? { password: o.password } : {}) }).promise;
}

// ---- dual mode: compare the text items of both engines.

interface ItemLike { str: string; transform: number[]; width: number; fontName?: string }

export interface EngineDiff {
    pdf: string | null;
    pages: Array<{ page: number; pdfjsItems: number; nativeItems: number; textEqual: boolean; pdfjsText: string; nativeText: string;
        /** Items whose text matches on both sides but whose position differs by more than 0.5 pt. */
        moved: Array<{ str: string; pdfjs: [number, number, number]; native: [number, number, number] }> }>;
    summary: { pages: number; textEqualPages: number; movedItems: number };
}

const squash = (s: string) => s.normalize('NFKC').replace(/\s+/g, '');

export function diffEngines(pdfjsPages: ItemLike[][], nativePages: ItemLike[][], pdf: string | null = null): EngineDiff {
    const pages: EngineDiff['pages'] = [];
    for (let i = 0; i < Math.max(pdfjsPages.length, nativePages.length); i++) {
        const a = pdfjsPages[i] ?? [], b = nativePages[i] ?? [];
        const ta = a.map((x) => x.str).join(' '), tb = b.map((x) => x.str).join(' ');
        const moved: EngineDiff['pages'][number]['moved'] = [];
        const pool = new Map<string, ItemLike[]>();
        for (const x of b) pool.set(squash(x.str), [...(pool.get(squash(x.str)) ?? []), x]);
        for (const x of a) {
            const cand = pool.get(squash(x.str));
            if (!cand?.length) continue;
            const y = cand.shift()!;
            if (Math.abs(x.transform[4] - y.transform[4]) > 0.5 || Math.abs(x.transform[5] - y.transform[5]) > 0.5 || Math.abs(x.width - y.width) > 0.5)
                moved.push({ str: x.str, pdfjs: [x.transform[4], x.transform[5], x.width], native: [y.transform[4], y.transform[5], y.width] });
        }
        pages.push({ page: i + 1, pdfjsItems: a.length, nativeItems: b.length, textEqual: squash(ta) === squash(tb), pdfjsText: ta.slice(0, 2000), nativeText: tb.slice(0, 2000), moved: moved.slice(0, 200) });
    }
    return { pdf, pages, summary: { pages: pages.length, textEqualPages: pages.filter((p) => p.textEqual).length, movedItems: pages.reduce((n, p) => n + p.moved.length, 0) } };
}

/** In dual mode: the native engine's items for the same bytes, compared with pdfjs's, written next to the run. */
export async function writeDualDiff(data: Uint8Array, pdfjsPages: ItemLike[][], pdfPath: string | null): Promise<EngineDiff | null> {
    if (configuredEngine() !== 'dual') return null;
    const native = loadNative();
    let nativePages: ItemLike[][] = [];
    try {
        const doc = await native.getDocument({ data }).promise;
        for (let p = 1; p <= doc.numPages; p++) nativePages.push((await (await doc.getPage(p)).getTextContent()).items as ItemLike[]);
    } catch (e) { nativePages = []; void e; }
    const diff = diffEngines(pdfjsPages, nativePages, pdfPath);
    const dir = path.join(process.env['REPORT_PDF_ENGINE_DIFF_DIR'] ?? process.cwd(), 'report-validation');
    try {
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'engine-diff.json');
        let all: EngineDiff[] = [];
        try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first */ }
        all.push(diff);
        fs.writeFileSync(file, JSON.stringify(all, null, 1));
    } catch { /* the diff is advisory */ }
    return diff;
}
