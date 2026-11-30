/**
 * The PDF object model (ISO 32000-1 §7.3): booleans, numbers, strings, names, arrays, dictionaries, streams, null and
 * indirect references. Numbers, booleans and null are plain JS values; the rest are small classes so they can be
 * told apart (a name is not a string).
 */

export class PdfName {
    private static readonly pool = new Map<string, PdfName>();
    private constructor(readonly name: string) {}
    /** Names are interned: compare with ===. */
    static of(name: string): PdfName {
        let n = PdfName.pool.get(name);
        if (!n) { n = new PdfName(name); if (PdfName.pool.size < 100_000) PdfName.pool.set(name, n); }
        return n;
    }
    toString(): string { return `/${this.name}`; }
}

export class PdfString {
    /** The raw bytes (after escapes / hex decoding; before any text decoding or decryption). */
    constructor(public bytes: Buffer, readonly hex = false) {}
    /** The bytes as Latin-1 (for keys, dates and other ASCII content). */
    get latin1(): string { return this.bytes.toString('latin1'); }
}

export class PdfRef {
    constructor(readonly num: number, readonly gen: number) {}
    get key(): string { return `${this.num} ${this.gen}`; }
    toString(): string { return `${this.num} ${this.gen} R`; }
}

/** The keyword-like tokens that are not objects (an operator in a content stream, a stray keyword). */
export class PdfKeyword {
    constructor(readonly word: string) {}
}

export type PdfPrimitive = null | boolean | number | PdfName | PdfString | PdfRef | PdfArray | PdfDict | PdfStream;
export type PdfArray = PdfPrimitive[];

export class PdfDict {
    readonly map = new Map<string, PdfPrimitive>();
    get(key: string): PdfPrimitive | undefined { return this.map.get(key); }
    set(key: string, v: PdfPrimitive): void { this.map.set(key, v); }
    has(key: string): boolean { return this.map.has(key); }
    keys(): string[] { return [...this.map.keys()]; }
    get size(): number { return this.map.size; }
    /** The value as a name string, or undefined. */
    name(key: string): string | undefined { const v = this.map.get(key); return v instanceof PdfName ? v.name : undefined; }
    number(key: string): number | undefined { const v = this.map.get(key); return typeof v === 'number' ? v : undefined; }
}

export class PdfStream {
    /** The stream's raw (still encoded) bytes. */
    constructor(readonly dict: PdfDict, public raw: Buffer, readonly offset: number) {}
}

export const isName = (v: unknown, name?: string): v is PdfName => v instanceof PdfName && (name === undefined || v.name === name);
export const isDict = (v: unknown): v is PdfDict => v instanceof PdfDict;
export const isRef = (v: unknown): v is PdfRef => v instanceof PdfRef;
export const isStream = (v: unknown): v is PdfStream => v instanceof PdfStream;
export const isArray = (v: unknown): v is PdfArray => Array.isArray(v);
export const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
