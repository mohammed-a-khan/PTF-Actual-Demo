/**
 * Universal PDF comparison: any PDF against a data file, database rows, an API response, UI values, saved scenario
 * values or another PDF. See docs/pdf-engine/PDF-COMPARE-GUIDE.md.
 */
export * from './CSCompareTypes';
export { valuesMatch, parseNumber, parseDate, cleanText, nameKey, valueKey } from './CSValueMatcher';
export { CSPdfContent, buildLines } from './CSPdfContent';
export type { PdfLine, PdfFormField, FoundField } from './CSPdfContent';
export { compareWithPdf, compareTwoPdfs, compareRecords, pickTable, diffLines } from './CSDocumentComparer';
export { expectedFromObject, expectedFromRows, expectedFromDataTable, emptyExpected, mergeExpected, atPath, renameTables } from './CSExpectedData';
export { writeCompareReport, failureMessage, summaryLine } from './CSCompareReporter';
