/**
 * The page as it was when a step failed, read from the scenario's Playwright trace (no browser, no viewer): its
 * address, title, the messages it showed (alerts, errors, toasts) and its visible text, plus the browser that ran.
 *
 * The bug writer gives this to Copilot as evidence: a check that says "Admin is not in the menu" while the page's
 * text lists Admin, or a "Dashboard not visible" while the page says "Invalid credentials", is a test or data problem,
 * not a product defect, and the bug must say so.
 *
 * Trace format (Playwright, trace.trace is JSON lines): "context-options" names the browser; each "frame-snapshot"
 * holds a DOM as nested arrays [TAG, attrs, ...children] with strings for text, where a child [[n, i]] is the
 * i-th node (post-order) of the snapshot n places earlier for the same frame, the same scheme the trace viewer uses.
 * Form values are never read (they may hold secrets); known secret values are masked.
 */
import { readZipEntry } from '../core/zip';

export interface PageAtFailure {
    url?: string; title?: string;
    /** What the page showed as a message: alerts, errors, toasts, validation text. */
    messages: string[];
    /** The page's visible text, one line per block, trimmed to a few thousand characters. */
    text: string;
    browser?: string; viewport?: string;
}

type SnapNode = string | [[number, number]] | [string, Record<string, string>, ...SnapNode[]];
interface FrameSnapshot { frameId: string; frameUrl?: string; isMainFrame?: boolean; html: SnapNode; callId?: string; snapshotName?: string }

const TRACE_MAX = 64 * 1024 * 1024;
const TEXT_MAX = 3000;
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'SVG', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'IFRAME', 'CANVAS', 'META', 'LINK']);
const INLINE = new Set(['SPAN', 'A', 'B', 'I', 'EM', 'STRONG', 'SMALL', 'LABEL', 'CODE', 'SUP', 'SUB', 'ABBR', 'MARK', 'U', 'S', 'IMG', 'BUTTON']);
const MESSAGE_ROLE = /^(alert|alertdialog|status)$/i;
const MESSAGE_CLASS = /(^|[\s_-])(error|alert|toast|invalid|danger|warning|notification|snackbar|message|feedback)([\s_-]|$)/i;

const isRef = (n: SnapNode): n is [[number, number]] => Array.isArray(n) && Array.isArray(n[0]);
const isEl = (n: SnapNode): n is [string, Record<string, string>, ...SnapNode[]] => Array.isArray(n) && typeof n[0] === 'string';
const hidden = (a: Record<string, string>) => 'hidden' in a || a['aria-hidden'] === 'true' || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.style ?? '');

/** trace.trace's text from a trace zip, or null when there is none. */
export function traceTextOf(zip: Buffer): string | null {
    try { return readZipEntry(zip, 'trace.trace', TRACE_MAX)?.toString('utf8') ?? null; } catch { return null; }
}

export function pageAtFailure(traceText: string, secrets: string[] = []): PageAtFailure | null {
    const frames = new Map<string, FrameSnapshot[]>();
    let last: { snap: FrameSnapshot; index: number } | undefined;
    let browser: string | undefined, viewport: string | undefined;
    for (const line of traceText.split('\n')) {
        if (!line.trim()) continue;
        let e: { type?: string; snapshot?: FrameSnapshot; browserName?: string; playwrightVersion?: string; options?: { viewport?: { width: number; height: number } } };
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'context-options') {
            browser = e.browserName ? `${e.browserName}${e.playwrightVersion ? ` (Playwright ${e.playwrightVersion})` : ''}` : undefined;
            if (e.options?.viewport) viewport = `${e.options.viewport.width}x${e.options.viewport.height}`;
        } else if (e.type === 'frame-snapshot' && e.snapshot?.frameId && e.snapshot.html) {
            const list = frames.get(e.snapshot.frameId) ?? [];
            list.push(e.snapshot);
            frames.set(e.snapshot.frameId, list);
            if (e.snapshot.isMainFrame) last = { snap: e.snapshot, index: list.length - 1 };
        }
    }
    if (!last) return browser ? { messages: [], text: '', browser, ...(viewport ? { viewport } : {}) } : null;
    const list = frames.get(last.snap.frameId)!;
    const postOrder = new Map<number, SnapNode[]>();
    const nodesOf = (i: number): SnapNode[] => {
        let out = postOrder.get(i);
        if (out) return out;
        out = [];
        const acc = out;
        const walk = (n: SnapNode, depth: number) => {
            if (depth > 400) return;
            if (typeof n === 'string') acc.push(n);
            else if (isEl(n)) { for (const c of n.slice(2) as SnapNode[]) walk(c, depth + 1); acc.push(n); }
        };
        walk(list[i].html, 0);
        postOrder.set(i, out);
        return out;
    };
    const lines: string[] = [], messages: string[] = [];
    let title: string | undefined, cur = '', budget = 60_000;
    const flush = () => { const t = cur.replace(/\s+/g, ' ').trim(); if (t && lines.at(-1) !== t) lines.push(t); cur = ''; };
    const textOf = (n: SnapNode, i: number, depth: number): string => {
        if (--budget < 0 || depth > 400) return '';
        if (typeof n === 'string') return n;
        if (isRef(n)) { const j = i - n[0][0]; const t = j >= 0 && j <= i ? nodesOf(j)[n[0][1]] : undefined; return t === undefined ? '' : textOf(t, j, depth + 1); }
        if (!isEl(n) || SKIP.has(n[0].toUpperCase()) || hidden(n[1] ?? {})) return '';
        return ` ${(n.slice(2) as SnapNode[]).map((c) => textOf(c, i, depth + 1)).join('')} `;
    };
    const visit = (n: SnapNode, i: number, depth: number) => {
        if (--budget < 0 || depth > 400) return;
        if (typeof n === 'string') { cur += n; return; }
        if (isRef(n)) { const j = i - n[0][0]; const t = j >= 0 && j <= i ? nodesOf(j)[n[0][1]] : undefined; if (t !== undefined) visit(t, j, depth + 1); return; }
        if (!isEl(n)) return;
        const tag = n[0].toUpperCase(), attrs = n[1] ?? {};
        if (tag === 'HEAD') { const t = findTitle(n, i, depth); if (t) title = t; return; }
        if (SKIP.has(tag) || hidden(attrs)) return;
        if ((attrs.role && MESSAGE_ROLE.test(attrs.role)) || attrs['aria-live'] === 'assertive' || MESSAGE_CLASS.test(attrs.class ?? '')) {
            const m = textOf(n, i, depth).replace(/\s+/g, ' ').trim();
            // A message inside a message container: the inner one is the message (the container may hold other text).
            const outer = messages.findIndex((x) => x !== m && x.includes(m));
            if (m && m.length <= 300 && outer >= 0) messages[outer] = m;
            else if (m && m.length <= 300 && !messages.includes(m) && messages.length < 8) messages.push(m);
        }
        const block = !INLINE.has(tag);
        if (block) flush();
        for (const c of n.slice(2) as SnapNode[]) visit(c, i, depth + 1);
        // Element boundaries separate words (menus of spans read "Admin PIM", not "AdminPIM").
        if (block) flush(); else cur += ' ';
    };
    const findTitle = (n: SnapNode, i: number, depth: number): string | undefined => {
        if (depth > 50) return undefined;
        if (isRef(n)) { const j = i - n[0][0]; const t = j >= 0 && j <= i ? nodesOf(j)[n[0][1]] : undefined; return t === undefined ? undefined : findTitle(t, j, depth + 1); }
        if (!isEl(n)) return undefined;
        if (n[0].toUpperCase() === 'TITLE') return textOf(n, i, depth).replace(/\s+/g, ' ').trim() || undefined;
        for (const c of n.slice(2) as SnapNode[]) { const t = findTitle(c, i, depth + 1); if (t) return t; }
        return undefined;
    };
    visit(last.snap.html, last.index, 0);
    flush();
    const mask = (t: string) => secrets.filter((s) => s && s.length >= 4).reduce((acc, s) => acc.split(s).join('•••'), t);
    let text = '';
    for (const l of lines) { if (text.length + l.length + 1 > TEXT_MAX) { text += '\n…'; break; } text += (text ? '\n' : '') + l; }
    return {
        ...(last.snap.frameUrl ? { url: mask(last.snap.frameUrl) } : {}), ...(title ? { title: mask(title) } : {}),
        messages: messages.map(mask), text: mask(text),
        ...(browser ? { browser } : {}), ...(viewport ? { viewport } : {}),
    };
}
