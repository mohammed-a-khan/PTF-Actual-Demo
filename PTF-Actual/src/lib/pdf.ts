/**
 * @mdakhan.mak/cs-playwright-test-framework/pdf — the CS PDF engine: PDF → typed JSON with text, geometry, fonts,
 * rulings, annotations and metadata, written from the ISO 32000 specifications with Node built-ins only.
 * See docs/pdf-engine/USER-GUIDE.md.
 */
export * from '../pdf/index';
export { parsePdf, openPdf, ENGINE, SCHEMA_VERSION } from '../pdf/api/CSPdf';
export type { CSPdfJson, OpenedPdf, PdfInput } from '../pdf/api/CSPdf';
