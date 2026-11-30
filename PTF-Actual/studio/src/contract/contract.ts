/**
 * API contracts between a consumer (the application or tests that call an API) and its provider (the API):
 *   recorded    from what the consumer really sends and gets (an API run's kept exchanges): each request becomes an
 *               interaction; the answer's body becomes a shape (fields and their types, arrays by their first
 *               item), not exact values, so the contract holds when the data changes
 *   verified    the provider replays each interaction: the status, the headers named and the body's shape must
 *               match (extra fields in the answer are fine: the consumer does not read them)
 *   checked     against the provider's OpenAPI: each interaction's request and answer must be what the spec
 *               allows; and two versions of an OpenAPI compared for changes that break consumers
 * Contracts are written as Pact files (specification 3: request, response, matchingRules), so the team's Pact
 * broker and other Pact tools read them, and Pact files from elsewhere are verified here too.
 */
import { schemaErrors } from '../api/schema';
import { parseSpec } from '../api/openapi';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface PactRequest { method: string; path: string; query?: string; headers?: Record<string, string>; body?: unknown }
export interface PactResponse { status: number; headers?: Record<string, string>; body?: unknown; matchingRules?: { body?: Record<string, { matchers: Array<{ match: string; min?: number; regex?: string }> }> } }
export interface PactInteraction { description: string; providerState?: string; request: PactRequest; response: PactResponse }
export interface Pact { consumer: { name: string }; provider: { name: string }; interactions: PactInteraction[]; metadata: { pactSpecification: { version: string }; [k: string]: unknown } }

const KEEP_HEADERS = /^(content-type|location|cache-control)$/i;

/** Matching rules for a body by its shape: every leaf matched by type; arrays need at least one item like the first. */
export function shapeRules(body: unknown, at = '$', out: NonNullable<PactResponse['matchingRules']>['body'] = {}): NonNullable<NonNullable<PactResponse['matchingRules']>['body']> {
    if (Array.isArray(body)) {
        out[at] = { matchers: [{ match: 'type', min: body.length ? 1 : 0 }] };
        if (body.length) shapeRules(body[0], `${at}[*]`, out);
    } else if (body && typeof body === 'object') {
        for (const [k, v] of Object.entries(body as J)) shapeRules(v, /^[A-Za-z_$][\w$]*$/.test(k) ? `${at}.${k}` : `${at}['${k}']`, out);
    } else out[at] = { matchers: [{ match: 'type' }] };
    return out;
}

export interface Exchange { name: string; method: string; url: string; requestHeaders: Record<string, string>; requestBody?: string; status: number; responseHeaders: Record<string, string>; responseBody?: string }

const tryJson = (s?: string): unknown => { if (s === undefined || s === '') return undefined; try { return JSON.parse(s); } catch { return s; } };

/** A contract from what the consumer sent and got (secrets were masked by the runner; auth headers are left out). */
export function contractFromExchanges(consumer: string, provider: string, xs: Exchange[], o: { baseUrl?: string } = {}): Pact {
    const seen = new Set<string>();
    const interactions: PactInteraction[] = [];
    for (const x of xs) {
        let u: URL;
        try { u = new URL(x.url); } catch { continue; }
        const base = o.baseUrl ? new URL(o.baseUrl) : null;
        const p = base && u.origin === base.origin && u.pathname.startsWith(base.pathname.replace(/\/$/, '')) ? u.pathname.slice(base.pathname.replace(/\/$/, '').length) || '/' : u.pathname;
        const key = `${x.method} ${p}${u.search} ${x.status}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const reqHeaders = Object.fromEntries(Object.entries(x.requestHeaders).filter(([k]) => /^content-type$|^accept$/i.test(k)));
        const resHeaders = Object.fromEntries(Object.entries(x.responseHeaders).filter(([k]) => KEEP_HEADERS.test(k)).map(([k, v]) => [k, k.toLowerCase() === 'content-type' ? String(v).split(';')[0].trim() : String(v)]));
        const body = tryJson(x.responseBody);
        const reqBody = tryJson(x.requestBody);
        interactions.push({
            description: x.name,
            request: { method: x.method.toUpperCase(), path: p, ...(u.search ? { query: u.search.slice(1) } : {}), ...(Object.keys(reqHeaders).length ? { headers: reqHeaders } : {}), ...(reqBody !== undefined ? { body: reqBody } : {}) },
            response: { status: x.status, ...(Object.keys(resHeaders).length ? { headers: resHeaders } : {}), ...(body !== undefined ? { body, ...(typeof body === 'object' && body !== null ? { matchingRules: { body: shapeRules(body) } } : {}) } : {}) },
        });
    }
    return { consumer: { name: consumer }, provider: { name: provider }, interactions, metadata: { pactSpecification: { version: '3.0.0' }, 'cs-test-studio': { recordedAt: new Date().toISOString() } } };
}

/** The values at a JSON path of the rules ($.a.b, $.items[*].id, $['odd key']). */
function at(v: unknown, p: string): unknown[] {
    const parts = [...p.slice(1).matchAll(/\.([A-Za-z_$][\w$]*)|\['([^']+)'\]|\[(\*|\d+)\]/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    let cur: unknown[] = [v];
    for (const k of parts) {
        const next: unknown[] = [];
        for (const c of cur) {
            if (k === '*') { if (Array.isArray(c)) next.push(...c); }
            else if (/^\d+$/.test(k) && Array.isArray(c)) { if (Number(k) < c.length) next.push(c[Number(k)]); }
            else if (c && typeof c === 'object' && k in (c as J)) next.push((c as J)[k]);
            else next.push(undefined);
        }
        cur = next;
    }
    return cur;
}
const typeOf = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** What does not match: the status, the headers named, the body (by its rules, or equal where it has none). */
export function compareResponse(expected: PactResponse, actual: { status: number; headers: Record<string, string>; body?: unknown }): string[] {
    const problems: string[] = [];
    if (expected.status !== actual.status) problems.push(`status ${actual.status}, expected ${expected.status}`);
    const ah = Object.fromEntries(Object.entries(actual.headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
    for (const [k, v] of Object.entries(expected.headers ?? {})) {
        const got = ah[k.toLowerCase()];
        if (got === undefined) problems.push(`header ${k} is missing`);
        else if (k.toLowerCase() === 'content-type' ? got.split(';')[0].trim().toLowerCase() !== v.split(';')[0].trim().toLowerCase() : got !== v) problems.push(`header ${k}: "${got}", expected "${v}"`);
    }
    if (expected.body === undefined) return problems;
    const rules = expected.matchingRules?.body;
    if (!rules || !Object.keys(rules).length) {
        if (JSON.stringify(actual.body) !== JSON.stringify(expected.body)) problems.push('the body differs from the contract');
        return problems;
    }
    for (const [p, r] of Object.entries(rules)) {
        const want = at(expected.body, p.replace(/\[\*\]/g, '[0]'))[0];
        const got = at(actual.body, p);
        for (const m of r.matchers) {
            if (m.match === 'type') {
                // No values: an empty array above it (its own rule says how many items), else the field is missing.
                if (!got.length) continue;
                for (const g of got) if (g === undefined) problems.push(`${p} is missing`); else if (typeOf(g) !== typeOf(want)) problems.push(`${p} is ${typeOf(g)}, expected ${typeOf(want)}`);
                if (m.min !== undefined && Array.isArray(got[0]) && (got[0] as unknown[]).length < m.min) problems.push(`${p} has ${(got[0] as unknown[]).length} items, expected at least ${m.min}`);
            } else if (m.match === 'regex' && m.regex) {
                for (const g of got) if (typeof g !== 'string' || !new RegExp(m.regex).test(g)) problems.push(`${p}: "${String(g)}" does not match /${m.regex}/`);
            } else if (m.match === 'equality') {
                for (const g of got) if (JSON.stringify(g) !== JSON.stringify(want)) problems.push(`${p}: ${JSON.stringify(g)}, expected ${JSON.stringify(want)}`);
            }
        }
    }
    return [...new Set(problems)];
}

export interface VerifyResult { description: string; request: string; ok: boolean; problems: string[]; status?: number; ms?: number }

/** The provider answers each interaction (send: the Studio's HTTP client, with the environment's sign-in). */
export async function verifyPact(p: Pact, baseUrl: string, send: (r: { method: string; url: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; headers: Record<string, string>; body: string; ms: number }>): Promise<{ results: VerifyResult[]; passed: boolean }> {
    const results: VerifyResult[] = [];
    for (const i of p.interactions) {
        const url = `${baseUrl.replace(/\/+$/, '')}${i.request.path}${i.request.query ? `?${i.request.query}` : ''}`;
        const label = `${i.request.method} ${i.request.path}${i.request.query ? `?${i.request.query}` : ''}`;
        try {
            const r = await send({ method: i.request.method, url, headers: { ...(i.request.headers ?? {}) }, ...(i.request.body !== undefined ? { body: typeof i.request.body === 'string' ? i.request.body : JSON.stringify(i.request.body) } : {}) });
            const problems = compareResponse(i.response, { status: r.status, headers: r.headers, body: tryJson(r.body) });
            results.push({ description: i.description, request: label, ok: !problems.length, problems, status: r.status, ms: r.ms });
        } catch (e) { results.push({ description: i.description, request: label, ok: false, problems: [(e as Error).message.split('\n')[0]] }); }
    }
    return { results, passed: results.every((r) => r.ok) };
}

// ---- OpenAPI ----------------------------------------------------------------------------------------------------

/** The operation of a spec that a request is (path templates matched: /orders/{id} is /orders/17). */
function findOperation(spec: J, method: string, path: string): { op: J; template: string } | null {
    const base = (() => { try { return new URL(String(spec.servers?.[0]?.url ?? 'http://x/'), 'http://x').pathname.replace(/\/$/, ''); } catch { return ''; } })() || String(spec.basePath ?? '').replace(/\/$/, '');
    const p = base && path.startsWith(base) ? path.slice(base.length) || '/' : path;
    for (const [tpl, item] of Object.entries((spec.paths ?? {}) as J)) {
        const re = new RegExp(`^${tpl.replace(/[.+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}]+\\?\}/g, '[^/]+').replace(/\{[^}]+\}/g, '[^/]+')}$`);
        if (re.test(p) && item[method.toLowerCase()]) return { op: item[method.toLowerCase()], template: tpl };
    }
    return null;
}
/** A schema with its $refs resolved (to a depth: specs refer to themselves). */
function resolve(spec: J, s: unknown, depth = 0): unknown {
    if (!s || typeof s !== 'object' || depth > 25) return s;
    if (Array.isArray(s)) return s.map((x) => resolve(spec, x, depth + 1));
    const o = s as J;
    if (typeof o.$ref === 'string' && o.$ref.startsWith('#/')) {
        const target = o.$ref.slice(2).split('/').reduce((a: J | undefined, k: string) => a?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], spec);
        return resolve(spec, target, depth + 1);
    }
    // OpenAPI 3.0's nullable is JSON Schema's type with null.
    const out: J = {};
    for (const [k, v] of Object.entries(o)) out[k] = k === 'nullable' ? undefined : resolve(spec, v, depth + 1);
    if (o.nullable === true && typeof o.type === 'string') out.type = [o.type, 'null'];
    return out;
}

/** Each interaction against the spec: the operation exists, the status is documented, the body fits its schema. */
export function checkAgainstSpec(p: Pact, specText: string): Array<{ description: string; request: string; problems: string[] }> {
    const spec = parseSpec(specText);
    return p.interactions.map((i) => {
        const label = `${i.request.method} ${i.request.path}`;
        const found = findOperation(spec, i.request.method, i.request.path);
        if (!found) return { description: i.description, request: label, problems: ['no such operation in the spec'] };
        const problems: string[] = [];
        const resp = found.op.responses?.[String(i.response.status)] ?? found.op.responses?.[`${String(i.response.status)[0]}XX`] ?? found.op.responses?.default;
        if (!resp) problems.push(`status ${i.response.status} is not documented for ${i.request.method} ${found.template}`);
        const schema = resp?.content?.['application/json']?.schema ?? resp?.schema;
        if (schema && i.response.body !== undefined && typeof i.response.body === 'object') problems.push(...schemaErrors(i.response.body, resolve(spec, schema)).map((e) => `answer: ${e}`));
        const reqSchema = found.op.requestBody?.content?.['application/json']?.schema;
        if (reqSchema && i.request.body !== undefined) problems.push(...schemaErrors(i.request.body, resolve(spec, reqSchema)).map((e) => `request: ${e}`));
        return { description: i.description, request: label, problems };
    });
}

export interface SpecChange { kind: 'breaking' | 'change'; where: string; what: string }

/** What changed between two versions of an API's spec, and which changes break its consumers. */
export function diffSpecs(oldText: string, newText: string): SpecChange[] {
    const a = parseSpec(oldText), b = parseSpec(newText);
    const out: SpecChange[] = [];
    const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
    const props = (spec: J, s: unknown): { props: Record<string, J>; required: string[]; type?: string; enum?: unknown[] } => {
        const r = resolve(spec, s) as J | undefined;
        if (!r) return { props: {}, required: [] };
        const all = [r, ...((r.allOf as J[]) ?? [])];
        return { props: Object.assign({}, ...all.map((x) => x?.properties ?? {})), required: all.flatMap((x) => x?.required ?? []), type: Array.isArray(r.type) ? r.type[0] : r.type, enum: r.enum };
    };
    const walkResponse = (where: string, sa: unknown, sb: unknown, depth = 0) => {
        if (depth > 8) return;
        const x = props(a, sa), y = props(b, sb);
        if (x.type && y.type && x.type !== y.type) out.push({ kind: 'breaking', where, what: `type ${x.type} → ${y.type}` });
        for (const k of Object.keys(x.props)) {
            if (!(k in y.props)) out.push({ kind: 'breaking', where: `${where}.${k}`, what: 'removed from the answer' });
            else walkResponse(`${where}.${k}`, x.props[k], y.props[k], depth + 1);
        }
        for (const k of Object.keys(y.props)) if (!(k in x.props)) out.push({ kind: 'change', where: `${where}.${k}`, what: 'added to the answer' });
        if (x.type === 'array' || y.type === 'array') { const ia = (resolve(a, sa) as J)?.items, ib = (resolve(b, sb) as J)?.items; if (ia && ib) walkResponse(`${where}[]`, ia, ib, depth + 1); }
        if (x.enum && y.enum) for (const v of y.enum) if (!x.enum.includes(v)) out.push({ kind: 'breaking', where, what: `new value ${JSON.stringify(v)} (consumers may not know it)` });
    };
    const walkRequest = (where: string, sa: unknown, sb: unknown) => {
        const x = props(a, sa), y = props(b, sb);
        for (const k of y.required) if (!x.required.includes(k)) out.push({ kind: 'breaking', where: `${where}.${k}`, what: 'now required in the request' });
        for (const k of Object.keys(x.props)) if (!(k in y.props)) out.push({ kind: 'breaking', where: `${where}.${k}`, what: 'no longer accepted in the request' });
        for (const k of Object.keys(x.props)) if (k in y.props) { const tx = props(a, x.props[k]).type, ty = props(b, y.props[k]).type; if (tx && ty && tx !== ty) out.push({ kind: 'breaking', where: `${where}.${k}`, what: `type ${tx} → ${ty}` }); }
        if (x.enum && y.enum) for (const v of x.enum) if (!y.enum.includes(v)) out.push({ kind: 'breaking', where, what: `value ${JSON.stringify(v)} no longer accepted` });
    };
    for (const [path, ia] of Object.entries((a.paths ?? {}) as J)) {
        const ib = (b.paths ?? {})[path] as J | undefined;
        for (const m of methods) {
            if (!ia[m]) continue;
            const op = `${m.toUpperCase()} ${path}`;
            if (!ib?.[m]) { out.push({ kind: 'breaking', where: op, what: 'operation removed' }); continue; }
            const oa = ia[m], ob = ib[m];
            // Parameters: a new required one, or one removed / renamed.
            const pa = [...(ia.parameters ?? []), ...(oa.parameters ?? [])].map((x: J) => resolve(a, x) as J), pb = [...(ib.parameters ?? []), ...(ob.parameters ?? [])].map((x: J) => resolve(b, x) as J);
            for (const p of pb) if (p.required && !pa.some((q) => q.name === p.name && q.in === p.in)) out.push({ kind: 'breaking', where: op, what: `new required ${p.in} parameter ${p.name}` });
            for (const p of pb) { const q = pa.find((x) => x.name === p.name && x.in === p.in); if (q && !q.required && p.required) out.push({ kind: 'breaking', where: op, what: `${p.in} parameter ${p.name} is now required` }); }
            for (const q of pa) if (q.in !== 'path' && !pb.some((p) => p.name === q.name && p.in === q.in)) out.push({ kind: 'breaking', where: op, what: `${q.in} parameter ${q.name} removed` });
            // Request body.
            const ra = oa.requestBody?.content?.['application/json']?.schema, rb = ob.requestBody?.content?.['application/json']?.schema;
            if (!oa.requestBody?.required && ob.requestBody?.required) out.push({ kind: 'breaking', where: op, what: 'a request body is now required' });
            if (ra && rb) walkRequest(`${op} request`, ra, rb);
            // Responses: a success status removed, a schema changed.
            for (const [code, rsa] of Object.entries((oa.responses ?? {}) as J)) {
                const rsb = (ob.responses ?? {})[code] as J | undefined;
                if (!rsb) { if (/^2/.test(code)) out.push({ kind: 'breaking', where: op, what: `answer ${code} removed` }); continue; }
                const sa = rsa.content?.['application/json']?.schema ?? rsa.schema, sb = rsb.content?.['application/json']?.schema ?? rsb.schema;
                if (sa && sb) walkResponse(`${op} ${code}`, sa, sb);
            }
            for (const code of Object.keys(ob.responses ?? {})) if (!(oa.responses ?? {})[code]) out.push({ kind: 'change', where: op, what: `new answer ${code}` });
        }
    }
    for (const [path, ib] of Object.entries((b.paths ?? {}) as J)) for (const m of methods) if (ib[m] && !(a.paths ?? {})[path]?.[m]) out.push({ kind: 'change', where: `${m.toUpperCase()} ${path}`, what: 'operation added' });
    return out.sort((x, y) => (x.kind === y.kind ? 0 : x.kind === 'breaking' ? -1 : 1));
}
