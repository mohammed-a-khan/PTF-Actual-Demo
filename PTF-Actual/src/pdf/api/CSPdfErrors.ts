/**
 * Typed errors and warnings of the PDF engine.
 *
 * Errors stop the parse (or one page of it) and always carry a code; warnings record every recovery the engine made
 * so that nothing is fixed silently. With `strict: true` the first warning is raised as an error instead.
 */

export type CSPdfErrorCode =
    | 'INVALID_HEADER'
    | 'ENCRYPTED_NEEDS_PASSWORD'
    | 'UNSUPPORTED_SECURITY_HANDLER'
    | 'LIMIT_EXCEEDED'
    | 'CORRUPT_UNRECOVERABLE'
    | 'SYNTAX_ERROR'
    | 'UNSUPPORTED_FILTER'
    | 'FILTER_ERROR'
    | 'OBJECT_NOT_FOUND'
    | 'STRICT_WARNING';

export type CSPdfWarningCode =
    | 'NUMBER_LENIENT'               // --5, 5., .5, a lone sign
    | 'STRING_UNTERMINATED'
    | 'HEX_ODD_DIGITS'
    | 'NAME_BAD_ESCAPE'
    | 'DICT_UNTERMINATED'
    | 'ARRAY_UNTERMINATED'
    | 'DICT_KEY_NOT_NAME'
    | 'UNEXPECTED_TOKEN'
    | 'STREAM_EOL'                   // a lone CR after "stream"
    | 'STREAM_LENGTH_FIXED'          // /Length wrong: the end found by scanning for endstream
    | 'STREAM_LENGTH_MISSING'
    | 'FLATE_STRIPPED_LEADING_EOL'
    | 'FLATE_TRUNCATED'
    | 'FLATE_RAW_INFLATE'
    | 'FILTER_PARTIAL'
    | 'IMAGE_FILTER_NOT_DECODED'
    | 'HEADER_OFFSET'                // %PDF- found after some junk at the start
    | 'HEADER_VERSION'
    | 'STARTXREF_SEARCHED'
    | 'XREF_SUBSECTION_SHIFTED'      // a subsection starting at 1 that should start at 0
    | 'XREF_ENTRY_INVALID'
    | 'XREF_LOOP'
    | 'XREF_RECOVERED'
    | 'XREF_OFFSET_WRONG'            // an entry pointing elsewhere; the object found by scanning
    | 'OBJECT_NUMBER_MISMATCH'
    | 'OBJECT_MISSING'
    | 'OBJSTM_BAD'
    | 'TRAILER_MISSING_ROOT'
    | 'PAGE_TREE_LOOP'
    | 'PAGE_TREE_TOO_DEEP'
    | 'PAGE_TREE_NODE_INVALID'
    | 'PAGE_TYPE_MISSING'
    | 'PAGE_MISSING_MEDIABOX'
    | 'PAGE_COUNT_MISMATCH'
    | 'OUTLINE_LOOP'
    | 'DEST_UNRESOLVED'
    | 'XMP_INVALID'
    | 'DATE_INVALID';

export interface CSPdfWarning {
    code: CSPdfWarningCode;
    message: string;
    /** Byte offset in the file, where known. */
    offset?: number;
    /** "n g" of the indirect object involved, where known. */
    objectRef?: string;
    page?: number;
}

export class CSPdfError extends Error {
    readonly code: CSPdfErrorCode;
    readonly offset?: number;
    readonly objectRef?: string;
    constructor(code: CSPdfErrorCode, message: string, where: { offset?: number; objectRef?: string } = {}) {
        super(message);
        this.name = 'CSPdfError';
        this.code = code;
        if (where.offset !== undefined) this.offset = where.offset;
        if (where.objectRef !== undefined) this.objectRef = where.objectRef;
    }
}

export class CSPdfLimitError extends CSPdfError {
    readonly limit: string;
    constructor(limit: string, message: string, where: { offset?: number; objectRef?: string } = {}) {
        super('LIMIT_EXCEEDED', message, where);
        this.name = 'CSPdfLimitError';
        this.limit = limit;
    }
}

/** Collects warnings for one document; in strict mode the first one is thrown. */
export class CSPdfWarnings {
    readonly list: CSPdfWarning[] = [];
    private readonly seen = new Set<string>();
    constructor(private readonly strict = false, private readonly max = 1000) {}

    add(code: CSPdfWarningCode, message: string, where: Omit<CSPdfWarning, 'code' | 'message'> = {}): void {
        if (this.strict) throw new CSPdfError('STRICT_WARNING', `${code}: ${message}`, where);
        // The same warning at the same place once; a flood of warnings is capped (the count is kept).
        const key = `${code}|${where.offset ?? ''}|${where.objectRef ?? ''}|${where.page ?? ''}|${message}`;
        if (this.seen.has(key)) return;
        this.seen.add(key);
        if (this.list.length < this.max) this.list.push({ code, message, ...where });
        else this.dropped++;
    }

    dropped = 0;

    has(code: CSPdfWarningCode): boolean { return this.list.some((w) => w.code === code); }
}
