/**
 * Stream filters (ISO 32000-1 §7.4), each our own implementation except Flate, which uses Node's zlib.
 *
 *  - FlateDecode: zlib inflate with maxOutputLength; fallbacks in order: strip a leading CR/LF, finish a truncated
 *    stream (Z_SYNC_FLUSH), raw inflate without the 2-byte header (a bad checksum or header). Each one used is a warning.
 *  - Predictors (§7.4.4.4): PNG 10–15 (a tag byte per row: None, Sub, Up, Average, Paeth) and TIFF 2.
 *  - LZWDecode (§7.4.4.2): 9–12-bit codes, EarlyChange (default 1).
 *  - ASCII85Decode, ASCIIHexDecode, RunLengthDecode.
 *  - Image filters (DCT, JPX, JBIG2, CCITTFax) are not decoded: the bytes come back unchanged, flagged.
 */
import * as zlib from 'zlib';
import { CSPdfError, CSPdfLimitError, CSPdfWarnings } from '../api/CSPdfErrors';
import { PdfDict } from '../syntax/CSPdfObjects';

export interface FilterContext { warnings: CSPdfWarnings; maxBytes: number; objectRef?: string }

// ---- Flate
export function flateDecode(data: Buffer, ctx: FilterContext): Buffer {
    const opts = { maxOutputLength: ctx.maxBytes };
    const attempt = (d: Buffer, o: zlib.ZlibOptions = {}): Buffer | null => {
        try { return zlib.inflateSync(d, { ...opts, ...o }); } catch (e) { if (isLimit(e)) throw limitError(ctx); return null; }
    };
    let out = attempt(data);
    if (out) return out;
    // 1. Leading CR/LF (some writers put an extra EOL before the data).
    let d = data, k = 0;
    while (k < d.length && (d[k] === 13 || d[k] === 10)) k++;
    if (k > 0) {
        d = d.subarray(k);
        out = attempt(d);
        if (out) { ctx.warnings.add('FLATE_STRIPPED_LEADING_EOL', 'Leading end-of-line bytes before Flate data were skipped', { objectRef: ctx.objectRef }); return out; }
    }
    // 2. Truncated: take what inflates.
    out = attempt(d, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    if (out && out.length) { ctx.warnings.add('FLATE_TRUNCATED', 'Flate data ends early: the part that decodes was kept', { objectRef: ctx.objectRef }); return out; }
    // 3. Raw deflate without the zlib header (bad header or checksum).
    try {
        const raw = zlib.inflateRawSync(d.subarray(2), { ...opts, finishFlush: zlib.constants.Z_SYNC_FLUSH });
        ctx.warnings.add('FLATE_RAW_INFLATE', 'Flate data with a bad header or checksum decoded as raw deflate', { objectRef: ctx.objectRef });
        return raw;
    } catch (e) {
        if (isLimit(e)) throw limitError(ctx);
    }
    try {
        const raw = zlib.inflateRawSync(d, { ...opts, finishFlush: zlib.constants.Z_SYNC_FLUSH });
        ctx.warnings.add('FLATE_RAW_INFLATE', 'Flate data without a zlib header decoded as raw deflate', { objectRef: ctx.objectRef });
        return raw;
    } catch (e) {
        if (isLimit(e)) throw limitError(ctx);
        throw new CSPdfError('FILTER_ERROR', `FlateDecode: the data cannot be decoded (${(e as Error).message}).`, { objectRef: ctx.objectRef });
    }
}
const isLimit = (e: unknown) => /maxOutputLength|Cannot create a Buffer larger|buffer.*larger than/i.test(String((e as Error)?.message)) || (e as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE';
const limitError = (ctx: FilterContext) => { return new CSPdfLimitError('maxStreamBytes', `A stream decodes to more than ${ctx.maxBytes} bytes.`, { objectRef: ctx.objectRef }); };

// ---- Predictors
export function applyPredictor(data: Buffer, parms: PdfDict | null | undefined, ctx: FilterContext): Buffer {
    const predictor = parms?.number('Predictor') ?? 1;
    if (predictor <= 1) return data;
    const colors = Math.max(1, parms?.number('Colors') ?? 1);
    const bpc = parms?.number('BitsPerComponent') ?? 8;
    const columns = Math.max(1, parms?.number('Columns') ?? 1);
    if (![1, 2, 4, 8, 16].includes(bpc)) throw new CSPdfError('FILTER_ERROR', `Predictor: BitsPerComponent ${bpc} is not 1, 2, 4, 8 or 16.`, { objectRef: ctx.objectRef });
    const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));            // bytes per pixel (for PNG filters)
    const rowBytes = Math.ceil((colors * bpc * columns) / 8);
    if (predictor === 2) return tiffPredictor(data, rowBytes, colors, bpc);
    if (predictor < 10) throw new CSPdfError('FILTER_ERROR', `Unknown predictor ${predictor}.`, { objectRef: ctx.objectRef });
    // PNG: each row starts with a filter-type byte.
    const rows = Math.floor(data.length / (rowBytes + 1));
    if (data.length % (rowBytes + 1) !== 0) ctx.warnings.add('FILTER_PARTIAL', 'PNG predictor: the data is not a whole number of rows; the partial row was dropped', { objectRef: ctx.objectRef });
    const out = Buffer.alloc(rows * rowBytes);
    let prev = Buffer.alloc(rowBytes);
    for (let r = 0; r < rows; r++) {
        const tag = data[r * (rowBytes + 1)];
        const src = data.subarray(r * (rowBytes + 1) + 1, (r + 1) * (rowBytes + 1));
        const cur = out.subarray(r * rowBytes, (r + 1) * rowBytes);
        for (let i = 0; i < rowBytes; i++) {
            const left = i >= bpp ? cur[i - bpp] : 0, up = prev[i], upLeft = i >= bpp ? prev[i - bpp] : 0;
            let v: number;
            switch (tag) {
                case 0: v = src[i]; break;
                case 1: v = src[i] + left; break;
                case 2: v = src[i] + up; break;
                case 3: v = src[i] + ((left + up) >> 1); break;
                case 4: { const p = left + up - upLeft, pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft); v = src[i] + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft); break; }
                default: throw new CSPdfError('FILTER_ERROR', `PNG predictor: unknown row filter ${tag}.`, { objectRef: ctx.objectRef });
            }
            cur[i] = v & 0xff;
        }
        prev = cur;
    }
    return out;
}

function tiffPredictor(data: Buffer, rowBytes: number, colors: number, bpc: number): Buffer {
    const out = Buffer.from(data);
    const rows = Math.floor(out.length / rowBytes);
    for (let r = 0; r < rows; r++) {
        const row = out.subarray(r * rowBytes, (r + 1) * rowBytes);
        if (bpc === 8) for (let i = colors; i < rowBytes; i++) row[i] = (row[i] + row[i - colors]) & 0xff;
        else if (bpc === 16) for (let i = 2 * colors; i + 1 < rowBytes; i += 2) {
            const v = ((row[i] << 8) | row[i + 1]) + ((row[i - 2 * colors] << 8) | row[i - 2 * colors + 1]);
            row[i] = (v >> 8) & 0xff; row[i + 1] = v & 0xff;
        } else {
            // 1, 2, 4 bits: component-wise on the bit stream.
            const mask = (1 << bpc) - 1;
            const comps = Math.floor((rowBytes * 8) / bpc);
            const get = (k: number) => (row[(k * bpc) >> 3] >> (8 - bpc - ((k * bpc) & 7))) & mask;
            const set = (k: number, v: number) => { const byte = (k * bpc) >> 3, sh = 8 - bpc - ((k * bpc) & 7); row[byte] = (row[byte] & ~(mask << sh)) | ((v & mask) << sh); };
            for (let k = colors; k < comps; k++) set(k, get(k) + get(k - colors));
        }
    }
    return out;
}

// ---- LZW
export function lzwDecode(data: Buffer, parms: PdfDict | null | undefined, ctx: FilterContext): Buffer {
    const early = (parms?.number('EarlyChange') ?? 1) === 1 ? 1 : 0;
    const out: number[] = [];
    // The table: entries 0–255 single bytes, 256 clear, 257 EOD; then built as we go.
    let table: Uint8Array[] = [];
    const reset = () => { table = []; for (let i = 0; i < 256; i++) table.push(Uint8Array.of(i)); table.push(new Uint8Array(0), new Uint8Array(0)); };
    reset();
    let width = 9, bitBuf = 0, bits = 0, prev: Uint8Array | null = null;
    for (let i = 0; i < data.length || bits >= width;) {
        while (bits < width && i < data.length) { bitBuf = ((bitBuf << 8) | data[i++]) >>> 0; bits += 8; }
        if (bits < width) break;
        const code = (bitBuf >>> (bits - width)) & ((1 << width) - 1);
        bits -= width;
        bitBuf &= (1 << bits) - 1;
        if (code === 256) { reset(); width = 9; prev = null; continue; }
        if (code === 257) break;
        let entry: Uint8Array;
        if (code < table.length) entry = table[code];
        else if (code === table.length && prev) { entry = new Uint8Array(prev.length + 1); entry.set(prev); entry[prev.length] = prev[0]; }
        else { ctx.warnings.add('FILTER_PARTIAL', `LZW: a code (${code}) outside the table; the data after it was dropped`, { objectRef: ctx.objectRef }); break; }
        for (const b of entry) out.push(b);
        if (out.length > ctx.maxBytes) throw limitError(ctx);
        if (prev && table.length < 4096) { const n = new Uint8Array(prev.length + 1); n.set(prev); n[prev.length] = entry[0]; table.push(n); }
        prev = entry;
        // The decoder's table is one entry behind the encoder's: the encoder has already added the entry the
        // next code completes, so the width follows table.length + 1 (one more with EarlyChange).
        const next = table.length + 1 + early;
        width = next >= 2048 ? 12 : next >= 1024 ? 11 : next >= 512 ? 10 : 9;
    }
    return Buffer.from(out);
}

// ---- ASCII85
export function ascii85Decode(data: Buffer, ctx: FilterContext): Buffer {
    const out: number[] = [];
    let group: number[] = [];
    let i = 0;
    // An optional "<~" prefix.
    while (i < data.length && (data[i] === 9 || data[i] === 10 || data[i] === 12 || data[i] === 13 || data[i] === 32 || data[i] === 0)) i++;
    if (data[i] === 60 && data[i + 1] === 126) i += 2;
    let ended = false;
    for (; i < data.length; i++) {
        const c = data[i];
        if (c === 126 /* ~ */) { ended = true; break; }
        if (c === 9 || c === 10 || c === 12 || c === 13 || c === 32 || c === 0) continue;
        if (c === 122 /* z */ && group.length === 0) { out.push(0, 0, 0, 0); continue; }
        if (c < 33 || c > 117) { ctx.warnings.add('FILTER_PARTIAL', `ASCII85: an invalid character (${c}) was skipped`, { objectRef: ctx.objectRef }); continue; }
        group.push(c - 33);
        if (group.length === 5) {
            let v = 0;
            for (const g of group) v = v * 85 + g;
            out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
            group = [];
        }
    }
    if (group.length === 1) ctx.warnings.add('FILTER_PARTIAL', 'ASCII85: a final group of one character was dropped', { objectRef: ctx.objectRef });
    else if (group.length > 1) {
        const n = group.length;
        while (group.length < 5) group.push(84);
        let v = 0;
        for (const g of group) v = v * 85 + g;
        const bytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
        out.push(...bytes.slice(0, n - 1));
    }
    if (!ended) ctx.warnings.add('FILTER_PARTIAL', 'ASCII85: no "~>" end marker', { objectRef: ctx.objectRef });
    return Buffer.from(out);
}

// ---- ASCIIHex
export function asciiHexDecode(data: Buffer, ctx: FilterContext): Buffer {
    const out: number[] = [];
    let hi = -1, ended = false;
    for (const c of data) {
        if (c === 62 /* > */) { ended = true; break; }
        const v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
        if (v < 0) continue;
        if (hi < 0) hi = v; else { out.push(hi * 16 + v); hi = -1; }
    }
    if (hi >= 0) out.push(hi * 16);
    if (!ended) ctx.warnings.add('FILTER_PARTIAL', 'ASCIIHex: no ">" end marker', { objectRef: ctx.objectRef });
    return Buffer.from(out);
}

// ---- RunLength
export function runLengthDecode(data: Buffer, ctx: FilterContext): Buffer {
    const out: number[] = [];
    let i = 0;
    while (i < data.length) {
        const n = data[i++];
        if (n === 128) return Buffer.from(out);
        if (n < 128) { for (let k = 0; k <= n && i < data.length; k++) out.push(data[i++]); }
        else { const b = data[i++]; for (let k = 0; k < 257 - n; k++) out.push(b); }
        if (out.length > ctx.maxBytes) throw limitError(ctx);
    }
    ctx.warnings.add('FILTER_PARTIAL', 'RunLength: no end-of-data marker', { objectRef: ctx.objectRef });
    return Buffer.from(out);
}
