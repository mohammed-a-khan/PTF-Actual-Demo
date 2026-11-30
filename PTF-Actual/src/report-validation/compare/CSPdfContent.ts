/**
 * Any PDF as comparable content: text lines (with their cells), tables, labelled fields and form fields.
 *
 * - Text comes from the configured engine (REPORT_PDF_ENGINE) through the report-validation extractor, so OCR
 *   fallback and the dual-mode diff keep working.
 * - Tables come from the layout analyzer (headers resolved, rows merged across pages).
 * - Form fields come from the CS PDF engine's annotations (name, viewer label /TU, value).
 * - A field is found by label in this order: form field, the analyzer's label cascade (inline, right, below), then
 *   the text line that holds the label (rest of the line, else the next line).
 */
import * as fs from 'fs';
import { extractPagesFromBuffer } from '../CSReportPdfExtractor';
import { analyzeReport } from '../CSReportPdfLayoutAnalyzer';
import { extractField } from '../CSReportSimpleFieldExtractor';
import { loadPdfLibrary } from '../CSPdfDocumentProvider';
import type { PageContent, TextItem } from '../CSReportPdfTypes';
import type { CompareTable } from './CSCompareTypes';
import { cleanText, nameKey, valuesMatch } from './CSValueMatcher';

export interface PdfLine {
    page: number;
    /** Baseline, PDF user space (y up). */
    y: number;
    x: number;
    /** Cells: runs of text separated by wide gaps (columns), left to right. */
    cells: string[];
    /** The x of each cell. */
    cellX: number[];
    text: string;
}

export interface PdfFormField { name: string; label: string | null; type: string; value: string }

export interface FoundField { value: string; page: number; how: 'form field' | 'label' | 'line' }

export class CSPdfContent {
    private constructor(
        readonly path: string,
        readonly pages: PageContent[],
        readonly lines: PdfLine[],
        readonly tables: CompareTable[],
        readonly formFields: PdfFormField[],
    ) {}

    get pageCount(): number { return this.pages.length; }
    get text(): string { return this.lines.map((l) => l.text).join('\n'); }

    static async load(input: string | Buffer | Uint8Array, o: { password?: string; pages?: number[]; name?: string } = {}): Promise<CSPdfContent> {
        const buf = typeof input === 'string' ? fs.readFileSync(input) : Buffer.from(input);
        const name = o.name ?? (typeof input === 'string' ? input : 'PDF');
        const lib = await loadPdfLibrary();
        const loader = { getDocument: (src: { data: Uint8Array }) => lib.getDocument({ ...src, verbosity: 0, ...(o.password !== undefined ? { password: o.password } : {}) }) };
        let pages = await extractPagesFromBuffer(new Uint8Array(buf), { pdfjsLoader: loader as never, sourcePath: typeof input === 'string' ? input : undefined });
        if (o.pages?.length) pages = pages.filter((p) => o.pages!.includes(p.pageNumber));
        const lines = buildLines(pages);
        let tables: CompareTable[] = [];
        try { tables = tablesOf(pages); } catch { /* the analyzer is best effort; lines still allow row matching */ }
        return new CSPdfContent(name, pages, lines, tables, formFieldsOf(buf, o.password));
    }

    /** Only the text inside the given regions (page, from y `top` down to y `bottom`, PDF user space, y up). */
    region(parts: Array<{ page: number; top: number; bottom: number }>, name = this.path): CSPdfContent {
        const inside = (p: number, y: number) => parts.some((r) => r.page === p && y <= r.top && y > r.bottom);
        const pages = this.pages.filter((p) => parts.some((r) => r.page === p.pageNumber))
            .map((p) => ({ ...p, textItems: p.textItems.filter((t) => inside(p.pageNumber, t.y)) }));
        let tables: CompareTable[] = [];
        try { tables = tablesOf(pages); } catch { /* best effort */ }
        return new CSPdfContent(name, pages, buildLines(pages), tables, []);
    }

    /**
     * Repeated records (one block per employee, customer, account): the part of the document that belongs to each key
     * value. A record starts where its key value is printed, moved up by the distance between the first record's
     * highest label and its key (records share a layout), and runs to where the next record starts — on the same page
     * or pages later. Keys not printed anywhere are missing from the map.
     */
    recordBlocks(keys: string[], labels: string[], o: { caseSensitive?: boolean; dayFirst?: boolean } = {}): Map<string, CSPdfContent> {
        const anchors: Array<{ key: string; i: number }> = [];
        const used = new Set<number>();
        const lowLabels = labels.map((l) => cleanText(l).replace(/:\s*$/, '').toLowerCase()).filter(Boolean);
        for (const key of keys) {
            const hits = this.lines.map((l, i) => ({ l, i })).filter(({ l, i }) => !used.has(i) && lineHasValue(l, key, o));
            if (!hits.length) continue;
            // Prefer the line that also names one of the record's labels ("Employee ID: E-1001").
            const best = hits.find(({ l }) => lowLabels.some((lb) => l.text.toLowerCase().includes(lb))) ?? hits[0];
            used.add(best.i);
            anchors.push({ key, i: best.i });
        }
        anchors.sort((a, b) => a.i - b.i);
        const out = new Map<string, CSPdfContent>();
        if (!anchors.length) return out;
        // Lead: from the first record's highest label line (above its key, same page) to the key line.
        const a0 = this.lines[anchors[0].i];
        let lead = 0;
        for (let i = anchors[0].i - 1; i >= 0; i--) {
            const l = this.lines[i];
            if (l.page !== a0.page) break;
            if (lowLabels.some((lb) => l.text.toLowerCase().includes(lb))) lead = Math.max(lead, l.y - a0.y);
        }
        const start = anchors.map((a, j) => ({ page: this.lines[a.i].page, top: j === 0 ? Infinity : this.lines[a.i].y + lead + 2 }));
        const pageNumbers = this.pages.map((p) => p.pageNumber);
        anchors.forEach((a, j) => {
            const from = start[j], to = start[j + 1];
            const parts: Array<{ page: number; top: number; bottom: number }> = [];
            if (to && to.page === from.page) parts.push({ page: from.page, top: from.top, bottom: to.top });
            else {
                parts.push({ page: from.page, top: from.top, bottom: -Infinity });
                for (const pn of pageNumbers) if (pn > from.page && (!to || pn < to.page)) parts.push({ page: pn, top: Infinity, bottom: -Infinity });
                if (to) parts.push({ page: to.page, top: Infinity, bottom: to.top });
            }
            out.set(a.key, this.region(parts, `${this.path} (record ${a.key})`));
        });
        return out;
    }

    /** The value printed for a label (or held by a form field of that name or label). */
    findField(label: string): FoundField | null {
        const want = nameKey(label);
        if (!want) return null;
        const ff = this.formFields.find((f) => nameKey(f.name) === want || (f.label && nameKey(f.label) === want) || nameKey(f.name.split('.').pop() ?? '') === want);
        if (ff) return { value: ff.value, page: 0, how: 'form field' };
        const cell = this.fieldFromCells(label);
        if (cell) return cell;
        const tokens = this.pages.map((p) => p.textItems.filter((t) => t.str.trim() !== ''));
        for (const variant of uniq([label, label.replace(/:\s*$/, ''), label.replace(/:?\s*$/, ':')])) {
            try {
                const r = extractField(tokens, { label: variant } as never);
                if (r.value !== null && cleanText(r.value) !== '' && nameKey(r.value) !== want) return { value: cleanText(r.value), page: (r.anchor?.page ?? 0) + 1, how: 'label' };
            } catch { /* next */ }
        }
        return this.fieldFromLines(label);
    }

    /** A cell that starts with the label: the value is the rest of the cell, else the next cell, else the cell below. */
    private fieldFromCells(label: string): FoundField | null {
        const want = cleanText(label).replace(/:\s*$/, '').toLowerCase();
        if (!want) return null;
        for (let i = 0; i < this.lines.length; i++) {
            const l = this.lines[i];
            for (let ci = 0; ci < l.cells.length; ci++) {
                const c = cleanText(l.cells[ci]);
                if (!c.toLowerCase().startsWith(want)) continue;
                const after = c.slice(want.length);
                if (after && /^[\p{L}\p{N}]/u.test(after) && !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(want.slice(-1))) continue;
                const rest = beforeNextLabel(after.replace(/^\s*[:\-–=]?\s*/, '').trim());
                if (rest) return { value: rest, page: l.page, how: 'line' };
                const next = this.lines[i + 1];
                const nearBelow = next && next.page === l.page && l.y - next.y < 3 * 14;
                // A row of labels over a row of values (a form grid): the same number of cells on the next line.
                const grid = nearBelow && l.cells.length > 1 && next.cells.length === l.cells.length && !l.cells.some((x) => /\d/.test(x) && !/[a-z]/i.test(x));
                if (grid) return { value: cleanText(next.cells[ci]), page: l.page, how: 'line' };
                if (ci + 1 < l.cells.length) return { value: beforeNextLabel(cleanText(l.cells[ci + 1])), page: l.page, how: 'line' };
                if (nearBelow) {
                    const best = closestCell(this.pages, next, xOfCell(this.pages, l, ci));
                    if (best) return { value: cleanText(best), page: l.page, how: 'line' };
                }
            }
        }
        return null;
    }

    private fieldFromLines(label: string): FoundField | null {
        const want = cleanText(label).replace(/:\s*$/, '').toLowerCase();
        if (!want) return null;
        for (let i = 0; i < this.lines.length; i++) {
            const l = this.lines[i];
            // A cell that is the label, then the next cell is the value.
            const ci = l.cells.findIndex((c) => cleanText(c).replace(/:\s*$/, '').toLowerCase() === want);
            if (ci >= 0 && ci + 1 < l.cells.length) return { value: cleanText(l.cells[ci + 1]), page: l.page, how: 'line' };
            const t = l.text.toLowerCase();
            const at = labelAt(t, want);
            if (at < 0) continue;
            const rest = cleanText(l.text.slice(at + want.length)).replace(/^[:\-–=]\s*/, '');
            if (rest) return { value: rest, page: l.page, how: 'line' };
            // The label alone on its line: the value is below it (the nearest cell on the next line, by x).
            const next = this.lines[i + 1];
            if (next && next.page === l.page && ci >= 0) {
                const x = l.cells.length > 1 ? xOfCell(this.pages, l, ci) : l.x;
                const best = closestCell(this.pages, next, x);
                if (best) return { value: cleanText(best), page: l.page, how: 'line' };
            }
            if (next && next.page === l.page) return { value: cleanText(next.cells[0] ?? next.text), page: l.page, how: 'line' };
        }
        return null;
    }

    /** Is the text on the page (whitespace and line breaks do not matter)? */
    contains(text: string, caseSensitive = false): { found: boolean; page?: number } {
        const f = (s: string) => (caseSensitive ? s : s.toLowerCase()).replace(/\s+/g, '');
        const want = f(cleanText(text));
        if (!want) return { found: true };
        for (const p of this.pages) {
            const pageText = f(this.lines.filter((l) => l.page === p.pageNumber).map((l) => l.text).join(' '));
            if (pageText.includes(want)) return { found: true, page: p.pageNumber };
        }
        return { found: false };
    }
}

function uniq<T>(xs: T[]): T[] { return [...new Set(xs)]; }

/** A value printed close to the next label ("5,270.24 Tax:"): the part before that label. */
function beforeNextLabel(v: string): string {
    const cut = v.split(/\s+(?=\p{L}[\p{L}\s().%#/&'-]{0,30}:(?:\s|$))/u)[0];
    return cut.trim() || v;
}

/** A cell, or a run of words in the line, equal to the value (by meaning). */
function lineHasValue(l: PdfLine, value: string, o: { caseSensitive?: boolean; dayFirst?: boolean }): boolean {
    const v = cleanText(value);
    if (!v) return false;
    if (l.cells.some((c) => valuesMatch(v, c, o).equal)) return true;
    const words = l.text.split(' '), n = v.split(' ').length;
    for (let i = 0; i + n <= words.length; i++) if (valuesMatch(v, words.slice(i, i + n).join(' ').replace(/^[:\-–=]+|[,;]+$/g, ''), o).equal) return true;
    return false;
}

/** Index of a label at a word boundary in a line (lower case). */
function labelAt(line: string, label: string): number {
    let i = line.indexOf(label);
    while (i >= 0) {
        const before = i === 0 ? ' ' : line[i - 1], after = line[i + label.length] ?? ' ';
        if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return i;
        i = line.indexOf(label, i + 1);
    }
    return -1;
}

function itemsOfLine(pages: PageContent[], l: PdfLine): TextItem[] {
    const p = pages.find((x) => x.pageNumber === l.page);
    return p ? p.textItems.filter((t) => Math.abs(t.y - l.y) <= Math.max(1, 0.5 * (t.fontSize || t.height || 10)) && t.str.trim()) : [];
}
function xOfCell(pages: PageContent[], l: PdfLine, ci: number): number {
    const items = itemsOfLine(pages, l).sort((a, b) => a.x - b.x);
    const want = cleanText(l.cells[ci]);
    return items.find((t) => cleanText(t.str) && want.startsWith(cleanText(t.str)))?.x ?? l.x;
}
function closestCell(pages: PageContent[], l: PdfLine, x: number): string | null {
    const items = itemsOfLine(pages, l);
    if (!items.length) return null;
    const groups = groupCells(items);
    groups.sort((a, b) => Math.abs(a.x - x) - Math.abs(b.x - x));
    return groups[0]?.text ?? null;
}

function groupCells(items: TextItem[]): Array<{ x: number; text: string }> {
    const sorted = items.slice().sort((a, b) => a.x - b.x);
    const out: Array<{ x: number; end: number; text: string; fs: number }> = [];
    for (const t of sorted) {
        const fs = t.fontSize || t.height || 10;
        const last = out[out.length - 1];
        const gap = last ? t.x - last.end : Infinity;
        if (last && gap < 1.2 * Math.max(fs, last.fs)) {
            last.text += (gap > 0.15 * fs && !last.text.endsWith(' ') ? ' ' : '') + t.str;
            last.end = Math.max(last.end, t.x + t.width);
        } else out.push({ x: t.x, end: t.x + t.width, text: t.str, fs });
    }
    return out.map((g) => ({ x: g.x, text: cleanText(g.text) })).filter((g) => g.text);
}

/** Text lines, top to bottom per page: items on one baseline; cells split at gaps wider than ~1.2 em. */
export function buildLines(pages: PageContent[]): PdfLine[] {
    const out: PdfLine[] = [];
    for (const p of pages) {
        const items = p.textItems.filter((t) => t.str.trim() !== '' && !t.rotation).sort((a, b) => b.y - a.y || a.x - b.x);
        const rows: TextItem[][] = [];
        for (const t of items) {
            const fs = t.fontSize || t.height || 10;
            const row = rows.find((r) => Math.abs(r[0].y - t.y) <= 0.45 * Math.max(fs, r[0].fontSize || r[0].height || 10));
            if (row) row.push(t); else rows.push([t]);
        }
        rows.sort((a, b) => b[0].y - a[0].y);
        for (const r of rows) {
            const cells = groupCells(r);
            if (!cells.length) continue;
            out.push({ page: p.pageNumber, y: r[0].y, x: cells[0].x, cells: cells.map((c) => c.text), cellX: cells.map((c) => c.x), text: cells.map((c) => c.text).join(' ') });
        }
        // Rotated text (vertical labels, landscape stamps) as lines of their own.
        for (const t of p.textItems.filter((t) => t.str.trim() && t.rotation)) out.push({ page: p.pageNumber, y: t.y, x: t.x, cells: [cleanText(t.str)], cellX: [t.x], text: cleanText(t.str) });
    }
    return out;
}

/** Tables found by the layout analyzer: every section with at least two headed columns and one data row. */
function tablesOf(pages: PageContent[]): CompareTable[] {
    const r = analyzeReport(pages);
    const out: CompareTable[] = [];
    for (const s of r.mergedSections) {
        const headed = s.columns.filter((c) => c.header && cleanText(c.header));
        const rows = s.tableRows.filter((x) => !x.isGroupHeader && x.cells.some((c) => c && cleanText(c)));
        if (headed.length < 2 || !rows.length) continue;
        out.push({
            name: cleanText(s.title) || `table ${out.length + 1}`,
            columns: s.columns.map((c, i) => cleanText(c.header ?? '') || `column ${i + 1}`),
            rows: rows.map((x) => x.cells.map((c) => cleanText(c ?? ''))),
            page: s.startPage,
        });
    }
    return out;
}

function formFieldsOf(buf: Buffer, password?: string): PdfFormField[] {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CSPdfDocument } = require('../../pdf/document/CSPdfDocument') as typeof import('../../pdf/document/CSPdfDocument');
        const doc = CSPdfDocument.open(buf, password !== undefined ? { password } : {});
        if (!doc.hasForms) return [];
        const out = new Map<string, PdfFormField>();
        for (const p of doc.pages) for (const a of doc.annotations(p.number)) {
            const f = a.field;
            if (!f || !f.name || f.type === 'button' || f.type === 'signature') continue;
            const v = Array.isArray(f.value) ? f.value.join(', ') : f.value ?? '';
            const value = (f.type === 'checkbox' || f.type === 'radio') ? (v && v !== 'Off' ? (f.type === 'radio' ? v : 'Yes') : (f.type === 'radio' ? '' : 'No')) : v;
            if (!out.has(f.name) || (value && !out.get(f.name)!.value)) out.set(f.name, { name: f.name, label: f.label ?? null, type: f.type, value });
        }
        return [...out.values()];
    } catch { return []; }
}
