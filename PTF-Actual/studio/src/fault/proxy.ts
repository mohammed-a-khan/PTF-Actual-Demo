/**
 * A fault proxy: put it between the application (or the tests) and a real service it depends on, and the service
 * becomes slow, unreliable or broken on purpose, to see how the application copes (timeouts, retries, error pages,
 * circuit breakers). Requests go on to the real service; rules, first match wins, decide what happens to each:
 *   latency     wait before passing it on (with jitter)
 *   error       answer with a status instead (503 by default), the service not called
 *   reset       cut the connection
 *   hang        never answer (the client's time-out shows)
 *   slow body   pass the answer on at so many KB a second
 * Each fault happens for its share of the matching requests (0 to 1). The counts show what was done.
 */
import * as http from 'http';
import * as https from 'https';
import { Transform } from 'stream';

export interface FaultRule {
    /** Which requests: a method (or any) and a path (a glob with *, or /regex/). */
    method?: string;
    path?: string;
    latencyMs?: number; jitterMs?: number;
    error?: { rate: number; status?: number; body?: string };
    resetRate?: number;
    hangRate?: number;
    /** The answer passed on at this many KB a second. */
    bandwidthKbps?: number;
}
export interface FaultProxyDef { id: string; name: string; target: string; port: number; host?: string; rules: FaultRule[]; enabled?: boolean }
export interface FaultStats { requests: number; /** Passed on to the service (delayed or throttled ones too). */ passed: number; delayed: number; errors: number; resets: number; hangs: number; throttled: number; upstreamErrors: number; since: string }

const globRe = (g: string) => (g.startsWith('/') && g.endsWith('/') && g.length > 2 ? new RegExp(g.slice(1, -1)) : new RegExp(`^${g.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*')}$`));
export const ruleMatches = (r: FaultRule, method: string, path: string) => (!r.method || r.method === '*' || r.method.toUpperCase() === method.toUpperCase()) && (!r.path || globRe(r.path).test(path.split('?')[0]));

/** A rule as given: shares between 0 and 1, times within limits. */
export function validRule(x: unknown): FaultRule {
    const o = (x ?? {}) as Record<string, unknown>;
    const share = (v: unknown, f: string) => { if (v === undefined || v === null || v === '') return undefined; const n = Number(v); if (!(n >= 0 && n <= 1)) throw new Error(`${f}: a share from 0 to 1.`); return n; };
    const ms = (v: unknown, f: string, max = 600_000) => { if (v === undefined || v === null || v === '') return undefined; const n = Number(v); if (!(Number.isInteger(n) && n >= 0 && n <= max)) throw new Error(`${f}: whole milliseconds, 0 to ${max}.`); return n; };
    const r: FaultRule = {};
    if (o.method) { const m = String(o.method).toUpperCase(); if (!/^(\*|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(m)) throw new Error('method: GET, POST, … or *'); r.method = m; }
    if (o.path) { const p = String(o.path); try { globRe(p); } catch { throw new Error('path: a glob (/orders/*) or /regex/'); } r.path = p; }
    const lat = ms(o.latencyMs, 'latency'); if (lat) r.latencyMs = lat;
    const jit = ms(o.jitterMs, 'jitter'); if (jit) r.jitterMs = jit;
    const e = o.error && typeof o.error === 'object' ? o.error as Record<string, unknown> : null;
    if (e && share(e.rate, 'error rate')) { const st = Number(e.status ?? 503); if (!(st >= 400 && st <= 599)) throw new Error('error status: 400 to 599.'); r.error = { rate: share(e.rate, 'error rate')!, status: st, ...(e.body ? { body: String(e.body).slice(0, 2000) } : {}) }; }
    const rs = share(o.resetRate, 'reset rate'); if (rs) r.resetRate = rs;
    const hg = share(o.hangRate, 'hang rate'); if (hg) r.hangRate = hg;
    if (o.bandwidthKbps) { const b = Number(o.bandwidthKbps); if (!(b > 0 && b <= 1_000_000)) throw new Error('bandwidth: KB a second.'); r.bandwidthKbps = b; }
    return r;
}

/** A stream passing bytes on at a rate (KB/s). */
function throttle(kbps: number): Transform {
    const perMs = (kbps * 1024) / 1000;
    let budgetAt = Date.now(), sent = 0;
    return new Transform({
        transform(chunk: Buffer, _enc, done) {
            const push = (from: number) => {
                if (from >= chunk.length) { done(); return; }
                const piece = chunk.subarray(from, from + Math.max(1, Math.floor(perMs * 50)));
                this.push(piece);
                sent += piece.length;
                const due = budgetAt + sent / perMs;
                setTimeout(() => push(from + piece.length), Math.max(0, due - Date.now()));
            };
            if (Date.now() - budgetAt > 1000) { budgetAt = Date.now(); sent = 0; }
            push(0);
        },
    });
}

export class FaultProxy {
    private server?: http.Server;
    readonly stats: FaultStats = { requests: 0, passed: 0, delayed: 0, errors: 0, resets: 0, hangs: 0, throttled: 0, upstreamErrors: 0, since: new Date().toISOString() };
    private hung = new Set<http.ServerResponse>();
    constructor(public def: FaultProxyDef, private rand: () => number = Math.random) {}
    get address() { return `http://${this.def.host ?? '127.0.0.1'}:${this.port}`; }
    port = 0;

    async start(): Promise<number> {
        const target = new URL(this.def.target);
        if (!/^https?:$/.test(target.protocol)) throw new Error('The service behind the proxy: an http(s) address.');
        this.server = http.createServer((req, res) => this.handle(req, res, target));
        await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(this.def.port, this.def.host ?? '127.0.0.1', () => resolve()); });
        this.port = (this.server.address() as { port: number }).port;
        return this.port;
    }
    async stop(): Promise<void> {
        for (const r of this.hung) r.destroy();
        this.hung.clear();
        await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
        this.server?.closeAllConnections?.();
    }

    private handle(req: http.IncomingMessage, res: http.ServerResponse, target: URL) {
        this.stats.requests++;
        const rule = this.def.rules.find((r) => ruleMatches(r, req.method ?? 'GET', req.url ?? '/')) ?? {};
        const roll = () => this.rand();
        if (rule.resetRate && roll() < rule.resetRate) { this.stats.resets++; req.socket.destroy(); return; }
        if (rule.hangRate && roll() < rule.hangRate) { this.stats.hangs++; this.hung.add(res); res.on('close', () => this.hung.delete(res)); req.resume(); return; }
        if (rule.error && roll() < rule.error.rate) {
            this.stats.errors++;
            req.resume();
            res.writeHead(rule.error.status ?? 503, { 'Content-Type': 'application/json', 'X-Fault-Proxy': 'error' });
            res.end(rule.error.body ?? JSON.stringify({ error: 'Injected by the fault proxy' }));
            return;
        }
        const wait = (rule.latencyMs ?? 0) + (rule.jitterMs ? Math.floor(roll() * rule.jitterMs) : 0);
        if (wait) this.stats.delayed++;
        setTimeout(() => {
            const base = target.pathname.replace(/\/$/, '');
            const mod = target.protocol === 'https:' ? https : http;
            const headers = { ...req.headers, host: target.host };
            const up = mod.request({ protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, method: req.method, path: `${base}${req.url}`, headers }, (ur) => {
                res.writeHead(ur.statusCode ?? 502, ur.headers);
                if (rule.bandwidthKbps) { this.stats.throttled++; ur.pipe(throttle(rule.bandwidthKbps)).pipe(res); } else ur.pipe(res);
                this.stats.passed++;
            });
            up.on('error', (e) => { this.stats.upstreamErrors++; if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end(`The service behind the fault proxy cannot be reached: ${e.message}`); } else res.destroy(); });
            req.pipe(up);
        }, wait);
    }
}
