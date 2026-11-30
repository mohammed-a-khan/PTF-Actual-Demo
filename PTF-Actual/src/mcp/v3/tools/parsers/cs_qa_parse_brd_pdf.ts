/**
 * cs_qa_parse_brd_pdf — parse .pdf requirement documents.
 *
 * Extracts text via pdfjs-dist (already a framework dep). Splits the
 * concatenated text into requirement chunks via the shared prose splitter.
 *
 * PDF text extraction is lossy — column-based layouts, images, and tables
 * come out as reflowed prose. Warnings note the reflow so the planner knows
 * to treat the extraction with skepticism.
 */

import * as fs from 'fs';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { safePath, splitProseIntoRequirements, ParserOutputSchema } from './shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    path: z.string().min(1),
    targetModule: z.string().optional(),
    /** Max pages to scan. Default 200 — bounded so a giant PDF doesn't blow the parser. */
    maxPages: z.number().int().min(1).max(500).optional().default(200),
}).strict();

registerTool({
    name: 'cs_qa_parse_brd_pdf',
    description: 'Parse a PDF requirements doc. Text-only extraction (tables/columns reflow lossily; warnings note). Splits by numbered items or headers. Returns {requirements[], warnings[]}.',
    inputSchema: InputSchema,
    outputSchema: ParserOutputSchema,
    payloadCategory: 'doc-parser',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const abs = safePath(input.path, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'path');

        // Late-import pdfjs-dist so a rare pdf-only environment can be optional.
        // We use the legacy build for Node — the modern build assumes browser.
        // pdfjs-dist v4 uses ESM primarily; require via the legacy CJS entry.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const pdfjs: { getDocument: (buf: Uint8Array) => { promise: Promise<PdfDoc> } } = require('pdfjs-dist/legacy/build/pdf.js');

        const data = new Uint8Array(fs.readFileSync(abs));
        const doc = await pdfjs.getDocument(data).promise;
        const warnings: string[] = [];
        const pageCount = doc.numPages;
        const pagesToRead = Math.min(pageCount, input.maxPages);
        if (pageCount > pagesToRead) {
            warnings.push(`PDF has ${pageCount} pages; capped at ${pagesToRead} for parser cost.`);
        }

        const parts: string[] = [];
        for (let p = 1; p <= pagesToRead; p++) {
            const page = await doc.getPage(p);
            const content = await page.getTextContent();
            const pageText = content.items.map((it) => (it as { str?: string }).str || '').join(' ').trim();
            if (pageText) parts.push(pageText);
        }
        const raw = parts.join('\n\n');

        if (raw.length < 50) {
            warnings.push('Extracted less than 50 chars of text — PDF may be image-based (scanned) or heavily formatted. Consider OCR before re-parsing.');
        }
        warnings.push('PDF text extraction reflows columns/tables into prose. Cross-check any table-derived requirements against the original doc.');

        let reqs = splitProseIntoRequirements(raw);
        if (input.targetModule) {
            const before = reqs.length;
            const needle = input.targetModule.toLowerCase();
            reqs = reqs.filter((r) => r.raw.toLowerCase().includes(needle));
            if (reqs.length === 0) warnings.push(`targetModule="${input.targetModule}" filtered out all ${before} requirements.`);
        }
        reqs = reqs.map((r) => ({ ...r, raw: ctx.tagProvenance(r.raw, 'external') }));

        return {
            format: 'pdf',
            sourcePath: input.path,
            requirements: reqs,
            warnings,
            totalChars: raw.length,
        };
    },
});

/** Minimal shape of pdfjs-dist's PDFDocumentProxy we use. */
interface PdfDoc {
    numPages: number;
    getPage(n: number): Promise<{
        getTextContent(): Promise<{ items: unknown[] }>;
    }>;
}
