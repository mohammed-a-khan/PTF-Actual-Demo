/**
 * PNG images for visual comparison: decode, encode, and compare pixel by pixel (Node's zlib only).
 *
 *  - decodePng: 8- and 16-bit greyscale, RGB, palette, greyscale+alpha and RGBA, not interlaced (what browsers'
 *    screenshots are); every image comes out as 8-bit RGBA.
 *  - encodePng: 8-bit RGBA.
 *  - diffImages: the pixels that differ by more than a threshold (per colour channel), the box around them, and a
 *    diff picture (the baseline faded to grey, the changed pixels red), as a reviewer reads it.
 */
import * as zlib from 'zlib';

export interface RgbaImage { width: number; height: number; data: Buffer }

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Largest picture decoded (pixels): a full-page screenshot 1920 wide and 20 000 high is under it. Larger ones
 *  (or a damaged header claiming so) are refused rather than taking gigabytes of memory. */
export const MAX_PIXELS = 40_000_000;

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

/** Decode a PNG into 8-bit RGBA. */
export function decodePng(png: Buffer): RgbaImage {
    if (png.length < 8 || !png.subarray(0, 8).equals(SIGNATURE)) throw new Error('Not a PNG image');
    let pos = 8;
    let width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
    let palette: Buffer | null = null, trns: Buffer | null = null;
    const idat: Buffer[] = [];
    while (pos + 8 <= png.length) {
        const len = png.readUInt32BE(pos);
        const type = png.toString('latin1', pos + 4, pos + 8);
        const body = png.subarray(pos + 8, pos + 8 + len);
        pos += 12 + len;
        if (type === 'IHDR') {
            width = body.readUInt32BE(0); height = body.readUInt32BE(4);
            depth = body[8]; colorType = body[9]; interlace = body[12];
        } else if (type === 'PLTE') palette = body;
        else if (type === 'tRNS') trns = body;
        else if (type === 'IDAT') idat.push(body);
        else if (type === 'IEND') break;
    }
    if (!width || !height) throw new Error('PNG without a header');
    if (width * height > MAX_PIXELS) throw new Error(`PNG of ${width}×${height} pixels is too large to compare`);
    if (interlace) throw new Error('Interlaced PNG images are not supported');
    const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
    if (!channels || ![8, 16].includes(depth) && !(colorType === 3 && [1, 2, 4, 8].includes(depth)) && !(colorType === 0 && [1, 2, 4].includes(depth))) {
        throw new Error(`PNG colour type ${colorType} with bit depth ${depth} is not supported`);
    }
    const bitsPerPixel = channels * depth;
    const bpp = Math.max(1, bitsPerPixel >> 3);
    const stride = Math.ceil((width * bitsPerPixel) / 8);
    const expected = (stride + 1) * height;
    const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
    if (raw.length < expected) throw new Error('PNG image data is incomplete');
    const lines = Buffer.alloc(stride * height);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        if (filter > 4) throw new Error(`PNG row filter ${filter} is not valid`);
        const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const out = lines.subarray(y * stride, (y + 1) * stride);
        for (let x = 0; x < stride; x++) {
            const a = x >= bpp ? out[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
            let v = line[x];
            if (filter === 1) v += a;
            else if (filter === 2) v += b;
            else if (filter === 3) v += (a + b) >> 1;
            else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
            out[x] = v & 0xff;
        }
        prev = out;
    }
    const data = Buffer.alloc(width * height * 4);
    const sample = (row: Buffer, i: number): number => {
        if (depth === 8) return row[i];
        if (depth === 16) return row[i * 2];
        const perByte = 8 / depth, byte = row[Math.floor(i / perByte)], shift = 8 - depth * ((i % perByte) + 1);
        return (byte >> shift) & ((1 << depth) - 1);
    };
    const scale = depth < 8 && colorType === 0 ? 255 / ((1 << depth) - 1) : 1;
    // tRNS for greyscale and RGB: one colour (in the image's own sample values) is fully transparent.
    const key = trns && (colorType === 0 || colorType === 2)
        ? (colorType === 0 ? [trns.readUInt16BE(0)] : [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)]).map((v) => (depth === 16 ? v >> 8 : v))
        : null;
    const raw16 = (row: Buffer, i: number) => (depth === 16 ? row.readUInt16BE(i * 2) >> 8 : sample(row, i));
    for (let y = 0; y < height; y++) {
        const row = lines.subarray(y * stride, (y + 1) * stride);
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            if (colorType === 3) {
                const idx = sample(row, x);
                data[o] = palette ? palette[idx * 3] : 0; data[o + 1] = palette ? palette[idx * 3 + 1] : 0; data[o + 2] = palette ? palette[idx * 3 + 2] : 0;
                data[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
            } else if (colorType === 0 || colorType === 4) {
                const v = sample(row, x * channels);
                const g = Math.round(v * scale);
                data[o] = data[o + 1] = data[o + 2] = g;
                data[o + 3] = colorType === 4 ? sample(row, x * channels + 1) : key && raw16(row, x * channels) === key[0] ? 0 : 255;
            } else {
                data[o] = sample(row, x * channels); data[o + 1] = sample(row, x * channels + 1); data[o + 2] = sample(row, x * channels + 2);
                data[o + 3] = colorType === 6 ? sample(row, x * channels + 3)
                    : key && data[o] === key[0] && data[o + 1] === key[1] && data[o + 2] === key[2] ? 0 : 255;
            }
        }
    }
    return { width, height, data };
}

function chunk(type: string, body: Buffer): Buffer {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, crc]);
}

/** Encode 8-bit RGBA as a PNG. */
export function encodePng(img: RgbaImage): Buffer {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(img.width, 0); ihdr.writeUInt32BE(img.height, 4);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const stride = img.width * 4;
    const raw = Buffer.alloc((stride + 1) * img.height);
    for (let y = 0; y < img.height; y++) img.data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

export interface PixelDiff {
    width: number; height: number;
    /** Pixels that differ (an area only one of the images covers counts as changed). */
    changedPixels: number; totalPixels: number; percent: number;
    /** The box around the changed pixels (null: none changed). */
    box: { x: number; y: number; width: number; height: number } | null;
    sizeChanged: boolean;
    /** The diff picture: the baseline faded to grey, changed pixels red. */
    image: RgbaImage;
}

/**
 * Compare two images pixel by pixel. threshold (0–1): how much a colour channel may differ before the pixel
 * counts as changed (0.1 ≈ 25 of 255; anti-aliasing and compression noise stay under it).
 */
export function diffImages(baseline: RgbaImage, actual: RgbaImage, threshold = 0.1): PixelDiff {
    const width = Math.max(baseline.width, actual.width), height = Math.max(baseline.height, actual.height);
    const limit = Math.max(0, Math.min(1, threshold)) * 255;
    const out = Buffer.alloc(width * height * 4);
    let changed = 0, minX = width, minY = height, maxX = -1, maxY = -1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            const inB = x < baseline.width && y < baseline.height, inA = x < actual.width && y < actual.height;
            const bo = (y * baseline.width + x) * 4, ao = (y * actual.width + x) * 4;
            let diff = !inB || !inA;
            if (!diff) {
                // Compare as drawn on white (a transparent pixel looks like the page background).
                for (let c = 0; c < 3 && !diff; c++) {
                    const bv = baseline.data[bo + c] * baseline.data[bo + 3] / 255 + 255 - baseline.data[bo + 3];
                    const av = actual.data[ao + c] * actual.data[ao + 3] / 255 + 255 - actual.data[ao + 3];
                    diff = Math.abs(bv - av) > limit;
                }
            }
            if (diff) {
                changed++;
                if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
                out[o] = 230; out[o + 1] = 30; out[o + 2] = 30; out[o + 3] = 255;
            } else {
                const l = 0.299 * baseline.data[bo] + 0.587 * baseline.data[bo + 1] + 0.114 * baseline.data[bo + 2];
                const v = Math.round(255 - (255 - l) * 0.25);
                out[o] = out[o + 1] = out[o + 2] = v; out[o + 3] = 255;
            }
        }
    }
    const total = width * height;
    return {
        width, height, changedPixels: changed, totalPixels: total, percent: total ? (changed / total) * 100 : 0,
        box: maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
        sizeChanged: baseline.width !== actual.width || baseline.height !== actual.height,
        image: { width, height, data: out },
    };
}
