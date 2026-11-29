/**
 * Production monitors: the same checks the tests make, on a schedule, against a live environment.
 *   page        a browser opens an address, checks the answer (status, a text on the page, how long it took)
 *               and measures the page (time to first byte, first and largest paint, layout shift)
 *   scenarios   framework scenarios (tags, features or names) run as in a test run
 * Each check is kept (the last 30 days); the board shows uptime, response times and incidents. An alert goes to a
 * Teams / Slack / webhook address (a Studio secret or {env:NAME}) after N failed checks in a row (default 2: one
 * failure is often the network), and once more when the monitor recovers.
 * The monitors are the team's (.cs-studio/monitors.json, committed); they run while the Studio is open, or without
 * it: `cs-test-studio monitor` on a server (the Studio then leaves them to it and shows its results).
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';

export type MonitorKind = 'page' | 'scenarios';
export interface MonitorDef {
    id: string;
    name: string;
    kind: MonitorKind;
    project: string;
    env: string;
    everyMinutes: number;
    enabled: boolean;
    /** page: the address, and what makes it a pass. */
    page?: { url: string; expectStatus?: number; expectText?: string; maxMs?: number };
    /** scenarios: what to run (as in Run tests). */
    scenarios?: { tags?: string; features?: string[]; names?: string[] };
    /** Alert: kind and where (a Studio secret name or {env:NAME} with the webhook address). */
    alert?: { kind: 'teams' | 'slack' | 'webhook'; secret: string; after?: number };
}
export interface CheckResult {
    at: string;
    ok: boolean;
    ms: number;
    /** Why it failed (the first reason). */
    error?: string;
    status?: number;
    vitals?: { ttfb?: number; fcp?: number; lcp?: number; cls?: number };
    /** scenarios: the counts and the failed ones. */
    passed?: number; failed?: number; failures?: string[];
    /** A screenshot of a failed page check (file name in the monitor's folder). */
    shot?: string;
    alert?: string;
}

export const MONITORS_FILE = '.cs-studio/monitors.json';
export const KEEP_DAYS = 30;

export function readMonitorDefs(repoRoot: string): MonitorDef[] {
    try { const j = JSON.parse(fs.readFileSync(path.join(repoRoot, MONITORS_FILE), 'utf8')); return Array.isArray(j.monitors) ? j.monitors : []; } catch { return []; }
}
export function writeMonitorDefs(repoRoot: string, list: MonitorDef[]): void {
    const f = path.join(repoRoot, MONITORS_FILE);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `${JSON.stringify({ monitors: list }, null, 2)}\n`);
}

/** A monitor as given by a person or a file: checked, nothing taken silently. */
export function validMonitor(x: unknown, projects: string[]): MonitorDef {
    const o = (x ?? {}) as Record<string, unknown>;
    const name = String(o.name ?? '').trim();
    if (!name || name.length > 120) throw new Error('Give the monitor a name.');
    const kind = o.kind === 'scenarios' ? 'scenarios' : o.kind === 'page' ? 'page' : null;
    if (!kind) throw new Error('kind: page or scenarios.');
    const project = String(o.project ?? '');
    if (!projects.includes(project)) throw new Error(`No framework project "${project}".`);
    const env = String(o.env ?? '');
    if (!/^[\w.-]{1,40}$/.test(env)) throw new Error('Choose the environment.');
    const every = Number(o.everyMinutes);
    if (!Number.isInteger(every) || every < 1 || every > 7 * 24 * 60) throw new Error('Every: whole minutes, 1 to 10080.');
    const d: MonitorDef = { id: /^[a-z0-9]{4,20}$/.test(String(o.id ?? '')) ? String(o.id) : Date.now().toString(36), name, kind, project, env, everyMinutes: every, enabled: o.enabled !== false };
    if (kind === 'page') {
        const p = (o.page ?? {}) as Record<string, unknown>;
        const url = String(p.url ?? '').trim();
        try { if (!/^https?:$/.test(new URL(url).protocol)) throw new Error(); } catch { throw new Error('The page monitor needs an http(s) address.'); }
        d.page = { url, ...(Number(p.expectStatus) ? { expectStatus: Number(p.expectStatus) } : {}), ...(String(p.expectText ?? '').trim() ? { expectText: String(p.expectText).trim().slice(0, 300) } : {}), ...(Number(p.maxMs) > 0 ? { maxMs: Math.min(600_000, Number(p.maxMs)) } : {}) };
    } else {
        const s = (o.scenarios ?? {}) as Record<string, unknown>;
        const tags = String(s.tags ?? '').trim();
        const features = Array.isArray(s.features) ? s.features.map(String).filter(Boolean).slice(0, 50) : [];
        const names = Array.isArray(s.names) ? s.names.map(String).filter(Boolean).slice(0, 50) : [];
        if (!tags && !features.length && !names.length) throw new Error('Choose what the monitor runs: tags, features or scenarios.');
        d.scenarios = { ...(tags ? { tags } : {}), ...(features.length ? { features } : {}), ...(names.length ? { names } : {}) };
        if (every < 5) throw new Error('A scenarios monitor runs at most every 5 minutes.');
    }
    if (o.alert && typeof o.alert === 'object') {
        const a = o.alert as Record<string, unknown>;
        const secret = String(a.secret ?? '').trim();
        if (secret) {
            if (!/^(\{env:[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][\w]{0,100})$/.test(secret)) throw new Error('Alert: the name of a Studio secret or {env:NAME} holding the webhook address (never the address itself: the file is committed).');
            d.alert = { kind: a.kind === 'slack' ? 'slack' : a.kind === 'webhook' ? 'webhook' : 'teams', secret, after: Math.max(1, Math.min(10, Number(a.after) || 2)) };
        }
    }
    return d;
}

// ---- The checks ------------------------------------------------------------------------------------------------

const VITALS = `(() => { const v = window.__csMon = { cls: 0 };
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) v.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === 'first-contentful-paint') v.fcp = e.startTime; }).observe({ type: 'paint', buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) v.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
  } catch (e) { /* an older browser */ } })();`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function checkPage(pw: any, p: NonNullable<MonitorDef['page']>, o: { shotFile?: string; proxy?: { server: string; bypass?: string }; ignoreHttpsErrors?: boolean; timeoutMs?: number } = {}): Promise<CheckResult> {
    const at = new Date().toISOString();
    const t0 = Date.now();
    const browser = await pw.chromium.launch({ headless: true, ...(o.proxy ? { proxy: o.proxy } : {}), ...(process.env.CS_BROWSER_EXECUTABLE ? { executablePath: process.env.CS_BROWSER_EXECUTABLE } : {}) });
    try {
        const ctx = await browser.newContext({ ignoreHTTPSErrors: !!o.ignoreHttpsErrors });
        await ctx.addInitScript(VITALS);
        const page = await ctx.newPage();
        let res;
        try { res = await page.goto(p.url, { waitUntil: 'load', timeout: o.timeoutMs ?? 60_000 }); }
        catch (e) { return { at, ok: false, ms: Date.now() - t0, error: (e as Error).message.split('\n')[0] }; }
        const status = res?.status() ?? 0;
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
        const ms = Date.now() - t0;
        const vitals = await page.evaluate(`(() => { const v = window.__csMon || {}; const n = performance.getEntriesByType('navigation')[0]; return { ttfb: n ? Math.round(n.responseStart) : undefined, fcp: v.fcp && Math.round(v.fcp), lcp: v.lcp && Math.round(v.lcp), cls: Math.round((v.cls || 0) * 1000) / 1000 }; })()`).catch(() => undefined) as CheckResult['vitals'];
        let error: string | undefined;
        if (p.expectStatus ? status !== p.expectStatus : status >= 400 || status === 0) error = `HTTP ${status}${p.expectStatus ? ` (expected ${p.expectStatus})` : ''}`;
        else if (p.expectText) {
            const text = await page.evaluate('document.body ? document.body.innerText : ""').catch(() => '') as string;
            if (!text.toLowerCase().includes(p.expectText.toLowerCase())) error = `"${p.expectText}" is not on the page`;
        }
        if (!error && p.maxMs && ms > p.maxMs) error = `took ${ms} ms (at most ${p.maxMs})`;
        let shot: string | undefined;
        if (error && o.shotFile) { try { await page.screenshot({ path: o.shotFile, fullPage: false }); shot = path.basename(o.shotFile); } catch { /* no screenshot */ } }
        return { at, ok: !error, ms, status, ...(vitals ? { vitals } : {}), ...(error ? { error } : {}), ...(shot ? { shot } : {}) };
    } finally { await browser.close().catch(() => undefined); }
}

/** Framework scenarios, run as in Run tests (the project's framework, its config and the given secrets). */
export async function checkScenarios(o: { root: string; def: MonitorDef; env: Record<string, string>; build: (d: MonitorDef) => { script: string; args: string[]; env: Record<string, string> }; summary: (since: number) => { passed: number; failed: number; failures: string[] } | null; timeoutMs?: number }): Promise<CheckResult> {
    const at = new Date().toISOString();
    const t0 = Date.now();
    const b = o.build(o.def);
    const out: string[] = [];
    const code = await new Promise<number>((resolve) => {
        const child = spawn(process.execPath, [b.script, ...b.args], { cwd: o.root, env: { ...process.env, ...o.env, ...b.env }, stdio: ['ignore', 'pipe', 'pipe'] });
        const t = setTimeout(() => child.kill('SIGTERM'), o.timeoutMs ?? 30 * 60_000);
        child.stdout.on('data', (d: Buffer) => { out.push(d.toString()); if (out.length > 400) out.splice(0, out.length - 400); });
        child.stderr.on('data', (d: Buffer) => { out.push(d.toString()); if (out.length > 400) out.splice(0, out.length - 400); });
        child.on('close', (c) => { clearTimeout(t); resolve(c ?? 1); });
        child.on('error', () => { clearTimeout(t); resolve(1); });
    });
    const ms = Date.now() - t0;
    const s = o.summary(t0);
    if (!s) return { at, ok: false, ms, error: `The run gave no results (exit code ${code}). ${out.join('').trim().split('\n').slice(-3).join(' ').slice(0, 300)}` };
    const ok = s.failed === 0 && s.passed > 0;
    return { at, ok, ms, passed: s.passed, failed: s.failed, ...(s.failures.length ? { failures: s.failures.slice(0, 10) } : {}), ...(!ok ? { error: s.passed + s.failed === 0 ? 'No scenario ran.' : `${s.failed} scenario${s.failed === 1 ? '' : 's'} failed: ${s.failures.slice(0, 3).join(', ')}` } : {}) };
}

// ---- Results, uptime, incidents -------------------------------------------------------------------------------

export class MonitorResults {
    constructor(private dir: string) {}
    folder(id: string) { if (!/^[a-z0-9]{4,20}$/.test(id)) throw new Error('Unknown monitor.'); return path.join(this.dir, id); }
    add(id: string, r: CheckResult) {
        const d = this.folder(id);
        fs.mkdirSync(d, { recursive: true });
        fs.appendFileSync(path.join(d, 'checks.jsonl'), `${JSON.stringify(r)}\n`);
    }
    list(id: string, sinceMs = KEEP_DAYS * 86_400_000, now = Date.now()): CheckResult[] {
        try {
            return fs.readFileSync(path.join(this.folder(id), 'checks.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) as CheckResult; } catch { return null; } })
                .filter((x): x is CheckResult => !!x && now - Date.parse(x.at) <= sinceMs);
        } catch { return []; }
    }
    /** Checks older than KEEP_DAYS and their screenshots are removed. */
    prune(id: string, now = Date.now()) {
        const d = this.folder(id);
        const keep = this.list(id, KEEP_DAYS * 86_400_000, now);
        try { fs.writeFileSync(path.join(d, 'checks.jsonl'), keep.map((x) => JSON.stringify(x)).join('\n') + (keep.length ? '\n' : '')); } catch { return; }
        const shots = new Set(keep.map((x) => x.shot).filter(Boolean));
        for (const f of fs.readdirSync(d)) if (f.endsWith('.png') && !shots.has(f)) fs.rmSync(path.join(d, f), { force: true });
    }
    remove(id: string) { fs.rmSync(this.folder(id), { recursive: true, force: true }); }
}

const pct = (xs: number[], p: number) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };

/** Uptime and response times over a period, and the incidents (failures in a row) in it. */
export function monitorStats(checks: CheckResult[], periodMs: number, now = Date.now()) {
    const xs = checks.filter((c) => now - Date.parse(c.at) <= periodMs);
    const ok = xs.filter((c) => c.ok);
    const incidents: Array<{ from: string; to?: string; checks: number; error: string }> = [];
    let open: (typeof incidents)[number] | null = null;
    for (const c of [...xs].sort((a, b) => a.at.localeCompare(b.at))) {
        if (!c.ok) { if (!open) { open = { from: c.at, checks: 0, error: c.error ?? 'failed' }; incidents.push(open); } open.checks++; }
        else if (open) { open.to = c.at; open = null; }
    }
    return {
        checks: xs.length,
        uptime: xs.length ? Math.round((ok.length / xs.length) * 10000) / 100 : null,
        p50: pct(ok.map((c) => c.ms), 50), p95: pct(ok.map((c) => c.ms), 95),
        lcpP75: pct(ok.map((c) => c.vitals?.lcp).filter((v): v is number => typeof v === 'number'), 75) || undefined,
        incidents: incidents.reverse(),
    };
}

/** Failed checks in a row at the end (the current streak). */
export const failingStreak = (checks: CheckResult[]) => { let n = 0; for (let i = checks.length - 1; i >= 0 && !checks[i].ok; i--) n++; return n; };

/** What to say after this check: an alert at the Nth failure in a row, a recovery after an alerted outage, else nothing. */
export function alertFor(def: MonitorDef, before: CheckResult[], now: CheckResult): string | null {
    const after = def.alert?.after ?? 2;
    const streak = now.ok ? 0 : failingStreak(before) + 1;
    if (!now.ok && streak === after) return `❌ ${def.name} is failing (${streak} checks in a row, ${def.env}): ${now.error ?? 'failed'}`;
    if (now.ok && failingStreak(before) >= after) return `✅ ${def.name} recovered (${def.env}) after ${failingStreak(before)} failed checks.`;
    return null;
}

/** The alert to a Teams / Slack / webhook address. */
export function postAlert(url: string, kind: 'teams' | 'slack' | 'webhook', text: string, def: MonitorDef): Promise<string> {
    const body = JSON.stringify(kind === 'webhook' ? { monitor: def.name, env: def.env, text } : { text });
    return new Promise((resolve) => {
        let u: URL;
        try { u = new URL(url); } catch { resolve('The alert address is not a URL.'); return; }
        const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', timeout: 15_000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve((res.statusCode ?? 0) < 300 ? `Alert sent (${res.statusCode}).` : `The alert was refused: HTTP ${res.statusCode}.`)); });
        req.on('timeout', () => req.destroy(new Error('no answer in 15 s')));
        req.on('error', (e) => resolve(`The alert was not sent: ${e.message}`));
        req.end(body);
    });
}

// ---- The scheduler ---------------------------------------------------------------------------------------------

export interface SchedulerDeps {
    repoRoot: string;
    results: MonitorResults;
    run: (d: MonitorDef, shotFile: string) => Promise<CheckResult>;
    webhook: (d: MonitorDef) => string | undefined;
    now?: () => number;
    log?: (text: string) => void;
}

/** Runs the due monitors (one at a time per monitor), keeps each check, alerts. */
export class MonitorScheduler {
    private busy = new Set<string>();
    private timer?: NodeJS.Timeout;
    constructor(private d: SchedulerDeps) {}
    isBusy(id: string) { return this.busy.has(id); }
    async runNow(def: MonitorDef): Promise<CheckResult> {
        if (this.busy.has(def.id)) throw new Error('It is running.');
        this.busy.add(def.id);
        try {
            const before = this.d.results.list(def.id, KEEP_DAYS * 86_400_000, (this.d.now ?? Date.now)());
            const folder = this.d.results.folder(def.id);
            fs.mkdirSync(folder, { recursive: true });
            let r: CheckResult;
            try { r = await this.d.run(def, path.join(folder, `${Date.now()}.png`)); }
            catch (e) { r = { at: new Date().toISOString(), ok: false, ms: 0, error: (e as Error).message.split('\n')[0] }; }
            const text = def.alert ? alertFor(def, before, r) : null;
            if (text) {
                const url = this.d.webhook(def);
                r.alert = url ? await postAlert(url, def.alert!.kind, text, def) : `No alert address: ${def.alert!.secret} is not set.`;
            }
            this.d.results.add(def.id, r);
            this.d.log?.(`${def.name}: ${r.ok ? 'ok' : `FAILED (${r.error})`} in ${r.ms} ms${r.alert ? ` · ${r.alert}` : ''}`);
            return r;
        } finally { this.busy.delete(def.id); }
    }
    /** The monitors due now (enabled, their interval passed since their last check). */
    due(now = (this.d.now ?? Date.now)()): MonitorDef[] {
        return readMonitorDefs(this.d.repoRoot).filter((m) => {
            if (!m.enabled || this.busy.has(m.id)) return false;
            const last = this.d.results.list(m.id, KEEP_DAYS * 86_400_000, now).pop();
            return !last || now - Date.parse(last.at) >= m.everyMinutes * 60_000;
        });
    }
    tick() { for (const m of this.due()) void this.runNow(m).catch(() => undefined); }
    start(everyMs = 30_000) { this.timer = setInterval(() => this.tick(), everyMs); this.timer.unref?.(); this.tick(); }
    stop() { if (this.timer) clearInterval(this.timer); }
}

/** A background `cs-test-studio monitor` holds this lock while it runs the monitors (the Studio then only shows them). */
export const monitorLock = (resultsDir: string) => path.join(resultsDir, 'scheduler.lock');
export function backgroundMonitor(resultsDir: string): { pid: number; since: string } | null {
    try {
        const l = JSON.parse(fs.readFileSync(monitorLock(resultsDir), 'utf8')) as { pid: number; since: string };
        if (!Number.isInteger(l.pid) || l.pid === process.pid) return null;
        process.kill(l.pid, 0);
        return l;
    } catch { return null; }
}

/** How a monitor's check runs, in the Studio and in `cs-test-studio monitor` alike. */
export function monitorRunner(o: {
    root: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    loadPw: () => any;
    /** Environment for a scenarios check: the secrets as a test run gets them. */
    secretEnv: (d: MonitorDef) => Record<string, string>;
    reportDirs?: () => string[];
    proxy?: () => { server: string; bypass?: string } | undefined;
}): (d: MonitorDef, shotFile: string) => Promise<CheckResult> {
    // Loaded when needed (the runner reads the framework's files).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const r = require('../run/runner') as typeof import('../run/runner');
    return async (d, shotFile) => {
        if (d.kind === 'page') return checkPage(o.loadPw(), d.page!, { shotFile, ...(o.proxy?.() ? { proxy: o.proxy!()! } : {}) });
        let before = new Map<string, number>();
        return checkScenarios({
            root: o.root, def: d, env: o.secretEnv(d),
            build: (m) => {
                const { script } = r.frameworkCli(o.root);
                const req = { project: m.project, env: m.env, headless: true, ...(m.scenarios?.tags ? { tags: m.scenarios.tags } : {}), ...(m.scenarios?.features?.length ? { features: m.scenarios.features } : {}), ...(m.scenarios?.names?.length ? { scenarios: m.scenarios.names } : {}) };
                before = r.snapshotReports(o.root, o.reportDirs?.() ?? []);
                return { script, args: r.buildArgs(req, { scenariosFlag: r.frameworkReadsScenarios(script) }), env: r.runEnvOf(req) };
            },
            summary: (since) => {
                const s = r.findResults(o.root, since, before, o.reportDirs?.() ?? []);
                if (!s) return null;
                return { passed: s.passed, failed: s.failed, failures: s.scenarios.filter((x) => x.status === 'failed' || x.status === 'broken').map((x) => x.name) };
            },
        });
    };
}
