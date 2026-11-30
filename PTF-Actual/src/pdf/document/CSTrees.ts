/**
 * Name trees (§7.9.6: string keys, /Names [k v …]) and number trees (§7.9.7: integer keys, /Nums), walked through
 * /Kids with a visited set and a depth limit. Entries come back in tree order.
 */
import { CSObjectStore } from '../store/CSObjectStore';
import { PdfDict, PdfPrimitive, PdfRef, PdfString } from '../syntax/CSPdfObjects';

export function nameTreeEntries(store: CSObjectStore, root: PdfPrimitive | undefined, max = 100_000): Array<[string, PdfPrimitive]> {
    const out: Array<[string, PdfPrimitive]> = [];
    walk(store, root, 'Names', (k, v) => { if (k instanceof PdfString) out.push([k.latin1, v]); }, max);
    return out;
}

export function numberTreeEntries(store: CSObjectStore, root: PdfPrimitive | undefined, max = 100_000): Array<[number, PdfPrimitive]> {
    const out: Array<[number, PdfPrimitive]> = [];
    walk(store, root, 'Nums', (k, v) => { if (typeof k === 'number') out.push([k, v]); }, max);
    return out;
}

function walk(store: CSObjectStore, root: PdfPrimitive | undefined, leafKey: 'Names' | 'Nums', each: (k: PdfPrimitive, v: PdfPrimitive) => void, max: number): void {
    const seen = new Set<string>();
    let count = 0;
    const visit = (node: PdfPrimitive | undefined, depth: number) => {
        if (depth > 64 || count > max) return;
        if (node instanceof PdfRef) { if (seen.has(node.key)) return; seen.add(node.key); }
        const d = store.resolve(node);
        if (!(d instanceof PdfDict)) return;
        const leaf = store.get(d, leafKey);
        if (Array.isArray(leaf)) for (let i = 0; i + 1 < leaf.length; i += 2) { each(store.resolve(leaf[i]) ?? null, leaf[i + 1]); count++; }
        const kids = store.get(d, 'Kids');
        if (Array.isArray(kids)) for (const k of kids) visit(k, depth + 1);
    };
    visit(root, 0);
}
