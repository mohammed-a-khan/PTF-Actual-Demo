/**
 * Browser adapter for MCP v2. Wraps Playwright with a small typed surface
 * that mode files use for XPath probing and element inspection. Optimised
 * for the FEW things `crawl` and `heal` actually need — not a general
 * Playwright API surface.
 *
 * Why not use CSBrowserManager directly?
 *   - CSBrowserManager is the framework's runtime driver — it manages full
 *     scenario contexts, video, tracing, HAR, download capture, ...
 *   - Modes need something surgical: "launch, go to a URL, probe an XPath,
 *     take a snapshot, close." No scenario context, no reporter side-effects.
 *   - Mock-testable — real Playwright is not needed in unit tests.
 *
 * Real Playwright import is DEFERRED to the concrete adapter; the interface
 * has no `@playwright/test` type dependencies, so this file compiles even
 * when the mock is the only variant loaded.
 *
 * @module mcp/v2/adapters/CSBrowserAdapter
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BrowserAdapter {
    /** Launch a new browser page. Returns a session id used by subsequent calls. */
    launch(opts?: LaunchOptions): Promise<string>;

    /** Navigate an existing session to a URL. Waits for load. */
    navigate(sessionId: string, url: string): Promise<void>;

    /**
     * Probe an XPath: does it match anything? If so, how many, and what are their
     * accessible role/name attributes? Never throws — returns {found:false} on miss.
     */
    probeXPath(sessionId: string, xpath: string): Promise<XPathProbeResult>;

    /**
     * Snapshot the current page's interactable elements. Returns a structured
     * list every element the crawler cares about (inputs, buttons, links,
     * headers) with their accessible attributes + a best-guess XPath.
     */
    snapshot(sessionId: string): Promise<PageSnapshot>;

    /** Close a session. Idempotent — closing an unknown session is a no-op. */
    close(sessionId: string): Promise<void>;
}

export interface LaunchOptions {
    /** Default: headless. Set false for local debugging. */
    headed?: boolean;
    /** Viewport width. Default 1280. */
    width?: number;
    /** Viewport height. Default 800. */
    height?: number;
    /** Per-nav navigation timeout ms. Default 30000. */
    navigationTimeoutMs?: number;
}

export interface XPathProbeResult {
    /** True iff at least one element matches. */
    found: boolean;
    /** How many elements matched (0 when not found). */
    count: number;
    /** For the first match: role, accessible name, tag, visible flag. Absent when not found. */
    firstMatch?: {
        tag: string;
        role: string;
        accessibleName: string;
        visible: boolean;
    };
}

export interface PageSnapshot {
    /** URL the page settled on (after any redirects). */
    url: string;
    /** Page title. */
    title: string;
    /** Interactable elements the crawler cares about. */
    elements: SnapshotElement[];
    /** Detected page headers (h1/h2 text) to help the mode name the page. */
    headers: string[];
}

export interface SnapshotElement {
    /** HTML tag name lowercased. */
    tag: string;
    /** WAI-ARIA role (or the implicit one for the tag). */
    role: string;
    /** Accessible name — from label/aria-label/textContent per WAI-ARIA rules. */
    accessibleName: string;
    /** Best-guess XPath — prioritises id, then unique attributes, then position. */
    xpath: string;
    /** Best-guess CSS selector — alternative to XPath. */
    cssSelector: string;
    /** True iff the element is visible in the viewport (offsetParent != null). */
    visible: boolean;
    /** True iff the element is disabled. */
    disabled: boolean;
    /** Coarse element category — helps the mode group elements into semantic buckets. */
    category: 'text-input' | 'button' | 'link' | 'checkbox' | 'radio' | 'select' | 'header' | 'label' | 'other';
}

// ---------------------------------------------------------------------------
// Real adapter — lazy-loads Playwright only when launch() is called
// ---------------------------------------------------------------------------

export interface CSBrowserAdapterOptions {
    /** Chromium browser type override for testing. Default: real Playwright import. */
    browserTypeLoader?: () => Promise<any>;
}

export class CSBrowserAdapter implements BrowserAdapter {
    private readonly sessions = new Map<string, { browser: any; context: any; page: any }>();
    private readonly loadBrowserType: () => Promise<any>;
    private nextId = 1;

    constructor(opts: CSBrowserAdapterOptions = {}) {
        this.loadBrowserType = opts.browserTypeLoader ?? defaultBrowserTypeLoader;
    }

    async launch(opts: LaunchOptions = {}): Promise<string> {
        const chromium = await this.loadBrowserType();
        const browser = await chromium.launch({ headless: !opts.headed });
        const context = await browser.newContext({
            viewport: { width: opts.width ?? 1280, height: opts.height ?? 800 },
        });
        context.setDefaultNavigationTimeout(opts.navigationTimeoutMs ?? 30_000);
        const page = await context.newPage();
        const sid = `bsess-${this.nextId++}`;
        this.sessions.set(sid, { browser, context, page });
        return sid;
    }

    async navigate(sessionId: string, url: string): Promise<void> {
        const s = this.mustSession(sessionId);
        await s.page.goto(url, { waitUntil: 'domcontentloaded' });
    }

    async probeXPath(sessionId: string, xpath: string): Promise<XPathProbeResult> {
        const s = this.mustSession(sessionId);
        const locator = s.page.locator(`xpath=${xpath}`);
        const count = await locator.count();
        if (count === 0) return { found: false, count: 0 };
        const first = locator.first();
        const [tag, role, accessibleName, visible] = await Promise.all([
            first.evaluate((el: any) => (el.tagName || '').toLowerCase()),
            first.getAttribute('role').then((r: string | null) => r ?? ''),
            first.evaluate((el: any) => {
                const attrs = ['aria-label', 'aria-labelledby', 'title', 'name'];
                for (const a of attrs) {
                    const v = el.getAttribute?.(a);
                    if (v) return String(v);
                }
                const text = el.textContent?.trim();
                return text ? String(text).slice(0, 120) : '';
            }),
            first.isVisible(),
        ]);
        return { found: true, count, firstMatch: { tag, role, accessibleName, visible } };
    }

    async snapshot(sessionId: string): Promise<PageSnapshot> {
        const s = this.mustSession(sessionId);
        const url = s.page.url();
        const title = await s.page.title();
        // Real DOM extraction — runs inside the browser page. Kept as one giant
        // in-page function passed as a string so it doesn't need Node imports and
        // can be updated without redeploying the extension host.
        const raw = await s.page.evaluate(EXTRACT_IN_BROWSER_SCRIPT);
        return {
            url,
            title,
            elements: (raw?.elements ?? []) as SnapshotElement[],
            headers: (raw?.headers ?? []) as string[],
        };
    }

    async close(sessionId: string): Promise<void> {
        const s = this.sessions.get(sessionId);
        if (!s) return;
        try { await s.context.close(); } catch { /* ignore */ }
        try { await s.browser.close(); } catch { /* ignore */ }
        this.sessions.delete(sessionId);
    }

    private mustSession(sessionId: string): { browser: any; context: any; page: any } {
        const s = this.sessions.get(sessionId);
        if (!s) throw new Error(`CSBrowserAdapter: unknown session '${sessionId}'`);
        return s;
    }
}

async function defaultBrowserTypeLoader(): Promise<any> {
    // Framework already depends on @playwright/test; using its chromium.
    // Lazy require so unit tests without Playwright installed don't fail at import.
    const pwt = require('@playwright/test');
    return pwt.chromium;
}

// ---------------------------------------------------------------------------
// In-memory adapter — deterministic canned responses for tests
// ---------------------------------------------------------------------------

export interface InMemoryBrowserSeed {
    /** URL → PageSnapshot map. `navigate` sets the "current" snapshot to the seeded one. */
    pages?: Record<string, PageSnapshot>;
    /** URL + xpath → probe result. When absent, probe returns `{found:false}`. */
    xpathProbes?: Record<string, XPathProbeResult>;
}

export class CSInMemoryBrowserAdapter implements BrowserAdapter {
    private readonly seed: InMemoryBrowserSeed;
    private readonly sessions = new Map<string, { url: string }>();
    /** Recorded calls for test assertion. */
    public readonly calls: Array<{ op: string; args: Record<string, unknown> }> = [];
    private nextId = 1;

    constructor(seed: InMemoryBrowserSeed = {}) {
        this.seed = seed;
    }

    async launch(): Promise<string> {
        const sid = `mem-bsess-${this.nextId++}`;
        this.sessions.set(sid, { url: 'about:blank' });
        this.calls.push({ op: 'launch', args: { sid } });
        return sid;
    }

    async navigate(sessionId: string, url: string): Promise<void> {
        this.mustSession(sessionId).url = url;
        this.calls.push({ op: 'navigate', args: { sessionId, url } });
    }

    async probeXPath(sessionId: string, xpath: string): Promise<XPathProbeResult> {
        const url = this.mustSession(sessionId).url;
        this.calls.push({ op: 'probeXPath', args: { url, xpath } });
        return this.seed.xpathProbes?.[`${url}::${xpath}`] ?? { found: false, count: 0 };
    }

    async snapshot(sessionId: string): Promise<PageSnapshot> {
        const url = this.mustSession(sessionId).url;
        this.calls.push({ op: 'snapshot', args: { url } });
        return this.seed.pages?.[url] ?? { url, title: '', elements: [], headers: [] };
    }

    async close(sessionId: string): Promise<void> {
        this.sessions.delete(sessionId);
        this.calls.push({ op: 'close', args: { sessionId } });
    }

    private mustSession(sessionId: string): { url: string } {
        const s = this.sessions.get(sessionId);
        if (!s) throw new Error(`CSInMemoryBrowserAdapter: unknown session '${sessionId}'`);
        return s;
    }
}

// ---------------------------------------------------------------------------
// In-browser extraction script — passed to page.evaluate as a function so
// Playwright serialises it into the browser context. Kept ES5-friendly (no
// arrow functions in inner helpers, no optional chaining) so it runs on
// older Chromium builds without transpilation.
//
// Extracts interactable elements (inputs, buttons, links, checkboxes, radios,
// selects, textareas) and headers (h1-h6). Each element gets an accessible
// name via WAI-ARIA rules (aria-label > aria-labelledby > for-label > text),
// a best-guess unique XPath (id > name > attribute-index), a CSS selector,
// and a category classification the crawler mode uses for grouping.
//
// Exported as a string constant so it participates in the .js dist verbatim
// (no need for a build step to serialise a function-body).
// ---------------------------------------------------------------------------

const EXTRACT_IN_BROWSER_SCRIPT = function() {
    // eslint-disable-next-line
    const win: any = (typeof window !== 'undefined') ? window : {};
    const doc: any = win.document;
    if (!doc) return { elements: [], headers: [] };

    function categoryFor(tag: string, type: string, role: string): string {
        const t = (tag || '').toLowerCase();
        const rt = (type || '').toLowerCase();
        if (t === 'input') {
            if (rt === 'checkbox') return 'checkbox';
            if (rt === 'radio') return 'radio';
            return 'text-input';
        }
        if (t === 'textarea') return 'text-input';
        if (t === 'select') return 'select';
        if (t === 'button' || role === 'button') return 'button';
        if (t === 'a' || role === 'link') return 'link';
        if (t === 'label') return 'label';
        if (/^h[1-6]$/.test(t)) return 'header';
        return 'other';
    }

    function accessibleName(el: any): string {
        const aria = el.getAttribute && el.getAttribute('aria-label');
        if (aria) return String(aria).trim().slice(0, 120);
        const labelledby = el.getAttribute && el.getAttribute('aria-labelledby');
        if (labelledby) {
            const target = doc.getElementById(labelledby);
            if (target && target.textContent) return String(target.textContent).trim().slice(0, 120);
        }
        if (el.id) {
            const forLabel = doc.querySelector('label[for="' + String(el.id).replace(/"/g, '\\"') + '"]');
            if (forLabel && forLabel.textContent) return String(forLabel.textContent).trim().slice(0, 120);
        }
        const title = el.getAttribute && el.getAttribute('title');
        if (title) return String(title).trim().slice(0, 120);
        const name = el.getAttribute && el.getAttribute('name');
        if (name) return String(name).trim().slice(0, 120);
        const placeholder = el.getAttribute && el.getAttribute('placeholder');
        if (placeholder) return String(placeholder).trim().slice(0, 120);
        const text = el.textContent;
        return text ? String(text).replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    }

    function bestXpath(el: any): string {
        if (el.id) return "//*[@id='" + String(el.id).replace(/'/g, "\\'") + "']";
        const nm = el.getAttribute && el.getAttribute('name');
        if (nm) {
            const t = (el.tagName || 'input').toLowerCase();
            return "//" + t + "[@name='" + String(nm).replace(/'/g, "\\'") + "']";
        }
        const dt = el.getAttribute && el.getAttribute('data-testid');
        if (dt) return "//*[@data-testid='" + String(dt).replace(/'/g, "\\'") + "']";
        // Fall back to positional xpath.
        const parts: string[] = [];
        let cur: any = el;
        while (cur && cur.nodeType === 1 && cur !== doc.documentElement) {
            const t = (cur.tagName || '').toLowerCase();
            let idx = 1;
            let sib = cur.previousSibling;
            while (sib) {
                if (sib.nodeType === 1 && ((sib as any).tagName || '').toLowerCase() === t) idx++;
                sib = sib.previousSibling;
            }
            parts.unshift(t + '[' + idx + ']');
            cur = cur.parentNode;
        }
        return '/' + parts.join('/');
    }

    function bestCss(el: any): string {
        if (el.id) return '#' + CSS_ESCAPE(String(el.id));
        const nm = el.getAttribute && el.getAttribute('name');
        if (nm) return (el.tagName || '*').toLowerCase() + '[name="' + String(nm).replace(/"/g, '\\"') + '"]';
        const dt = el.getAttribute && el.getAttribute('data-testid');
        if (dt) return '[data-testid="' + String(dt).replace(/"/g, '\\"') + '"]';
        return (el.tagName || '*').toLowerCase();
    }

    function CSS_ESCAPE(s: string): string {
        // Minimal CSS.escape for the ids we're likely to see.
        return s.replace(/([^A-Za-z0-9_-])/g, '\\$1');
    }

    function isVisible(el: any): boolean {
        if (!el.getBoundingClientRect) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const style = win.getComputedStyle ? win.getComputedStyle(el) : null;
        if (style && (style.visibility === 'hidden' || style.display === 'none')) return false;
        return true;
    }

    const SELECTOR = 'input, button, textarea, select, a[href], [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="textbox"]';
    const nodes = Array.prototype.slice.call(doc.querySelectorAll(SELECTOR)).slice(0, 500);
    const elements: SnapshotElement[] = [];
    for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const tag = (el.tagName || '').toLowerCase();
        const role = (el.getAttribute && el.getAttribute('role')) || implicitRole(tag, el);
        const type = (el.getAttribute && el.getAttribute('type')) || '';
        elements.push({
            tag,
            role: role || '',
            accessibleName: accessibleName(el),
            xpath: bestXpath(el),
            cssSelector: bestCss(el),
            visible: isVisible(el),
            disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
            category: categoryFor(tag, type, role || '') as SnapshotElement['category'],
        });
    }

    function implicitRole(tag: string, el: any): string {
        if (tag === 'a' && el.getAttribute('href')) return 'link';
        if (tag === 'button') return 'button';
        if (tag === 'input') {
            const t = (el.getAttribute('type') || '').toLowerCase();
            if (t === 'checkbox') return 'checkbox';
            if (t === 'radio') return 'radio';
            if (t === 'submit' || t === 'button') return 'button';
            return 'textbox';
        }
        if (tag === 'select') return 'combobox';
        if (tag === 'textarea') return 'textbox';
        return '';
    }

    const headers: string[] = [];
    const headerNodes = Array.prototype.slice.call(doc.querySelectorAll('h1, h2, h3, h4, h5, h6')).slice(0, 20);
    for (let i = 0; i < headerNodes.length; i++) {
        const t = headerNodes[i].textContent;
        if (t) headers.push(String(t).replace(/\s+/g, ' ').trim().slice(0, 200));
    }

    return { elements, headers };
} as unknown as () => { elements: SnapshotElement[]; headers: string[] };

