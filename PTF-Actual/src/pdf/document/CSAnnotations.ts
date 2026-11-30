/**
 * Annotations of a page (§12.5): subtype, rectangle, contents, flags; links with their URL or destination; form
 * fields (§12.7) with their fully qualified name, type and value (inherited through /Parent); the author and
 * subject of markup annotations; the file of a file attachment. Text drawn by appearance streams comes later (it
 * needs the content interpreter), behind includeAnnotationText.
 */
import { CSObjectStore } from '../store/CSObjectStore';
import { PdfDict, PdfName, PdfRef, PdfString } from '../syntax/CSPdfObjects';
import { ActionInfo, CSNavigation, Destination } from './CSNavigation';
import { boxOf } from './CSPageTree';
import { parsePdfDate, textOf } from './CSTextStrings';

export interface FormFieldInfo {
    /** Fully qualified: the /T of each ancestor joined with ".". */
    name: string;
    type: 'text' | 'checkbox' | 'radio' | 'button' | 'choice' | 'signature' | 'unknown';
    value: string | string[] | null;
    readOnly: boolean;
    required: boolean;
    /** /TU: the label a viewer shows for the field, when the form defines one. */
    label?: string | null;
}

export interface AnnotationInfo {
    subtype: string;
    rect: [number, number, number, number] | null;
    contents: string | null;
    /** /NM, the annotation's name. */
    id: string | null;
    modified: string | null;
    hidden: boolean;
    printable: boolean;
    url: string | null;
    dest: Destination | null;
    action?: ActionInfo;
    field?: FormFieldInfo;
    author?: string | null;
    subject?: string | null;
    file?: string | null;
}

export function readAnnotations(store: CSObjectStore, page: PdfDict, nav: CSNavigation): AnnotationInfo[] {
    const list = store.get(page, 'Annots');
    if (!Array.isArray(list)) return [];
    const out: AnnotationInfo[] = [];
    for (const item of list.slice(0, 10_000)) {
        const a = store.resolve(item);
        if (!(a instanceof PdfDict)) continue;
        const subtype = a.name('Subtype') ?? 'Unknown';
        const flags = numberOf(store.get(a, 'F')) ?? 0;
        const action = a.has('A') ? nav.action(a.get('A')) : null;
        const dest = a.has('Dest') ? nav.destination(a.get('Dest')) : action?.dest ?? null;
        const info: AnnotationInfo = {
            subtype,
            rect: boxOf(store.get(a, 'Rect')),
            contents: textOf(store.get(a, 'Contents')),
            id: textOf(store.get(a, 'NM')),
            modified: parsePdfDate(textOf(store.get(a, 'M')))?.iso ?? null,
            hidden: (flags & 2) !== 0 || (flags & 32) !== 0,   // Hidden, NoView
            printable: (flags & 4) !== 0,
            url: action?.type === 'URI' ? action.url ?? null : null,
            dest,
            ...(action && action.type !== 'URI' && action.type !== 'GoTo' ? { action } : {}),
        };
        if (subtype === 'Widget' || a.has('FT')) info.field = field(store, a);
        if (a.has('T') && subtype !== 'Widget') info.author = textOf(store.get(a, 'T'));
        if (a.has('Subj')) info.subject = textOf(store.get(a, 'Subj'));
        if (subtype === 'FileAttachment') info.file = nav.fileName(a.get('FS'));
        out.push(info);
    }
    return out;
}

const numberOf = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** A value inherited through /Parent (§12.7.3.1). */
function inherited(store: CSObjectStore, d: PdfDict, key: string) {
    let cur: PdfDict | undefined = d;
    const seen = new Set<PdfDict>();
    while (cur && !seen.has(cur) && seen.size < 64) {
        seen.add(cur);
        if (cur.has(key)) return store.get(cur, key);
        const p = store.get(cur, 'Parent');
        cur = p instanceof PdfDict ? p : undefined;
    }
    return undefined;
}

function field(store: CSObjectStore, w: PdfDict): FormFieldInfo {
    const names: string[] = [];
    let cur: PdfDict | undefined = w;
    const seen = new Set<PdfDict>();
    while (cur && !seen.has(cur) && seen.size < 64) {
        seen.add(cur);
        const t = textOf(store.get(cur, 'T'));
        if (t !== null) names.unshift(t);
        const p = store.get(cur, 'Parent');
        cur = p instanceof PdfDict ? p : undefined;
    }
    const ft = inherited(store, w, 'FT');
    const ff = numberOf(inherited(store, w, 'Ff')) ?? 0;
    const ftName = ft instanceof PdfName ? ft.name : '';
    const type: FormFieldInfo['type'] = ftName === 'Tx' ? 'text' : ftName === 'Ch' ? 'choice' : ftName === 'Sig' ? 'signature'
        : ftName === 'Btn' ? (ff & (1 << 16) ? 'button' : ff & (1 << 15) ? 'radio' : 'checkbox') : 'unknown';
    const v = inherited(store, w, 'V');
    let value: string | string[] | null = null;
    if (v instanceof PdfString) value = textOf(v);
    else if (v instanceof PdfName) value = v.name;                   // a check box / radio state ("Off" when unset)
    else if (Array.isArray(v)) value = v.map((x) => textOf(store.resolve(x)) ?? '').filter((x) => x !== '');
    else if (v instanceof PdfRef || v instanceof PdfDict) value = null; // a signature dictionary
    const tu = inherited(store, w, 'TU');
    return { name: names.join('.'), type, value, readOnly: (ff & 1) !== 0, required: (ff & 2) !== 0, label: tu instanceof PdfString ? textOf(tu) : null };
}
