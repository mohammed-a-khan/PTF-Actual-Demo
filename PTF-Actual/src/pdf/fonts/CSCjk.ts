/**
 * CJK text (DESIGN.md M5b): the predefined CMaps of the four Adobe CID collections (Japan1, GB1, CNS1, Korea1) and
 * their CID → Unicode tables, generated from Adobe's cid2code.txt into data/cjk/*.data.ts and loaded only when a
 * document uses them.
 *
 *  - Legacy encodings (90ms-RKSJ-H, GBK-EUC-H, ETen-B5-V, KSCms-UHC-H …): code → CID, horizontal and vertical; a byte
 *    string is cut into 1- or 2-byte codes by the encoding's lead bytes.
 *  - CID → Unicode for a font whose CIDSystemInfo names one of the collections.
 */
import * as zlib from 'zlib';

interface CollectionData { ORDERING: string; UNICODE: string; ENCODINGS: Record<string, { h: string; v: string; lead: number[]; lengths: number[] }> }

const FILES: Record<string, string> = { Japan1: 'Adobe-Japan1-7', GB1: 'Adobe-GB1-6', CNS1: 'Adobe-CNS1-7', Korea1: 'Adobe-Korea1-2' };
const loaded = new Map<string, CollectionData | null>();

function load(ordering: string): CollectionData | null {
    if (loaded.has(ordering)) return loaded.get(ordering)!;
    const file = FILES[ordering];
    let d: CollectionData | null = null;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    if (file) { try { d = require(`../data/cjk/${file}.data`) as CollectionData; } catch { d = null; } }
    loaded.set(ordering, d);
    return d;
}

function unpack(b64: string): Map<number, number> {
    const m = new Map<number, number>();
    if (!b64) return m;
    const text = zlib.inflateRawSync(Buffer.from(b64, 'base64')).toString('latin1');
    let k = 0, v = 0;
    for (const pair of text.split(';')) {
        if (!pair) continue;
        const c = pair.indexOf(',');
        k += parseInt(pair.slice(0, c), 36); v += parseInt(pair.slice(c + 1), 36);
        m.set(k, v);
    }
    return m;
}

const uniCache = new Map<string, Map<number, number>>();
/** CID → Unicode for a collection ordering ("Japan1", "GB1", "CNS1", "Korea1"). */
export function collectionUnicode(ordering: string): ((cid: number) => string | undefined) | null {
    const d = load(ordering);
    if (!d) return null;
    let m = uniCache.get(ordering);
    if (!m) { m = unpack(d.UNICODE); uniCache.set(ordering, m); }
    const table = m;
    return (cid) => { const u = table.get(cid); return u === undefined ? undefined : String.fromCodePoint(u); };
}

export interface CjkEncoding { name: string; vertical: boolean; ordering: string; lead: Set<number>; toCid: (code: number) => number | undefined }

const encCache = new Map<string, CjkEncoding | null>();
/** A predefined legacy CMap by its PDF name ("90ms-RKSJ-H", "H", "GBK-EUC-V" …); null when it is not known. */
export function predefinedCMap(name: string): CjkEncoding | null {
    if (encCache.has(name)) return encCache.get(name)!;
    const m = /^(.+)-([HV])$/.exec(name);
    const base = m ? m[1] : name === 'H' || name === 'V' ? 'H' : name;
    const vertical = m ? m[2] === 'V' : name === 'V';
    let found: CjkEncoding | null = null;
    for (const ordering of Object.keys(FILES)) {
        const d = load(ordering);
        const e = d?.ENCODINGS[base];
        if (!e) continue;
        const h = unpack(e.h), v = vertical ? unpack(e.v) : null;
        found = { name, vertical, ordering, lead: new Set(e.lead), toCid: (code) => v?.get(code) ?? h.get(code) };
        break;
    }
    encCache.set(name, found);
    return found;
}
