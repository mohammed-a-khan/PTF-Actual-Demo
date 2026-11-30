/**
 * Universal PDF comparison: one data shape for every source.
 *
 * A PDF is read into fields (label → value), tables (columns and rows, merged across pages), text lines and form
 * fields. Every other source — a test-data file (JSON, YAML, CSV, Excel), database rows, an API response, values read
 * from the UI, values saved in the scenario, or another PDF — is turned into the same shape, the ExpectedData, and one
 * comparer checks it against the PDF. See docs/pdf-engine/PDF-COMPARE-GUIDE.md.
 */

export interface CompareTable {
    /** A table name (file name, sheet, query, section title); used to pick the matching table in the PDF. */
    name: string;
    columns: string[];
    rows: string[][];
    /** First page the table appears on (PDF tables only). */
    page?: number;
}

export interface ExpectedField {
    /** The label as printed in the PDF (or a form-field name). */
    label: string;
    value: string;
}

export interface ExpectedData {
    /** Where the values came from, for the report: "orders.xlsx (sheet Q3)", "query on DB1", "UI table #orders". */
    source: string;
    fields: ExpectedField[];
    tables: CompareTable[];
    /** Text that must appear somewhere in the PDF. */
    contains: string[];
    /** Text that must not appear anywhere in the PDF. */
    notContains?: string[];
}

export interface CompareOptions {
    /** Allowed absolute difference between two numbers. Default 0 (amounts are compared to the cent: 1e-9 slack). */
    numberTolerance?: number;
    /** Compare text case-sensitively. Default false: "PAID" equals "Paid" (UIs and PDFs often change case). */
    caseSensitive?: boolean;
    /** Read 03/04/2026 as 3 April (day first). Default false (month first). Unambiguous dates (13/04/2026) parse either way. */
    dayFirst?: boolean;
    /** Columns that identify a row (match rows by key, in any order). Default: the first column whose values are unique. */
    keyColumns?: string[];
    /** Expected column name → PDF column name, when they differ. */
    columnMap?: Record<string, string>;
    /** Expected field label → PDF label, when they differ. */
    labelMap?: Record<string, string>;
    /** Report rows in the PDF table that the expected data does not have. Default false. */
    failOnExtraRows?: boolean;
    /** Rows must appear in the same order. Default false. */
    rowOrder?: boolean;
    /** Text (regular expressions) to blank out before comparing two PDFs' text. */
    ignore?: string[];
    /** Blank out run dates and times, "Page x of y" and GUIDs when comparing two PDFs' text. Default true. */
    ignoreDynamic?: boolean;
    /** Compare only these pages (1-based) of the PDF. */
    pages?: number[];
    /** Password of an encrypted PDF. */
    password?: string;
}

export type CompareFindingKind =
    | 'FIELD_MISSING' | 'FIELD_MISMATCH'
    | 'TABLE_MISSING' | 'COLUMN_MISSING'
    | 'ROW_MISSING' | 'ROW_EXTRA' | 'ROW_ORDER' | 'CELL_MISMATCH'
    | 'TEXT_MISSING' | 'TEXT_PRESENT' | 'TEXT_CHANGED' | 'TEXT_EXTRA'
    | 'PAGE_COUNT'
    | 'RECORD_MISSING';

export interface CompareFinding {
    kind: CompareFindingKind;
    /** What was compared: `field "Invoice No"`, `table "Orders" row key=1001 column "Amount"`, `page 3 line 12`. */
    where: string;
    expected?: string;
    actual?: string;
    page?: number;
    /** Why it failed or how the value was found. */
    note?: string;
}

export interface CompareCounts {
    fieldsChecked: number; fieldsMatched: number;
    tablesChecked: number; tablesFound: number;
    rowsChecked: number; rowsMatched: number;
    cellsChecked: number; cellsMatched: number;
    textChecked: number; textMatched: number;
}

export interface CompareResult {
    passed: boolean;
    pdf: string;
    source: string;
    counts: CompareCounts;
    findings: CompareFinding[];
    /** Successful matches, for the report (field and cell evidence). */
    matched: Array<{ where: string; expected: string; actual: string; page?: number; how?: string }>;
    durationMs: number;
}

export const emptyCounts = (): CompareCounts => ({
    fieldsChecked: 0, fieldsMatched: 0, tablesChecked: 0, tablesFound: 0, rowsChecked: 0, rowsMatched: 0,
    cellsChecked: 0, cellsMatched: 0, textChecked: 0, textMatched: 0,
});
