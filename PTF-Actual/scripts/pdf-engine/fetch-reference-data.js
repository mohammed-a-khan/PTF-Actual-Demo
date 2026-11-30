#!/usr/bin/env node
/**
 * Downloads Adobe's published reference files into scripts/pdf-engine/raw/ (unmodified), for
 * generate-reference-data.js. The small ones (Glyph List, Core-14 AFMs) are committed; the CMap resources
 * (7 MB of cid2code.txt) are fetched on demand with this script.
 *
 *   node scripts/pdf-engine/fetch-reference-data.js [--cmaps] [--afm] [--glyphlist]   (default: all missing)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');

const RAW = path.join(__dirname, 'raw');
const CMAP_BASE = 'https://raw.githubusercontent.com/adobe-type-tools/cmap-resources/master';
const COLLECTIONS = ['Adobe-Japan1-7', 'Adobe-GB1-6', 'Adobe-CNS1-7', 'Adobe-Korea1-2'];
const want = (k) => process.argv.length <= 2 || process.argv.includes(`--${k}`);

function get(url) {
    return new Promise((resolve, reject) => {
        https.get(url, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return get(res.headers.location).then(resolve, reject);
            if (res.statusCode !== 200) return reject(new Error(`${url}: HTTP ${res.statusCode}`));
            const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks))); res.on('error', reject);
        }).on('error', reject);
    });
}

/** The entries of a zip (stored or deflated), central directory only. */
function unzip(buf) {
    const out = {};
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    let p = buf.readUInt32LE(eocd + 16);
    const n = buf.readUInt16LE(eocd + 10);
    for (let i = 0; i < n; i++) {
        const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
        const name = buf.toString('latin1', p + 46, p + 46 + nlen);
        const lnlen = buf.readUInt16LE(local + 26), lxlen = buf.readUInt16LE(local + 28);
        const data = buf.subarray(local + 30 + lnlen + lxlen, local + 30 + lnlen + lxlen + csize);
        out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
        p += 46 + nlen + xlen + clen;
    }
    return out;
}

(async () => {
    if (want('glyphlist') && !fs.existsSync(path.join(RAW, 'glyphlist.txt'))) {
        fs.mkdirSync(RAW, { recursive: true });
        fs.writeFileSync(path.join(RAW, 'glyphlist.txt'), await get('https://raw.githubusercontent.com/adobe-type-tools/agl-aglfn/master/glyphlist.txt'));
        console.log('raw/glyphlist.txt');
    }
    if (want('afm') && !fs.existsSync(path.join(RAW, 'afm'))) {
        const files = unzip(await get('https://download.macromedia.com/pub/developer/opentype/tech-notes/Core14_AFMs.zip'));
        fs.mkdirSync(path.join(RAW, 'afm'), { recursive: true });
        for (const [name, data] of Object.entries(files)) if (/^[A-Za-z-]+\.(afm|html)$/.test(name)) fs.writeFileSync(path.join(RAW, 'afm', name), data);
        console.log('raw/afm/');
    }
    if (want('cmaps')) {
        const dir = path.join(RAW, 'cmap-resources');
        for (const c of COLLECTIONS) {
            const f = path.join(dir, c, 'cid2code.txt');
            if (fs.existsSync(f)) continue;
            fs.mkdirSync(path.dirname(f), { recursive: true });
            fs.writeFileSync(f, await get(`${CMAP_BASE}/${c}/cid2code.txt`));
            console.log(`raw/cmap-resources/${c}/cid2code.txt`);
        }
        if (!fs.existsSync(path.join(dir, 'LICENSE.md'))) fs.writeFileSync(path.join(dir, 'LICENSE.md'), await get(`${CMAP_BASE}/LICENSE.md`));
    }
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
