/**
 * The application's map: its screens found by following its links (same site, a page limit, never sign-out),
 * each with its title, headings, forms (their fields: label, type, required, choices) and buttons; screens of the
 * same kind (/orders/17, /orders/18) are one screen (/orders/:id). Which screens the tests already visit comes
 * from the traces of recent UI runs. For each screen not tested yet, test ideas in plain steps (a form filled
 * with valid values and sent, each required field left empty, wrong formats, too-long values; a list opened;
 * a search with and without results), ranked by risk: what the explore-and-automate mission turns into tests
 * after the person picks them.
 */
import { kindOf } from '../testdata/generate';

export interface MapField { name: string; label: string; type: string; required: boolean; options?: string[]; maxLength?: number; pattern?: string; min?: string; max?: string }
export interface MapForm { action: string; method: string; fields: MapField[]; submit: string; password: boolean; search: boolean }
export interface MapScreen { pattern: string; urls: string[]; title: string; headings: string[]; forms: MapForm[]; buttons: string[]; links: number; status?: number; tested: boolean; error?: string }
export interface TestIdea { screen: string; title: string; steps: string[]; risk: 'high' | 'medium' | 'low'; why: string }

/** /orders/17?tab=2 → /orders/:id (numbers, UUIDs and long hex as :id; the query's names kept, values dropped). */
export function screenPattern(u: string): string {
    try {
        const x = new URL(u);
        const path = x.pathname.split('/').map((p) => (/^\d+$/.test(p) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p) || /^[0-9a-f]{16,}$/i.test(p) ? ':id' : p)).join('/') || '/';
        const keys = [...new Set([...x.searchParams.keys()])].sort();
        return `${path}${keys.length ? `?${keys.join('&')}` : ''}`;
    } catch { return u; }
}

const SKIP_LINK = /log-?out|sign-?out|logoff|delete|remove|unsubscribe|\.(pdf|zip|png|jpe?g|gif|svg|ico|css|js|woff2?|mp4|xlsx?|docx?|csv)$/i;

export interface CrawlOptions {
    url: string;
    maxPages?: number;
    /** Screens of the same kind opened at most (each /orders/:id). */
    perPattern?: number;
    ignoreHttpsErrors?: boolean;
    proxy?: { server: string; bypass?: string };
    launchArgs?: string[];
    /** A signed-in session (Playwright storage state file) to explore behind the sign-in. */
    storageState?: string;
    onPage?: (url: string, n: number) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
}

/** What a page holds (run inside the page). */
const READ_PAGE = `(() => {
  const txt = (e) => (e && (e.innerText || e.textContent) || '').replace(/\\s+/g, ' ').trim();
  const labelOf = (el) => {
    if (el.labels && el.labels.length) return txt(el.labels[0]);
    const a = el.getAttribute('aria-label'); if (a) return a.trim();
    const lb = el.getAttribute('aria-labelledby'); if (lb) { const t = document.getElementById(lb); if (t) return txt(t); }
    return (el.getAttribute('placeholder') || el.getAttribute('name') || el.id || '').trim();
  };
  const forms = [];
  const fieldOf = (el) => ({ name: el.getAttribute('name') || el.id || '', label: labelOf(el), type: (el.tagName === 'SELECT' ? 'select' : el.tagName === 'TEXTAREA' ? 'textarea' : (el.getAttribute('type') || 'text')).toLowerCase(),
    required: el.required || el.getAttribute('aria-required') === 'true', options: el.tagName === 'SELECT' ? [...el.options].map((o) => txt(o)).filter(Boolean).slice(0, 20) : undefined,
    maxLength: el.maxLength > 0 ? el.maxLength : undefined, pattern: el.getAttribute('pattern') || undefined, min: el.getAttribute('min') || undefined, max: el.getAttribute('max') || undefined });
  const usable = (el) => !['hidden', 'submit', 'button', 'reset', 'image'].includes((el.getAttribute('type') || '').toLowerCase()) && !el.disabled;
  for (const f of document.querySelectorAll('form')) {
    const fields = [...f.querySelectorAll('input, select, textarea')].filter(usable).map(fieldOf).slice(0, 40);
    if (!fields.length) continue;
    const sub = f.querySelector('button[type=submit], input[type=submit], button:not([type])');
    forms.push({ action: f.getAttribute('action') || '', method: (f.getAttribute('method') || 'get').toLowerCase(), fields, submit: sub ? (txt(sub) || sub.getAttribute('value') || 'Submit') : 'Submit',
      password: fields.some((x) => x.type === 'password'), search: f.getAttribute('role') === 'search' || fields.some((x) => x.type === 'search' || /search|query|^q$/i.test(x.name)) });
  }
  // Fields outside a form (single-page applications): one form of the page.
  const loose = [...document.querySelectorAll('input, select, textarea')].filter((el) => !el.closest('form') && usable(el)).map(fieldOf).slice(0, 40);
  if (loose.length) {
    const b = [...document.querySelectorAll('button, [role=button]')].map(txt).filter(Boolean);
    forms.push({ action: '', method: 'js', fields: loose, submit: b.find((x) => /save|submit|send|sign in|log in|search|add|create|continue|next|apply|pay|order/i.test(x)) || b[0] || 'Submit',
      password: loose.some((x) => x.type === 'password'), search: loose.some((x) => x.type === 'search' || /search|query|^q$/i.test(x.name)) });
  }
  return {
    title: document.title || '',
    headings: [...document.querySelectorAll('h1, h2')].map(txt).filter(Boolean).slice(0, 8),
    buttons: [...new Set([...document.querySelectorAll('button, [role=button], input[type=submit]')].map((b) => txt(b) || b.getAttribute('value') || b.getAttribute('aria-label') || '').filter(Boolean))].slice(0, 20),
    links: [...document.querySelectorAll('a[href]')].map((a) => a.href),
    forms,
  };
})()`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function crawlApp(pw: any, o: CrawlOptions): Promise<{ screens: MapScreen[]; pages: number; errors: Array<{ url: string; error: string }> }> {
    const start = new URL(o.url);
    if (!/^https?:$/.test(start.protocol)) throw new Error('An http(s) address to explore.');
    const max = Math.max(1, Math.min(300, o.maxPages ?? 40));
    const per = Math.max(1, Math.min(10, o.perPattern ?? 2));
    const browser = await pw.chromium.launch({ headless: true, ...(o.launchArgs?.length ? { args: o.launchArgs } : {}), ...(o.proxy ? { proxy: o.proxy } : {}), ...(process.env.CS_BROWSER_EXECUTABLE ? { executablePath: process.env.CS_BROWSER_EXECUTABLE } : {}) });
    const screens = new Map<string, MapScreen>();
    const errors: Array<{ url: string; error: string }> = [];
    let pages = 0;
    try {
        const ctx = await browser.newContext({ ignoreHTTPSErrors: !!o.ignoreHttpsErrors, ...(o.storageState ? { storageState: o.storageState } : {}) });
        const page = await ctx.newPage();
        const seen = new Set<string>(), queue = [start.toString().split('#')[0]];
        const perSeen = new Map<string, number>();
        while (queue.length && pages < max && !o.signal?.aborted) {
            const u = queue.shift()!;
            if (seen.has(u)) continue;
            seen.add(u);
            const pat = screenPattern(u);
            if ((perSeen.get(pat) ?? 0) >= per) continue;
            perSeen.set(pat, (perSeen.get(pat) ?? 0) + 1);
            pages++;
            o.onPage?.(u, pages);
            try {
                const res = await page.goto(u, { waitUntil: 'load', timeout: o.timeoutMs ?? 30_000 });
                await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => undefined);
                const info = await page.evaluate(READ_PAGE) as { title: string; headings: string[]; buttons: string[]; links: string[]; forms: MapForm[] };
                // The address after redirects (a sign-in page the app sent us to is that screen).
                const at = screenPattern(page.url());
                const s: MapScreen = screens.get(at) ?? { pattern: at, urls: [], title: info.title, headings: info.headings, forms: info.forms, buttons: info.buttons, links: 0, status: res?.status(), tested: false };
                if (!s.urls.includes(page.url())) s.urls.push(page.url());
                s.links = Math.max(s.links, info.links.length);
                screens.set(at, s);
                for (const l of info.links) {
                    try {
                        const x = new URL(l);
                        if (x.origin !== start.origin || SKIP_LINK.test(x.pathname) || SKIP_LINK.test(x.search)) continue;
                        const k = `${x.origin}${x.pathname}${x.search}`;
                        if (!seen.has(k) && !queue.includes(k) && (perSeen.get(screenPattern(k)) ?? 0) < per) queue.push(k);
                    } catch { /* not an address */ }
                }
            } catch (e) {
                errors.push({ url: u, error: (e as Error).message.split('\n')[0] });
                if (!screens.has(pat)) screens.set(pat, { pattern: pat, urls: [u], title: '', headings: [], forms: [], buttons: [], links: 0, tested: false, error: (e as Error).message.split('\n')[0] });
            }
        }
    } finally { await browser.close().catch(() => undefined); }
    return { screens: [...screens.values()], pages, errors };
}

/** Screens the tests visit: the pages (documents) opened in the traces of recent UI runs. */
export function testedPatterns(visits: Array<{ url: string; status?: number; contentType?: string }>, origin: string): Set<string> {
    const out = new Set<string>();
    for (const v of visits) {
        try { if (new URL(v.url).origin !== origin) continue; } catch { continue; }
        if (v.contentType && !/html/i.test(v.contentType)) continue;
        out.add(screenPattern(v.url));
    }
    return out;
}

/** A value a tester would type in a field (from its type, name and label). */
export function sampleValue(f: MapField): string {
    if (f.options?.length) return f.options.find((x) => !/^(select|choose|--|please)/i.test(x)) ?? f.options[0];
    const t = f.type;
    if (t === 'email') return 'test.user@example.com';
    if (t === 'password') return '<a valid password from the secret store>';
    if (t === 'number' || t === 'range') return f.min ? String(Number(f.min) + 1) : '2';
    if (t === 'date') return '2026-01-15';
    if (t === 'tel') return '+44 7700 900123';
    if (t === 'url') return 'https://www.example.com';
    if (t === 'checkbox' || t === 'radio') return 'checked';
    if (/^(user|login|user_?id|account)$/i.test(f.name) || /user ?name|login/i.test(f.label)) return 'asilva';
    const k = kindOf(f.name || f.label, 'varchar(100)');
    return ({ email: 'test.user@example.com', 'first name': 'Ana', 'last name': 'Silva', 'full name': 'Ana Silva', phone: '+44 7700 900123', postcode: 'AB1 2CD', city: 'Springfield', street: '12 High Street', company: 'Northwind Ltd', username: 'asilva', url: 'https://www.example.com' } as Record<string, string>)[k] ?? (/search|query|^q$/i.test(f.name) ? 'notebook' : 'Test value');
}

const nameOf = (f: MapField) => f.label || f.name || f.type;

/** Test ideas for the screens not tested yet (forms first: they change data). */
export function testIdeas(screens: MapScreen[], o: { includeTested?: boolean } = {}): TestIdea[] {
    const out: TestIdea[] = [];
    for (const s of screens) {
        if (s.tested && !o.includeTested) continue;
        if (s.error) continue;
        const where = s.headings[0] || s.title || s.pattern;
        for (const f of s.forms) {
            const fill = f.fields.filter((x) => x.type !== 'checkbox' && x.type !== 'radio');
            if (f.search) {
                out.push({ screen: s.pattern, title: `Search on ${where} finds matching results`, steps: [`Open ${s.pattern}`, ...fill.slice(0, 1).map((x) => `Enter "${sampleValue(x)}" in ${nameOf(x)}`), `Press ${f.submit}`, 'Each result matches the search'], risk: 'medium', why: 'a search form' });
                out.push({ screen: s.pattern, title: `Search on ${where} with no match says so`, steps: [`Open ${s.pattern}`, ...fill.slice(0, 1).map((x) => `Enter "zzz-no-such-thing" in ${nameOf(x)}`), `Press ${f.submit}`, 'A "no results" message is shown'], risk: 'low', why: 'the empty result is often forgotten' });
                continue;
            }
            const kind = f.password ? 'sign-in' : f.method === 'post' || f.method === 'js' ? 'form that sends data' : 'form';
            out.push({ screen: s.pattern, title: `${f.password ? 'Sign in' : `Send the ${where} form`} with valid values`, steps: [`Open ${s.pattern}`, ...fill.map((x) => `Enter "${sampleValue(x)}" in ${nameOf(x)}`), `Press ${f.submit}`, f.password ? 'The signed-in home screen is shown' : 'A confirmation is shown and the data is saved'], risk: 'high', why: `a ${kind}` });
            for (const r of fill.filter((x) => x.required).slice(0, 4)) out.push({ screen: s.pattern, title: `${where}: ${nameOf(r)} is required`, steps: [`Open ${s.pattern}`, ...fill.filter((x) => x !== r).map((x) => `Enter "${sampleValue(x)}" in ${nameOf(x)}`), `Leave ${nameOf(r)} empty`, `Press ${f.submit}`, `A message says ${nameOf(r)} is required, nothing is sent`], risk: 'medium', why: 'a required field' });
            for (const x of fill.filter((y) => ['email', 'number', 'tel', 'date', 'url'].includes(y.type) || y.pattern).slice(0, 3)) out.push({ screen: s.pattern, title: `${where}: a wrong ${nameOf(x)} is refused`, steps: [`Open ${s.pattern}`, `Enter "${x.type === 'number' ? 'abc' : x.type === 'email' ? 'not-an-email' : 'wrong value'}" in ${nameOf(x)}`, `Press ${f.submit}`, `A message explains what ${nameOf(x)} must be`], risk: 'medium', why: `a ${x.type} field${x.pattern ? ' with a pattern' : ''}` });
            for (const x of fill.filter((y) => y.maxLength && y.maxLength < 1000).slice(0, 2)) out.push({ screen: s.pattern, title: `${where}: ${nameOf(x)} stops at ${x.maxLength} characters`, steps: [`Open ${s.pattern}`, `Enter ${x.maxLength! + 1} characters in ${nameOf(x)}`, `Only ${x.maxLength} are kept`], risk: 'low', why: 'a length limit' });
            if (f.password) out.push({ screen: s.pattern, title: 'Sign-in with a wrong password is refused', steps: [`Open ${s.pattern}`, ...fill.filter((x) => x.type !== 'password').map((x) => `Enter "${sampleValue(x)}" in ${nameOf(x)}`), 'Enter a wrong password', `Press ${f.submit}`, 'An error is shown and the user is not signed in'], risk: 'high', why: 'sign-in' });
        }
        if (!s.forms.length) out.push({ screen: s.pattern, title: `${where} opens and shows its content`, steps: [`Open ${s.pattern}`, `The heading "${where}" is shown`, ...(s.pattern.includes(':id') ? ['The details belong to the item opened'] : s.links > 5 ? ['Its list opens the details of an item'] : [])], risk: s.pattern.includes(':id') ? 'medium' : 'low', why: s.pattern.includes(':id') ? 'a details screen' : 'a screen no test opens' });
    }
    const rank = { high: 0, medium: 1, low: 2 };
    return out.sort((a, b) => rank[a.risk] - rank[b.risk]);
}

/** The chosen ideas as a test plan the mission (and the person) reads. */
export function planText(app: string, ideas: TestIdea[]): string {
    return [`Test plan for ${app} (from its map: screens no test opens yet)`, '', ...ideas.map((i, k) => `${k + 1}. [${i.risk}] ${i.title} (${i.screen})\n${i.steps.map((s) => `   - ${s}`).join('\n')}`)].join('\n');
}
