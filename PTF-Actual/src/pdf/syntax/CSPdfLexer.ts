/**
 * Tokens of PDF syntax (ISO 32000-1 §7.2–7.3), straight from bytes: no regular expressions in the hot path.
 *
 * Character classes (§7.2.2): white-space NUL HT LF FF CR SP; delimiters ( ) < > [ ] { } / %; everything else is a
 * regular character. Lenient where real files are: odd numbers (--5, 5., .5, a lone sign), unterminated strings,
 * odd hex digits, bad #xx in names — each recorded as a warning.
 */
import { CSPdfWarnings } from '../api/CSPdfErrors';
import { PdfName, PdfString } from './CSPdfObjects';

export type Token =
    | { t: 'num'; v: number; int: boolean; start: number }
    | { t: 'str'; v: PdfString; start: number }
    | { t: 'name'; v: PdfName; start: number }
    | { t: 'kw'; v: string; start: number }          // true false null obj endobj stream R … and operators
    | { t: 'delim'; v: '[' | ']' | '<<' | '>>' | '{' | '}'; start: number }
    | { t: 'eof'; start: number };

// Lookup tables over byte values.
const WS = new Uint8Array(256); for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
const DELIM = new Uint8Array(256); for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;
export const isWhite = (c: number): boolean => WS[c] === 1;
export const isDelim = (c: number): boolean => DELIM[c] === 1;
export const isRegular = (c: number): boolean => !WS[c] && !DELIM[c];
const hexVal = (c: number): number => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

export class CSPdfLexer {
    pos: number;
    constructor(readonly buf: Buffer, start = 0, readonly warnings: CSPdfWarnings = new CSPdfWarnings(), readonly end = buf.length) {
        this.pos = start;
    }

    /** Skip white-space and comments. */
    skipWhite(): void {
        const b = this.buf;
        while (this.pos < this.end) {
            const c = b[this.pos];
            if (WS[c]) { this.pos++; continue; }
            if (c === 37 /* % */) { while (this.pos < this.end && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++; continue; }
            break;
        }
    }

    peek(): Token { const p = this.pos; const t = this.next(); this.pos = p; return t; }

    next(): Token {
        this.skipWhite();
        const b = this.buf, start = this.pos;
        if (start >= this.end) return { t: 'eof', start };
        const c = b[start];
        switch (c) {
            case 40 /* ( */: return { t: 'str', v: this.literalString(), start };
            case 60 /* < */:
                if (b[start + 1] === 60) { this.pos += 2; return { t: 'delim', v: '<<', start }; }
                return { t: 'str', v: this.hexString(), start };
            case 62 /* > */:
                if (b[start + 1] === 62) { this.pos += 2; return { t: 'delim', v: '>>', start }; }
                this.pos++; this.warnings.add('UNEXPECTED_TOKEN', 'A lone ">"', { offset: start });
                return this.next();
            case 91: this.pos++; return { t: 'delim', v: '[', start };
            case 93: this.pos++; return { t: 'delim', v: ']', start };
            case 123: this.pos++; return { t: 'delim', v: '{', start };
            case 125: this.pos++; return { t: 'delim', v: '}', start };
            case 47 /* / */: return { t: 'name', v: this.name(), start };
            case 41 /* ) */:
                this.pos++; this.warnings.add('UNEXPECTED_TOKEN', 'A lone ")"', { offset: start });
                return this.next();
        }
        if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
            const n = this.number();
            if (n) return n;
        }
        // A keyword: a run of regular characters.
        let e = start;
        while (e < this.end && isRegular(b[e])) e++;
        if (e === start) e++; // never stall
        this.pos = e;
        return { t: 'kw', v: b.toString('latin1', start, e), start };
    }

    /**
     * A number, or null when the run is not numeric (then it is read as a keyword). Lenient: "--5" is 5 (signs
     * multiply), "5." and ".5" are fine, a lone sign or dot is 0, and a sign after digits ends the number ("5-3" is 5
     * then -3), each unusual form recorded.
     */
    private number(): Token | null {
        const b = this.buf, start = this.pos;
        let i = start, sign = 1, signs = 0;
        while (i < this.end && (b[i] === 43 || b[i] === 45)) { if (b[i] === 45) sign = -sign; signs++; i++; }
        let intPart = 0, frac = 0, fracDiv = 1, digits = 0, dot = false;
        for (; i < this.end; i++) {
            const c = b[i];
            if (c >= 48 && c <= 57) { digits++; if (dot) { frac = frac * 10 + (c - 48); fracDiv *= 10; } else intPart = intPart * 10 + (c - 48); }
            else if (c === 46 && !dot) dot = true;
            else break;
        }
        const nextC = i < this.end ? b[i] : 32;
        const glued = isRegular(nextC) && nextC !== 43 && nextC !== 45;
        if (glued) return null; // "5abc", "1.2.3": a keyword, not a number
        const text = b.toString('latin1', start, i);
        if (digits === 0) {
            if (signs === 0 && !dot) return null;
            this.warnings.add('NUMBER_LENIENT', `"${text}" read as 0`, { offset: start });
            this.pos = i;
            return { t: 'num', v: 0, int: !dot, start };
        }
        if (signs > 1 || nextC === 43 || nextC === 45) this.warnings.add('NUMBER_LENIENT', `Unusual number "${text}"`, { offset: start });
        this.pos = i;
        const v = sign * (intPart + frac / fracDiv);
        return { t: 'num', v: v === 0 ? 0 : v, int: !dot, start };
    }

    private literalString(): PdfString {
        const b = this.buf, start = this.pos;
        const out: number[] = [];
        let depth = 1, i = start + 1;
        while (i < this.end) {
            const c = b[i++];
            if (c === 92 /* \ */) {
                if (i >= this.end) break;
                const e = b[i++];
                switch (e) {
                    case 110: out.push(10); break;          // n
                    case 114: out.push(13); break;          // r
                    case 116: out.push(9); break;           // t
                    case 98: out.push(8); break;            // b
                    case 102: out.push(12); break;          // f
                    case 40: case 41: case 92: out.push(e); break;
                    case 13: if (b[i] === 10) i++; break;   // line continuation
                    case 10: break;
                    default:
                        if (e >= 48 && e <= 55) {           // \ddd octal, 1–3 digits
                            let v = e - 48;
                            for (let k = 0; k < 2 && i < this.end && b[i] >= 48 && b[i] <= 55; k++) v = v * 8 + (b[i++] - 48);
                            out.push(v & 0xff);
                        } else out.push(e);                 // an unknown escape: the backslash is ignored
                }
                continue;
            }
            if (c === 40) depth++;
            else if (c === 41 && --depth === 0) { this.pos = i; return new PdfString(Buffer.from(out)); }
            // An end-of-line in a string is read as \n (§7.3.4.2).
            if (c === 13) { out.push(10); if (b[i] === 10) i++; continue; }
            out.push(c);
        }
        this.pos = this.end;
        this.warnings.add('STRING_UNTERMINATED', 'A string without its closing ")"', { offset: start });
        return new PdfString(Buffer.from(out));
    }

    private hexString(): PdfString {
        const b = this.buf, start = this.pos;
        const out: number[] = [];
        let hi = -1, i = start + 1;
        for (; i < this.end; i++) {
            const c = b[i];
            if (c === 62) break;
            if (WS[c]) continue;
            const v = hexVal(c);
            if (v < 0) continue; // junk inside a hex string is skipped
            if (hi < 0) hi = v; else { out.push(hi * 16 + v); hi = -1; }
        }
        if (hi >= 0) { out.push(hi * 16); this.warnings.add('HEX_ODD_DIGITS', 'A hex string with an odd number of digits (last digit followed by 0)', { offset: start }); }
        if (i >= this.end) this.warnings.add('STRING_UNTERMINATED', 'A hex string without its closing ">"', { offset: start });
        this.pos = Math.min(i + 1, this.end);
        return new PdfString(Buffer.from(out), true);
    }

    private name(): PdfName {
        const b = this.buf, start = this.pos;
        let i = start + 1;
        const out: number[] = [];
        while (i < this.end && isRegular(b[i])) {
            const c = b[i++];
            if (c === 35 /* # */) {
                const h = hexVal(b[i]), l = hexVal(b[i + 1]);
                if (h >= 0 && l >= 0) { out.push(h * 16 + l); i += 2; continue; }
                this.warnings.add('NAME_BAD_ESCAPE', 'A "#" in a name not followed by two hex digits', { offset: i - 1 });
            }
            out.push(c);
        }
        this.pos = i;
        // Names are bytes; most are ASCII. UTF-8 is the usual intent for the rest (§7.3.5).
        const bytes = Buffer.from(out);
        const s = bytes.every((x) => x < 128) ? bytes.toString('latin1') : bytes.toString('utf8');
        return PdfName.of(s);
    }
}
