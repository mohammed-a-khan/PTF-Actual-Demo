/**
 * One comparer for every source: expected data (fields, tables, required text) against a PDF's content, and a
 * reference PDF against a candidate PDF.
 *
 * Tables: the PDF table is chosen by column names (and the table name); rows are matched by key columns (given, or
 * the first expected column whose values are unique), else by the most similar row. When the PDF has no table the
 * analyzer can see (letters, statements drawn without columns, multi-column pages), an expected row still matches a
 * text line that holds all of its values in order — so any PDF layout can be checked.
 */
import type { CompareFinding, CompareOptions, CompareResult, CompareTable, ExpectedData } from './CSCompareTypes';
import { emptyCounts } from './CSCompareTypes';
import { CSPdfContent, PdfLine } from './CSPdfContent';
import { cleanText, nameKey, parseDate, parseNumber, valueKey, valuesMatch } from './CSValueMatcher';
import { expectedFromObject } from './CSExpectedData';

type Ctx = { o: CompareOptions; findings: CompareFinding[]; matched: CompareResult['matched']; counts: ReturnType<typeof emptyCounts> };

export function compareWithPdf(expected: ExpectedData, pdf: CSPdfContent, o: CompareOptions = {}): CompareResult {
    const t0 = Date.now();
    const c: Ctx = { o, findings: [], matched: [], counts: emptyCounts() };
    for (const f of expected.fields) checkField(c, pdf, f.label, f.value);
    for (const t of expected.tables) checkTable(c, pdf, t);
    for (const s of expected.contains) {
        c.counts.textChecked++;
        const r = pdf.contains(s, o.caseSensitive);
        if (r.found) { c.counts.textMatched++; c.matched.push({ where: 'text', expected: s, actual: s, page: r.page, how: 'contains' }); }
        else c.findings.push({ kind: 'TEXT_MISSING', where: 'text', expected: s, note: 'not found on any page' });
    }
    for (const s of expected.notContains ?? []) {
        c.counts.textChecked++;
        const r = pdf.contains(s, o.caseSensitive);
        if (r.found) c.findings.push({ kind: 'TEXT_PRESENT', where: 'text', expected: `(absent) ${s}`, actual: s, page: r.page, note: 'must not appear' });
        else c.counts.textMatched++;
    }
    return { passed: c.findings.length === 0, pdf: pdf.path, source: expected.source, counts: c.counts, findings: c.findings, matched: c.matched, durationMs: Date.now() - t0 };
}

function checkField(c: Ctx, pdf: CSPdfContent, label: string, value: string): void {
    c.counts.fieldsChecked++;
    const pdfLabel = c.o.labelMap?.[label] ?? label;
    const found = pdf.findField(pdfLabel);
    const where = `field "${label}"`;
    if (!found) {
        // The label is not printed (or worded differently): accept the value printed anywhere, and say so.
        const anywhere = value && pdf.contains(value, c.o.caseSensitive);
        if (anywhere && anywhere.found) {
            c.counts.fieldsMatched++;
            c.matched.push({ where, expected: value, actual: value, page: anywhere.page, how: 'value found in text (label not found)' });
            return;
        }
        c.findings.push({ kind: 'FIELD_MISSING', where, expected: value, note: `label "${pdfLabel}" not found` });
        return;
    }
    const m = valuesMatch(value, found.value, c.o);
    if (m.equal) {
        c.counts.fieldsMatched++;
        c.matched.push({ where, expected: value, actual: found.value, page: found.page || undefined, how: `${found.how}, ${m.how}` });
        return;
    }
    // The label's neighbour may be another label (a form laid out in a grid); the value may still be on that line.
    const line = pdf.lines.find((l) => l.text.toLowerCase().includes(cleanText(pdfLabel).replace(/:\s*$/, '').toLowerCase()) && l.cells.some((x) => valuesMatch(value, x, c.o).equal));
    if (line) { c.counts.fieldsMatched++; c.matched.push({ where, expected: value, actual: value, page: line.page, how: 'value on the label line' }); return; }
    c.findings.push({ kind: 'FIELD_MISMATCH', where, expected: value, actual: found.value, page: found.page || undefined, note: m.note ?? `found by ${found.how}` });
}

/** The PDF table whose columns best match, with the column mapping expected → PDF (index or -1). */
export function pickTable(expected: CompareTable, tables: CompareTable[], o: CompareOptions): { table: CompareTable; map: number[] } | null {
    let best: { table: CompareTable; map: number[]; score: number } | null = null;
    for (const t of tables) {
        const keys = t.columns.map(nameKey);
        const map = expected.columns.map((col) => {
            const want = nameKey(o.columnMap?.[col] ?? col);
            let i = keys.indexOf(want);
            if (i < 0) i = keys.findIndex((k) => k && want && (k.includes(want) || want.includes(k)) && Math.min(k.length, want.length) >= 3);
            return i;
        });
        let score = map.filter((i) => i >= 0).length;
        if (nameKey(t.name) && nameKey(t.name) === nameKey(expected.name)) score += 0.5;
        if (score >= 1 && (!best || score > best.score || (score === best.score && t.rows.length > best.table.rows.length))) best = { table: t, map, score };
    }
    if (!best) return null;
    // Columns the PDF table shows under other names: assign by values when one unmatched PDF column fits.
    return { table: best.table, map: best.map };
}

function checkTable(c: Ctx, pdf: CSPdfContent, t: CompareTable): void {
    c.counts.tablesChecked++;
    const where = `table "${t.name}"`;
    const picked = pickTable(t, pdf.tables, c.o);
    if (picked) {
        c.counts.tablesFound++;
        for (let i = 0; i < t.columns.length; i++) if (picked.map[i] < 0) {
            c.findings.push({ kind: 'COLUMN_MISSING', where: `${where} column "${t.columns[i]}"`, page: picked.table.page, note: `PDF table "${picked.table.name}" has columns: ${picked.table.columns.join(', ')}` });
        }
    }
    const keyCols = keyColumns(t, c.o);
    const used = new Set<number>();
    const unmatched: number[] = [];
    const matchedOrder: number[] = [];
    t.rows.forEach((row, ri) => {
        c.counts.rowsChecked++;
        const label = rowLabel(t, row, keyCols, ri);
        if (picked) {
            const pi = findRow(t, row, picked, keyCols, used, c.o);
            if (pi >= 0) {
                used.add(pi); matchedOrder.push(pi);
                // Cells that disagree may only be a column the analyzer split or merged: when the row's values are
                // all printed, in order, on one text line, the row is right.
                const pdfRow = picked.table.rows[pi];
                const differs = t.columns.some((_, i) => picked.map[i] >= 0 && !valuesMatch(row[i], pdfRow[picked.map[i]] ?? '', c.o).equal);
                const hit = differs ? rowInLines(row, pdf.lines, c.o) : null;
                if (hit) {
                    const filled = row.filter((v) => cleanText(v)).length;
                    c.counts.rowsMatched++; c.counts.cellsChecked += filled; c.counts.cellsMatched += filled;
                    c.matched.push({ where: `${where} ${label}`, expected: row.join(' | '), actual: hit.text, page: hit.page, how: 'row found in text line (table columns split differently)' });
                    return;
                }
                compareCells(c, `${where} ${label}`, t, row, pdfRow, picked.map, picked.table.page);
                return;
            }
        }
        unmatched.push(ri);
    });
    // Rows not in a detected table: look for a text line (or two) holding all of the row's values, in order.
    for (const ri of unmatched) {
        const row = t.rows[ri];
        const label = rowLabel(t, row, keyCols, ri);
        const hit = rowInLines(row, pdf.lines, c.o) ?? rowInWrappedLines(row, pdf.lines, c.o);
        if (hit) {
            c.counts.rowsMatched++;
            const filled = row.filter((v) => cleanText(v)).length;
            c.counts.cellsChecked += filled; c.counts.cellsMatched += filled;
            c.matched.push({ where: `${where} ${label}`, expected: row.join(' | '), actual: hit.text, page: hit.page, how: 'row found in text line' });
            continue;
        }
        const near = closestLine(row, pdf.lines, c.o);
        c.findings.push({ kind: 'ROW_MISSING', where: `${where} ${label}`, expected: row.join(' | '), actual: near?.text, page: near?.page, note: near ? 'closest line shown' : undefined });
    }
    if (picked && c.o.failOnExtraRows) {
        picked.table.rows.forEach((r, i) => {
            if (!used.has(i)) c.findings.push({ kind: 'ROW_EXTRA', where: `${where} PDF row ${i + 1}`, actual: r.join(' | '), page: picked.table.page, note: 'in the PDF, not in the expected data' });
        });
    }
    if (picked && c.o.rowOrder) {
        for (let i = 1; i < matchedOrder.length; i++) if (matchedOrder[i] < matchedOrder[i - 1]) {
            c.findings.push({ kind: 'ROW_ORDER', where, note: `expected row ${i + 1} appears before row ${i} in the PDF` });
            break;
        }
    }
}

function keyColumns(t: CompareTable, o: CompareOptions): number[] {
    if (o.keyColumns?.length) {
        const idx = o.keyColumns.map((k) => t.columns.findIndex((c) => nameKey(c) === nameKey(k))).filter((i) => i >= 0);
        if (idx.length) return idx;
    }
    // The first identifier-like column: its filled values unique and covering most rows (total rows may leave it
    // empty). Text identifiers ("SKU-1000", "North") before numbers, which can change from one version to the next.
    const candidates: Array<{ i: number; numeric: boolean }> = [];
    for (let i = 0; i < t.columns.length; i++) {
        const vals = t.rows.map((r) => valueKey(r[i], o)).filter((v) => v);
        if (!vals.length || vals.length < Math.max(1, Math.ceil(0.6 * t.rows.length)) || new Set(vals).size !== vals.length) continue;
        candidates.push({ i, numeric: vals.every((v) => v.startsWith('n:')) });
    }
    const pick = candidates.find((c) => !c.numeric) ?? candidates[0];
    return pick ? [pick.i] : [];
}

function rowLabel(t: CompareTable, row: string[], keyCols: number[], ri: number): string {
    return keyCols.length && keyCols.every((k) => cleanText(row[k])) ? `row ${keyCols.map((k) => `${t.columns[k]}=${row[k]}`).join(', ')}` : `row ${ri + 1}`;
}

function findRow(t: CompareTable, row: string[], p: { table: CompareTable; map: number[] }, keyCols: number[], used: Set<number>, o: CompareOptions): number {
    const keyMapped = keyCols.filter((k) => p.map[k] >= 0);
    if (keyMapped.length && keyMapped.every((k) => valueKey(row[k], o))) {
        const want = keyMapped.map((k) => valueKey(row[k], o)).join('|');
        const i = p.table.rows.findIndex((r, i) => !used.has(i) && keyMapped.map((k) => valueKey(r[p.map[k]], o)).join('|') === want);
        if (i >= 0) return i;
        // A key cell may hold more than the key ("1001 Smith"): accept when the key value matches by meaning.
        const j = p.table.rows.findIndex((r, i) => !used.has(i) && keyMapped.every((k) => valuesMatch(row[k], r[p.map[k]], o).equal));
        if (j >= 0) return j;
        return -1;
    }
    // No key: the unused row with the most equal cells (at least half).
    let best = -1, bestScore = 0;
    const filled = row.map((v, i) => (cleanText(v) && p.map[i] >= 0 ? i : -1)).filter((i) => i >= 0);
    p.table.rows.forEach((r, i) => {
        if (used.has(i)) return;
        const s = filled.filter((k) => valuesMatch(row[k], r[p.map[k]], o).equal).length;
        if (s > bestScore) { best = i; bestScore = s; }
    });
    return bestScore >= Math.max(1, Math.ceil(filled.length / 2)) ? best : -1;
}

function compareCells(c: Ctx, where: string, t: CompareTable, row: string[], pdfRow: string[], map: number[], page?: number): void {
    let ok = true;
    for (let i = 0; i < t.columns.length; i++) {
        if (map[i] < 0) continue;
        c.counts.cellsChecked++;
        const a = pdfRow[map[i]] ?? '';
        const m = valuesMatch(row[i], a, c.o);
        if (m.equal) { c.counts.cellsMatched++; continue; }
        ok = false;
        c.findings.push({ kind: 'CELL_MISMATCH', where: `${where} column "${t.columns[i]}"`, expected: row[i], actual: a, page, note: m.note });
    }
    if (ok) { c.counts.rowsMatched++; c.matched.push({ where, expected: row.join(' | '), actual: pdfRow.join(' | '), page, how: 'table row' }); }
}

/** A line (or a line joined with the next, for wrapped rows) whose cells hold the row's values in order. */
function rowInLines(row: string[], lines: PdfLine[], o: CompareOptions): PdfLine | null {
    const vals = row.map(cleanText).filter((v) => v);
    if (!vals.length) return null;
    for (let i = 0; i < lines.length; i++) {
        for (const cand of [lines[i], joined(lines[i], lines[i + 1])]) {
            if (!cand) continue;
            if (valuesInOrder(vals, cand, o)) return cand;
        }
    }
    return null;
}

/**
 * A table row whose text cells wrap onto several lines (above and below the line with the numbers): the short values
 * (numbers, dates, single words) must be on one line in order; each longer text value must be the text of one column
 * stacked over the nearby lines (cells at the same x, top to bottom).
 */
function rowInWrappedLines(row: string[], lines: PdfLine[], o: CompareOptions): PdfLine | null {
    const vals = row.map(cleanText).filter((v) => v);
    const long = vals.filter((v) => v.split(' ').length >= 3 && parseNumber(v) === null && parseDate(v) === null);
    if (!long.length) return null;
    const short = vals.filter((v) => !long.includes(v));
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (short.length && !valuesInOrder(short, l, o)) continue;
        const near = lines.filter((m, j) => m.page === l.page && Math.abs(j - i) <= 4 && Math.abs(m.y - l.y) <= 40).sort((a, b) => b.y - a.y);
        const ok = long.every((v) => inPieces(v, near, o));
        if (ok) return { ...l, text: `${l.text} / ${long.join(' / ')}` };
    }
    return null;
}

/** The value's words, split into pieces on consecutive lines (top to bottom), each piece contiguous in its line. */
function inPieces(value: string, lines: PdfLine[], o: CompareOptions): boolean {
    const f = (s: string) => (o.caseSensitive ? s : s.toLowerCase()).split(/\s+/).filter(Boolean);
    const v = f(cleanText(value));
    const ls = lines.map((l) => f(l.text));
    const from = (pos: number, li: number): boolean => {
        if (pos === v.length) return true;
        for (let a = li; a < ls.length; a++) {
            const t = ls[a];
            // The longest run of v starting at pos inside line a; a wrapped piece ends a line or ends the value.
            for (let i = 0; i < t.length; i++) {
                let k = 0;
                while (pos + k < v.length && i + k < t.length && t[i + k] === v[pos + k]) k++;
                if (k && (pos + k === v.length || i + k === t.length || t.length - (i + k) <= 6) && from(pos + k, a + 1)) return true;
            }
            if (pos > 0) return false; // the next piece must be on the next line
        }
        return false;
    };
    return from(0, 0);
}

function joined(a: PdfLine, b?: PdfLine): PdfLine | null {
    if (!b || b.page !== a.page) return null;
    return { ...a, cells: [...a.cells, ...b.cells], cellX: [...a.cellX, ...b.cellX], text: `${a.text} ${b.text}` };
}

/** Each value matches a cell, or a run of words inside a cell, in left-to-right order. */
function valuesInOrder(vals: string[], line: PdfLine, o: CompareOptions): boolean {
    // Tokens: every cell, plus the words of every cell, with their position.
    let pos = 0;
    const words: Array<{ s: string; cell: number }> = [];
    line.cells.forEach((cell, ci) => cell.split(' ').forEach((w) => words.push({ s: w, cell: ci })));
    for (const v of vals) {
        const n = v.split(' ').length;
        let found = -1;
        for (let w = pos; w + n <= words.length && found < 0; w++) {
            const piece = words.slice(w, w + n).map((x) => x.s).join(' ');
            if (valuesMatch(v, piece, o).equal) found = w + n;
        }
        // A number printed with a space as thousands separator ("1 250,00") spans two words.
        if (found < 0) for (let w = pos; w + n + 1 <= words.length && found < 0; w++) {
            if (valuesMatch(v, words.slice(w, w + n + 1).map((x) => x.s).join(' '), o).equal) found = w + n + 1;
        }
        if (found < 0) return false;
        pos = found;
    }
    return true;
}

function closestLine(row: string[], lines: PdfLine[], o: CompareOptions): PdfLine | null {
    const vals = row.map(cleanText).filter((v) => v);
    let best: PdfLine | null = null, score = 0;
    for (const l of lines) {
        const s = vals.filter((v) => l.cells.some((c) => valuesMatch(v, c, o).equal) || l.text.toLowerCase().includes(v.toLowerCase())).length;
        if (s > score) { score = s; best = l; }
    }
    return score > 0 ? best : null;
}

// ---- PDF against PDF.

const DYNAMIC: RegExp[] = [
    /\bpage\s*:?\s*\d+\s*(of|\/)\s*\d+\b/gi,
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    // A date followed by a time: a run stamp ("05/20/2021 1:18 PM", "2026-11-23 14:05:09", "20 May 2021 13:05").
    /\b(\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}|\d{1,2}\s+[A-Za-z]{3,9}\.?\s+\d{4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})[\sT,]+\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*([AaPp][Mm])?(\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2}))?/g,
];

function masker(o: CompareOptions): (s: string) => string {
    const extra = (o.ignore ?? []).map((r) => new RegExp(r, 'gi'));
    const all = [...(o.ignoreDynamic === false ? [] : DYNAMIC), ...extra];
    return (s) => all.reduce((acc, re) => acc.replace(re, '‹ignored›'), cleanText(s));
}

/** The reference PDF's content as expected data: its tables and form fields (text is compared line by line). */
export function compareTwoPdfs(reference: CSPdfContent, candidate: CSPdfContent, o: CompareOptions = {}): CompareResult {
    const t0 = Date.now();
    const c: Ctx = { o, findings: [], matched: [], counts: emptyCounts() };
    if (reference.pageCount !== candidate.pageCount)
        c.findings.push({ kind: 'PAGE_COUNT', where: 'document', expected: String(reference.pageCount), actual: String(candidate.pageCount) });
    const mask = masker(o);
    const fold = (s: string) => (o.caseSensitive ? s : s.toLowerCase());
    // Text, page by page when the page counts agree (localises differences), else the whole document.
    const groups: Array<[PdfLine[], PdfLine[], string]> = reference.pageCount === candidate.pageCount
        ? reference.pages.map((p, i) => [reference.lines.filter((l) => l.page === p.pageNumber), candidate.lines.filter((l) => l.page === candidate.pages[i].pageNumber), `page ${p.pageNumber}`])
        : [[reference.lines, candidate.lines, 'document']];
    for (const [ra, cb, label] of groups) {
        const a = ra.map((l) => fold(mask(l.text))), b = cb.map((l) => fold(mask(l.text)));
        for (const d of diffLines(a, b)) {
            if (d.op === 'same') { c.counts.textChecked++; c.counts.textMatched++; continue; }
            if (d.op === 'changed') {
                c.counts.textChecked++;
                // Equal by meaning (numbers and dates formatted differently)?
                const rc = ra[d.a!].cells, cc = cb[d.b!].cells;
                if (rc.length === cc.length && rc.every((x, i) => valuesMatch(mask(x), mask(cc[i]), o).equal)) { c.counts.textMatched++; continue; }
                c.findings.push({ kind: 'TEXT_CHANGED', where: `${label} line ${d.a! + 1}`, expected: ra[d.a!].text, actual: cb[d.b!].text, page: ra[d.a!].page });
            } else if (d.op === 'del') { c.counts.textChecked++; c.findings.push({ kind: 'TEXT_MISSING', where: `${label} line ${d.a! + 1}`, expected: ra[d.a!].text, page: ra[d.a!].page }); }
            else c.findings.push({ kind: 'TEXT_EXTRA', where: `${label}`, actual: cb[d.b!].text, page: cb[d.b!].page });
        }
    }
    // Tables cell by cell (catches a value moved to another row even when the line text looks alike).
    for (const t of reference.tables) {
        c.counts.tablesChecked++;
        const p = pickTable(t, candidate.tables, o);
        if (!p) { c.findings.push({ kind: 'TABLE_MISSING', where: `table "${t.name}"`, page: t.page }); continue; }
        c.counts.tablesFound++;
        const keyCols = keyColumns(t, o);
        const used = new Set<number>();
        t.rows.forEach((row, ri) => {
            c.counts.rowsChecked++;
            const masked = row.map(mask);
            const pi = findRow(t, masked, { table: { ...p.table, rows: p.table.rows.map((r) => r.map(mask)) }, map: p.map }, keyCols, used, o);
            if (pi < 0) { c.findings.push({ kind: 'ROW_MISSING', where: `table "${t.name}" ${rowLabel(t, row, keyCols, ri)}`, expected: row.join(' | '), page: t.page }); return; }
            used.add(pi);
            compareCells(c, `table "${t.name}" ${rowLabel(t, row, keyCols, ri)}`, t, masked, p.table.rows[pi].map(mask), p.map, p.table.page);
        });
        p.table.rows.forEach((r, i) => { if (!used.has(i)) c.findings.push({ kind: 'ROW_EXTRA', where: `table "${t.name}" candidate row ${i + 1}`, actual: r.join(' | '), page: p.table.page }); });
    }
    for (const f of reference.formFields) {
        c.counts.fieldsChecked++;
        const g = candidate.formFields.find((x) => x.name === f.name);
        if (!g) { c.findings.push({ kind: 'FIELD_MISSING', where: `form field "${f.name}"`, expected: f.value }); continue; }
        if (valuesMatch(f.value, g.value, o).equal) { c.counts.fieldsMatched++; continue; }
        c.findings.push({ kind: 'FIELD_MISMATCH', where: `form field "${f.name}"`, expected: f.value, actual: g.value });
    }
    return { passed: c.findings.length === 0, pdf: candidate.path, source: `reference PDF ${reference.path}`, counts: c.counts, findings: dedupeTextVsTable(c.findings), matched: c.matched, durationMs: Date.now() - t0 };
}

/** When a table cell differs, the same difference also shows as a changed text line: keep both (they point to the
 *  same place), but list the cell findings first, they are the precise ones. */
function dedupeTextVsTable(f: CompareFinding[]): CompareFinding[] {
    const rank = (k: string) => (k === 'CELL_MISMATCH' || k === 'ROW_MISSING' || k === 'ROW_EXTRA' ? 0 : 1);
    return f.slice().sort((a, b) => rank(a.kind) - rank(b.kind));
}

/** Line diff (LCS) with substitutions paired as "changed". Large inputs fall back to a hashed multiset diff. */
export function diffLines(a: string[], b: string[]): Array<{ op: 'same' | 'changed' | 'del' | 'add'; a?: number; b?: number }> {
    const out: Array<{ op: 'same' | 'changed' | 'del' | 'add'; a?: number; b?: number }> = [];
    if (a.length * b.length > 4_000_000) {
        const pool = new Map<string, number[]>();
        b.forEach((s, i) => pool.set(s, [...(pool.get(s) ?? []), i]));
        const usedB = new Set<number>();
        a.forEach((s, i) => { const q = pool.get(s); if (q?.length) { const j = q.shift()!; usedB.add(j); out.push({ op: 'same', a: i, b: j }); } else out.push({ op: 'del', a: i }); });
        b.forEach((_, j) => { if (!usedB.has(j)) out.push({ op: 'add', b: j }); });
        return pairChanges(out);
    }
    const n = a.length, m = b.length;
    const L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) { out.push({ op: 'same', a: i++, b: j++ }); }
        else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: 'del', a: i++ });
        else out.push({ op: 'add', b: j++ });
    }
    while (i < n) out.push({ op: 'del', a: i++ });
    while (j < m) out.push({ op: 'add', b: j++ });
    return pairChanges(out);
}

/** A deletion next to an addition is one changed line. */
function pairChanges(ops: Array<{ op: 'same' | 'changed' | 'del' | 'add'; a?: number; b?: number }>) {
    const out: typeof ops = [];
    for (let k = 0; k < ops.length; k++) {
        const x = ops[k];
        if (x.op !== 'same') {
            // Collect the run of non-same ops and pair dels with adds in order.
            let e = k; while (e < ops.length && ops[e].op !== 'same') e++;
            const dels = ops.slice(k, e).filter((y) => y.op === 'del'), adds = ops.slice(k, e).filter((y) => y.op === 'add');
            const pairs = Math.min(dels.length, adds.length);
            for (let p = 0; p < pairs; p++) out.push({ op: 'changed', a: dels[p].a, b: adds[p].b });
            for (const d of dels.slice(pairs)) out.push(d);
            for (const ad of adds.slice(pairs)) out.push(ad);
            k = e - 1;
        } else out.push(x);
    }
    return out;
}

// ---- Repeated records.

/**
 * One record per row (employees, customers, accounts): each row's fields and tables are checked only inside that
 * record's block of the PDF (CSPdfContent.recordBlocks), so a value printed for another record never counts.
 */
export function compareRecords(rows: Array<Record<string, unknown>>, keyColumn: string, pdf: CSPdfContent, source: string, o: CompareOptions = {}): CompareResult {
    const t0 = Date.now();
    const counts = emptyCounts();
    const findings: CompareFinding[] = [], matched: CompareResult['matched'] = [];
    const keyOf = (r: Record<string, unknown>) => cleanText(r[keyColumn] instanceof Date ? (r[keyColumn] as Date).toISOString().slice(0, 10) : String(r[keyColumn] ?? ''));
    if (rows.length && !rows.some((r) => keyColumn in r)) throw new Error(`The key column "${keyColumn}" is not in the data. Columns: ${Object.keys(rows[0]).join(', ')}`);
    const labels = [...new Set(rows.flatMap((r) => Object.keys(r).filter((k) => !k.startsWith('_') && !Array.isArray(r[k]))))];
    const blocks = pdf.recordBlocks(rows.map(keyOf), labels.map((l) => o.labelMap?.[l] ?? l), o);
    for (const row of rows) {
        const key = keyOf(row);
        const tag = `record ${keyColumn}=${key}`;
        const block = blocks.get(key);
        const e = expectedFromObject(row, tag).expected;
        if (!block) {
            counts.fieldsChecked += e.fields.length;
            findings.push({ kind: 'RECORD_MISSING', where: tag, expected: key, note: `"${key}" is not printed in the PDF` });
            continue;
        }
        const r = compareWithPdf(e, block, o);
        for (const k of Object.keys(counts) as Array<keyof typeof counts>) counts[k] += r.counts[k];
        for (const f of r.findings) findings.push({ ...f, where: `${tag} › ${f.where}` });
        for (const m of r.matched) matched.push({ ...m, where: `${tag} › ${m.where}` });
    }
    return { passed: findings.length === 0, pdf: pdf.path, source, counts, findings, matched, durationMs: Date.now() - t0 };
}
