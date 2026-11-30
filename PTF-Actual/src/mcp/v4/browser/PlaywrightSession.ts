import type { Browser, BrowserContext, Page } from '@playwright/test';
import { v4Error } from '../runtime/typed-errors';

/** Lazy import — @playwright/test holds the event loop open at module load,
 *  which prevents the MCP stdio server from being idle-runnable. */
async function importChromium(): Promise<typeof import('@playwright/test').chromium> {
    const mod = await import('@playwright/test');
    return mod.chromium;
}

export interface SessionOptions {
    headless?: boolean;
    slowMoMs?: number;
    ignoreHttpsErrors?: boolean;
    viewport?: { width: number; height: number };
    defaultTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export class PlaywrightSession {
    private browser: Browser | null = null;
    private context: BrowserContext | null = null;
    private page: Page | null = null;
    private lastActivityMs = Date.now();

    constructor(private readonly opts: SessionOptions = {}) {}

    async start(): Promise<void> {
        if (this.browser) return;
        const chromium = await importChromium();
        this.browser = await chromium.launch({
            headless: this.opts.headless === true,
            slowMo: this.opts.headless === true ? 0 : (this.opts.slowMoMs ?? 200),
        });
        this.context = await this.browser.newContext({
            ignoreHTTPSErrors: this.opts.ignoreHttpsErrors === true,
            viewport: this.opts.viewport ?? { width: 1440, height: 900 },
        });
        this.page = await this.context.newPage();
        this.page.setDefaultTimeout(this.opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
        this.lastActivityMs = Date.now();
    }

    async stop(): Promise<void> {
        try { await this.context?.close(); } catch { /* ignore */ }
        try { await this.browser?.close(); } catch { /* ignore */ }
        this.page = null;
        this.context = null;
        this.browser = null;
    }

    getPage(): Page {
        if (!this.page) throw v4Error('browser-unavailable', 'Browser session not started', 'runId');
        this.lastActivityMs = Date.now();
        return this.page;
    }

    isStarted(): boolean {
        return this.browser !== null && this.page !== null;
    }

    lastActivity(): number {
        return this.lastActivityMs;
    }

    async navigate(url: string): Promise<void> {
        const page = this.getPage();
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        try {
            await page.waitForLoadState('networkidle', { timeout: 5000 });
        } catch { /* fine — SPAs may never idle */ }
    }

    async screenshot(destAbs: string): Promise<void> {
        if (!this.page) return;
        const { mkdirSync } = await import('fs');
        const { dirname } = await import('path');
        try {
            mkdirSync(dirname(destAbs), { recursive: true });
            await this.page.screenshot({ path: destAbs, fullPage: true });
        } catch { /* screenshot failure non-fatal */ }
    }
}

const SESSIONS = new Map<string, PlaywrightSession>();

export async function getOrStartSession(runId: string, opts: SessionOptions = {}): Promise<PlaywrightSession> {
    let sess = SESSIONS.get(runId);
    if (!sess) {
        sess = new PlaywrightSession(opts);
        await sess.start();
        SESSIONS.set(runId, sess);
    } else if (!sess.isStarted()) {
        await sess.start();
    }
    return sess;
}

export async function stopSession(runId: string): Promise<boolean> {
    const sess = SESSIONS.get(runId);
    if (!sess) return false;
    await sess.stop();
    SESSIONS.delete(runId);
    return true;
}

export function hasSession(runId: string): boolean {
    return SESSIONS.has(runId);
}

/** Test-only. */
export function _clearAllSessions(): void {
    for (const s of SESSIONS.values()) {
        void s.stop();
    }
    SESSIONS.clear();
}

export function _injectSession(runId: string, sess: PlaywrightSession): void {
    SESSIONS.set(runId, sess);
}
