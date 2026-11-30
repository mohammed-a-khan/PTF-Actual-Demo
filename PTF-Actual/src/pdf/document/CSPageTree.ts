/**
 * The page tree (§7.7.3): walked depth-first with a visited set; /Resources, /MediaBox, /CropBox and /Rotate are
 * inherited; /Rotate is normalised to 0/90/180/270; the visible box is CropBox ∩ MediaBox; /UserUnit (PDF 1.6) is
 * kept. A missing /Count, a /Type missing on a node, kids that are not dictionaries: tolerated and recorded.
 *
 * Geometry exposed per page:
 *  - mediaBox, cropBox: normalised [x0 y0 x1 y1] in user space (points × userUnit is the physical size)
 *  - width, height: the visible box as displayed (rotation applied), in points
 *  - viewTransform: [a b c d e f] mapping user space to a top-left, y-down view of the displayed page
 */
import { CSPdfWarnings } from '../api/CSPdfErrors';
import { CSObjectStore } from '../store/CSObjectStore';
import { PdfDict, PdfRef } from '../syntax/CSPdfObjects';

export type Box = [number, number, number, number];
export interface PageNode {
    /** 1-based. */
    number: number;
    dict: PdfDict;
    ref: PdfRef | null;
    resources: PdfDict | null;
    mediaBox: Box;
    cropBox: Box;
    rotation: 0 | 90 | 180 | 270;
    userUnit: number;
    width: number;
    height: number;
    viewTransform: [number, number, number, number, number, number];
}

const LETTER: Box = [0, 0, 612, 792];

export function boxOf(v: unknown): Box | null {
    if (!Array.isArray(v) || v.length < 4) return null;
    const n = v.slice(0, 4);
    if (!n.every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
    const [a, b, c, d] = n as number[];
    return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
}

function intersect(a: Box, b: Box): Box | null {
    const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]), x1 = Math.min(a[2], b[2]), y1 = Math.min(a[3], b[3]);
    return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
}

export function viewTransformOf(box: Box, rotation: 0 | 90 | 180 | 270): [number, number, number, number, number, number] {
    const [x0, y0, x1, y1] = box;
    // x' = a·x + c·y + e, y' = b·x + d·y + f (§8.3.3); the displayed page's top-left corner is (0, 0), y grows down.
    switch (rotation) {
        case 90: return [0, 1, 1, 0, -y0, -x0];
        case 180: return [-1, 0, 0, 1, x1, -y0];
        case 270: return [0, -1, -1, 0, y1, x1];
        default: return [1, 0, 0, -1, -x0, y1];
    }
}

export function normalizeRotation(v: unknown): 0 | 90 | 180 | 270 {
    if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
    const r = ((Math.round(v / 90) * 90) % 360 + 360) % 360;
    return r as 0 | 90 | 180 | 270;
}

export function readPageTree(store: CSObjectStore, pagesRoot: unknown, warnings: CSPdfWarnings): PageNode[] {
    const pages: PageNode[] = [];
    const seen = new Set<string>();
    interface Inherited { resources: PdfDict | null; media: Box | null; crop: Box | null; rotate: unknown; userUnit: unknown }
    const visit = (nodeRef: unknown, inh: Inherited, depth: number) => {
        if (depth > 128) { warnings.add('PAGE_TREE_TOO_DEEP', 'The page tree is nested deeper than 128 levels; the rest was skipped'); return; }
        const ref = nodeRef instanceof PdfRef ? nodeRef : null;
        if (ref) {
            if (seen.has(ref.key)) { warnings.add('PAGE_TREE_LOOP', `The page tree visits ${ref.key} twice; skipped`, { objectRef: ref.key }); return; }
            seen.add(ref.key);
        }
        const d = store.resolve(nodeRef as never);
        if (!(d instanceof PdfDict)) { if (nodeRef !== undefined) warnings.add('PAGE_TREE_NODE_INVALID', `A page tree node${ref ? ` (${ref.key})` : ''} is not a dictionary; skipped`, ref ? { objectRef: ref.key } : {}); return; }
        store.budget.checkTime();
        const res = store.get(d, 'Resources');
        const here: Inherited = {
            resources: res instanceof PdfDict ? res : inh.resources,
            media: boxOf(store.get(d, 'MediaBox')) ?? inh.media,
            crop: boxOf(store.get(d, 'CropBox')) ?? inh.crop,
            rotate: d.has('Rotate') ? store.get(d, 'Rotate') : inh.rotate,
            userUnit: d.has('UserUnit') ? store.get(d, 'UserUnit') : inh.userUnit,
        };
        const kids = store.get(d, 'Kids');
        const type = d.name('Type');
        // A node with /Kids is an intermediate node, whatever its /Type says; a leaf is a page.
        if (Array.isArray(kids) && type !== 'Page') {
            if (type !== 'Pages') warnings.add('PAGE_TYPE_MISSING', `A page tree node without /Type /Pages${ref ? ` (${ref.key})` : ''}`, ref ? { objectRef: ref.key } : {});
            for (const k of kids) visit(k, here, depth + 1);
            return;
        }
        if (type !== 'Page') warnings.add('PAGE_TYPE_MISSING', `A page without /Type /Page${ref ? ` (${ref.key})` : ''}`, ref ? { objectRef: ref.key } : {});
        let media = here.media;
        if (!media) { media = LETTER; warnings.add('PAGE_MISSING_MEDIABOX', `Page ${pages.length + 1} has no /MediaBox: US Letter assumed`, { page: pages.length + 1 }); }
        const crop = (here.crop && intersect(here.crop, media)) ?? media;
        const rotation = normalizeRotation(here.rotate);
        const uu = typeof here.userUnit === 'number' && here.userUnit > 0 ? here.userUnit : 1;
        const w = crop[2] - crop[0], h = crop[3] - crop[1];
        pages.push({
            number: pages.length + 1, dict: d, ref, resources: here.resources, mediaBox: media, cropBox: crop, rotation, userUnit: uu,
            width: rotation % 180 === 0 ? w : h, height: rotation % 180 === 0 ? h : w, viewTransform: viewTransformOf(crop, rotation),
        });
    };
    visit(pagesRoot, { resources: null, media: null, crop: null, rotate: 0, userUnit: 1 }, 0);
    // /Count is informational: the walk is the truth (a missing or wrong /Count is common).
    const root = store.resolve(pagesRoot as never);
    const count = root instanceof PdfDict ? root.number('Count') : undefined;
    if (count !== undefined && count !== pages.length) warnings.add('PAGE_COUNT_MISMATCH', `The page tree's /Count is ${count} but it holds ${pages.length} pages`);
    return pages;
}
