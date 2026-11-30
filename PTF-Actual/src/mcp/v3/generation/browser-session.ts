/**
 * Native Playwright session for the generate-from-story mega-tool.
 *
 * Uses the framework's existing @playwright/test dependency — no MCP round-trips.
 * Handles auto-login for known demo apps + configurable credentials.
 */

import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';

/**
 * Known public demo apps — bake in URL + credentials + a keyword→screen-URL map
 * so users can smoke-test without setup. The screenMap lets the mega-tool navigate
 * to the RIGHT screen after login when the user only provides a projectName +
 * storyId — it matches keywords in the story title to a target URL.
 */
export const DEMO_APP_DEFAULTS: Record<string, {
    baseUrl: string;
    loginUrl: string;
    username: string;
    password: string;
    usernameSelector: string;
    passwordSelector: string;
    submitSelector: string;
    /** After-login URL if no story-keyword matches. */
    dashboardUrl: string;
    /** Keyword → path map for post-login navigation. First match wins (case-insensitive substring). */
    screenMap: Array<{ keywords: string[]; path: string }>;
}> = {
    orangehrm: {
        baseUrl: 'https://opensource-demo.orangehrmlive.com',
        loginUrl: 'https://opensource-demo.orangehrmlive.com/web/index.php/auth/login',
        username: 'Admin',
        password: 'admin123',
        usernameSelector: 'input[name="username"]',
        passwordSelector: 'input[name="password"]',
        submitSelector: 'button[type="submit"]',
        dashboardUrl: 'https://opensource-demo.orangehrmlive.com/web/index.php/dashboard/index',
        screenMap: [
            { keywords: ['add employee', 'new employee', 'onboard'], path: '/web/index.php/pim/addEmployee' },
            { keywords: ['employee list', 'employees list', 'find employee', 'search employee'], path: '/web/index.php/pim/viewEmployeeList' },
            { keywords: ['leave list', 'leave request', 'apply leave'], path: '/web/index.php/leave/viewLeaveList' },
            { keywords: ['assign leave'], path: '/web/index.php/leave/assignLeave' },
            { keywords: ['my info', 'personal details'], path: '/web/index.php/pim/viewPersonalDetails/empNumber/1' },
            { keywords: ['recruitment', 'vacancies', 'candidates'], path: '/web/index.php/recruitment/viewCandidates' },
            { keywords: ['admin users', 'user management'], path: '/web/index.php/admin/viewSystemUsers' },
            { keywords: ['time attendance', 'timesheet'], path: '/web/index.php/time/viewMyTimesheet' },
            { keywords: ['dashboard'], path: '/web/index.php/dashboard/index' },
        ],
    },
    saucedemo: {
        baseUrl: 'https://www.saucedemo.com',
        loginUrl: 'https://www.saucedemo.com',
        username: 'standard_user',
        password: 'secret_sauce',
        usernameSelector: '#user-name',
        passwordSelector: '#password',
        submitSelector: '#login-button',
        dashboardUrl: 'https://www.saucedemo.com/inventory.html',
        screenMap: [
            { keywords: ['cart', 'checkout'], path: '/cart.html' },
            { keywords: ['inventory', 'products', 'catalog'], path: '/inventory.html' },
        ],
    },
};

/**
 * Given a story title/description + a known-demo project, pick the best-matching
 * screen URL from the demo's screenMap. Returns null if no match — caller should
 * fall back to dashboardUrl or ask user for explicit targetUrl.
 */
export function inferScreenUrl(projectName: string, storyText: string): string | null {
    const demo = DEMO_APP_DEFAULTS[projectName.toLowerCase()];
    if (!demo) return null;
    const t = storyText.toLowerCase();
    for (const entry of demo.screenMap) {
        for (const kw of entry.keywords) {
            if (t.includes(kw)) return demo.baseUrl + entry.path;
        }
    }
    return null;
}

export interface BrowserSessionOptions {
    /** Headless by default; only false in local debug. */
    headless?: boolean;
    /** Extra CA certs for corporate proxies (env NODE_EXTRA_CA_CERTS). */
    ignoreHttpsErrors?: boolean;
    /** Timeout for individual actions (ms). Default 30_000. */
    timeoutMs?: number;
}

export class BrowserSession {
    private browser: Browser | null = null;
    private context: BrowserContext | null = null;
    private page: Page | null = null;

    constructor(private readonly opts: BrowserSessionOptions = {}) {}

    async start(): Promise<void> {
        // Headed by default — user needs to SEE the app get walked through.
        // Set headless=true explicitly for CI / batch mode.
        this.browser = await chromium.launch({
            headless: this.opts.headless === true,
            slowMo: this.opts.headless === true ? 0 : 250, // small slow-mo so headed run is visible
        });
        this.context = await this.browser.newContext({
            ignoreHTTPSErrors: this.opts.ignoreHttpsErrors === true,
            viewport: { width: 1440, height: 900 },
        });
        this.page = await this.context.newPage();
        this.page.setDefaultTimeout(this.opts.timeoutMs || 30_000);
    }

    /** Save a screenshot of the current page — visual proof for the user. */
    async screenshot(destPath: string): Promise<void> {
        if (!this.page) return;
        try {
            const fs = await import('fs');
            const path = await import('path');
            fs.mkdirSync(path.dirname(destPath), { recursive: true });
            await this.page.screenshot({ path: destPath, fullPage: true });
        } catch { /* screenshot failure is non-fatal */ }
    }

    async stop(): Promise<void> {
        try { await this.context?.close(); } catch { /* ignore */ }
        try { await this.browser?.close(); } catch { /* ignore */ }
        this.page = null;
        this.context = null;
        this.browser = null;
    }

    getPage(): Page {
        if (!this.page) throw new Error('BrowserSession.getPage: session not started');
        return this.page;
    }

    /**
     * Navigate to a URL. Waits for network idle so lazy-loaded elements have a chance.
     */
    async navigate(url: string): Promise<void> {
        await this.getPage().goto(url, { waitUntil: 'domcontentloaded' });
        // Best-effort wait for network idle, capped to save time.
        try {
            await this.getPage().waitForLoadState('networkidle', { timeout: 5000 });
        } catch { /* fine — some SPA apps never truly idle */ }
    }

    /**
     * Perform a demo-app login if the project name maps to a known demo.
     * Returns true if login was attempted (regardless of success).
     */
    async loginIfDemo(projectName: string, overrideCredentials?: { username: string; password: string }): Promise<boolean> {
        const key = projectName.toLowerCase();
        const demo = DEMO_APP_DEFAULTS[key];
        if (!demo) return false;
        await this.navigate(demo.loginUrl);
        const page = this.getPage();
        const creds = overrideCredentials || { username: demo.username, password: demo.password };
        try {
            await page.fill(demo.usernameSelector, creds.username);
            await page.fill(demo.passwordSelector, creds.password);
            await page.click(demo.submitSelector);
            // Wait for URL change (successful login typically redirects away from /auth/login)
            await page.waitForURL(url => !url.pathname.includes('/auth/login'), { timeout: 10_000 });
            return true;
        } catch {
            return false; // login failed; caller can decide whether to proceed
        }
    }

    /** True if the passed name matches a known demo app. */
    static isKnownDemo(projectName: string): boolean {
        return projectName.toLowerCase() in DEMO_APP_DEFAULTS;
    }
}

/**
 * Scan the story text for ALL screen keywords defined in a demo's screenMap.
 * Returns unique matched screens in the order they first appear in the text
 * (so scenario flow order matches the AC order).
 */
export function inferAllScreenUrls(projectName: string, storyText: string): Array<{ path: string; url: string; label: string; keywordMatched: string }> {
    const demo = DEMO_APP_DEFAULTS[projectName.toLowerCase()];
    if (!demo) return [];
    const t = storyText.toLowerCase();
    // Score every screen by earliest keyword match position
    type Hit = { path: string; url: string; label: string; keywordMatched: string; pos: number };
    const hits: Hit[] = [];
    const seenPaths = new Set<string>();
    for (const entry of demo.screenMap) {
        for (const kw of entry.keywords) {
            const pos = t.indexOf(kw);
            if (pos < 0) continue;
            if (seenPaths.has(entry.path)) continue;
            seenPaths.add(entry.path);
            // Derive a page-friendly label from the keyword
            const label = kw
                .split(/\s+/)
                .map(w => w.charAt(0).toUpperCase() + w.slice(1))
                .join('');
            hits.push({
                path: entry.path,
                url: demo.baseUrl + entry.path,
                label,
                keywordMatched: kw,
                pos,
            });
            break; // one match per screen entry
        }
    }
    hits.sort((a, b) => a.pos - b.pos);
    return hits.map(h => ({ path: h.path, url: h.url, label: h.label, keywordMatched: h.keywordMatched }));
}
