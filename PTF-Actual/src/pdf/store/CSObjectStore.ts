/**
 * The document's objects (L1): opened from the cross-reference data, or rebuilt by scanning the file when that is
 * missing or wrong. Objects are parsed when first asked for and cached; object streams (§7.5.7) are parsed once.
 *
 * Recovery (XREF_RECOVERED) when: no startxref, the cross-reference data cannot be read, or the trailer's /Root does
 * not lead to a catalog with /Pages. A single object whose offset is wrong is found by the scan (XREF_OFFSET_WRONG).
 */
import { CSPdfError, CSPdfWarnings } from '../api/CSPdfErrors';
import { CSPdfBudget, CSPdfLimits, DEFAULT_LIMITS } from '../api/CSPdfOptions';
import { decodeStream } from '../filters/CSPdfFilterChain';
import { CSPdfObjectParser } from '../syntax/CSPdfObjectParser';
import { PdfDict, PdfName, PdfPrimitive, PdfRef, PdfStream } from '../syntax/CSPdfObjects';
import { findStartXref, readXrefChain, scanObjects, XrefEntry } from './CSXref';
import { CSStandardSecurity } from '../security/CSStandardSecurity';
import { PdfString } from '../syntax/CSPdfObjects';

const HEADER = Buffer.from('%PDF-');

export interface StoreOptions { warnings?: CSPdfWarnings; limits?: Partial<CSPdfLimits>; strict?: boolean; budget?: CSPdfBudget; /** Tried after the empty password. */ password?: string; /** Open an encrypted file without decrypting (tests). */ noDecrypt?: boolean }

export class CSObjectStore {
    readonly warnings: CSPdfWarnings;
    readonly budget: CSPdfBudget;
    /** The version in the header (the catalog's /Version may raise it). */
    headerVersion = '';
    headerOffset = 0;
    trailer!: PdfDict;
    recovered = false;
    private entries = new Map<number, XrefEntry>();
    private readonly cache = new Map<number, PdfPrimitive>();
    private readonly objStms = new Map<number, { offsets: Array<{ num: number; offset: number }>; data: Buffer; first: number }>();
    private scan: Map<number, { offset: number; gen: number }> | null = null;
    private readonly fetching = new Set<number>();

    private constructor(readonly buf: Buffer, o: StoreOptions) {
        this.warnings = o.warnings ?? new CSPdfWarnings(o.strict ?? false);
        this.budget = o.budget ?? new CSPdfBudget({ ...DEFAULT_LIMITS, ...(o.limits ?? {}) });
    }

    static open(buf: Buffer, o: StoreOptions = {}): CSObjectStore {
        const s = new CSObjectStore(buf, o);
        s.decryptOptions = { password: o.password, off: !!o.noDecrypt };
        s.readHeader();
        s.loadXref();
        if (s.trailer.has('Encrypt') && !o.noDecrypt && !s.security) s.setUpSecurity(o.password);
        return s;
    }

    security: CSStandardSecurity | null = null;
    private decryptOptions: { password?: string; off: boolean } = { off: false };
    /** Decryption is set up as soon as a trailer with /Encrypt is known: objects (and object streams) are encrypted. */
    private securityFor(trailer: PdfDict): void {
        if (this.security || this.decryptOptions.off || !trailer.has('Encrypt')) return;
        const saved = this.trailer;
        this.trailer = trailer;
        try { this.setUpSecurity(this.decryptOptions.password); }
        catch (e) { this.trailer = saved; throw e; }
    }
    private encryptNum = -1;

    private setUpSecurity(password: string | undefined): void {
        const ref = this.trailer.get('Encrypt');
        if (ref instanceof PdfRef) this.encryptNum = ref.num;
        const enc = this.resolve(ref);
        if (!(enc instanceof PdfDict)) throw new CSPdfError('CORRUPT_UNRECOVERABLE', 'The /Encrypt dictionary is missing.');
        const id = this.resolve(this.trailer.get('ID'));
        const id0 = Array.isArray(id) && id[0] instanceof PdfString ? id[0].bytes : Buffer.alloc(0);
        this.security = new CSStandardSecurity(enc, id0, password, (v) => this.resolve(v as PdfPrimitive));
        // Objects read before the handler existed (the catalog, while checking the trailer) are read again.
        this.cache.clear();
        this.objStms.clear();
    }

    /** Decrypt the strings and stream data of an indirect object in place (§7.6.2). */
    private decrypt(v: PdfPrimitive, num: number, gen: number, depth = 0): PdfPrimitive {
        const sec = this.security;
        if (!sec || num === this.encryptNum || depth > 64) return v;
        if (v instanceof PdfString) { v.bytes = sec.decryptString(v.bytes, num, gen); return v; }
        if (Array.isArray(v)) { for (const x of v) this.decrypt(x, num, gen, depth + 1); return v; }
        if (v instanceof PdfDict) { for (const k of v.keys()) this.decrypt(v.get(k)!, num, gen, depth + 1); return v; }
        if (v instanceof PdfStream) {
            const type = v.dict.name('Type');
            this.decrypt(v.dict, num, gen, depth + 1);
            if (type === 'XRef') return v;
            if (type === 'Metadata' && !sec.encryptMetadata) return v;
            const f = v.dict.get('Filter');
            const crypt = f instanceof PdfName ? f.name === 'Crypt' : Array.isArray(f) && f[0] instanceof PdfName && f[0].name === 'Crypt';
            if (crypt) {
                // A stream's own crypt filter: /Identity leaves it as it is.
                const dp = v.dict.get('DecodeParms');
                const d0 = Array.isArray(dp) ? dp[0] : dp;
                const nm = d0 instanceof PdfDict ? d0.get('Name') : undefined;
                if (!(nm instanceof PdfName) || nm.name === 'Identity') return v;
            }
            v.raw = sec.decryptStream(v.raw, num, gen);
            return v;
        }
        return v;
    }

    private readHeader(): void {
        const at = this.buf.indexOf(HEADER);
        if (at < 0 || at > 1024) throw new CSPdfError('INVALID_HEADER', at < 0 ? 'Not a PDF: no "%PDF-" header.' : 'Not a PDF: "%PDF-" is not in the first 1024 bytes.', { offset: Math.max(at, 0) });
        if (at > 0) this.warnings.add('HEADER_OFFSET', `${at} bytes before "%PDF-"`, { offset: at });
        this.headerOffset = at;
        const m = /^(\d)\.(\d)/.exec(this.buf.toString('latin1', at + 5, at + 12));
        if (m) this.headerVersion = `${m[1]}.${m[2]}`;
        else this.warnings.add('HEADER_VERSION', 'The header has no version number', { offset: at });
    }

    private loadXref(): void {
        const start = findStartXref(this.buf, this.warnings);
        let ok = false;
        if (start !== null) {
            try {
                const x = readXrefChain(this.buf, start, { warnings: this.warnings, budget: this.budget, headerOffset: this.headerOffset });
                this.entries = x.entries;
                this.trailer = x.trailer;
                this.securityFor(x.trailer);
                ok = this.rootLooksRight();
            } catch (e) { if (e instanceof CSPdfError && (e.code === 'ENCRYPTED_NEEDS_PASSWORD' || e.code === 'UNSUPPORTED_SECURITY_HANDLER')) throw e; ok = false; }
        }
        if (!ok) this.recover(start === null ? 'no startxref' : 'the cross-reference data is unusable');
    }

    /** /Root leads to a dictionary with /Pages. */
    private rootLooksRight(): boolean {
        const root = this.trailer?.get('Root');
        if (!(root instanceof PdfRef)) return false;
        try {
            const cat = this.resolve(root);
            return cat instanceof PdfDict && this.resolve(cat.get('Pages')) instanceof PdfDict;
        } catch { return false; }
    }

    private recover(why: string): void {
        this.recovered = true;
        this.cache.clear();
        this.objStms.clear();
        const r = scanObjects(this.buf, { warnings: this.warnings, budget: this.budget });
        this.scan = r.offsets;
        // An encrypted file: the handler first (object streams are encrypted).
        if (!this.security) {
            const withEncrypt = [...r.trailers].reverse().find((t) => t.has('Encrypt'));
            if (withEncrypt) { try { this.securityFor(withEncrypt); } catch (e) { if (e instanceof CSPdfError && e.code === 'ENCRYPTED_NEEDS_PASSWORD') throw e; } }
        }
        const fromXref = this.entries;
        this.entries = new Map();
        for (const [n, e] of r.offsets) this.entries.set(n, { type: 'offset', offset: e.offset, gen: e.gen });
        // Objects in object streams: from any readable xref data, then from the object streams found.
        for (const [n, e] of fromXref) if (e.type === 'objstm' && !this.entries.has(n)) this.entries.set(n, e);
        for (const [num] of r.offsets) {
            const v = this.fetchSafe(num);
            if (v instanceof PdfStream && v.dict.name('Type') === 'ObjStm') {
                try { this.objStmIndex(num).offsets.forEach((x, i) => { if (!this.entries.has(x.num)) this.entries.set(x.num, { type: 'objstm', stream: num, index: i }); }); }
                catch { /* unreadable */ }
            }
        }
        this.cache.clear();
        // The trailer whose /Root leads to a catalog with /Pages; the newest first.
        const candidates = [...r.trailers].reverse();
        if (this.trailer) candidates.unshift(this.trailer);
        let chosen: PdfDict | null = null;
        for (const t of candidates) { this.trailer = t; if (this.rootLooksRight()) { chosen = t; break; } }
        if (!chosen) {
            // No usable trailer: the first catalog object with /Pages becomes the root.
            for (const [num, e] of this.entries) {
                if (e.type === 'free') continue;
                const v = this.fetchSafe(num);
                if (v instanceof PdfDict && v.name('Type') === 'Catalog' && v.has('Pages')) {
                    chosen = new PdfDict();
                    chosen.set('Root', new PdfRef(num, e.type === 'offset' ? e.gen : 0));
                    const info = candidates.map((t) => t.get('Info')).find((x) => x instanceof PdfRef);
                    if (info) chosen.set('Info', info);
                    this.warnings.add('TRAILER_MISSING_ROOT', `No trailer leads to the catalog: object ${num} used as /Root`);
                    break;
                }
            }
        }
        if (!chosen) throw new CSPdfError('CORRUPT_UNRECOVERABLE', `The file is damaged (${why}) and no document catalog could be found.`);
        this.trailer = chosen;
        this.warnings.add('XREF_RECOVERED', `Cross-reference rebuilt by scanning the file (${why}): ${r.offsets.size} objects found`);
    }

    private fetchSafe(num: number): PdfPrimitive | undefined { try { return this.fetch(num); } catch { return undefined; } }

    /** Every object number the document defines (not free). */
    objectNumbers(): number[] { return [...this.entries].filter(([, e]) => e.type !== 'free').map(([n]) => n).sort((a, b) => a - b); }
    get objectCount(): number { return this.objectNumbers().length; }

    /** The object with this number (or reference); null when it does not exist (§7.3.10). */
    fetch(ref: number | PdfRef): PdfPrimitive {
        const num = typeof ref === 'number' ? ref : ref.num;
        if (this.cache.has(num)) return this.cache.get(num)!;
        if (this.fetching.has(num)) throw new CSPdfError('CORRUPT_UNRECOVERABLE', `Object ${num} refers to itself while being read.`, { objectRef: `${num} 0` });
        this.fetching.add(num);
        try {
            const v = this.load(num);
            this.cache.set(num, v);
            return v;
        } finally { this.fetching.delete(num); }
    }

    private load(num: number): PdfPrimitive {
        const e = this.entries.get(num);
        if (!e || e.type === 'free') {
            // Maybe defined but missing from a broken table.
            const found = this.scanFor(num);
            if (found) return found;
            return null;
        }
        if (e.type === 'objstm') return this.fromObjStm(num, e.stream, e.index);
        const ref = `${num} ${e.gen}`;
        const tryAt = (offset: number) => {
            const p = this.parser();
            const o = p.parseIndirect(offset);
            if (o.num !== num) throw new CSPdfError('SYNTAX_ERROR', `Expected object ${num} at ${offset}, found ${o.num}.`, { offset, objectRef: ref });
            return this.decrypt(o.value, num, o.gen);
        };
        try { return tryAt(e.offset); }
        catch {
            if (this.headerOffset > 0) { try { const v = tryAt(e.offset + this.headerOffset); return v; } catch { /* next */ } }
            const found = this.scanFor(num);
            if (found !== undefined) { this.warnings.add('XREF_OFFSET_WRONG', `Object ${num}'s offset ${e.offset} is wrong; found by scanning`, { objectRef: ref, offset: e.offset }); return found; }
            this.warnings.add('OBJECT_MISSING', `Object ${num} could not be read; treated as null`, { objectRef: ref });
            return null;
        }
    }

    /** The object found by scanning the file (the scan runs once, on demand). */
    private scanFor(num: number): PdfPrimitive | undefined {
        if (!this.scan) this.scan = scanObjects(this.buf, { warnings: new CSPdfWarnings(), budget: this.budget }).offsets;
        const at = this.scan.get(num);
        if (!at) return undefined;
        try { const o = this.parser().parseIndirect(at.offset); return o.num === num ? this.decrypt(o.value, num, o.gen) : undefined; } catch { return undefined; }
    }

    private parser(): CSPdfObjectParser {
        return new CSPdfObjectParser(this.buf, 0, this.warnings, this.budget.limits.maxDepth, (r) => {
            if (this.fetching.has(r.num)) return undefined;
            const v = this.fetchSafe(r.num);
            return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
        });
    }

    private objStmIndex(stmNum: number) {
        const known = this.objStms.get(stmNum);
        if (known) return known;
        const s = this.fetch(stmNum);
        if (!(s instanceof PdfStream)) throw new CSPdfError('SYNTAX_ERROR', `Object stream ${stmNum} is not a stream.`, { objectRef: `${stmNum} 0` });
        const data = this.decode(s, `${stmNum} 0`).data;
        const n = s.dict.number('N') ?? 0, first = s.dict.number('First') ?? 0;
        const p = new CSPdfObjectParser(data, 0, this.warnings);
        const offsets: Array<{ num: number; offset: number }> = [];
        for (let i = 0; i < n; i++) {
            const a = p.parseObject(), b = p.parseObject();
            if (typeof a !== 'number' || typeof b !== 'number') { this.warnings.add('OBJSTM_BAD', `Object stream ${stmNum}: the header lists fewer than /N ${n} objects`, { objectRef: `${stmNum} 0` }); break; }
            offsets.push({ num: a, offset: b });
        }
        const idx = { offsets, data, first };
        this.objStms.set(stmNum, idx);
        return idx;
    }

    private fromObjStm(num: number, stmNum: number, index: number): PdfPrimitive {
        let idx;
        try { idx = this.objStmIndex(stmNum); }
        catch { const f = this.scanFor(num); if (f !== undefined) return f; this.warnings.add('OBJSTM_BAD', `Object stream ${stmNum} for object ${num} cannot be read`, { objectRef: `${num} 0` }); return null; }
        // The index from the xref; if it does not hold this object, look the number up in the header.
        let at = idx.offsets[index];
        if (!at || at.num !== num) { at = idx.offsets.find((x) => x.num === num)!; if (at) this.warnings.add('OBJSTM_BAD', `Object ${num} is not at index ${index} of object stream ${stmNum}; found by number`, { objectRef: `${num} 0` }); }
        if (!at) { this.warnings.add('OBJECT_MISSING', `Object ${num} is not in object stream ${stmNum}`, { objectRef: `${num} 0` }); return null; }
        const p = new CSPdfObjectParser(idx.data, idx.first + at.offset, this.warnings, this.budget.limits.maxDepth);
        return p.parseValue();
    }

    /** Follow references until a direct object (depth-guarded). */
    resolve(v: PdfPrimitive | undefined): PdfPrimitive | undefined {
        let x = v, n = 0;
        while (x instanceof PdfRef) {
            if (++n > 32) throw new CSPdfError('CORRUPT_UNRECOVERABLE', 'A chain of references longer than 32.', { objectRef: x.key });
            x = this.fetch(x);
        }
        return x;
    }

    /** A dictionary entry with references followed. */
    get(d: PdfDict, key: string): PdfPrimitive | undefined { return this.resolve(d.get(key)); }

    /** A stream's decoded data (the filters applied, the budget counted). */
    decode(s: PdfStream, objectRef?: string): { data: Buffer; imageFilter?: string } {
        return decodeStream(s.raw, s.dict, { warnings: this.warnings, budget: this.budget, ...(objectRef ? { objectRef } : {}), resolve: (v) => this.resolve(v) });
    }
}
