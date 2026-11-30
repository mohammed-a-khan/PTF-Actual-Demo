/**
 * API mocks: an HTTP service that answers like the real one, from a definition kept with the tests
 * (<name>.mock.json): routes (method and path, {id} parts), the response of each (status, headers, body), and faults to
 * test how the application copes (a slow answer, an error status, a dropped connection, a body that does not parse),
 * each on every request or on a share of them.
 *
 * A definition is made from an OpenAPI document (mockFromOpenApi: each operation's success response, its example or a
 * sample from its schema) and changed by hand or in CS Test Studio. A response body may use {{path.id}},
 * {{query.name}} and {{body.field}} (the request's), so a mock answers with what it was asked.
 *
 * Kept in step with CS Test Studio's copy (studio/src/api/mock.ts): a mock runs the same in the Studio and in a test.
 */
import * as http from 'http';

export type MockFaultKind = 'none' | 'delay' | 'error' | 'drop' | 'malformed';

export interface MockFault {
    kind: MockFaultKind;
    /** The share of requests it applies to, 0–100 (default 100). */
    rate?: number;
    /** delay: how long before answering (ms). */
    delayMs?: number;
    /** error: the status answered (default 503) and its body. */
    status?: number;
    body?: string;
}

export interface MockRoute {
    method: string;
    /** /orders/{id}: a {name} part matches one path segment. */
    path: string;
    status: number;
    headers?: Record<string, string>;
    /** The body: JSON (an object, a list…) or text. */
    body?: unknown;
    /** Wait before every answer (ms), a network's usual time. */
    delayMs?: number;
    fault?: MockFault;
    /** Off: the route is not served (the fallback answers). */
    enabled?: boolean;
    name?: string;
    /** Other answers, chosen by the request: the first whose "when" matches (else the route's own answer). */
    responses?: MockResponse[];
    /** Stateful: the answers in turn, one per request (1st request: the route's own answer, then each of responses; the last repeats). */
    sequence?: boolean;
}

/** An answer of a route for some requests: query parameters, headers (any case), body (text it contains, or JSON fields it has). */
export interface MockResponse {
    name?: string;
    when?: { query?: Record<string, string>; headers?: Record<string, string>; body?: string };
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
}

/** The request matches "when": every query parameter and header given has that value; the body contains the text or has the JSON fields. */
export function mockWhenMatches(when: MockResponse['when'], req: { query: URLSearchParams; headers: Record<string, string | string[] | undefined>; text: string; json: unknown }): boolean {
    if (!when) return true;
    for (const [k, v] of Object.entries(when.query ?? {})) if (req.query.get(k) !== v) return false;
    for (const [k, v] of Object.entries(when.headers ?? {})) { const h = req.headers[k.toLowerCase()]; if ((Array.isArray(h) ? h.join(', ') : h) !== v) return false; }
    if (when.body !== undefined && when.body !== '') {
        let want: unknown;
        try { want = JSON.parse(when.body); } catch { want = undefined; }
        const has = (a: unknown, b: unknown): boolean => {
            if (b === null || typeof b !== 'object') return a === b;
            if (!a || typeof a !== 'object') return false;
            if (Array.isArray(b)) return Array.isArray(a) && b.every((x, i) => has(a[i], x));
            return Object.entries(b as Record<string, unknown>).every(([k, x]) => has((a as Record<string, unknown>)[k], x));
        };
        if (want !== undefined && typeof want === 'object' ? !has(req.json, want) : !req.text.includes(when.body)) return false;
    }
    return true;
}

export interface MockDefinition {
    name: string;
    /** The port to listen on (0 or none: any free port). */
    port?: number;
    routes: MockRoute[];
    /** The status of a request no route matches (default 404). */
    fallbackStatus?: number;
    /** Where it came from (an OpenAPI file of the repository), for the reader. */
    source?: string;
}

export interface MockLogEntry { at: string; method: string; path: string; status: number; route?: string; fault?: MockFaultKind; ms: number }

export interface RunningMock { url: string; port: number; log: MockLogEntry[]; close: () => Promise<void> }

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];

/** A definition's problems (empty: it can run). */
export function mockProblems(d: MockDefinition): string[] {
    const out: string[] = [];
    if (!d || typeof d !== 'object') return ['Not a mock definition.'];
    if (!Array.isArray(d.routes)) out.push('"routes" is not a list.');
    if (d.port !== undefined && (!Number.isInteger(d.port) || d.port < 0 || d.port > 65535)) out.push(`port ${d.port}: 0–65535.`);
    (d.routes ?? []).forEach((r, i) => {
        const at = `Route ${i + 1}`;
        if (!METHODS.includes(String(r?.method).toLowerCase())) out.push(`${at}: the method "${r?.method}" is not an HTTP method.`);
        if (typeof r?.path !== 'string' || !r.path.startsWith('/')) out.push(`${at}: the path starts with /.`);
        if (!Number.isInteger(r?.status) || r.status < 100 || r.status > 599) out.push(`${at}: the status ${r?.status} is not an HTTP status.`);
        const f = r?.fault;
        if (f && !['none', 'delay', 'error', 'drop', 'malformed'].includes(f.kind)) out.push(`${at}: the fault "${f.kind}" is unknown (none, delay, error, drop, malformed).`);
        if (f?.rate !== undefined && (typeof f.rate !== 'number' || f.rate < 0 || f.rate > 100)) out.push(`${at}: the fault's rate is a share 0–100.`);
        if (r?.responses !== undefined && !Array.isArray(r.responses)) out.push(`${at}: "responses" is not a list.`);
        (Array.isArray(r?.responses) ? r.responses : []).forEach((x, j) => { if (!Number.isInteger(x?.status) || x.status < 100 || x.status > 599) out.push(`${at}, answer ${j + 1}: the status ${x?.status} is not an HTTP status.`); });
    });
    return out;
}

/** A path template as a pattern: /orders/{id} → its parts. */
function matcher(template: string): { re: RegExp; names: string[] } {
    const names: string[] = [];
    const src = template.replace(/\/+$/, '').split('/').map((seg) => {
        const m = /^\{([^}]+)\}$/.exec(seg);
        if (m) { names.push(m[1]); return '([^/]+)'; }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }).join('/');
    return { re: new RegExp(`^${src || ''}/?$`), names };
}

/** {{path.id}}, {{query.q}}, {{body.a.b}} of the request in a response body. */
function fillBody(text: string, req: { path: Record<string, string>; query: URLSearchParams; body: unknown }): string {
    return text.replace(/\{\{\s*(path|query|body)\.([\w.-]+)\s*\}\}/g, (m, where: string, name: string) => {
        if (where === 'path') return req.path[name] ?? m;
        if (where === 'query') return req.query.get(name) ?? m;
        let v: unknown = req.body;
        for (const k of name.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
        return v === undefined ? m : typeof v === 'string' ? v : JSON.stringify(v);
    });
}

/** Start a mock. Its URL is http://127.0.0.1:<port> (this computer only). */
export function startMock(d: MockDefinition, o: { host?: string; onRequest?: (e: MockLogEntry) => void; random?: () => number } = {}): Promise<RunningMock> {
    const problems = mockProblems(d);
    if (problems.length) return Promise.reject(new Error(`The mock "${d?.name}" cannot run: ${problems.join(' ')}`));
    const routes = d.routes.filter((r) => r.enabled !== false).map((r) => ({ r, m: matcher(r.path), method: r.method.toUpperCase(), calls: 0 }));
    const random = o.random ?? Math.random;
    const log: MockLogEntry[] = [];
    const sockets = new Set<import('net').Socket>();
    const server = http.createServer((req, res) => {
        const t0 = Date.now();
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => { if (chunks.reduce((n, x) => n + x.length, 0) < 1_000_000) chunks.push(c); });
        req.on('end', () => {
            const u = new URL(req.url ?? '/', 'http://mock');
            const method = (req.method ?? 'GET').toUpperCase();
            let hit: (typeof routes)[number] | undefined, params: Record<string, string> = {};
            for (const x of routes) {
                if (x.method !== method && !(method === 'HEAD' && x.method === 'GET')) continue;
                const m = x.m.re.exec(u.pathname);
                if (m) { hit = x; params = Object.fromEntries(x.m.names.map((n, i) => [n, decodeURIComponent(m[i + 1])])); break; }
            }
            const done = (status: number, fault?: MockFaultKind) => {
                const e: MockLogEntry = { at: new Date().toISOString(), method, path: u.pathname + u.search, status, ...(hit ? { route: hit.r.name ?? `${hit.method} ${hit.r.path}` } : {}), ...(fault && fault !== 'none' ? { fault } : {}), ms: Date.now() - t0 };
                if (log.length >= 1000) log.shift();
                log.push(e);
                o.onRequest?.(e);
            };
            if (!hit) {
                const st = d.fallbackStatus ?? 404;
                res.writeHead(st, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `No mock route for ${method} ${u.pathname}` }));
                return done(st);
            }
            const route = hit.r;
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = text;
            try { body = text ? JSON.parse(text) : undefined; } catch { /* text */ }
            // The answer: in turn (stateful), or the first of the responses whose "when" matches, or the route's own.
            const n = hit.calls++;
            const extra = Array.isArray(route.responses) ? route.responses : [];
            const chosen: MockResponse | undefined = route.sequence
                ? (n === 0 || !extra.length ? undefined : extra[Math.min(n - 1, extra.length - 1)])
                : extra.find((x) => mockWhenMatches(x.when, { query: u.searchParams, headers: req.headers, text, json: body }));
            const r = chosen ? { ...route, status: chosen.status, headers: chosen.headers, body: chosen.body } : route;
            const f = r.fault && r.fault.kind !== 'none' && random() * 100 < (r.fault.rate ?? 100) ? r.fault : null;
            const answer = () => {
                if (f?.kind === 'drop') { req.socket.destroy(); return done(0, 'drop'); }
                if (f?.kind === 'error') {
                    const st = f.status ?? 503;
                    res.writeHead(st, { 'Content-Type': 'application/json' });
                    res.end(f.body ?? JSON.stringify({ error: 'Mock fault: an error' }));
                    return done(st, 'error');
                }
                const isText = typeof r.body === 'string';
                const out = r.body === undefined ? '' : fillBody(isText ? (r.body as string) : JSON.stringify(r.body), { path: params, query: u.searchParams, body });
                const headers: Record<string, string> = { ...(r.body !== undefined ? { 'Content-Type': isText ? 'text/plain' : 'application/json' } : {}), ...(r.headers ?? {}) };
                res.writeHead(r.status, headers);
                if (f?.kind === 'malformed') { res.end(out.slice(0, Math.max(1, Math.floor(out.length / 2))) || '{'); return done(r.status, 'malformed'); }
                res.end(method === 'HEAD' ? undefined : out);
                done(r.status, f?.kind);
            };
            const wait = (r.delayMs ?? 0) + (f?.kind === 'delay' ? f.delayMs ?? 3000 : 0);
            if (wait > 0) setTimeout(answer, Math.min(wait, 300_000)); else answer();
        });
    });
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    return new Promise((resolve, reject) => {
        server.once('error', (e: NodeJS.ErrnoException) => reject(e.code === 'EADDRINUSE' ? new Error(`Port ${d.port} is in use: choose another for the mock "${d.name}" (or 0 for any).`) : e));
        server.listen(d.port ?? 0, o.host ?? '127.0.0.1', () => {
            const port = (server.address() as { port: number }).port;
            resolve({
                url: `http://127.0.0.1:${port}`, port, log,
                close: () => new Promise<void>((res2) => { for (const s of sockets) s.destroy(); server.close(() => res2()); }),
            });
        });
    });
}

type J = Record<string, any>;

/** A mock from an OpenAPI 3 / Swagger 2 document (an object): each operation's success response. */
export function mockFromOpenApi(doc: J, name?: string): { mock: MockDefinition; warnings: string[] } {
    const warnings: string[] = [];
    if (!doc || typeof doc !== 'object' || !doc.paths || (!doc.openapi && !doc.swagger)) throw new Error('This is not an OpenAPI (3.x) or Swagger (2.0) document.');
    const v2 = !!doc.swagger;
    const ref = (x: J | undefined, depth = 0): J | undefined => {
        if (!x || depth > 20) return x;
        if (typeof x.$ref === 'string') {
            let cur: J | undefined = doc;
            for (const p of x.$ref.replace(/^#\//, '').split('/').map((s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~'))) cur = cur?.[p];
            return ref(cur, depth + 1);
        }
        return x;
    };
    const sample = (schema: J | undefined, depth = 0): unknown => {
        const s = ref(schema);
        if (!s || depth > 6) return null;
        if (s.example !== undefined) return s.example;
        if (s.default !== undefined) return s.default;
        if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
        if (s.allOf) return Object.assign({}, ...s.allOf.map((x: J) => sample(x, depth + 1)).filter((x: unknown) => x && typeof x === 'object'));
        if (s.oneOf || s.anyOf) return sample((s.oneOf ?? s.anyOf)[0], depth + 1);
        const type = Array.isArray(s.type) ? s.type.find((t: string) => t !== 'null') : s.type ?? (s.properties ? 'object' : s.items ? 'array' : 'string');
        if (type === 'object') return Object.fromEntries(Object.entries(s.properties ?? {}).slice(0, 50).map(([k, p]) => [k, sample(p as J, depth + 1)]));
        if (type === 'array') return [sample(s.items, depth + 1)];
        if (type === 'integer' || type === 'number') return s.minimum ?? 1;
        if (type === 'boolean') return true;
        const f = s.format ?? '';
        return f === 'date' ? '2024-01-31' : f === 'date-time' ? '2024-01-31T12:00:00Z' : f === 'email' ? 'user@example.com' : f === 'uuid' ? '00000000-0000-0000-0000-000000000000' : f === 'uri' ? 'https://example.com' : 'string';
    };
    // The base path of the first server (/api/v1): routes are served under it.
    let base = '';
    if (v2) base = String(doc.basePath ?? '');
    else { try { base = new URL(String(doc.servers?.[0]?.url ?? '/'), 'http://x').pathname; } catch { base = ''; } }
    base = base.replace(/\{[^}]+\}/g, 'v').replace(/\/+$/, '');
    const routes: MockRoute[] = [];
    for (const [p, item] of Object.entries(doc.paths as J)) {
        const pi = ref(item as J) ?? {};
        for (const m of METHODS) {
            const op = pi[m] as J | undefined;
            if (!op) continue;
            const codes = Object.keys(op.responses ?? {});
            const ok = codes.find((c) => /^2\d\d$/.test(c)) ?? codes.find((c) => c === 'default');
            const res = ok ? ref(op.responses[ok]) ?? {} : {};
            let body: unknown;
            if (v2) body = res.examples?.['application/json'] ?? (res.schema ? sample(res.schema) : undefined);
            else {
                const ct = Object.keys(res.content ?? {}).find((k) => /json/i.test(k)) ?? Object.keys(res.content ?? {})[0];
                const media = ct ? res.content[ct] : undefined;
                if (media) {
                    const ex = media.example ?? (media.examples ? (ref(Object.values(media.examples as J)[0] as J) as J)?.value : undefined);
                    body = ex !== undefined ? ex : sample(media.schema);
                    if (!/json/i.test(ct) && typeof body !== 'string') body = body === undefined ? '' : String(body);
                }
            }
            const status = ok && ok !== 'default' ? Number(ok) : 200;
            routes.push({ name: String(op.operationId || op.summary || `${m.toUpperCase()} ${p}`).slice(0, 120), method: m.toUpperCase(), path: `${base}${p}`, status, ...(body !== undefined && status !== 204 ? { body } : {}), fault: { kind: 'none' } });
        }
    }
    if (!routes.length) warnings.push('The document has no operations.');
    // Literal paths before ones with {parts}: /orders/new before /orders/{id}.
    routes.sort((a, b) => (a.path.split('{').length - b.path.split('{').length));
    return { mock: { name: name || String(doc.info?.title ?? 'API'), port: 0, routes, source: undefined }, warnings };
}
