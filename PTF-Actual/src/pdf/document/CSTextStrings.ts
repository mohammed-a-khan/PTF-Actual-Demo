/**
 * Text strings and dates (ISO 32000-1 §7.9.2, §7.9.4; ISO 32000-2 §7.9.2.2).
 *
 * A text string is UTF-16BE when it starts with the BOM FE FF, UTF-8 when it starts with EF BB BF (PDF 2.0), else
 * PDFDocEncoding (Annex D, typed in below). UTF-16LE with its BOM is not allowed but occurs, so it is read too. The
 * language escapes of UTF-16 strings (U+001B … U+001B) are removed.
 */
import { PdfName, PdfPrimitive, PdfString } from '../syntax/CSPdfObjects';

/** PDFDocEncoding where it differs from ISO Latin-1 (Annex D.2); 0x9F and 0xAD are undefined (U+FFFD). */
const PDFDOC_DIFF: Record<number, number> = {
    0x18: 0x02d8, 0x19: 0x02c7, 0x1a: 0x02c6, 0x1b: 0x02d9, 0x1c: 0x02dd, 0x1d: 0x02db, 0x1e: 0x02da, 0x1f: 0x02dc,
    0x80: 0x2022, 0x81: 0x2020, 0x82: 0x2021, 0x83: 0x2026, 0x84: 0x2014, 0x85: 0x2013, 0x86: 0x0192, 0x87: 0x2044,
    0x88: 0x2039, 0x89: 0x203a, 0x8a: 0x2212, 0x8b: 0x2030, 0x8c: 0x201e, 0x8d: 0x201c, 0x8e: 0x201d, 0x8f: 0x2018,
    0x90: 0x2019, 0x91: 0x201a, 0x92: 0x2122, 0x93: 0xfb01, 0x94: 0xfb02, 0x95: 0x0141, 0x96: 0x0152, 0x97: 0x0160,
    0x98: 0x0178, 0x99: 0x017d, 0x9a: 0x0131, 0x9b: 0x0142, 0x9c: 0x0153, 0x9d: 0x0161, 0x9e: 0x017e, 0x9f: 0xfffd,
    0xa0: 0x20ac, 0xad: 0xfffd,
};

export function pdfDocDecode(bytes: Buffer): string {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(PDFDOC_DIFF[b] ?? b);
    return s;
}

export function decodeTextBytes(bytes: Buffer): string {
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return stripLangEscapes(utf16(bytes.subarray(2), false));
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return stripLangEscapes(utf16(bytes.subarray(2), true));
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8');
    return pdfDocDecode(bytes);
}

function utf16(b: Buffer, le: boolean): string {
    const n = b.length - (b.length % 2);
    let s = '';
    for (let i = 0; i < n; i += 2) s += String.fromCharCode(le ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1]);
    return s;
}

/** U+001B, a language code (and an optional country code), U+001B. */
const stripLangEscapes = (s: string) => s.replace(/\u001b[^\u001b]{0,8}\u001b/g, '');

/** A text value: a string decoded as a text string; a name as its text; anything else null. */
export function textOf(v: PdfPrimitive | undefined): string | null {
    if (v instanceof PdfString) return decodeTextBytes(v.bytes);
    if (v instanceof PdfName) return v.name;
    return null;
}

export interface PdfDate { raw: string; iso: string | null }

/**
 * A PDF date "D:YYYYMMDDHHmmSSOHH'mm'" (§7.9.4), read leniently: the "D:" may be missing, every part after the year
 * may be missing, the apostrophes may be missing or trailing, Z/z means UTC. ISO 8601 dates (from XMP, or written by
 * mistake) are accepted too. The ISO form has an offset only when the date has one.
 */
export function parsePdfDate(raw: string | null): PdfDate | null {
    if (raw === null) return null;
    const s = raw.trim();
    const iso = /^(\d{4})-(\d{2})(?:-(\d{2}))?(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
    if (iso) {
        const [, y, mo, d = '01', h = '00', mi = '00', se = '00', tz] = iso;
        return { raw, iso: build(y, mo, d, h, mi, se, tz ? (tz.toUpperCase() === 'Z' ? 'Z' : tz.length === 5 ? `${tz.slice(0, 3)}:${tz.slice(3)}` : tz) : undefined) };
    }
    const m = /^(?:D:)?\s*(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?\s*(?:([Zz])|([+-])(\d{2})'?(?:(\d{2})'?)?)?/.exec(s);
    if (!m) return { raw, iso: null };
    const [, y, mo = '01', d = '01', h = '00', mi = '00', se = '00', z, sign, th, tm = '00'] = m;
    const tz = z ? 'Z' : sign ? `${sign}${th}:${tm}` : undefined;
    return { raw, iso: build(y, mo, d, h, mi, se, tz) };
}

function build(y: string, mo: string, d: string, h: string, mi: string, se: string, tz?: string): string | null {
    const n = [y, mo, d, h, mi, se].map(Number);
    if (n[1] < 1 || n[1] > 12 || n[2] < 1 || n[2] > 31 || n[3] > 23 || n[4] > 59 || n[5] > 60) return null;
    return `${y}-${mo}-${d}T${h}:${mi}:${se}${tz ?? ''}`;
}
