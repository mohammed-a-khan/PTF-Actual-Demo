/**
 * Layout (L5): our own, documented, configurable algorithms over the interpreter's glyphs (DESIGN.md §4 L5). All
 * thresholds are relative to the effective font size fs, so they behave the same at any zoom; positions are measured
 * along the glyphs' own baseline direction, so rotated text groups the same way as upright text.
 *
 *  1. Spans: consecutive glyphs (content order) with the same font, size, colour, render mode and rotation, baselines
 *     within 0.1·fs, the gap from one glyph's end to the next one's start within [−0.25·fs, spanGap·fs].
 *  2. Spaces: a real space glyph stays in the span (and splits words); a gap ≥ wordGap·fs without one adds a space
 *     flagged synthetic.
 *  3. Columns: a gap ≥ cellGap·fs always ends the span (table cells).
 *  4. Lines: spans with the same rotation whose baselines are within lineTolerance·fs, ordered along the baseline.
 *  5. Rulings: collinear stroked segments merged (0.5 pt), rectangles thinner than 1.5 pt become lines; filled cells kept.
 *  6. Normalisation: ligatures U+FB00–FB06 expanded, space variants → U+0020; the raw text is kept when it differs.
 *  /ActualText replaces the text of the glyphs it covers, once.
 */
import { CSPdfLayoutOptions } from '../api/CSPdfOptions';
import { CSFillRect, CSGlyph, CSPathPiece, Matrix } from '../content/CSContentInterpreter';
import { visualToLogical } from './CSBidi';

export interface CSSpan {
    str: string;
    /** The text before normalisation, when it differs. */
    rawStr?: string;
    x: number; y: number; width: number; height: number;
    fontSize: number; fontId: string; rotation: number; dir: 'ltr' | 'rtl' | 'ttb';
    color: string | null; renderMode: number; hasEOL: boolean; mcid: number | null;
    /** Trm of the first glyph (pdfjs-style consumers). */
    transform: Matrix;
    /** Spaces inserted for gaps (no space glyph there). */
    syntheticSpaces: number;
    /** Glyph index range [start, end) in the page's glyph list. */
    glyphs: [number, number];
}
export interface CSWord { text: string; x: number; y: number; width: number; span: number }
export interface CSLine { x: number; y: number; width: number; rotation: number; spanIndexes: number[]; text: string; gapBelow: number | null }
export interface CSRulings {
    horizontal: Array<{ x1: number; x2: number; y: number; width: number; color: string | null }>;
    vertical: Array<{ x: number; y1: number; y2: number; width: number; color: string | null }>;
    fills: Array<{ x: number; y: number; w: number; h: number; color: string | null }>;
}

const LIGATURES: Record<string, string> = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
const SPACES = /[  -   　]/g;
const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;
const isSpace = (u: string) => u === ' ' || u === ' ' || /^[ -   　\t]$/.test(u);

/**
 * Ligatures expanded, space variants to spaces, Arabic presentation forms to base letters (lam-alef ligatures become
 * two letters). `visual`: the text is still in visual (drawn) order and will be reordered to logical order later, so
 * a presentation form that expands to several letters is expanded in reverse (the reorder turns it back).
 */
export function normalizeText(s: string, visual = false): string {
    return s.replace(/[ﬀ-ﬆ]/g, (c) => LIGATURES[c] ?? c).replace(SPACES, ' ')
        .replace(/[ﭐ-﷿ﹰ-﻿]+/g, (m) => (visual ? [...m].map((ch) => [...ch.normalize('NFKC')].reverse().join('')).join('') : m.normalize('NFKC')));
}

/** /ActualText is logical text; inside a right-to-left line drawn in visual order it goes in reversed, so the later
 *  reorder to logical order restores it. */
export function actualTextInVisual(t: string): string { return RTL.test(t) && [...t].length > 1 ? [...t].reverse().join('') : t; }

/** Right-to-left spans, words and lines in logical order (built in visual order first). */
export function toLogicalOrder(spans: CSSpan[], words: CSWord[], lines: CSLine[]): void {
    for (const l of lines) if (RTL.test(l.text)) l.text = visualToLogical(l.text);
    for (const s of spans) if (RTL.test(s.str)) { s.str = visualToLogical(s.str); s.dir = 'rtl'; }
    for (const w of words) if (RTL.test(w.text)) w.text = visualToLogical(w.text);
}

/** Along / across the baseline of a glyph's direction. */
function frame(rot: number) { const r = rot * Math.PI / 180; return { c: Math.cos(r), s: Math.sin(r) }; }
const along = (g: { x: number; y: number }, f: { c: number; s: number }) => g.x * f.c + g.y * f.s;
const across = (g: { x: number; y: number }, f: { c: number; s: number }) => -g.x * f.s + g.y * f.c;

export function buildSpans(glyphs: CSGlyph[], o: CSPdfLayoutOptions): CSSpan[] {
    const spans: CSSpan[] = [];
    let cur: { first: CSGlyph; start: number; parts: string[]; endAlong: number; startAlong: number; base: number; f: { c: number; s: number }; synth: number; actual: number | string | null } | null = null;
    const flush = (end: number) => {
        if (!cur) return;
        const raw = cur.parts.join('');
        const str = normalizeText(raw, RTL.test(raw));
        const g = cur.first;
        const width = cur.endAlong - cur.startAlong;
        spans.push({
            str, ...(str !== raw ? { rawStr: raw } : {}),
            x: g.x, y: g.y, width: Math.max(0, width), height: g.fs, fontSize: g.fs, fontId: g.fontId, rotation: Math.round(g.rot * 100) / 100,
            dir: g.vertical ? 'ttb' : RTL.test(str) ? 'rtl' : 'ltr', color: g.color, renderMode: g.renderMode, hasEOL: false, mcid: g.mcid,
            transform: g.m, syntheticSpaces: cur.synth, glyphs: [cur.start, end],
        });
        cur = null;
    };
    for (let i = 0; i < glyphs.length; i++) {
        const g = glyphs[i];
        const f = frame(g.rot);
        const a = along(g, f), b = across(g, f);
        if (cur) {
            const p = cur.first;
            const fs = g.fs || 1;
            const gap = a - cur.endAlong;
            const same = p.fontId === g.fontId && Math.abs(p.fs - g.fs) < 0.01 * Math.max(1, p.fs) && p.color === g.color && p.renderMode === g.renderMode
                && Math.abs(p.rot - g.rot) < 0.5 && Math.abs(b - cur.base) <= 0.1 * fs && !!p.vertical === !!g.vertical;
            const inGap = gap >= -0.25 * fs && gap <= o.spanGap * fs && gap < o.cellGap * fs;
            if (!same || !inGap) flush(i);
            else {
                // A gap without a space glyph on either side: a synthetic space.
                const lastPart = cur.parts[cur.parts.length - 1] ?? '';
                if (gap >= o.wordGap * fs && !isSpace(g.u) && !isSpace(lastPart.slice(-1))) { cur.parts.push(' '); cur.synth++; }
            }
        }
        if (!cur) cur = { first: g, start: i, parts: [], startAlong: a, endAlong: a, base: b, f, synth: 0, actual: null };
        // /ActualText: its text once, for the run of glyphs it covers.
        if (g.actualText !== null) {
            const id = g.actualId ?? g.actualText;
            if (cur.actual !== id || (i > 0 && (glyphs[i - 1].actualId ?? glyphs[i - 1].actualText) !== id)) cur.parts.push(actualTextInVisual(g.actualText));
            cur.actual = id;
        } else { cur.parts.push(g.u); cur.actual = null; }
        cur.endAlong = Math.max(cur.endAlong, a + (g.vertical ? 0 : g.adv));
    }
    flush(glyphs.length);
    return spans;
}

export function buildWords(spans: CSSpan[], glyphs: CSGlyph[]): CSWord[] {
    const words: CSWord[] = [];
    spans.forEach((s, si) => {
        const f = frame(s.rotation);
        let text = '', start: CSGlyph | null = null, endAlong = 0;
        let lastId: number | string | null = null;
        const push = () => { if (text.trim() && start) words.push({ text: normalizeText(text, RTL.test(text)), x: start.x, y: start.y, width: endAlong - along(start, f), span: si }); text = ''; start = null; };
        for (let i = s.glyphs[0]; i < s.glyphs[1]; i++) {
            const g = glyphs[i];
            const a = along(g, f);
            if (isSpace(g.u)) { push(); continue; }
            if (start && a - endAlong >= 0.15 * (g.fs || 1)) push();
            if (!start) start = g;
            if (g.actualText !== null) { const id = g.actualId ?? g.actualText; if (id !== lastId) text += actualTextInVisual(g.actualText); lastId = id; }
            else { text += g.u; lastId = null; }
            endAlong = a + g.adv;
        }
        push();
    });
    return words;
}

export function buildLines(spans: CSSpan[], o: CSPdfLayoutOptions): CSLine[] {
    const order = spans.map((_, i) => i).filter((i) => spans[i].str.trim() !== '' || spans[i].width > 0);
    const groups = new Map<number, number[]>();
    for (const i of order) { const r = Math.round(spans[i].rotation); groups.set(r, [...(groups.get(r) ?? []), i]); }
    const lines: CSLine[] = [];
    for (const [rot, idx] of groups) {
        const f = frame(rot);
        const sorted = idx.slice().sort((a, b) => across(spans[b], f) - across(spans[a], f) || along(spans[a], f) - along(spans[b], f));
        const clusters: Array<{ base: number; fs: number; members: number[] }> = [];
        for (const i of sorted) {
            const s = spans[i], b = across(s, f);
            const c = clusters.find((k) => Math.abs(k.base - b) <= o.lineTolerance * Math.max(k.fs, s.fontSize));
            if (c) { c.members.push(i); c.fs = Math.max(c.fs, s.fontSize); }
            else clusters.push({ base: b, fs: s.fontSize, members: [i] });
        }
        clusters.sort((a, b) => b.base - a.base);
        clusters.forEach((c, k) => {
            const m = c.members.sort((a, b) => along(spans[a], f) - along(spans[b], f));
            const first = spans[m[0]], last = spans[m[m.length - 1]];
            last.hasEOL = true;
            const start = along(first, f), end = along(last, f) + last.width;
            // The text of a line: spans joined with a space where they are apart.
            let text = '';
            m.forEach((si, j) => {
                if (j) { const prev = spans[m[j - 1]]; const gap = along(spans[si], f) - (along(prev, f) + prev.width); if (gap > 0.1 * spans[si].fontSize && !text.endsWith(' ') && !spans[si].str.startsWith(' ')) text += ' '; }
                text += spans[si].str;
            });
            lines.push({ x: first.x, y: first.y, width: end - start, rotation: rot, spanIndexes: m, text, gapBelow: k + 1 < clusters.length ? c.base - clusters[k + 1].base : null });
        });
    }
    return lines;
}

export function buildRulings(strokes: CSPathPiece[], fills: CSFillRect[]): CSRulings {
    const TOL = 0.5, THIN = 1.5;
    const h: Array<{ x1: number; x2: number; y: number; width: number; color: string | null }> = [];
    const v: Array<{ x: number; y1: number; y2: number; width: number; color: string | null }> = [];
    for (const s of strokes) {
        if (Math.abs(s.y1 - s.y2) <= TOL && Math.abs(s.x1 - s.x2) > TOL) h.push({ x1: Math.min(s.x1, s.x2), x2: Math.max(s.x1, s.x2), y: (s.y1 + s.y2) / 2, width: s.width, color: s.color });
        else if (Math.abs(s.x1 - s.x2) <= TOL && Math.abs(s.y1 - s.y2) > TOL) v.push({ x: (s.x1 + s.x2) / 2, y1: Math.min(s.y1, s.y2), y2: Math.max(s.y1, s.y2), width: s.width, color: s.color });
    }
    const out: CSRulings = { horizontal: [], vertical: [], fills: [] };
    for (const r of fills) {
        if (r.h < THIN && r.w >= THIN) h.push({ x1: r.x, x2: r.x + r.w, y: r.y + r.h / 2, width: r.h, color: r.color });
        else if (r.w < THIN && r.h >= THIN) v.push({ x: r.x + r.w / 2, y1: r.y, y2: r.y + r.h, width: r.w, color: r.color });
        else if (r.w >= THIN && r.h >= THIN) out.fills.push({ ...r });
    }
    // Merge collinear pieces that touch or overlap.
    h.sort((a, b) => a.y - b.y || a.x1 - b.x1);
    for (const s of h) {
        const last = out.horizontal[out.horizontal.length - 1];
        if (last && Math.abs(last.y - s.y) <= TOL && s.x1 <= last.x2 + TOL && last.color === s.color) { last.x2 = Math.max(last.x2, s.x2); last.width = Math.max(last.width, s.width); }
        else out.horizontal.push({ ...s });
    }
    v.sort((a, b) => a.x - b.x || a.y1 - b.y1);
    for (const s of v) {
        const last = out.vertical[out.vertical.length - 1];
        if (last && Math.abs(last.x - s.x) <= TOL && s.y1 <= last.y2 + TOL && last.color === s.color) { last.y2 = Math.max(last.y2, s.y2); last.width = Math.max(last.width, s.width); }
        else out.vertical.push({ ...s });
    }
    return out;
}
