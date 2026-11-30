/**
 * Where things point (§12.3): destinations, actions, the outline (bookmarks), page labels.
 *
 *  - Destinations: explicit arrays [page /XYZ left top zoom | /Fit | /FitH top | /FitV left | /FitR l b r t | /FitB …],
 *    named destinations (PDF 1.1 /Dests dictionary with name keys; /Names /Dests name tree with string keys), with
 *    a dictionary value's /D. The page is a page reference (local) or a page number (remote GoTo).
 *  - Actions: GoTo, GoToR, URI, Launch, Named, JavaScript (reported, never run), others by type.
 *  - Outline: /First … /Next with a visited set, /Count sign = open/closed, /C colour, /F style flags.
 *  - Page labels (§12.4.2): a number tree of ranges, styles D R r A a, prefix /P, start /St.
 */
import { CSPdfWarnings } from '../api/CSPdfErrors';
import { CSObjectStore } from '../store/CSObjectStore';
import { PdfDict, PdfName, PdfPrimitive, PdfRef, PdfString } from '../syntax/CSPdfObjects';
import { textOf } from './CSTextStrings';
import { nameTreeEntries, numberTreeEntries } from './CSTrees';

export interface Destination {
    /** 1-based page number in this document; null when it could not be resolved (or is in another file). */
    page: number | null;
    /** The fit type: XYZ, Fit, FitH, FitV, FitR, FitB, FitBH, FitBV. */
    fit: string | null;
    /** The fit parameters as given (null for "unchanged"). */
    params: Array<number | null>;
    /** The name, for a named destination. */
    name?: string;
}

export interface ActionInfo {
    type: string;
    url?: string;
    dest?: Destination | null;
    /** GoToR / Launch: the other file. */
    file?: string | null;
    /** Named action (NextPage, PrevPage, …). */
    named?: string;
    /** JavaScript: reported, never run. */
    javascript?: boolean;
}

export class CSNavigation {
    private named: Map<string, PdfPrimitive> | null = null;
    constructor(private readonly store: CSObjectStore, private readonly catalog: PdfDict, private readonly pageIndex: Map<string, number>, private readonly warnings: CSPdfWarnings) {}

    private namedDests(): Map<string, PdfPrimitive> {
        if (this.named) return this.named;
        const m = new Map<string, PdfPrimitive>();
        const old = this.store.get(this.catalog, 'Dests');
        if (old instanceof PdfDict) for (const k of old.keys()) m.set(k, old.get(k)!);
        const names = this.store.get(this.catalog, 'Names');
        if (names instanceof PdfDict) for (const [k, v] of nameTreeEntries(this.store, names.get('Dests'))) if (!m.has(k)) m.set(k, v);
        this.named = m;
        return m;
    }

    /** A destination: an array, a name, or a string (a named destination). */
    destination(v: PdfPrimitive | undefined, depth = 0): Destination | null {
        const d = this.store.resolve(v);
        if (d === undefined || d === null) return null;
        if (d instanceof PdfName || d instanceof PdfString) {
            const name = d instanceof PdfName ? d.name : d.latin1;
            const target = this.namedDests().get(name);
            if (target === undefined || depth > 4) { this.warnings.add('DEST_UNRESOLVED', `Named destination "${name}" not found`); return { page: null, fit: null, params: [], name }; }
            const t = this.store.resolve(target);
            const resolved = this.destination(t instanceof PdfDict ? t.get('D') : t, depth + 1);
            return resolved ? { ...resolved, name } : { page: null, fit: null, params: [], name };
        }
        if (d instanceof PdfDict) return this.destination(d.get('D'), depth + 1);
        if (!Array.isArray(d) || !d.length) return null;
        const p = d[0];
        let page: number | null = null;
        if (p instanceof PdfRef) {
            page = this.pageIndex.get(p.key) ?? null;
            if (page === null) this.warnings.add('DEST_UNRESOLVED', `A destination points to ${p.key}, which is not a page of this document`, { objectRef: p.key });
        } else if (typeof p === 'number' && Number.isInteger(p)) page = p + 1; // remote: 0-based page number
        const fit = d[1] instanceof PdfName ? d[1].name : null;
        const params = d.slice(2).map((x) => { const r = this.store.resolve(x); return typeof r === 'number' ? r : null; });
        return { page, fit, params };
    }

    action(v: PdfPrimitive | undefined): ActionInfo | null {
        const a = this.store.resolve(v);
        if (!(a instanceof PdfDict)) return null;
        const type = this.store.get(a, 'S');
        const t = type instanceof PdfName ? type.name : 'Unknown';
        switch (t) {
            case 'URI': return { type: t, url: textOf(this.store.get(a, 'URI')) ?? undefined };
            case 'GoTo': return { type: t, dest: this.destination(a.get('D')) };
            case 'GoToR': case 'GoToE': {
                const d = this.store.resolve(a.get('D'));
                const dest = Array.isArray(d) ? this.destination(d) : d instanceof PdfName || d instanceof PdfString ? { page: null, fit: null, params: [], name: d instanceof PdfName ? d.name : d.latin1 } : null;
                return { type: t, dest, file: this.fileName(a.get('F')) };
            }
            case 'Launch': return { type: t, file: this.fileName(a.get('F')) };
            case 'Named': { const n = this.store.get(a, 'N'); return { type: t, named: n instanceof PdfName ? n.name : undefined }; }
            case 'JavaScript': return { type: t, javascript: true };
            default: return { type: t };
        }
    }

    /** A file specification: a string, or a dictionary's /UF or /F. */
    fileName(v: PdfPrimitive | undefined): string | null {
        const f = this.store.resolve(v);
        if (f instanceof PdfDict) return textOf(this.store.get(f, 'UF')) ?? textOf(this.store.get(f, 'F'));
        return textOf(f);
    }

    outline(): OutlineItem[] {
        const root = this.store.get(this.catalog, 'Outlines');
        if (!(root instanceof PdfDict)) return [];
        const seen = new Set<string>();
        let total = 0;
        const level = (first: PdfPrimitive | undefined, depth: number): OutlineItem[] => {
            const items: OutlineItem[] = [];
            let cur = first;
            while (cur !== undefined && cur !== null) {
                if (cur instanceof PdfRef) {
                    if (seen.has(cur.key)) { this.warnings.add('OUTLINE_LOOP', `The outline visits ${cur.key} twice; stopped there`, { objectRef: cur.key }); break; }
                    seen.add(cur.key);
                }
                const d = this.store.resolve(cur);
                if (!(d instanceof PdfDict) || ++total > 100_000 || depth > 64) break;
                const action = d.has('A') ? this.action(d.get('A')) : null;
                const dest = d.has('Dest') ? this.destination(d.get('Dest')) : action?.dest ?? null;
                const count = this.store.get(d, 'Count');
                const color = this.store.get(d, 'C');
                const flags = this.store.get(d, 'F');
                items.push({
                    title: textOf(this.store.get(d, 'Title')) ?? '',
                    page: dest?.page ?? null,
                    url: action?.type === 'URI' ? action.url ?? null : null,
                    dest,
                    ...(action && action.type !== 'GoTo' && action.type !== 'URI' ? { action } : {}),
                    open: typeof count === 'number' ? count > 0 : false,
                    ...(Array.isArray(color) && color.length === 3 && color.every((c) => typeof c === 'number') && (color as number[]).some((c) => c !== 0) ? { color: hex(color as number[]) } : {}),
                    ...(typeof flags === 'number' && flags & 1 ? { italic: true } : {}),
                    ...(typeof flags === 'number' && flags & 2 ? { bold: true } : {}),
                    children: d.has('First') ? level(d.get('First'), depth + 1) : [],
                });
                cur = d.get('Next');
            }
            return items;
        };
        return level(root.get('First'), 0);
    }

    /** One label per page (null for all when the document defines none). */
    pageLabels(pageCount: number): string[] | null {
        const tree = this.store.get(this.catalog, 'PageLabels');
        if (!(tree instanceof PdfDict)) return null;
        const ranges = numberTreeEntries(this.store, tree).filter(([k]) => Number.isInteger(k) && k >= 0).sort((a, b) => a[0] - b[0]);
        if (!ranges.length) return null;
        const labels: string[] = [];
        for (let i = 0; i < pageCount; i++) {
            let r: [number, PdfPrimitive] | undefined;
            for (const x of ranges) if (x[0] <= i) r = x; else break;
            if (!r) { labels.push(String(i + 1)); continue; }
            const d = this.store.resolve(r[1]);
            const dict = d instanceof PdfDict ? d : new PdfDict();
            const style = dict.name('S');
            const prefix = textOf(this.store.get(dict, 'P')) ?? '';
            const st = this.store.get(dict, 'St');
            const n = (typeof st === 'number' && st >= 1 ? Math.floor(st) : 1) + (i - r[0]);
            labels.push(prefix + formatLabel(n, style));
        }
        return labels;
    }
}

export interface OutlineItem {
    title: string; page: number | null; url: string | null; dest: Destination | null; action?: ActionInfo;
    open: boolean; color?: string; italic?: boolean; bold?: boolean; children: OutlineItem[];
}

const hex = (rgb: number[]) => `#${rgb.map((c) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0')).join('')}`;

export function formatLabel(n: number, style: string | undefined): string {
    switch (style) {
        case 'D': return String(n);
        case 'R': return roman(n);
        case 'r': return roman(n).toLowerCase();
        case 'A': return letters(n);
        case 'a': return letters(n).toLowerCase();
        default: return ''; // no style: the prefix only
    }
}

function roman(n: number): string {
    if (n <= 0 || n >= 4000) return String(n);
    const t: Array<[number, string]> = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    let s = '';
    for (const [v, r] of t) while (n >= v) { s += r; n -= v; }
    return s;
}

/** A–Z, then AA–ZZ, AAA… (§12.4.2: the letter repeated). */
function letters(n: number): string {
    if (n <= 0) return String(n);
    const letter = String.fromCharCode(65 + ((n - 1) % 26));
    return letter.repeat(Math.floor((n - 1) / 26) + 1);
}
