/**
 * Universal PDF comparison steps: any PDF against any source, one comparison, one report.
 *
 *   Then the PDF "out/invoice.pdf" matches the data file "test/data/invoice.json"
 *   Then the PDF "out/orders.pdf" matches the data file "test/data/orders.xlsx" sheet "Q3"
 *   Then the PDF "last download" matches the query "SELECT order_no, amount FROM orders WHERE batch = 7" on connection "APP_DB"
 *   Then the PDF "last download" matches the API response "getInvoice" at path "data.lines"
 *   Then the PDF "last download" matches the UI table "#orders-grid"
 *   Then the PDF "last download" matches the UI values:
 *     | Invoice No | #invoiceNumber |
 *     | Total      | [data-test=total] |
 *   Then the PDF "last download" matches the saved values:
 *     | Customer | customerName |
 *   Then the PDF "last download" shows:
 *     | Order No | Amount |
 *     | 1001     | 250.00 |
 *   Then the PDF "candidate.pdf" matches the PDF "baseline.pdf"
 *   Given PDF comparison options:
 *     | key columns | Order No |
 *     | tolerance   | 0.01     |
 *
 * PDF paths: relative to CS_QA_WORKSPACE_ROOT (or the working directory), "{{variable}}" values, or "last download"
 * for the latest file the browser downloaded. Values are equal by meaning (1250 = $1,250.00; 2026-03-04 = Mar 4, 2026).
 * See docs/pdf-engine/PDF-COMPARE-GUIDE.md.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CSBDDStepDef } from '../../bdd/CSStepRegistry';
import { CSBDDContext } from '../../bdd/CSBDDContext';
import { CSReporter } from '../../reporter/CSReporter';
import { CSValueResolver } from '../../utils/CSValueResolver';
import { resolveReportValidationOutputDir } from '../../report-validation/CSReportDiffReporter';
import {
    CSPdfContent, CompareOptions, CompareResult, ExpectedData,
    atPath, compareRecords, compareTwoPdfs, compareWithPdf, emptyExpected, expectedFromDataTable, expectedFromObject, expectedFromRows,
    failureMessage, summaryLine, writeCompareReport,
} from '../../report-validation/compare';
import { readUiTable, readUiValue } from '../../report-validation/compare/CSUiReader';

const OPTIONS_KEY = 'pdfCompareOptions';

function ctx(): CSBDDContext { return CSBDDContext.getInstance(); }

/** A value saved earlier: scenario variables, scenario data ("user saves .. as .."), feature and API variables. */
function savedValue(name: string): unknown {
    const n = name.trim().replace(/^\{\{|\}\}$/g, '');
    let v: unknown = ctx().getVariable(n);
    if (v === undefined) {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CSScenarioContext } = require('../../bdd/CSScenarioContext');
        v = CSScenarioContext.getInstance().get(n);
    }
    if (v === undefined) {
        const r = resolveText(`{{${n}}}`);
        if (r !== `{{${n}}}`) v = r;
    }
    return v;
}
function resolveText(s: string): string { return CSValueResolver.resolve(s, ctx()); }

function resolvePdf(p: string): string {
    const v = resolveText(p).trim();
    if (/^(the )?(last|latest) download(ed)?( pdf)?$/i.test(v)) {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CSTestResultsManager } = require('../../reporter/CSTestResultsManager');
        const latest = CSTestResultsManager.getInstance().getLatestDownloadedFile?.();
        if (!latest?.filePath) throw new Error('No downloaded file is tracked yet. Download the PDF in the browser first, or give its path.');
        return latest.filePath;
    }
    return resolveFile(v);
}

function resolveFile(v: string): string {
    if (path.isAbsolute(v)) return v;
    const root = process.env['CS_QA_WORKSPACE_ROOT'] || process.cwd();
    return path.join(root, v);
}

function rawTable(dt: unknown): string[][] {
    if (!dt) return [];
    const d = dt as { raw?: () => string[][]; rows?: () => string[][] };
    if (typeof d.raw === 'function') return d.raw();
    if (Array.isArray(dt)) return dt as string[][];
    return [];
}

/** | option | value | rows → CompareOptions. */
export function parseOptions(rows: string[][]): CompareOptions {
    const o: CompareOptions = {};
    const list = (v: string) => v.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
    const bool = (v: string) => /^(true|yes|y|on|1)$/i.test(v.trim());
    for (const r of rows) {
        if (r.length < 2) continue;
        const k = r[0].toLowerCase().replace(/[^a-z]/g, ''), v = resolveText(String(r[1]));
        if (['option', 'name', 'setting'].includes(k)) continue;
        if (k === 'tolerance' || k === 'numbertolerance') o.numberTolerance = Number(v);
        else if (k === 'casesensitive') o.caseSensitive = bool(v);
        else if (k === 'dayfirst' || k === 'dateorder') o.dayFirst = k === 'dayfirst' ? bool(v) : /^d/i.test(v);
        else if (k === 'keycolumns' || k === 'key' || k === 'keycolumn') o.keyColumns = list(v);
        else if (k === 'failonextrarows' || k === 'extrarows') o.failOnExtraRows = k === 'extrarows' ? /^(fail|error|true|yes)$/i.test(v) : bool(v);
        else if (k === 'roworder') o.rowOrder = bool(v);
        else if (k === 'ignore') o.ignore = [...(o.ignore ?? []), v];
        else if (k === 'ignoredynamic' || k === 'ignoredynamiccontent') o.ignoreDynamic = bool(v);
        else if (k === 'password') o.password = v;
        else if (k === 'pages') o.pages = list(v).flatMap((x) => { const m = /^(\d+)-(\d+)$/.exec(x); return m ? Array.from({ length: +m[2] - +m[1] + 1 }, (_, i) => +m[1] + i) : [Number(x)]; }).filter((n) => n > 0);
        else if (k === 'columnmap' || k === 'column' || k === 'labelmap' || k === 'label') {
            const target = k.startsWith('column') ? (o.columnMap ??= {}) : (o.labelMap ??= {});
            for (const pair of v.split(';')) { const [a, b] = pair.split('='); if (a && b) target[a.trim()] = b.trim(); }
        } else throw new Error(`Unknown PDF comparison option "${r[0]}". Use: tolerance, case sensitive, day first, key columns, extra rows, row order, ignore, ignore dynamic, pages, password, column map, label map.`);
    }
    return o;
}

/** Options set by "PDF comparison options:" hold for the rest of the scenario only. */
function savedOptions(): CompareOptions {
    const s = ctx().get(OPTIONS_KEY) as { scenario?: string; options: CompareOptions } | undefined;
    return s && s.scenario === ctx().getCurrentScenario() ? s.options : {};
}

function currentOptions(extra: CompareOptions = {}): CompareOptions {
    const saved = savedOptions();
    return { ...saved, ...extra, ignore: [...(saved.ignore ?? []), ...(extra.ignore ?? [])] };
}

async function run(pdfRef: string, expected: ExpectedData, extra: CompareOptions = {}): Promise<CompareResult> {
    const o = currentOptions(extra);
    const pdfPath = resolvePdf(pdfRef);
    if (!fs.existsSync(pdfPath)) throw new Error(`PDF not found: ${pdfPath}`);
    const pdf = await CSPdfContent.load(pdfPath, { password: o.password, pages: o.pages });
    const r = compareWithPdf(expected, pdf, o);
    return report(r, `${path.basename(pdfPath)}-vs-${expected.source}`);
}

function report(r: CompareResult, name: string): CompareResult {
    try {
        const out = writeCompareReport(r, path.join(resolveReportValidationOutputDir(), 'pdf-compare'), name);
        CSReporter.info(`PDF comparison report: ${out.html}`);
    } catch (e) { CSReporter.warn(`PDF comparison report not written: ${(e as Error).message}`); }
    if (!r.passed) throw new Error(failureMessage(r));
    CSReporter.pass(`PDF comparison ${summaryLine(r)}`);
    return r;
}

/** Rows or an object from a file (JSON, YAML, CSV, Excel, XML). */
async function loadFile(file: string, sheet?: string): Promise<{ expected: ExpectedData; options: CompareOptions }> {
    const abs = resolveFile(resolveText(file));
    if (!fs.existsSync(abs)) throw new Error(`Data file not found: ${abs}`);
    const ext = path.extname(abs).toLowerCase();
    const label = `${path.basename(abs)}${sheet ? ` (sheet ${sheet})` : ''}`;
    if (ext === '.json' || ext === '.yaml' || ext === '.yml') {
        const text = fs.readFileSync(abs, 'utf8');
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const data = ext === '.json' ? JSON.parse(text) : require('js-yaml').load(text);
        return expectedFromObject(data, label, path.basename(abs, ext));
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CSDataProvider } = require('../../data/CSDataProvider');
    const rows = await CSDataProvider.getInstance().loadData({ source: abs, ...(sheet ? { sheet } : {}), noCache: true });
    return { expected: expectedFromRows(rows, sheet || path.basename(abs, ext), label), options: {} };
}

/** Rows (one per record) from a file: CSV/Excel/XML rows, a JSON/YAML array, or the first array inside an object. */
async function loadRows(file: string, sheet?: string): Promise<Array<Record<string, unknown>>> {
    const abs = resolveFile(resolveText(file));
    if (!fs.existsSync(abs)) throw new Error(`Data file not found: ${abs}`);
    const ext = path.extname(abs).toLowerCase();
    if (ext === '.json' || ext === '.yaml' || ext === '.yml') {
        const text = fs.readFileSync(abs, 'utf8');
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const data = ext === '.json' ? JSON.parse(text) : require('js-yaml').load(text);
        return rowsOf(data, path.basename(abs));
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CSDataProvider } = require('../../data/CSDataProvider');
    return CSDataProvider.getInstance().loadData({ source: abs, ...(sheet ? { sheet } : {}), noCache: true });
}

function rowsOf(data: unknown, what: string): Array<Record<string, unknown>> {
    if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
    if (data && typeof data === 'object') {
        const arr = Object.values(data as Record<string, unknown>).find((v) => Array.isArray(v) && v.every((x) => x && typeof x === 'object'));
        if (arr) return arr as Array<Record<string, unknown>>;
    }
    throw new Error(`${what} holds no list of records.`);
}

async function runRecords(pdfRef: string, rows: Array<Record<string, unknown>>, key: string, source: string): Promise<void> {
    const o = currentOptions();
    const pdfPath = resolvePdf(pdfRef);
    if (!fs.existsSync(pdfPath)) throw new Error(`PDF not found: ${pdfPath}`);
    const pdf = await CSPdfContent.load(pdfPath, { password: o.password, pages: o.pages });
    CSReporter.info(`Checking ${rows.length} record(s) keyed by "${key}" against ${path.basename(pdfPath)}`);
    report(compareRecords(rows, resolveText(key), pdf, source, o), `${path.basename(pdfPath)}-records-vs-${source}`);
}

export class CSPdfCompareSteps {
    @CSBDDStepDef('the PDF {string} matches each record of the data file {string} keyed by {string}')
    async recordsFile(pdf: string, file: string, key: string): Promise<void> {
        await runRecords(pdf, await loadRows(file), key, path.basename(resolveText(file)));
    }

    @CSBDDStepDef('the PDF {string} matches each record of the data file {string} sheet {string} keyed by {string}')
    async recordsSheet(pdf: string, file: string, sheet: string, key: string): Promise<void> {
        await runRecords(pdf, await loadRows(file, resolveText(sheet)), key, `${path.basename(resolveText(file))} (sheet ${sheet})`);
    }

    @CSBDDStepDef('the PDF {string} matches each row of the query {string} on connection {string} keyed by {string}')
    async recordsQuery(pdf: string, query: string, connection: string, key: string): Promise<void> {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CSDataProvider } = require('../../data/CSDataProvider');
        const conn = resolveText(connection);
        await ensureConnection(conn);
        const rows = await CSDataProvider.getInstance().loadData({ source: 'database', type: 'database', connection: conn, query: resolveText(query), noCache: true });
        await runRecords(pdf, rows, key, `query on ${conn}`);
    }

    @CSBDDStepDef('the PDF {string} matches each record of the API response {string} at path {string} keyed by {string}')
    async recordsApi(pdf: string, response: string, at: string, key: string): Promise<void> {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CSApiContextManager } = require('../../api/context/CSApiContextManager');
        const name = resolveText(response);
        const apiCtx = CSApiContextManager.getInstance().getCurrentContext();
        const res = apiCtx.getResponse(name) ?? (/^(last|latest)$/i.test(name) ? apiCtx.getLastResponse() : undefined);
        if (!res) throw new Error(`No saved API response "${name}".`);
        let body: unknown = res.body ?? res.data;
        if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* text */ } }
        await runRecords(pdf, rowsOf(atPath(body, resolveText(at)), `The API response "${name}" at "${at}"`), key, `API response ${name}`);
    }

    @CSBDDStepDef('the PDF {string} matches each record of the saved value {string} keyed by {string}')
    async recordsSaved(pdf: string, variable: string, key: string): Promise<void> {
        const v = savedValue(variable);
        if (v === undefined) throw new Error(`No saved value "${variable}" in this scenario.`);
        await runRecords(pdf, rowsOf(typeof v === 'string' ? JSON.parse(v) : v, `The saved value "${variable}"`), key, `saved value ${variable}`);
    }

    @CSBDDStepDef('PDF comparison options:')
    async setOptions(dataTable: unknown): Promise<void> {
        const o = parseOptions(rawTable(dataTable));
        ctx().set(OPTIONS_KEY, { scenario: ctx().getCurrentScenario(), options: { ...savedOptions(), ...o } });
        CSReporter.info(`PDF comparison options: ${JSON.stringify(o)}`);
    }

    @CSBDDStepDef('the PDF {string} matches the data file {string}')
    async matchesFile(pdf: string, file: string): Promise<void> {
        const { expected, options } = await loadFile(file);
        await run(pdf, expected, options);
    }

    @CSBDDStepDef('the PDF {string} matches the data file {string} sheet {string}')
    async matchesSheet(pdf: string, file: string, sheet: string): Promise<void> {
        const { expected, options } = await loadFile(file, resolveText(sheet));
        await run(pdf, expected, options);
    }

    @CSBDDStepDef('the PDF {string} matches the query {string} on connection {string}')
    async matchesQuery(pdf: string, query: string, connection: string): Promise<void> {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CSDataProvider } = require('../../data/CSDataProvider');
        const q = resolveText(query), conn = resolveText(connection);
        await ensureConnection(conn);
        const rows = await CSDataProvider.getInstance().loadData({ source: 'database', type: 'database', connection: conn, query: q, noCache: true });
        CSReporter.info(`Query on ${conn} returned ${rows.length} row(s)`);
        await run(pdf, expectedFromRows(rows, 'query result', `query on ${conn}`));
    }

    @CSBDDStepDef('the PDF {string} matches the API response {string}')
    async matchesApi(pdf: string, response: string): Promise<void> { await this.matchesApiAt(pdf, response, ''); }

    @CSBDDStepDef('the PDF {string} matches the API response {string} at path {string}')
    async matchesApiAt(pdf: string, response: string, at: string): Promise<void> {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CSApiContextManager } = require('../../api/context/CSApiContextManager');
        const name = resolveText(response);
        const apiCtx = CSApiContextManager.getInstance().getCurrentContext();
        const res = apiCtx.getResponse(name) ?? (/^(last|latest)$/i.test(name) ? apiCtx.getLastResponse() : undefined);
        if (!res) throw new Error(`No saved API response "${name}". Save the response under that name first (or use "last").`);
        let body: unknown = res.body ?? res.data;
        if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* text */ } }
        const data = atPath(body, resolveText(at));
        if (data === undefined) throw new Error(`The API response "${name}" has nothing at "${at}".`);
        const label = `API response ${name}${at ? ` at ${at}` : ''}`;
        const { expected, options } = typeof data === 'object' && data !== null ? expectedFromObject(data, label, at || name) : { expected: { ...emptyExpected(label), contains: [String(data)] }, options: {} };
        await run(pdf, expected, options);
    }

    @CSBDDStepDef('the PDF {string} matches the UI table {string}')
    async matchesUiTable(pdf: string, locator: string): Promise<void> {
        const page = currentPage();
        const t = await readUiTable(page, resolveText(locator));
        CSReporter.info(`UI table ${locator}: ${t.columns.length} columns, ${t.rows.length} rows`);
        await run(pdf, { ...emptyExpected(`UI table ${locator}`), tables: [{ name: 'UI table', columns: t.columns, rows: t.rows }] });
    }

    @CSBDDStepDef('the PDF {string} matches the UI values:')
    async matchesUiValues(pdf: string, dataTable: unknown): Promise<void> {
        const page = currentPage();
        const e = emptyExpected('UI values');
        for (const r of rawTable(dataTable)) {
            if (r.length < 2 || /^(pdf )?label$/i.test(r[0].trim())) continue;
            const value = await readUiValue(page, resolveText(r[1]));
            e.fields.push({ label: resolveText(r[0]), value });
        }
        await run(pdf, e);
    }

    @CSBDDStepDef('the PDF {string} matches the saved values:')
    async matchesSaved(pdf: string, dataTable: unknown): Promise<void> {
        const e = emptyExpected('saved values');
        for (const r of rawTable(dataTable)) {
            if (r.length < 2 || /^(pdf )?label$/i.test(r[0].trim())) continue;
            const v = savedValue(r[1]);
            if (v === undefined) throw new Error(`No saved value "${r[1]}" in this scenario.`);
            e.fields.push({ label: resolveText(r[0]), value: v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v) });
        }
        await run(pdf, e);
    }

    @CSBDDStepDef('the PDF {string} matches the saved value {string}')
    async matchesSavedObject(pdf: string, variable: string): Promise<void> {
        const v = savedValue(variable);
        if (v === undefined) throw new Error(`No saved value "${variable}" in this scenario.`);
        const { expected, options } = typeof v === 'object' && v !== null ? expectedFromObject(v, `saved value ${variable}`, variable) : { expected: { ...emptyExpected(`saved value ${variable}`), contains: [String(v)] }, options: {} };
        await run(pdf, expected, options);
    }

    @CSBDDStepDef('the PDF {string} shows:')
    async shows(pdf: string, dataTable: unknown): Promise<void> {
        const raw = rawTable(dataTable).map((r) => r.map((c) => resolveText(String(c))));
        await run(pdf, expectedFromDataTable(raw, 'expected table', 'step data table'));
    }

    @CSBDDStepDef('the PDF {string} contains text {string}')
    async containsText(pdf: string, text: string): Promise<void> {
        await run(pdf, { ...emptyExpected('step'), contains: [resolveText(text)] });
    }

    @CSBDDStepDef('the PDF {string} does not contain text {string}')
    async notContainsText(pdf: string, text: string): Promise<void> {
        await run(pdf, { ...emptyExpected('step'), notContains: [resolveText(text)] });
    }

    @CSBDDStepDef('the PDF {string} matches the PDF {string}')
    async matchesPdf(candidate: string, reference: string): Promise<void> {
        const o = currentOptions();
        const cPath = resolvePdf(candidate), rPath = resolvePdf(reference);
        const [ref, cand] = await Promise.all([CSPdfContent.load(rPath, { password: o.password, pages: o.pages }), CSPdfContent.load(cPath, { password: o.password, pages: o.pages })]);
        report(compareTwoPdfs(ref, cand, o), `${path.basename(cPath)}-vs-${path.basename(rPath)}`);
    }

    @CSBDDStepDef('I save the PDF {string} field {string} as {string}')
    async saveField(pdf: string, label: string, variable: string): Promise<void> {
        const o = currentOptions();
        const content = await CSPdfContent.load(resolvePdf(pdf), { password: o.password, pages: o.pages });
        const f = content.findField(resolveText(label));
        if (!f) throw new Error(`Label "${label}" not found in the PDF.`);
        ctx().set(variable, f.value);
        CSReporter.info(`Saved PDF field "${label}" = "${f.value}" as {{${variable}}}`);
    }

    @CSBDDStepDef('I save the PDF {string} table with column {string} as {string}')
    async saveTable(pdf: string, column: string, variable: string): Promise<void> {
        const o = currentOptions();
        const content = await CSPdfContent.load(resolvePdf(pdf), { password: o.password, pages: o.pages });
        const want = resolveText(column).toLowerCase();
        const t = content.tables.find((x) => x.columns.some((c) => c.toLowerCase() === want)) ?? content.tables.find((x) => x.columns.some((c) => c.toLowerCase().includes(want)));
        if (!t) throw new Error(`No table with a column "${column}" in the PDF. Tables found: ${content.tables.map((x) => `[${x.columns.join(', ')}]`).join(' ') || 'none'}`);
        ctx().set(variable, t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i] ?? '']))));
        CSReporter.info(`Saved PDF table "${t.name}" (${t.rows.length} rows) as {{${variable}}}`);
    }
}

/** The named connection (DB_<NAME>_* settings), opened on first use the way "user connects to "X" database" does. */
async function ensureConnection(alias: string): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseContext } = require('../../database/context/DatabaseContext');
    const dbContext = DatabaseContext.getInstance();
    try { if (dbContext.getAdapter(alias)) return; } catch { /* not open yet */ }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CSDatabaseManager } = require('../../database/CSDatabaseManager');
    const m = CSDatabaseManager.getInstance();
    let db;
    try { db = m.getConnection(alias); } catch { db = await m.createConnection(alias); }
    dbContext.setActiveConnection(alias, db.getAdapter(), await db.getConnection());
    CSReporter.info(`Connected to database "${alias}"`);
}

function currentPage(): unknown {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CSBrowserManager } = require('../../browser/CSBrowserManager');
    return CSBrowserManager.getInstance().getPage();
}
