/**
 * Objects from tokens (ISO 32000-1 §7.3): arrays, dictionaries, references (n g R), indirect objects
 * (n g obj … endobj) and streams.
 *
 * Streams: the EOL after "stream" is CRLF or LF (a lone CR is tolerated with a warning); /Length may be an indirect
 * reference (resolved through a callback); when the data at offset + Length is not followed by "endstream", the end
 * is found by scanning and STREAM_LENGTH_FIXED is recorded.
 */
import { CSPdfError, CSPdfLimitError, CSPdfWarnings } from '../api/CSPdfErrors';
import { CSPdfLexer, Token } from './CSPdfLexer';
import { PdfArray, PdfDict, PdfKeyword, PdfName, PdfPrimitive, PdfRef, PdfStream } from './CSPdfObjects';

export interface IndirectObject { num: number; gen: number; value: PdfPrimitive; offset: number; end: number }

const ENDSTREAM = Buffer.from('endstream');
const ENDOBJ = Buffer.from('endobj');

export class CSPdfObjectParser {
    readonly lexer: CSPdfLexer;
    private peeked: Token[] = [];
    constructor(readonly buf: Buffer, start = 0, readonly warnings: CSPdfWarnings = new CSPdfWarnings(), private readonly maxDepth = 256,
        /** Resolves an indirect /Length (returns undefined when it cannot). */
        private readonly resolveLength?: (ref: PdfRef) => number | undefined) {
        this.lexer = new CSPdfLexer(buf, start, warnings);
    }

    get pos(): number { return this.peeked.length ? this.peeked[0].start : this.lexer.pos; }
    seek(pos: number): void { this.peeked = []; this.lexer.pos = pos; }

    private token(): Token { return this.peeked.length ? this.peeked.shift()! : this.lexer.next(); }
    private peekAt(i: number): Token { while (this.peeked.length <= i) this.peeked.push(this.lexer.next()); return this.peeked[i]; }

    /** One object (a keyword that is not an object comes back as a PdfKeyword). */
    parseObject(depth = 0): PdfPrimitive | PdfKeyword | undefined {
        if (depth > this.maxDepth) throw new CSPdfLimitError('maxDepth', `Arrays/dictionaries nested deeper than ${this.maxDepth}.`, { offset: this.pos });
        const t = this.token();
        switch (t.t) {
            case 'eof': return undefined;
            case 'num': {
                // n g R: an integer, an integer, then R.
                if (t.int && t.v >= 0) {
                    const a = this.peekAt(0), b = this.peekAt(1);
                    if (a.t === 'num' && a.int && a.v >= 0 && b.t === 'kw' && b.v === 'R') { this.peeked.splice(0, 2); return new PdfRef(t.v, a.v); }
                }
                return t.v;
            }
            case 'str': return t.v;
            case 'name': return t.v;
            case 'delim':
                if (t.v === '[') return this.array(depth, t.start);
                if (t.v === '<<') return this.dict(depth, t.start);
                this.warnings.add('UNEXPECTED_TOKEN', `Unexpected "${t.v}"`, { offset: t.start });
                return new PdfKeyword(t.v);
            case 'kw':
                if (t.v === 'true') return true;
                if (t.v === 'false') return false;
                if (t.v === 'null') return null;
                return new PdfKeyword(t.v);
        }
    }

    /** An object where a value is required: keywords other than true/false/null become null (recorded). */
    parseValue(depth = 0): PdfPrimitive {
        const start = this.pos;
        const v = this.parseObject(depth);
        if (v === undefined) return null;
        if (v instanceof PdfKeyword) { this.warnings.add('UNEXPECTED_TOKEN', `Unexpected keyword "${v.word}" where a value was expected`, { offset: start }); return null; }
        return v;
    }

    private array(depth: number, start: number): PdfArray {
        const out: PdfArray = [];
        for (;;) {
            const t = this.peekAt(0);
            if (t.t === 'eof') { this.warnings.add('ARRAY_UNTERMINATED', 'An array without its "]"', { offset: start }); return out; }
            if (t.t === 'delim' && t.v === ']') { this.peeked.shift(); return out; }
            if (t.t === 'kw' && (t.v === 'endobj' || t.v === 'stream' || t.v === 'obj')) { this.warnings.add('ARRAY_UNTERMINATED', 'An array without its "]"', { offset: start }); return out; }
            if (t.t === 'delim' && t.v === '>>') { this.peeked.shift(); this.warnings.add('UNEXPECTED_TOKEN', '">>" inside an array', { offset: t.start }); continue; }
            const v = this.parseObject(depth + 1);
            if (v instanceof PdfKeyword) { this.warnings.add('UNEXPECTED_TOKEN', `Keyword "${v.word}" inside an array`, { offset: t.start }); continue; }
            if (v !== undefined) out.push(v);
        }
    }

    private dict(depth: number, start: number): PdfDict {
        const d = new PdfDict();
        for (;;) {
            const t = this.peekAt(0);
            if (t.t === 'eof') { this.warnings.add('DICT_UNTERMINATED', 'A dictionary without its ">>"', { offset: start }); return d; }
            if (t.t === 'delim' && t.v === '>>') { this.peeked.shift(); return d; }
            if (t.t === 'kw' && (t.v === 'endobj' || t.v === 'stream' || t.v === 'obj')) { this.warnings.add('DICT_UNTERMINATED', 'A dictionary without its ">>"', { offset: start }); return d; }
            if (t.t !== 'name') {
                // Skip the stray value and go on.
                this.warnings.add('DICT_KEY_NOT_NAME', 'A dictionary key that is not a name', { offset: t.start });
                this.parseObject(depth + 1);
                continue;
            }
            this.peeked.shift();
            const n = this.peekAt(0);
            if (n.t === 'delim' && n.v === '>>') {
                // A key without a value at the end: null.
                d.set(t.v.name, null);
                continue;
            }
            const v = this.parseObject(depth + 1);
            if (v instanceof PdfKeyword) { this.warnings.add('UNEXPECTED_TOKEN', `Keyword "${v.word}" as a dictionary value`, { offset: n.start }); d.set(t.v.name, null); continue; }
            if (v !== undefined) d.set(t.v.name, v);
        }
    }

    /**
     * The indirect object at `offset` ("n g obj … endobj"); a stream's data is attached. Throws a SYNTAX_ERROR when
     * no "n g obj" header is there.
     */
    parseIndirect(offset: number): IndirectObject {
        this.seek(offset);
        const a = this.token(), b = this.token(), c = this.token();
        if (a.t !== 'num' || !a.int || b.t !== 'num' || !b.int || c.t !== 'kw' || c.v !== 'obj') {
            throw new CSPdfError('SYNTAX_ERROR', `No "n g obj" at offset ${offset}.`, { offset });
        }
        const num = a.v, gen = b.v, ref = `${num} ${gen}`;
        let value: PdfPrimitive = this.parseValue();
        const after = this.peekAt(0);
        if (after.t === 'kw' && after.v === 'stream' && value instanceof PdfDict) {
            this.peeked.shift();
            value = this.streamData(value, after.start + 6, ref);
        }
        // endobj (often missing in damaged files: tolerated).
        const e = this.peekAt(0);
        let end = this.pos;
        if (e.t === 'kw' && e.v === 'endobj') { this.peeked.shift(); end = this.lexer.pos; }
        return { num, gen, value, offset, end };
    }

    private streamData(dict: PdfDict, afterKeyword: number, ref: string): PdfStream {
        const b = this.buf;
        let p = afterKeyword;
        // EOL after "stream": CRLF or LF; a lone CR tolerated. (Spaces before it are a common mistake too.)
        while (b[p] === 32) p++;
        if (b[p] === 13 && b[p + 1] === 10) p += 2;
        else if (b[p] === 10) p += 1;
        else if (b[p] === 13) { p += 1; this.warnings.add('STREAM_EOL', 'A lone CR after "stream"', { offset: afterKeyword, objectRef: ref }); }
        const dataStart = p;
        let len: number | undefined;
        const L = dict.get('Length');
        if (typeof L === 'number' && Number.isInteger(L) && L >= 0) len = L;
        else if (L instanceof PdfRef && this.resolveLength) len = this.resolveLength(L);
        let dataEnd = -1;
        if (len !== undefined && dataStart + len <= b.length && this.endstreamAt(dataStart + len)) dataEnd = dataStart + len;
        if (dataEnd < 0) {
            const found = b.indexOf(ENDSTREAM, dataStart);
            const objEnd = b.indexOf(ENDOBJ, dataStart);
            let e = found >= 0 && (objEnd < 0 || found < objEnd) ? found : objEnd >= 0 ? objEnd : b.length;
            // The EOL before "endstream" is not data.
            if (e > dataStart && b[e - 1] === 10) e--;
            if (e > dataStart && b[e - 1] === 13) e--;
            dataEnd = e;
            this.warnings.add(len === undefined ? 'STREAM_LENGTH_MISSING' : 'STREAM_LENGTH_FIXED',
                len === undefined ? `Stream without a usable /Length: ${dataEnd - dataStart} bytes found by scanning` : `/Length ${len} is wrong: ${dataEnd - dataStart} bytes found by scanning`,
                { offset: dataStart, objectRef: ref });
        }
        const stream = new PdfStream(dict, b.subarray(dataStart, dataEnd), dataStart);
        // Continue after endstream.
        const es = b.indexOf(ENDSTREAM, dataEnd);
        this.seek(es >= 0 && es - dataEnd < 64 ? es + ENDSTREAM.length : dataEnd);
        return stream;
    }

    /** "endstream" at p, after optional white-space. */
    private endstreamAt(p: number): boolean {
        const b = this.buf;
        let i = p;
        while (i < b.length && i - p < 4 && (b[i] === 10 || b[i] === 13 || b[i] === 32 || b[i] === 9)) i++;
        return b.compare(ENDSTREAM, 0, ENDSTREAM.length, i, i + ENDSTREAM.length) === 0;
    }
}

/** Parse every object of a buffer (a whole content-like fragment, or a single value). */
export function parseValueFrom(buf: Buffer, start = 0, warnings?: CSPdfWarnings): PdfPrimitive {
    return new CSPdfObjectParser(buf, start, warnings).parseValue();
}

export { PdfName };
