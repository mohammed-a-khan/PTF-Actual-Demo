/**
 * The engine's entry points (DESIGN.md §5):
 *
 *   const doc = await parsePdf('report.pdf', { pages: 'all', include: { spans: true, lines: true } });   // whole document → JSON
 *   const pdf = await openPdf(buffer);  pdf.info;  await pdf.getPage(3);  await pdf.getText({ pages: [3] });  await pdf.close();
 *
 * Input: a file path, a Buffer or a Uint8Array. Errors are CSPdfError (with a code); recoveries are in warnings.
 */
import * as fs from 'fs';
import { CSPdfDocument, DocumentJson } from '../document/CSPdfDocument';
import { CSPdfOptionsInput } from './CSPdfOptions';

export const ENGINE = { name: 'cs-pdf', version: '1.0.0' } as const;
export const SCHEMA_VERSION = '1.0';

export type PdfInput = string | Buffer | Uint8Array;
export type CSPdfJson = { schemaVersion: string; engine: typeof ENGINE } & DocumentJson;

function bytes(input: PdfInput): Buffer {
    if (typeof input === 'string') return fs.readFileSync(input);
    return Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

/** The whole document as JSON (the contract of DESIGN.md §6). */
export async function parsePdf(input: PdfInput, options: CSPdfOptionsInput = {}): Promise<CSPdfJson> {
    const doc = CSPdfDocument.open(bytes(input), options);
    return { schemaVersion: SCHEMA_VERSION, engine: ENGINE, ...doc.toJson() };
}

export interface OpenedPdf {
    /** Metadata, read without touching any page content. */
    readonly info: DocumentJson['document'];
    readonly pageCount: number;
    /** One page: geometry, annotations, and its content as the options ask (spans, lines, words, glyphs, rulings). */
    getPage(n: number): Promise<DocumentJson['pages'][number]>;
    /** Plain text in reading order (pages separated by a form feed). */
    getText(o?: { pages?: number[] }): Promise<string>;
    readonly warnings: DocumentJson['warnings'];
    /** The underlying document model, for everything the JSON does not carry. */
    readonly document: CSPdfDocument;
    close(): Promise<void>;
}

/** Open once, pull pages on demand: getPage(7) never interprets pages 1–6. */
export async function openPdf(input: PdfInput, options: CSPdfOptionsInput = {}): Promise<OpenedPdf> {
    let doc: CSPdfDocument | null = CSPdfDocument.open(bytes(input), options);
    const live = () => { if (!doc) throw new Error('The PDF is closed.'); return doc; };
    return {
        info: doc.documentJson(),
        pageCount: doc.pages.length,
        async getPage(n: number) { return live().pageJson(n, true); },
        async getText(o = {}) { return live().text(o.pages); },
        get warnings() { return live().warnings.list; },
        get document() { return live(); },
        async close() { doc = null; },
    };
}
