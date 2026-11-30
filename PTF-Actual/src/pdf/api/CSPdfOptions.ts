/**
 * Options of the PDF engine, their defaults, and the limits that keep untrusted input safe.
 */
import { CSPdfLimitError } from './CSPdfErrors';

export interface CSPdfLimits {
    /** Largest decoded stream, in bytes. */
    maxStreamBytes: number;
    /** Total decoded bytes across the document. */
    maxTotalBytes: number;
    /** Most indirect objects the document may define. */
    maxObjects: number;
    /** Deepest nesting of arrays and dictionaries. */
    maxDepth: number;
    /** Wall-clock budget for one parse, in milliseconds. */
    timeBudgetMs: number;
}

export interface CSPdfLayoutOptions { spanGap: number; wordGap: number; cellGap: number; lineTolerance: number }

export interface CSPdfInclude {
    glyphs: boolean; spans: boolean; words: boolean; lines: boolean;
    rulings: boolean; annotations: boolean; outline: boolean; xmp: boolean;
}

export interface CSPdfOptions {
    /** Tried after the empty password. */
    password?: string;
    pages: 'all' | number[] | { from: number; to: number };
    include: CSPdfInclude;
    layout: CSPdfLayoutOptions;
    limits: CSPdfLimits;
    /** true: raise every recovery as an error instead of recovering. */
    strict: boolean;
    /** 'bottom-left' (PDF user space, the default) or 'top-left' (rotation applied, y down). */
    coordinates: 'bottom-left' | 'top-left';
}

export const DEFAULT_LIMITS: CSPdfLimits = {
    maxStreamBytes: 256 * 2 ** 20,
    maxTotalBytes: 2 * 2 ** 30,
    maxObjects: 2_000_000,
    maxDepth: 256,
    timeBudgetMs: 60_000,
};

export const DEFAULT_OPTIONS: CSPdfOptions = {
    pages: 'all',
    include: { glyphs: false, spans: true, words: false, lines: true, rulings: true, annotations: true, outline: true, xmp: true },
    layout: { spanGap: 0.25, wordGap: 0.15, cellGap: 0.6, lineTolerance: 0.25 },
    limits: DEFAULT_LIMITS,
    strict: false,
    coordinates: 'bottom-left',
};

export type CSPdfOptionsInput = Partial<Omit<CSPdfOptions, 'include' | 'layout' | 'limits'>> & {
    include?: Partial<CSPdfInclude>; layout?: Partial<CSPdfLayoutOptions>; limits?: Partial<CSPdfLimits>;
};

/** The options with every default filled in; invalid values rejected. */
export function resolveOptions(o: CSPdfOptionsInput = {}): CSPdfOptions {
    const limits = { ...DEFAULT_LIMITS, ...(o.limits ?? {}) };
    for (const [k, v] of Object.entries(limits)) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new TypeError(`limits.${k} must be a positive number.`);
    }
    const layout = { ...DEFAULT_OPTIONS.layout, ...(o.layout ?? {}) };
    for (const [k, v] of Object.entries(layout)) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new TypeError(`layout.${k} must be a number ≥ 0.`);
    }
    const pages = o.pages ?? 'all';
    if (Array.isArray(pages) ? pages.some((p) => !Number.isInteger(p) || p < 1)
        : typeof pages === 'object' ? !(Number.isInteger(pages.from) && Number.isInteger(pages.to) && pages.from >= 1 && pages.to >= pages.from)
            : pages !== 'all') throw new TypeError('pages is "all", a list of page numbers (from 1), or { from, to }.');
    const coordinates = o.coordinates ?? 'bottom-left';
    if (coordinates !== 'bottom-left' && coordinates !== 'top-left') throw new TypeError('coordinates is "bottom-left" or "top-left".');
    return {
        ...(o.password !== undefined ? { password: o.password } : {}),
        pages, coordinates, strict: o.strict ?? false,
        include: { ...DEFAULT_OPTIONS.include, ...(o.include ?? {}) },
        layout, limits,
    };
}

/** Counts what the document uses against its limits; one per open document. */
export class CSPdfBudget {
    private readonly started: number;
    private totalBytes = 0;
    constructor(readonly limits: CSPdfLimits, private readonly now: () => number = Date.now) { this.started = now(); }

    /** Called as streams are decoded. */
    addDecoded(bytes: number): void {
        if (bytes > this.limits.maxStreamBytes) throw new CSPdfLimitError('maxStreamBytes', `A stream decodes to more than ${this.limits.maxStreamBytes} bytes.`);
        this.totalBytes += bytes;
        if (this.totalBytes > this.limits.maxTotalBytes) throw new CSPdfLimitError('maxTotalBytes', `The document decodes to more than ${this.limits.maxTotalBytes} bytes in total.`);
    }

    checkObjects(count: number): void {
        if (count > this.limits.maxObjects) throw new CSPdfLimitError('maxObjects', `The document has more than ${this.limits.maxObjects} objects.`);
    }

    /** Called in loops that could run long (recovery scan, content interpretation). */
    checkTime(): void {
        if (this.now() - this.started > this.limits.timeBudgetMs) throw new CSPdfLimitError('timeBudgetMs', `Parsing took longer than ${this.limits.timeBudgetMs} ms.`);
    }

    get decodedBytes(): number { return this.totalBytes; }
}
