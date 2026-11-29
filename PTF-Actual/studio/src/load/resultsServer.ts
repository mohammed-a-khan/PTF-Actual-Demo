/**
 * The team's load results on a server of their own (instead of a shared folder): `cs-test-studio results-server`
 * keeps them in a folder (the same layout as a team folder), and the Studios and pipelines of the team publish and
 * read them over HTTP(S) with tokens:
 *   read  tokens (CS_RESULTS_READ_TOKENS):  list the runs, read one;
 *   write tokens (CS_RESULTS_WRITE_TOKENS): publish too.
 * Tokens are compared in constant time; a wrong one is refused (401), a read token publishing is refused (403).
 *   GET  /health                      { ok, runs }
 *   GET  /runs?project=&scenario=&limit=   TeamRun[]
 *   GET  /run?file=<project/scenario/name.json>   LoadRunDetail
 *   POST /runs   { run: LoadRunDetail, by?: { user, machine, pipeline } }   TeamRun
 * The client (teamClient) is what the Studio and the CLI use when the team results are an http(s) address.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import { listTeamRuns, publishRun, readTeamRun, TeamRun } from './teamStore';
import type { LoadRunDetail } from './runs';

const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const tokensOf = (s?: string) => (s ?? '').split(',').map((x) => x.trim()).filter((x) => x.length >= 16);

export function createResultsServer(o: { dir: string; readTokens: string[]; writeTokens: string[]; tls?: { cert: Buffer; key: Buffer }; maxBytes?: number }): http.Server {
    if (!o.writeTokens.length) throw new Error('At least one write token (16 characters or more) is needed: CS_RESULTS_WRITE_TOKENS.');
    fs.mkdirSync(o.dir, { recursive: true });
    const role = (h?: string): 'write' | 'read' | null => {
        const t = /^Bearer (.+)$/.exec(h ?? '')?.[1] ?? '';
        if (!t) return null;
        if (o.writeTokens.some((w) => same(w, t))) return 'write';
        if (o.readTokens.some((r) => same(r, t))) return 'read';
        return null;
    };
    const handler = (q: http.IncomingMessage, r: http.ServerResponse) => {
        const json = (x: unknown, s = 200) => { r.writeHead(s, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); r.end(JSON.stringify(x)); };
        const u = new URL(q.url ?? '/', 'http://x');
        const who = role(q.headers.authorization);
        if (!who) return json({ error: 'A valid token is needed (Authorization: Bearer …).' }, 401);
        try {
            if (q.method === 'GET' && u.pathname === '/health') return json({ ok: true, role: who, runs: listTeamRuns(o.dir, { limit: 100000 }).length });
            if (q.method === 'GET' && u.pathname === '/runs') {
                const limit = Math.min(2000, Math.max(1, Number(u.searchParams.get('limit')) || 500));
                return json(listTeamRuns(o.dir, { ...(u.searchParams.get('project') ? { project: u.searchParams.get('project')! } : {}), ...(u.searchParams.get('scenario') ? { scenario: u.searchParams.get('scenario')! } : {}), limit }));
            }
            if (q.method === 'GET' && u.pathname === '/run') return json(readTeamRun(o.dir, u.searchParams.get('file') ?? ''));
            if (q.method === 'POST' && u.pathname === '/runs') {
                if (who !== 'write') return json({ error: 'This token may read only.' }, 403);
                let size = 0; const chunks: Buffer[] = [];
                q.on('data', (c: Buffer) => { size += c.length; if (size > (o.maxBytes ?? 200 * 1024 * 1024)) { q.destroy(); } else chunks.push(c); });
                q.on('end', () => {
                    try {
                        const b = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { run: LoadRunDetail; by?: Partial<TeamRun['by']> };
                        json(publishRun(o.dir, b.run, b.by ?? {}), 201);
                    } catch (e) { json({ error: (e as Error).message }, 400); }
                });
                return;
            }
            json({ error: 'Not here.' }, 404);
        } catch (e) { json({ error: (e as Error).message }, 400); }
    };
    return o.tls ? https.createServer({ cert: o.tls.cert, key: o.tls.key }, handler) : http.createServer(handler);
}

export const serverTokens = () => ({ readTokens: tokensOf(process.env.CS_RESULTS_READ_TOKENS), writeTokens: tokensOf(process.env.CS_RESULTS_WRITE_TOKENS) });

/** The team results, a folder or a results server: what the Studio and the CLI publish to and read from. */
export interface TeamStore {
    publish(d: LoadRunDetail, by?: Partial<TeamRun['by']>): Promise<TeamRun>;
    list(o?: { project?: string; scenario?: string; limit?: number }): Promise<TeamRun[]>;
    read(file: string): Promise<LoadRunDetail>;
}

/** A results server's address with its token, or a folder. */
export function teamStore(where: string, token?: string, o: { ca?: Buffer } = {}): TeamStore {
    if (!/^https?:\/\//i.test(where.trim())) {
        return { publish: async (d, by) => publishRun(where, d, by), list: async (x) => listTeamRuns(where, x), read: async (f) => readTeamRun(where, f) };
    }
    const base = new URL(where.trim().replace(/\/+$/, '') + '/');
    if (!token) throw new Error('The team results server needs a token (Settings: its token as {env:NAME} or a Studio secret).');
    const call = (method: string, path: string, body?: unknown) => new Promise<unknown>((resolve, reject) => {
        const u = new URL(path, base);
        const data = body === undefined ? undefined : JSON.stringify(body);
        const mod = u.protocol === 'https:' ? https : http;
        const req = mod.request(u, { method, timeout: 60_000, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) }, ...(o.ca ? { ca: o.ca } : {}) }, (res) => {
            let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; });
            res.on('end', () => {
                let j: unknown; try { j = text ? JSON.parse(text) : undefined; } catch { j = undefined; }
                if ((res.statusCode ?? 0) >= 400) reject(new Error(`Team results server: ${(j as { error?: string })?.error ?? `HTTP ${res.statusCode}`}`));
                else resolve(j);
            });
        });
        req.on('timeout', () => req.destroy(new Error('Team results server: no answer in 60 s')));
        req.on('error', (e) => reject(new Error(`Team results server ${base.host} cannot be reached: ${e.message}`)));
        if (data) req.write(data);
        req.end();
    });
    const qs = (x: Record<string, string | number | undefined>) => Object.entries(x).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
    return {
        publish: async (d, by) => (await call('POST', 'runs', { run: { ...d, live: undefined }, by: by ?? {} })) as TeamRun,
        list: async (x = {}) => (await call('GET', `runs?${qs({ project: x.project, scenario: x.scenario, limit: x.limit })}`)) as TeamRun[],
        read: async (f) => (await call('GET', `run?${qs({ file: f })}`)) as LoadRunDetail,
    };
}
