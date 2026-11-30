/**
 * XMP metadata (§14.3.2): the raw XML, plus a few well-known fields read with a small XML reader of our own.
 *
 * Fields are matched by namespace URI (prefixes are whatever the producer chose), in both RDF forms: elements
 * (<dc:title><rdf:Alt><rdf:li xml:lang="x-default">…) and attributes on rdf:Description (pdf:Producer="…").
 */

const NS = {
    dc: 'http://purl.org/dc/elements/1.1/',
    xmp: 'http://ns.adobe.com/xap/1.0/',
    pdf: 'http://ns.adobe.com/pdf/1.3/',
    rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
    xml: 'http://www.w3.org/XML/1998/namespace',
};

export interface XmlElement { ns: string; local: string; attrs: Array<{ ns: string; local: string; value: string }>; children: XmlNode[] }
export type XmlNode = XmlElement | string;

export interface XmpInfo {
    raw: string;
    title: string | null;
    creator: string | null;
    description: string | null;
    createDate: string | null;
    modifyDate: string | null;
    creatorTool: string | null;
    producer: string | null;
    keywords: string | null;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') { const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : m; }
    return ENTITIES[e] ?? m;
});

/** A tolerant XML reader: elements, attributes, text, CDATA; comments, PIs and DOCTYPE skipped. Returns the roots. */
export function parseXml(text: string, maxNodes = 200_000): XmlNode[] {
    const roots: XmlNode[] = [];
    type Open = { el: XmlElement; prefixes: Map<string, string>; qname: string; rawAttrs: Array<[string, string]> };
    const stack: Open[] = [];
    let i = 0, nodes = 0;
    const scope = () => (stack.length ? stack[stack.length - 1].prefixes : new Map([['xml', NS.xml]]));
    const add = (n: XmlNode) => { if (++nodes > maxNodes) throw new Error('XML too large'); (stack.length ? stack[stack.length - 1].el.children : roots).push(n); };
    while (i < text.length) {
        const lt = text.indexOf('<', i);
        const chunk = text.slice(i, lt < 0 ? text.length : lt);
        if (chunk.trim()) add(unescape(chunk));
        if (lt < 0) break;
        if (text.startsWith('<!--', lt)) { const e = text.indexOf('-->', lt + 4); i = e < 0 ? text.length : e + 3; continue; }
        if (text.startsWith('<![CDATA[', lt)) { const e = text.indexOf(']]>', lt + 9); add(text.slice(lt + 9, e < 0 ? text.length : e)); i = e < 0 ? text.length : e + 3; continue; }
        if (text.startsWith('<?', lt)) { const e = text.indexOf('?>', lt + 2); i = e < 0 ? text.length : e + 2; continue; }
        if (text.startsWith('<!', lt)) { const e = text.indexOf('>', lt + 2); i = e < 0 ? text.length : e + 1; continue; }
        if (text[lt + 1] === '/') {
            const e = text.indexOf('>', lt);
            const name = text.slice(lt + 2, e < 0 ? text.length : e).trim();
            // Close up to the matching element (tolerating unclosed children).
            const k = stack.map((s) => s.qname).lastIndexOf(name);
            if (k >= 0) stack.length = k;
            i = e < 0 ? text.length : e + 1;
            continue;
        }
        // A start tag: name, attributes (quoted with ' or "), optional "/".
        let j = lt + 1;
        const nameEnd = (() => { let k = j; while (k < text.length && !/[\s/>]/.test(text[k])) k++; return k; })();
        const qname = text.slice(j, nameEnd);
        j = nameEnd;
        const rawAttrs: Array<[string, string]> = [];
        let selfClose = false;
        while (j < text.length) {
            while (j < text.length && /\s/.test(text[j])) j++;
            if (text[j] === '>') { j++; break; }
            if (text[j] === '/' && text[j + 1] === '>') { selfClose = true; j += 2; break; }
            const eq = text.indexOf('=', j);
            if (eq < 0) { j = text.length; break; }
            const an = text.slice(j, eq).trim();
            let v = eq + 1;
            while (/\s/.test(text[v] ?? '')) v++;
            const q = text[v];
            if (q !== '"' && q !== "'") { const e = text.slice(v).search(/[\s>]/); rawAttrs.push([an, unescape(text.slice(v, e < 0 ? text.length : v + e))]); j = e < 0 ? text.length : v + e; continue; }
            const close = text.indexOf(q, v + 1);
            rawAttrs.push([an, unescape(text.slice(v + 1, close < 0 ? text.length : close))]);
            j = close < 0 ? text.length : close + 1;
        }
        const prefixes = new Map(scope());
        for (const [an, av] of rawAttrs) { if (an === 'xmlns') prefixes.set('', av); else if (an.startsWith('xmlns:')) prefixes.set(an.slice(6), av); }
        const split = (q: string, isAttr: boolean) => { const c = q.indexOf(':'); const p = c < 0 ? '' : q.slice(0, c); return { ns: c < 0 && isAttr ? '' : prefixes.get(p) ?? '', local: c < 0 ? q : q.slice(c + 1) }; };
        const el: XmlElement = { ...split(qname, false), attrs: rawAttrs.filter(([an]) => an !== 'xmlns' && !an.startsWith('xmlns:')).map(([an, av]) => ({ ...split(an, true), value: av })), children: [] };
        add(el);
        if (!selfClose) stack.push({ el, prefixes, qname, rawAttrs });
        i = j;
    }
    return roots;
}

export const textContent = (n: XmlNode): string => (typeof n === 'string' ? n : n.children.map(textContent).join(''));

function* elements(nodes: XmlNode[]): Generator<XmlElement> {
    for (const n of nodes) if (typeof n !== 'string') { yield n; yield* elements(n.children); }
}

/** A property's value: an rdf:Alt (x-default first), rdf:Seq / rdf:Bag (joined with "; "), or plain text. */
function propertyValue(el: XmlElement): string {
    const container = el.children.find((c): c is XmlElement => typeof c !== 'string' && c.ns === NS.rdf && ['Alt', 'Seq', 'Bag'].includes(c.local));
    if (container) {
        const items = container.children.filter((c): c is XmlElement => typeof c !== 'string' && c.ns === NS.rdf && c.local === 'li');
        if (container.local === 'Alt') {
            const def = items.find((li) => li.attrs.some((a) => a.ns === NS.xml && a.local === 'lang' && a.value.toLowerCase() === 'x-default'));
            return textContent(def ?? items[0] ?? container).trim();
        }
        return items.map((li) => textContent(li).trim()).filter(Boolean).join('; ');
    }
    const resource = el.attrs.find((a) => a.ns === NS.rdf && a.local === 'resource');
    return resource ? resource.value : textContent(el).trim();
}

export function readXmp(raw: string): XmpInfo {
    const info: XmpInfo = { raw, title: null, creator: null, description: null, createDate: null, modifyDate: null, creatorTool: null, producer: null, keywords: null };
    const want: Array<[keyof XmpInfo, string, string]> = [
        ['title', NS.dc, 'title'], ['creator', NS.dc, 'creator'], ['description', NS.dc, 'description'],
        ['createDate', NS.xmp, 'CreateDate'], ['modifyDate', NS.xmp, 'ModifyDate'], ['creatorTool', NS.xmp, 'CreatorTool'],
        ['producer', NS.pdf, 'Producer'], ['keywords', NS.pdf, 'Keywords'],
    ];
    const roots = parseXml(raw);
    for (const el of elements(roots)) {
        for (const [key, ns, local] of want) {
            if (info[key] !== null) continue;
            if (el.ns === ns && el.local === local) { const v = propertyValue(el); if (v) info[key] = v; }
            if (el.ns === NS.rdf && el.local === 'Description') {
                const a = el.attrs.find((x) => x.ns === ns && x.local === local);
                if (a && a.value) info[key] = a.value;
            }
        }
    }
    return info;
}

/** The XML text of a metadata stream: UTF-8 (BOM optional) or UTF-16 by its BOM. */
export function xmpText(data: Buffer): string {
    if (data[0] === 0xfe && data[1] === 0xff) return Buffer.from(data.subarray(2, data.length - ((data.length - 2) % 2))).swap16().toString('utf16le');
    if (data[0] === 0xff && data[1] === 0xfe) return data.subarray(2).toString('utf16le');
    return data.toString('utf8').replace(/^﻿/, '');
}
