/**
 * CMaps (§9.7.5, §9.10.3; Adobe Technical Note #5014 syntax): ToUnicode CMaps and embedded encoding CMaps.
 *
 *  - codespace ranges with codes of 1–4 bytes (how a byte string is cut into codes);
 *  - bfchar / bfrange (to Unicode): an incrementing destination (the last byte incremented) or an array of
 *    destinations; destinations are UTF-16BE (surrogate pairs and several characters, e.g. ligatures, allowed);
 *  - cidchar / cidrange (to CIDs), for encoding CMaps;
 *  - usecmap: Identity-H / Identity-V only here (other predefined CMaps are loaded by the CJK layer).
 * Built from the CMap's own tokens with our lexer; malformed parts are skipped, not fatal.
 */
import { CSPdfWarnings } from '../api/CSPdfErrors';
import { CSPdfLexer, Token } from '../syntax/CSPdfLexer';

export interface CodespaceRange { bytes: number; low: number; high: number }

export class CSCMap {
    codespace: CodespaceRange[] = [];
    /** code (as a number) → Unicode string, kept per code length (a 1-byte 0x41 and a 2-byte 0x0041 differ). */
    readonly unicode = new Map<string, string>();
    /** code → CID. */
    readonly cids = new Map<string, number>();
    readonly cidRanges: Array<{ bytes: number; low: number; high: number; cid: number }> = [];
    name = '';
    vertical = false;
    /** usecmap Identity-*: codes are 2 bytes and CID = code. */
    identity = false;

    static key(code: number, bytes: number): string { return `${bytes}:${code}`; }

    /** Cut a byte string into codes using the codespace (longest matching range wins; 1 byte when none matches). */
    *codes(b: Buffer): Generator<{ code: number; bytes: number }> {
        const ranges = this.codespace.length ? this.codespace : this.identity ? [{ bytes: 2, low: 0, high: 0xffff }] : [{ bytes: 1, low: 0, high: 0xff }];
        const lengths = [...new Set(ranges.map((r) => r.bytes))].sort((a, b) => a - b);
        let i = 0;
        while (i < b.length) {
            let matched = 0, code = 0;
            for (const n of lengths) {
                if (i + n > b.length) break;
                let v = 0;
                for (let k = 0; k < n; k++) v = v * 256 + b[i + k];
                if (ranges.some((r) => r.bytes === n && v >= r.low && v <= r.high)) { matched = n; code = v; break; }
            }
            if (!matched) {
                // No range matches: take the shortest length (§9.7.6.3: a partial match uses the range's length).
                matched = Math.min(lengths[0], b.length - i);
                for (let k = 0; k < matched; k++) code = code * 256 + b[i + k];
            }
            yield { code, bytes: matched };
            i += matched;
        }
    }

    toUnicode(code: number, bytes: number): string | undefined { return this.unicode.get(CSCMap.key(code, bytes)); }

    toCid(code: number, bytes: number): number | undefined {
        if (this.identity) return code;
        const c = this.cids.get(CSCMap.key(code, bytes));
        if (c !== undefined) return c;
        for (const r of this.cidRanges) if (r.bytes === bytes && code >= r.low && code <= r.high) return r.cid + (code - r.low);
        return undefined;
    }
}

const num = (t: Token): Buffer | null => (t.t === 'str' ? t.v.bytes : null);
const asInt = (b: Buffer) => { let v = 0; for (const x of b) v = v * 256 + x; return v; };

/** UTF-16BE bytes to a JS string (lone bytes as Latin-1 when odd). */
function utf16(b: Buffer): string {
    if (b.length === 1) return String.fromCharCode(b[0]);
    let s = '';
    for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
    return s;
}

/** The destination for code `low + k` in an incrementing bfrange: the last byte of the start plus k (§9.10.3). */
function incremented(dst: Buffer, k: number): string {
    const out = Buffer.from(dst);
    let carry = k;
    for (let i = out.length - 1; i >= 0 && carry > 0; i--) {
        const v = out[i] + carry;
        out[i] = v & 0xff;
        carry = v >> 8;
    }
    return utf16(out);
}

export function parseCMap(data: Buffer, warnings: CSPdfWarnings = new CSPdfWarnings(), maxEntries = 1_000_000): CSCMap {
    const cm = new CSCMap();
    const lx = new CSPdfLexer(data, 0, new CSPdfWarnings());
    let entries = 0;
    const next = () => lx.next();
    for (let t = next(); t.t !== 'eof'; t = next()) {
        if (t.t === 'name' && t.v.name === 'CMapName') { const n = next(); if (n.t === 'name') cm.name = n.v.name; continue; }
        if (t.t === 'name' && t.v.name === 'WMode') { const n = next(); if (n.t === 'num') cm.vertical = n.v === 1; continue; }
        if (t.t === 'name') {
            // "/Identity-H usecmap" (also /Identity-V, /Identity).
            const after = lx.peek();
            if (after.t === 'kw' && after.v === 'usecmap') { next(); if (/^Identity/.test(t.v.name)) { cm.identity = true; if (t.v.name.endsWith('-V')) cm.vertical = true; } continue; }
        }
        if (t.t !== 'kw') continue;
        switch (t.v) {
            case 'begincodespacerange':
                for (let a = next(); !(a.t === 'kw' && a.v === 'endcodespacerange') && a.t !== 'eof'; a = next()) {
                    const lo = num(a), hiT = next(), hi = num(hiT);
                    if (lo && hi && lo.length === hi.length && lo.length >= 1 && lo.length <= 4) cm.codespace.push({ bytes: lo.length, low: asInt(lo), high: asInt(hi) });
                }
                break;
            case 'beginbfchar':
                for (let a = next(); !(a.t === 'kw' && a.v === 'endbfchar') && a.t !== 'eof'; a = next()) {
                    const src = num(a), d = next();
                    if (!src || src.length > 4) continue;
                    // A destination may be a string (UTF-16BE) or, in old files, a name (/space).
                    const dst = d.t === 'str' ? utf16(d.v.bytes) : d.t === 'name' ? d.v.name : null;
                    if (dst !== null) { cm.unicode.set(CSCMap.key(asInt(src), src.length), dst); if (++entries > maxEntries) return cm; }
                }
                break;
            case 'beginbfrange':
                for (let a = next(); !(a.t === 'kw' && a.v === 'endbfrange') && a.t !== 'eof'; a = next()) {
                    const lo = num(a), hiT = next(), hi = num(hiT);
                    const d = next();
                    if (!lo || !hi || lo.length > 4) { if (d.t === 'delim' && d.v === '[') skipArray(lx); continue; }
                    const L = asInt(lo), H = asInt(hi);
                    if (H < L || H - L > 65535) { warnings.add('UNEXPECTED_TOKEN', `A ToUnicode range ${L}–${H} is reversed or too large; skipped`); if (d.t === 'delim' && d.v === '[') skipArray(lx); continue; }
                    if (d.t === 'str') {
                        for (let k = 0; k <= H - L; k++) cm.unicode.set(CSCMap.key(L + k, lo.length), incremented(d.v.bytes, k));
                        entries += H - L + 1;
                    } else if (d.t === 'delim' && d.v === '[') {
                        let k = 0;
                        for (let e = next(); !(e.t === 'delim' && e.v === ']') && e.t !== 'eof'; e = next(), k++) {
                            if (e.t === 'str' && L + k <= H) cm.unicode.set(CSCMap.key(L + k, lo.length), utf16(e.v.bytes));
                        }
                        entries += k;
                    }
                    if (entries > maxEntries) return cm;
                }
                break;
            case 'begincidchar':
                for (let a = next(); !(a.t === 'kw' && a.v === 'endcidchar') && a.t !== 'eof'; a = next()) {
                    const src = num(a), d = next();
                    if (src && d.t === 'num') cm.cids.set(CSCMap.key(asInt(src), src.length), d.v);
                }
                break;
            case 'begincidrange':
                for (let a = next(); !(a.t === 'kw' && a.v === 'endcidrange') && a.t !== 'eof'; a = next()) {
                    const lo = num(a), hiT = next(), hi = num(hiT), d = next();
                    if (lo && hi && d.t === 'num') cm.cidRanges.push({ bytes: lo.length, low: asInt(lo), high: asInt(hi), cid: d.v });
                }
                break;
        }
    }
    return cm;
}

function skipArray(lx: CSPdfLexer) {
    for (let e = lx.next(); !(e.t === 'delim' && e.v === ']') && e.t !== 'eof'; e = lx.next()) { /* skip */ }
}

/** Identity-H / Identity-V. */
export function identityCMap(vertical: boolean): CSCMap {
    const cm = new CSCMap();
    cm.identity = true;
    cm.vertical = vertical;
    cm.name = vertical ? 'Identity-V' : 'Identity-H';
    cm.codespace = [{ bytes: 2, low: 0, high: 0xffff }];
    return cm;
}
