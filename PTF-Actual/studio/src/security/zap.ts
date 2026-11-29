/**
 * OWASP ZAP, when the team runs one (a desktop ZAP, or the zaproxy container in a pipeline): the Studio drives it
 * through its API and brings its alerts in as findings, next to the Studio's own passive checks.
 *   1. open the address through ZAP, 2. spider the site (its links), 3. wait for ZAP's passive rules,
 *   4. only when asked: the active scan (it sends attacks: never on a protected environment, and only with
 *      the person's confirmation), 5. read the alerts for the site.
 * ZAP's API key goes in the X-ZAP-API-Key header (Settings: a Studio secret or {env:NAME}).
 */
import * as http from 'http';
import * as https from 'https';
import type { SecurityFinding, Severity } from './passive';
import { originOf } from './passive';

export interface ZapOptions {
    /** ZAP's API address, e.g. http://127.0.0.1:8080 */
    api: string;
    key?: string;
    target: string;
    spider?: boolean;
    active?: boolean;
    /** Most minutes for the whole scan (ZAP is stopped after that). */
    maxMinutes?: number;
    onStep?: (text: string) => void;
    signal?: AbortSignal;
    /** For tests: how often to ask ZAP how far it is. */
    pollMs?: number;
}

interface ZapAlert { pluginId?: string; alertRef?: string; alert?: string; name?: string; risk?: string; confidence?: string; description?: string; solution?: string; url?: string; method?: string; evidence?: string; param?: string; cweid?: string; wascid?: string; reference?: string; tags?: Record<string, string> }

export function zapClient(api: string, key?: string) {
    const base = new URL(api.trim().replace(/\/+$/, '') + '/');
    return (path: string, params: Record<string, string | number | boolean> = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
        const u = new URL(path.replace(/^\//, ''), base);
        for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.request(u, { method: 'GET', timeout: 60_000, headers: { Accept: 'application/json', ...(key ? { 'X-ZAP-API-Key': key } : {}) } }, (res) => {
            let t = ''; res.setEncoding('utf8'); res.on('data', (c) => { t += c; });
            res.on('end', () => {
                let j: Record<string, unknown> = {};
                try { j = t ? JSON.parse(t) : {}; } catch { /* not JSON */ }
                if ((res.statusCode ?? 0) >= 400) reject(new Error(`ZAP: ${String(j.message ?? j.code ?? `HTTP ${res.statusCode}`)}${res.statusCode === 403 ? ' (the API key is wrong or missing)' : ''}`));
                else resolve(j);
            });
        });
        req.on('timeout', () => req.destroy(new Error('ZAP did not answer in 60 s')));
        req.on('error', (e) => reject(new Error(`ZAP at ${base.host} cannot be reached: ${e.message}`)));
        req.end();
    });
}

const SEV: Record<string, Severity> = { high: 'high', medium: 'medium', low: 'low', informational: 'info' };
const strip = (s = '') => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

/** ZAP's alerts as findings: one per ZAP rule and site, with the places it was seen. */
export function findingsFromZap(alerts: ZapAlert[]): SecurityFinding[] {
    const by = new Map<string, SecurityFinding>();
    for (const a of alerts) {
        const url = a.url ?? '';
        const origin = originOf(url);
        const id = a.pluginId ?? a.alertRef ?? a.alert ?? 'zap';
        const k = `${id}\u0000${origin}`;
        let f = by.get(k);
        if (!f) {
            const owasp = Object.keys(a.tags ?? {}).find((t) => /^OWASP_2021_A\d\d$/.test(t));
            f = { rule: `zap-${id}`, severity: SEV[(a.risk ?? '').toLowerCase()] ?? 'info', title: a.alert ?? a.name ?? 'ZAP alert', why: strip(a.description), fix: strip(a.solution), origin, ...(owasp ? { owasp: owasp.replace(/^OWASP_2021_(A\d\d)$/, '$1:2021') } : {}), ...(Number(a.cweid) > 0 ? { cwe: Number(a.cweid) } : {}), where: [] };
            by.set(k, f);
        }
        if (f.where.length < 20) f.where.push({ url, method: a.method ?? 'GET', ...(a.evidence || a.param ? { evidence: [a.param ? `parameter ${a.param}` : '', a.evidence ? a.evidence.slice(0, 160) : ''].filter(Boolean).join(': ') } : {}), source: `ZAP${a.confidence ? ` (confidence ${a.confidence.toLowerCase()})` : ''}` });
    }
    const rank = (s: Severity) => ['high', 'medium', 'low', 'info'].indexOf(s);
    return [...by.values()].sort((a, b) => rank(a.severity) - rank(b.severity) || a.title.localeCompare(b.title));
}

export async function zapScan(o: ZapOptions): Promise<{ findings: SecurityFinding[]; version: string; alerts: number }> {
    const z = zapClient(o.api, o.key);
    const step = o.onStep ?? (() => undefined);
    const poll = o.pollMs ?? 2000;
    const deadline = Date.now() + Math.max(1, o.maxMinutes ?? 30) * 60_000;
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const version = String((await z('JSON/core/view/version/')).version ?? '?');
    step(`ZAP ${version}: opening ${o.target}`);
    await z('JSON/core/action/accessUrl/', { url: o.target, followRedirects: true });
    const until = async (what: string, status: () => Promise<number>, stop: () => Promise<unknown>) => {
        for (;;) {
            if (o.signal?.aborted) { await stop().catch(() => undefined); throw new Error('Stopped.'); }
            if (Date.now() > deadline) { await stop().catch(() => undefined); step(`${what}: the time limit was reached, ZAP stopped it`); return; }
            const p = await status();
            step(`${what}: ${p}%`);
            if (p >= 100) return;
            await wait(poll);
        }
    };
    if (o.spider !== false) {
        const id = String((await z('JSON/spider/action/scan/', { url: o.target, recurse: true, subtreeOnly: true })).scan ?? '');
        await until('Spider', async () => Number((await z('JSON/spider/view/status/', { scanId: id })).status ?? 100), () => z('JSON/spider/action/stop/', { scanId: id }));
    }
    // ZAP's passive rules run in the background on everything it saw.
    for (;;) {
        const left = Number((await z('JSON/pscan/view/recordsToScan/')).recordsToScan ?? 0);
        if (left <= 0 || Date.now() > deadline || o.signal?.aborted) break;
        step(`Passive rules: ${left} requests to read`);
        await wait(poll);
    }
    if (o.active) {
        const id = String((await z('JSON/ascan/action/scan/', { url: o.target, recurse: true })).scan ?? '');
        await until('Active scan', async () => Number((await z('JSON/ascan/view/status/', { scanId: id })).status ?? 100), () => z('JSON/ascan/action/stop/', { scanId: id }));
    }
    const alerts: ZapAlert[] = [];
    for (let start = 0; ; start += 500) {
        const page = ((await z('JSON/core/view/alerts/', { baseurl: originOf(o.target), start, count: 500 })).alerts ?? []) as ZapAlert[];
        alerts.push(...page);
        if (page.length < 500 || alerts.length >= 20_000) break;
    }
    step(`${alerts.length} ZAP alerts`);
    return { findings: findingsFromZap(alerts), version, alerts: alerts.length };
}
