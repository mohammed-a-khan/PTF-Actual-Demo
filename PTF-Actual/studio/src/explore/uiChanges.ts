/**
 * UI changes after a deployment: what changed on the application's screens, and which page-object locators no
 * longer find their element — with a new locator proposed for each, to apply after review.
 *
 *  1. The screens: the application is mapped again (appMap.ts) and compared with the last map of the same
 *     environment: screens added and gone, fields added, gone or changed (label, type, required), buttons, headings.
 *  2. The page objects: every @CSGetElement of the project's page objects is looked for on the screens, in a real
 *     browser. Each page object lives on the screen where most of its elements are found (or the one recorded the
 *     last time). An element is fine, changed (found, but its text or attributes moved on), several (its locator
 *     now finds more than one) or missing.
 *  3. A missing element is looked for by what it was the last time it was found — its fingerprint: tag, role,
 *     accessible name, text, id, test id, name, placeholder, type, link — and the closest element on the screen
 *     gets a new locator (test id, id, role and name, name, placeholder, text, then CSS), kept only when it finds
 *     exactly one element. Without a fingerprint (never found before), the old locator and the element's
 *     description are what it is matched by, and the proposal says it is a weaker guess.
 *
 * The fingerprints of what was found are the baseline of the next check. Nothing is changed in the repository here:
 * proposals are applied by the person (healing.ts's decorator edit).
 */
import type { ExistingElement, ExistingPage } from '../framework/code';
import { roleName } from '../framework/locators';
import type { MapScreen } from './appMap';

// ---------------------------------------------------------------- the screens: before and after
export interface FieldChange { form: string; field: string; change: 'added' | 'removed' | 'changed'; before?: string; after?: string }
export interface ScreenChange {
    pattern: string; url?: string; change: 'added' | 'removed' | 'changed';
    fields: FieldChange[]; buttonsAdded: string[]; buttonsRemoved: string[]; headingsBefore?: string[]; headingsAfter?: string[]; titleBefore?: string; titleAfter?: string;
}
const fieldText = (f: { label: string; type: string; required: boolean; options?: string[] }) => `${f.label || '(no label)'} · ${f.type}${f.required ? ' · required' : ''}${f.options?.length ? ` · ${f.options.length} choices` : ''}`;

/** What changed between two maps of the same application (screens by their pattern). */
export function mapDiff(before: MapScreen[], after: MapScreen[]): ScreenChange[] {
    const was = new Map(before.filter((s) => !s.error).map((s) => [s.pattern, s]));
    const now = new Map(after.filter((s) => !s.error).map((s) => [s.pattern, s]));
    const out: ScreenChange[] = [];
    for (const [p, s] of now) if (!was.has(p)) out.push({ pattern: p, url: s.urls[0], change: 'added', fields: s.forms.flatMap((f) => f.fields.map((x) => ({ form: f.submit, field: x.name || x.label, change: 'added' as const, after: fieldText(x) }))), buttonsAdded: s.buttons, buttonsRemoved: [] });
    for (const [p, s] of was) if (!now.has(p)) out.push({ pattern: p, url: s.urls[0], change: 'removed', fields: [], buttonsAdded: [], buttonsRemoved: [] });
    for (const [p, a] of now) {
        const b = was.get(p);
        if (!b) continue;
        const fields: FieldChange[] = [];
        const key = (f: { name: string; label: string }) => (f.name || f.label).toLowerCase();
        const bf = new Map(b.forms.flatMap((f) => f.fields.map((x) => [key(x), { f, x }] as const)));
        const af = new Map(a.forms.flatMap((f) => f.fields.map((x) => [key(x), { f, x }] as const)));
        for (const [k, { f, x }] of af) {
            const old = bf.get(k);
            if (!old) fields.push({ form: f.submit, field: x.name || x.label, change: 'added', after: fieldText(x) });
            else if (fieldText(old.x) !== fieldText(x)) fields.push({ form: f.submit, field: x.name || x.label, change: 'changed', before: fieldText(old.x), after: fieldText(x) });
        }
        for (const [k, { f, x }] of bf) if (!af.has(k)) fields.push({ form: f.submit, field: x.name || x.label, change: 'removed', before: fieldText(x) });
        const buttonsAdded = a.buttons.filter((x) => !b.buttons.includes(x));
        const buttonsRemoved = b.buttons.filter((x) => !a.buttons.includes(x));
        const headingsChanged = JSON.stringify(a.headings) !== JSON.stringify(b.headings);
        const titleChanged = a.title !== b.title;
        if (fields.length || buttonsAdded.length || buttonsRemoved.length || headingsChanged || titleChanged) {
            out.push({ pattern: p, url: a.urls[0], change: 'changed', fields, buttonsAdded, buttonsRemoved,
                ...(headingsChanged ? { headingsBefore: b.headings, headingsAfter: a.headings } : {}), ...(titleChanged ? { titleBefore: b.title, titleAfter: a.title } : {}) });
        }
    }
    const order = { removed: 0, changed: 1, added: 2 };
    return out.sort((x, y) => order[x.change] - order[y.change] || x.pattern.localeCompare(y.pattern));
}

// ---------------------------------------------------------------- elements: locators and fingerprints
/** What an element is, read in the page. */
export interface Fingerprint {
    tag: string; role?: string; name?: string; text?: string; id?: string; testId?: string; nameAttr?: string;
    placeholder?: string; type?: string; href?: string; classes?: string[]; label?: string;
    /** The form it is in (its action, or "(form)"), and its place among the form's controls. */
    form?: string; formIndex?: number;
}
/** The element's locator in words, as the page object has it (the first locator option). */
export function locatorText(e: ExistingElement): string {
    const o: Array<[string, string | undefined]> = [['css', e.css], ['xpath', e.xpath], ['testId', e.testId], ['id', e.id], ['role', e.role], ['name', e.name], ['text', e.text], ['placeholder', e.placeholder], ['label', e.label], ['title', e.title], ['alt', e.alt], ['className', e.className]];
    const f = o.find(([, v]) => v);
    return f ? `${f[0]}: ${f[1]}` : '(no locator)';
}
const q = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
/** A Playwright selector for a page object's element (as the framework locates it), or null without a locator. */
export function selectorOf(e: ExistingElement): string | null {
    if (e.css) return e.css;
    if (e.xpath) return `xpath=${e.xpath}`;
    if (e.testId) return `[data-testid=${q(e.testId)}]`;
    if (e.id) return `[id=${q(e.id)}]`;
    if (e.role) return `role=${e.role}`;
    if (e.name) return `[name=${q(e.name)}]`;
    if (e.text) return `text=${e.text}`;
    if (e.placeholder) return `[placeholder=${q(e.placeholder)}]`;
    if (e.label) return `internal:label=${q(e.label)}i`;
    if (e.title) return `[title=${q(e.title)}]`;
    if (e.alt) return `[alt=${q(e.alt)}]`;
    if (e.className) return `.${e.className.trim().split(/\s+/).join('.')}`;
    return null;
}

/** A rough fingerprint from the locator and description, for an element never found (no baseline). */
export function guessFingerprint(e: ExistingElement): Partial<Fingerprint> {
    const g: Partial<Fingerprint> = {};
    if (e.testId) g.testId = e.testId;
    if (e.id) g.id = e.id;
    if (e.name) g.nameAttr = e.name;
    if (e.placeholder) g.placeholder = e.placeholder;
    if (e.text) g.text = e.text;
    if (e.label) g.label = e.label;
    if (e.role) { const m = /^(\w+)(?:\[name="(.*)"s?\])?/.exec(e.role); if (m) { g.role = m[1]; if (m[2]) g.name = m[2]; } }
    if (e.css) {
        const tag = /^([a-z][a-z0-9]*)/i.exec(e.css.split(/[\s>+~]/).pop() ?? '')?.[1];
        if (tag) g.tag = tag.toLowerCase();
        const id = /#([\w-]+)/.exec(e.css)?.[1]; if (id) g.id ??= id;
        const href = /href[*^$]?="([^"]+)"/.exec(e.css)?.[1]; if (href) g.href = href;
        const nm = /\[name="([^"]+)"\]/.exec(e.css)?.[1]; if (nm) g.nameAttr ??= nm;
        const tid = /data-testid="([^"]+)"/.exec(e.css)?.[1]; if (tid) g.testId ??= tid;
    }
    if (!g.text && !g.name && e.description) g.name = e.description;
    return g;
}

const words = (s?: string) => new Set((s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w.length > 1));
const overlap = (a?: string, b?: string) => {
    const x = words(a), y = words(b);
    if (!x.size || !y.size) return 0;
    let n = 0; for (const w of x) if (y.has(w)) n++;
    return n / Math.max(x.size, y.size);
};
const WIDGETS = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'switch', 'tab', 'menuitem', 'option', 'slider', 'spinbutton', 'searchbox']);
/** How alike two elements are, 0 to 1 (what the old one had, found again in the new one). */
export function similarity(old: Partial<Fingerprint>, now: Fingerprint): number {
    let got = 0, max = 0;
    const exact = (w: number, a?: string, b?: string) => { if (!a) return; max += w; if (b && a.toLowerCase() === b.toLowerCase()) got += w; };
    const fuzzy = (w: number, a?: string, b?: string) => { if (!a) return; max += w; got += w * (a.toLowerCase() === (b ?? '').toLowerCase() ? 1 : overlap(a, b)); };
    exact(30, old.testId, now.testId);
    exact(25, old.id, now.id);
    exact(15, old.nameAttr, now.nameAttr);
    exact(10, old.placeholder, now.placeholder);
    exact(8, old.type, now.type);
    exact(10, old.tag, now.tag);
    exact(8, old.role, now.role);
    fuzzy(20, old.name, now.name ?? now.text ?? now.label);
    fuzzy(20, old.text, now.text ?? now.name);
    fuzzy(10, old.label, now.label ?? now.name);
    if (old.href) { max += 12; if (now.href === old.href) got += 12; else if (now.href && (now.href.endsWith(old.href) || old.href.endsWith(now.href))) got += 8; }
    if (old.classes?.length) { max += 5; const c = new Set(now.classes ?? []); got += 5 * (old.classes.filter((x) => c.has(x)).length / old.classes.length); }
    exact(12, old.form, now.form);
    if (old.formIndex !== undefined) { max += 8; if (now.formIndex === old.formIndex) got += 8; }
    const score = max ? got / max : 0;
    // A control is not replaced by another kind of control (a button by a link, a field by a button).
    return old.role && WIDGETS.has(old.role) && now.role !== old.role ? score * 0.5 : score;
}

/** Ids that change between builds are no use as locators. */
const generatedId = (id: string) => /\d{4,}|^[a-f0-9]{8,}$|[:.]|^(ember|react|ng|mui|radix|headlessui)[-_]/i.test(id) || id.length > 60;
/** Candidate locators for an element, best first, as page-object options (key, value) with their selector. */
export function locatorsFor(f: Fingerprint): Array<{ key: string; value: string; selector: string }> {
    const out: Array<{ key: string; value: string; selector: string }> = [];
    if (f.testId) out.push({ key: 'testId', value: f.testId, selector: `[data-testid=${q(f.testId)}]` });
    if (f.id && !generatedId(f.id)) out.push({ key: 'id', value: f.id, selector: `[id=${q(f.id)}]` });
    const name = (f.name ?? '').trim();
    if (f.role && name && name.length <= 80) { const v = roleName(f.role, name, true); out.push({ key: 'role', value: v, selector: `role=${v}` }); }
    if (f.nameAttr) out.push({ key: 'name', value: f.nameAttr, selector: `[name=${q(f.nameAttr)}]` });
    if (f.placeholder) out.push({ key: 'placeholder', value: f.placeholder, selector: `[placeholder=${q(f.placeholder)}]` });
    const text = (f.text ?? '').trim();
    if (text && text.length <= 60 && !/^\d+([.,]\d+)?$/.test(text)) out.push({ key: 'text', value: text, selector: `text=${q(text)}` });
    if (f.href && f.tag === 'a') out.push({ key: 'css', value: `a[href=${q(f.href)}]`, selector: `a[href=${q(f.href)}]` });
    return out;
}

// ---------------------------------------------------------------- the check's results
export type ElementStatus = 'ok' | 'changed' | 'several' | 'missing';
export interface Proposal { key: string; value: string; confidence: number; why: string; candidate: Fingerprint; weak?: boolean }
export interface ElementResult {
    prop: string; description?: string; locator: string; status: ElementStatus; count: number;
    /** What changed for a found element (its text or attributes since the baseline). */
    changes?: string[];
    proposal?: Proposal;
    /** No proposal: why. */
    note?: string;
}
export interface PageResult {
    className: string; id: string; file: string; url?: string; elements: ElementResult[];
    /** Not on any screen the check opened. */
    notFound?: boolean; frames?: boolean;
}
export interface Baseline { at: string; pages: Record<string, { url: string; elements: Record<string, Fingerprint & { count: number }> }> }

/** What changed in a found element since the baseline, in words. */
export function fingerprintChanges(old: Fingerprint, now: Fingerprint): string[] {
    const out: string[] = [];
    const cmp = (label: string, a?: string, b?: string) => { if ((a ?? '') !== (b ?? '') && (a || b)) out.push(`${label}: "${a ?? ''}" → "${b ?? ''}"`); };
    cmp('text', old.text, now.text);
    cmp('accessible name', old.name, now.name);
    cmp('id', old.id, now.id);
    cmp('test id', old.testId, now.testId);
    cmp('name', old.nameAttr, now.nameAttr);
    cmp('placeholder', old.placeholder, now.placeholder);
    cmp('type', old.type, now.type);
    cmp('link', old.href, now.href);
    return out;
}

/** The screen a page object lives on: the one with most of its elements found (the baseline's when it still finds as many). */
export function homeScreen(counts: Record<string, Record<string, number>>, baselineUrl?: string): string | undefined {
    let best: string | undefined, bestN = 0;
    for (const [url, byProp] of Object.entries(counts)) {
        const n = Object.values(byProp).filter((c) => c > 0).length;
        if (n > bestN || (n === bestN && n > 0 && url === baselineUrl)) { best = url; bestN = n; }
    }
    return best ?? baselineUrl;
}

/** Picks the closest candidate to what the element was; null when nothing is close enough. */
export function pickCandidate(old: Partial<Fingerprint>, candidates: Fingerprint[], weak: boolean): { candidate: Fingerprint; score: number } | null {
    let best: { candidate: Fingerprint; score: number } | null = null;
    for (const c of candidates) {
        const s = similarity(old, c);
        if (!best || s > best.score) best = { candidate: c, score: s };
    }
    return best && best.score >= 0.45 ? best : null;
}

export interface UiCheck {
    id: string; project: string; env: string; url: string; at: string; ms: number;
    trigger: { kind: 'manual' | 'rule'; by: string; ref?: string };
    screens: { checked: number; changes: ScreenChange[]; firstMap: boolean };
    pages: PageResult[];
    totals: { pages: number; elements: number; ok: number; changed: number; several: number; missing: number; proposals: number };
    errors: Array<{ url: string; error: string }>;
    /** Pages skipped (no page objects, frames…). */
    notes: string[];
}
export function totalsOf(pages: PageResult[]): UiCheck['totals'] {
    const els = pages.flatMap((p) => p.elements);
    return { pages: pages.length, elements: els.length, ok: els.filter((e) => e.status === 'ok').length, changed: els.filter((e) => e.status === 'changed').length, several: els.filter((e) => e.status === 'several').length, missing: els.filter((e) => e.status === 'missing').length, proposals: els.filter((e) => e.proposal).length };
}

// ---------------------------------------------------------------- in the browser
/** Fingerprint of an element, and the page's candidates (run inside the page). */
export const FINGERPRINT_FN = `(el) => {
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const implicit = tag === 'a' && el.hasAttribute('href') ? 'link' : tag === 'button' || (tag === 'input' && ['submit', 'button', 'reset'].includes(type)) ? 'button'
    : tag === 'input' && type === 'checkbox' ? 'checkbox' : tag === 'input' && type === 'radio' ? 'radio' : tag === 'select' ? 'combobox' : tag === 'textarea' || (tag === 'input' && !['hidden', 'file', 'image', 'range', 'color'].includes(type)) ? 'textbox'
    : /^h[1-6]$/.test(tag) ? 'heading' : tag === 'img' ? 'img' : undefined;
  const role = el.getAttribute('role') || implicit;
  let label = '';
  if (el.labels && el.labels.length) label = txt(el.labels[0]);
  const aria = el.getAttribute('aria-label') || (el.getAttribute('aria-labelledby') ? txt(document.getElementById(el.getAttribute('aria-labelledby'))) : '');
  const text = ['input', 'select', 'textarea', 'img'].includes(tag) ? '' : txt(el);
  const name = (aria || label || (tag === 'img' ? el.getAttribute('alt') : '') || (tag === 'input' && ['submit', 'button'].includes(type) ? el.value : '') || text || el.getAttribute('title') || el.getAttribute('placeholder') || '').trim().slice(0, 120);
  const href = el.getAttribute('href');
  const frm = el.closest('form');
  const fp = { tag, role: role || undefined, name: name || undefined, text: text || undefined, id: el.id || undefined, testId: el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa') || undefined,
    nameAttr: el.getAttribute('name') || undefined, placeholder: el.getAttribute('placeholder') || undefined, type: type || undefined, href: href || undefined, label: label || undefined,
    form: frm ? (frm.getAttribute('action') || '(form)') : undefined, formIndex: frm ? [...frm.querySelectorAll('input, select, textarea, button')].indexOf(el) : undefined,
    classes: [...el.classList].filter((c) => !/\\d{3,}|^(css|sc|jsx|emotion)-/.test(c)).slice(0, 4) };
  for (const k of Object.keys(fp)) if (fp[k] === undefined || (Array.isArray(fp[k]) && !fp[k].length)) delete fp[k];
  return fp;
}`;
const CANDIDATES_FN = `() => {
  const fp = ${FINGERPRINT_FN};
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const els = [...document.querySelectorAll('a, button, input, select, textarea, [role], h1, h2, h3, h4, label, img, [data-testid], [data-test], [data-qa], p, span, td, th, li')]
    .filter((e) => visible(e) && !(e.tagName === 'INPUT' && (e.type || '').toLowerCase() === 'hidden'));
  return els.slice(0, 600).map(fp).filter((f) => f.text || f.name || f.id || f.testId || f.nameAttr || f.placeholder || f.href);
}`;

export interface ProbeOptions {
    urls: string[];
    pages: ExistingPage[];
    baseline: Baseline | null;
    ignoreHttpsErrors?: boolean;
    proxy?: { server: string; bypass?: string };
    storageState?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onPage?: (url: string, n: number) => void;
}

/**
 * Opens each screen once, counts what each page object's locators find there, then, on each page object's home
 * screen, fingerprints what is found and looks for what is missing.
 */
export async function probePageObjects(pw: any, o: ProbeOptions): Promise<{ pages: PageResult[]; baseline: Baseline; errors: Array<{ url: string; error: string }>; checked: number }> {
    const browser = await pw.chromium.launch({ headless: true, ...(o.proxy ? { proxy: o.proxy } : {}) });
    const errors: Array<{ url: string; error: string }> = [];
    const results: PageResult[] = [];
    const next: Baseline = { at: new Date().toISOString(), pages: { ...(o.baseline?.pages ?? {}) } };
    try {
        const ctx = await browser.newContext({ ignoreHTTPSErrors: !!o.ignoreHttpsErrors, ...(o.storageState ? { storageState: o.storageState } : {}) });
        const page = await ctx.newPage();
        page.setDefaultTimeout(o.timeoutMs ?? 15_000);
        const pages = o.pages.filter((p) => !p.frameChain);
        const base = (p: ExistingPage) => p.frameChain ? p.frameChain.reduce((f: any, s: string) => f.frameLocator(s), page) : page;
        const counts: Record<string, Record<string, Record<string, number>>> = {}; // class → url → prop → count
        const urls = [...new Set([...o.urls, ...pages.map((p) => o.baseline?.pages[p.className]?.url).filter((u): u is string => !!u)])].slice(0, 60);
        const open = async (url: string) => {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: o.timeoutMs ?? 20_000 });
            await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
        };
        let n = 0;
        for (const url of urls) {
            if (o.signal?.aborted) throw new Error('Stopped.');
            o.onPage?.(url, ++n);
            try { await open(url); } catch (e) { errors.push({ url, error: (e as Error).message.split('\n')[0] }); continue; }
            for (const p of pages) {
                const row: Record<string, number> = {};
                for (const el of p.elements) {
                    const sel = selectorOf(el);
                    row[el.prop] = sel ? await base(p).locator(sel).count().catch(() => 0) : 0;
                }
                (counts[p.className] ??= {})[url] = row;
            }
        }
        for (const p of o.pages) {
            if (p.frameChain) { results.push({ className: p.className, id: p.id, file: p.file, elements: [], frames: true }); continue; }
            const was = o.baseline?.pages[p.className];
            const home = homeScreen(counts[p.className] ?? {}, was?.url);
            const found = home ? counts[p.className]?.[home] ?? {} : {};
            if (!home || (!Object.values(found).some((c) => c > 0) && !was)) {
                results.push({ className: p.className, id: p.id, file: p.file, notFound: true,
                    elements: p.elements.map((e) => ({ prop: e.prop, description: e.description, locator: locatorText(e), status: 'missing', count: 0, note: 'Not found on any screen the check opened.' })) });
                continue;
            }
            try { await open(home); } catch (e) { errors.push({ url: home, error: (e as Error).message.split('\n')[0] }); continue; }
            let candidates: Fingerprint[] | null = null;
            const elements: ElementResult[] = [];
            const keep: Record<string, Fingerprint & { count: number }> = { ...(was?.url === home ? was.elements : {}) };
            for (const el of p.elements) {
                const sel = selectorOf(el);
                const r: ElementResult = { prop: el.prop, ...(el.description ? { description: el.description } : {}), locator: locatorText(el), status: 'ok', count: 0 };
                if (!sel) { r.status = 'missing'; r.note = 'No locator in the page object.'; elements.push(r); continue; }
                const loc = base(p).locator(sel);
                r.count = await loc.count().catch(() => 0);
                const old = keep[el.prop];
                if (r.count > 0) {
                    const now: Fingerprint = await loc.first().evaluate(new Function(`return (${FINGERPRINT_FN})`)() as never).catch(() => ({ tag: '' }));
                    if (old) {
                        const ch = fingerprintChanges(old, now);
                        if (ch.length) { r.status = 'changed'; r.changes = ch; }
                        if (old.count === 1 && r.count > 1) { r.status = 'several'; r.note = `Found ${r.count} elements (1 before): the first one is used.`; }
                    }
                    keep[el.prop] = { ...now, count: r.count };
                    elements.push(r);
                    continue;
                }
                r.status = 'missing';
                candidates ??= await page.evaluate(new Function(`return (${CANDIDATES_FN})`)() as never).catch(() => []) as Fingerprint[];
                const weak = !old;
                // A guess from a locator that finds nothing: its exact attributes are gone by definition; match on what the element is.
                const target: Partial<Fingerprint> = old ?? (({ id: _i, testId: _t, nameAttr: _n, placeholder: _p, ...rest }) => rest)(guessFingerprint(el));
                const pick = pickCandidate(target, candidates, weak);
                if (!pick) { r.note = weak ? 'Never found before, and nothing on the screen looks like it.' : 'Nothing on the screen looks like it any more: removed, or moved to another screen.'; elements.push(r); continue; }
                let chosen: { key: string; value: string } | null = null;
                for (const l of locatorsFor(pick.candidate)) {
                    const c = await base(p).locator(l.selector).count().catch(() => 0);
                    if (c === 1) { chosen = { key: l.key, value: l.value }; break; }
                }
                if (!chosen) { r.note = 'A close element is there, but no locator finds only it: write one by hand.'; elements.push(r); continue; }
                const conf = Math.round(pick.score * (weak ? 80 : 100));
                // What it is now is the baseline: once the new locator is applied, the next check finds it as it was proposed.
                keep[el.prop] = { ...pick.candidate, count: 1 };
                r.proposal = { ...chosen, confidence: conf, weak, candidate: pick.candidate,
                    why: `${weak ? 'Matched by its old locator and description' : 'Matched by what it was the last time'} (${conf}% alike): ${pick.candidate.tag}${pick.candidate.name ? ` "${pick.candidate.name}"` : pick.candidate.text ? ` "${pick.candidate.text}"` : ''}.` };
                elements.push(r);
            }
            next.pages[p.className] = { url: home, elements: keep };
            results.push({ className: p.className, id: p.id, file: p.file, url: home, elements });
        }
        return { pages: results, baseline: next, errors, checked: urls.length };
    } finally { await browser.close().catch(() => undefined); }
}
