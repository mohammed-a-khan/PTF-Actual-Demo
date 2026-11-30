/**
 * Load generators made for one run and removed after it (on demand), instead of agents kept running:
 *  - docker: containers of the load-agent image on a Docker Engine (this computer's, or another's over TCP + TLS);
 *  - kubernetes: pods of the image in a namespace (each with a Service to reach it: NodePort or LoadBalancer), the
 *    token in a Secret of its own.
 * Each run gets its own random token (in memory only), the generators are health-checked before the run starts,
 * and they are removed when it ends, fails or is stopped, also while they were still being made.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import { fill, Values } from '../api/send';
import type { GeneratorDef } from './generators';

export interface ProvisionDef {
    provider: 'docker' | 'kubernetes';
    /** How many generators (each runs an equal part of the users). */
    count: number;
    /** The load-agent image (docker/load-agent), e.g. myregistry.azurecr.io/cs-load-agent:1.4. */
    image: string;
    zone?: string;
    /** docker: the Engine (default unix:///var/run/docker.sock; tcp://host:2376 or https://host:2376 with TLS). */
    host?: string;
    /** docker over TLS: the CA, client certificate and key files. */
    tlsCa?: string; tlsCert?: string; tlsKey?: string;
    /** The address this Studio reaches the generators at (docker: default the Engine's host, 127.0.0.1 for a local socket; kubernetes NodePort: a node's address). */
    publicHost?: string;
    /** kubernetes: the API server, a token ({env:NAME}), the namespace, the CA file, how the generators are reached. */
    apiServer?: string; token?: string; namespace?: string; caFile?: string;
    serviceType?: 'NodePort' | 'LoadBalancer';
    /** Each generator's CPU and memory (kubernetes requests and limits; docker limits), e.g. 2 and 4Gi. */
    cpu?: string; memory?: string;
}

export function validProvision(p: ProvisionDef): string | null {
    if (!p || (p.provider !== 'docker' && p.provider !== 'kubernetes')) return 'on-demand generators: the provider is docker or kubernetes';
    if (!Number.isInteger(p.count) || p.count < 1 || p.count > 50) return 'on-demand generators: 1 to 50';
    if (typeof p.image !== 'string' || !/^[\w./:@-]{1,300}$/.test(p.image)) return 'on-demand generators: the load-agent image';
    if (p.host && !/^(unix:\/\/\/|tcp:\/\/|https?:\/\/|\{env:|\{config:)/.test(p.host)) return 'on-demand generators: the Docker Engine is unix:///…, tcp://host:port or https://host:port';
    if (p.provider === 'kubernetes') {
        if (!p.apiServer || !/^(https?:\/\/|\{env:|\{config:)/.test(p.apiServer)) return 'on-demand generators: the Kubernetes API server (https://…)';
        if (!p.token || !/\{(env|config):[^}]+\}/.test(p.token)) return 'on-demand generators: the Kubernetes token as {env:NAME} or {config:KEY} (never the token itself)';
        if (p.namespace && !/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(p.namespace)) return 'on-demand generators: the namespace';
        if ((p.serviceType ?? 'NodePort') === 'NodePort' && !p.publicHost) return 'on-demand generators: a node\'s address (NodePort), or the LoadBalancer service type';
    }
    return null;
}

interface Call { method: string; path: string; body?: unknown; headers?: Record<string, string> }
type Requester = (c: Call) => Promise<{ status: number; json: unknown; text: string }>;

/** HTTP(S) or a Unix socket, JSON in and out. */
function requester(base: string, o: { socketPath?: string; ca?: Buffer; cert?: Buffer; key?: Buffer; headers?: Record<string, string> }): Requester {
    return (c) => new Promise((resolve, reject) => {
        const u = o.socketPath ? null : new URL(base);
        const mod = u?.protocol === 'https:' ? https : http;
        const data = c.body === undefined ? undefined : JSON.stringify(c.body);
        const req = mod.request({
            ...(o.socketPath ? { socketPath: o.socketPath } : { hostname: u!.hostname, port: u!.port || (u!.protocol === 'https:' ? 443 : 80) }),
            path: `${u && u.pathname !== '/' ? u.pathname.replace(/\/$/, '') : ''}${c.path}`, method: c.method,
            headers: { Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...o.headers, ...c.headers },
            ...(o.ca ? { ca: o.ca } : {}), ...(o.cert ? { cert: o.cert } : {}), ...(o.key ? { key: o.key } : {}), timeout: 120_000,
        }, (res) => {
            let text = '';
            res.setEncoding('utf8'); res.on('data', (x) => { text += x; });
            res.on('end', () => { let json: unknown; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; } resolve({ status: res.statusCode ?? 0, json, text }); });
        });
        req.on('timeout', () => req.destroy(new Error('No answer in 120 s')));
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

const ok = async (r: Promise<{ status: number; json: unknown; text: string }>, what: string) => {
    const x = await r;
    if (x.status >= 400) throw new Error(`${what}: HTTP ${x.status} ${((x.json as { message?: string })?.message ?? x.text).toString().slice(0, 200)}`);
    return x;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const memBytes = (m?: string) => { const x = /^(\d+(?:\.\d+)?)\s*(Ki|Mi|Gi|K|M|G)?$/.exec(m ?? ''); if (!x) return undefined; const k = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, K: 1e3, M: 1e6, G: 1e9 } as Record<string, number>; return Math.round(Number(x[1]) * (x[2] ? k[x[2]] : 1)); };

/** Until the agent answers its health check with the token (or the time is up). */
export async function waitHealthy(url: string, token: string, ms = 120_000, stopped: () => boolean = () => false): Promise<void> {
    const until = Date.now() + ms;
    let last = '';
    while (Date.now() < until && !stopped()) {
        try { const r = await requester(url, { headers: { Authorization: `Bearer ${token}` } })({ method: 'GET', path: '/health' }); if (r.status === 200) return; last = `HTTP ${r.status}`; }
        catch (e) { last = (e as Error).message; }
        await sleep(1000);
    }
    throw new Error(`${url} did not answer its health check (${last || 'stopped'}).`);
}

export interface Provisioned { generators: GeneratorDef[]; tokens: Record<string, string>; release: () => Promise<void> }

/**
 * Make the generators of one run. `stopped` is checked between steps (Stop while they are made: what was made is
 * removed). On any failure, what was made is removed before the error is thrown.
 */
export async function provision(p: ProvisionDef, values: Values, o: { run: string; note?: (m: string) => void; stopped?: () => boolean; healthMs?: number }): Promise<Provisioned> {
    const missing = new Set<string>();
    const f = (x?: string) => (x ? fill(x, values, missing) : x);
    const stopped = o.stopped ?? (() => false);
    const run = o.run.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(-20) || 'run';
    const tokenEnv = (i: number) => `CS_PROVISIONED_TOKEN_${i + 1}`;
    const made: Array<() => Promise<void>> = [];
    const release = async () => { for (const r of made.splice(0).reverse()) await r().catch(() => undefined); };
    const tokens: Record<string, string> = {};
    const generators: GeneratorDef[] = [];
    try {
        if (p.provider === 'docker') {
            const host = f(p.host) || 'unix:///var/run/docker.sock';
            if (missing.size) throw new Error(`Not filled in: ${[...missing].join(', ')}`);
            const socketPath = host.startsWith('unix://') ? host.slice('unix://'.length) : undefined;
            const base = socketPath ? 'http://docker' : host.replace(/^tcp:\/\//, p.tlsCa || p.tlsCert ? 'https://' : 'http://');
            const read = (x?: string) => (x ? fs.readFileSync(f(x)!) : undefined);
            const api = requester(base, { socketPath, ca: read(p.tlsCa), cert: read(p.tlsCert), key: read(p.tlsKey) });
            const reachAt = f(p.publicHost) || (socketPath ? '127.0.0.1' : new URL(base).hostname);
            const cpus = p.cpu ? Number(p.cpu) : undefined;
            for (let i = 0; i < p.count && !stopped(); i++) {
                const token = crypto.randomBytes(24).toString('hex');
                const name = `cs-load-${run}-${i + 1}`;
                o.note?.(`Making load generator ${i + 1} of ${p.count} (Docker)…`);
                const spec = { Image: p.image, Env: [`CS_AGENT_TOKEN=${token}`, ...(p.zone ? [`ZONE=${p.zone}`] : [])], Labels: { 'cs-test-studio.run': o.run }, ExposedPorts: { '4720/tcp': {} },
                    HostConfig: { PortBindings: { '4720/tcp': [{ HostIp: socketPath ? '127.0.0.1' : '', HostPort: '' }] }, ...(cpus ? { NanoCpus: Math.round(cpus * 1e9) } : {}), ...(memBytes(p.memory) ? { Memory: memBytes(p.memory) } : {}) } };
                let c = await api({ method: 'POST', path: `/containers/create?name=${encodeURIComponent(name)}`, body: spec });
                if (c.status === 404) {
                    // Not on that Engine yet: pulled once.
                    o.note?.(`Pulling ${p.image}…`);
                    const [repo, tag] = p.image.includes('@') ? [p.image, ''] : [p.image.replace(/:([^/:]+)$/, ''), /:([^/:]+)$/.exec(p.image)?.[1] ?? 'latest'];
                    await ok(api({ method: 'POST', path: `/images/create?fromImage=${encodeURIComponent(repo)}${tag ? `&tag=${encodeURIComponent(tag)}` : ''}` }), `Pulling ${p.image}`);
                    c = await api({ method: 'POST', path: `/containers/create?name=${encodeURIComponent(name)}`, body: spec });
                }
                if (c.status >= 400) throw new Error(`Making the container: HTTP ${c.status} ${((c.json as { message?: string })?.message ?? c.text).slice(0, 200)}`);
                const id = (c.json as { Id: string }).Id;
                made.push(async () => { await api({ method: 'DELETE', path: `/containers/${id}?force=true&v=true` }); });
                await ok(api({ method: 'POST', path: `/containers/${id}/start` }), 'Starting the container');
                const info = await ok(api({ method: 'GET', path: `/containers/${id}/json` }), 'Reading the container');
                const port = ((info.json as { NetworkSettings?: { Ports?: Record<string, Array<{ HostPort: string }>> } }).NetworkSettings?.Ports?.['4720/tcp'] ?? [])[0]?.HostPort;
                if (!port) throw new Error('The container has no published port.');
                tokens[tokenEnv(i)] = token;
                generators.push({ name: `${p.zone ?? 'docker'}-${i + 1}`, url: `http://${reachAt}:${port}`, ...(p.zone ? { zone: p.zone } : {}), token: `{env:${tokenEnv(i)}}` });
            }
        } else {
            const server = f(p.apiServer)!, bearer = f(p.token)!, ns = p.namespace || 'default', reachAt = f(p.publicHost);
            if (missing.size) throw new Error(`Not filled in: ${[...missing].join(', ')}`);
            const api = requester(server, { ...(p.caFile ? { ca: fs.readFileSync(f(p.caFile)!) } : {}), headers: { Authorization: `Bearer ${bearer}` } });
            const type = p.serviceType ?? 'NodePort';
            const labels = { 'app.kubernetes.io/name': 'cs-load-agent', 'cs-test-studio/run': run };
            const resources = p.cpu || p.memory ? { resources: { requests: { ...(p.cpu ? { cpu: p.cpu } : {}), ...(p.memory ? { memory: p.memory } : {}) }, limits: { ...(p.cpu ? { cpu: p.cpu } : {}), ...(p.memory ? { memory: p.memory } : {}) } } } : {};
            for (let i = 0; i < p.count && !stopped(); i++) {
                const name = `cs-load-${run}-${i + 1}`;
                const token = crypto.randomBytes(24).toString('hex');
                o.note?.(`Making load generator ${i + 1} of ${p.count} (Kubernetes, ${ns})…`);
                await ok(api({ method: 'POST', path: `/api/v1/namespaces/${ns}/secrets`, body: { apiVersion: 'v1', kind: 'Secret', metadata: { name, labels }, type: 'Opaque', stringData: { token } } }), 'Making the token secret');
                made.push(async () => { await api({ method: 'DELETE', path: `/api/v1/namespaces/${ns}/secrets/${name}` }); });
                await ok(api({ method: 'POST', path: `/api/v1/namespaces/${ns}/pods`, body: { apiVersion: 'v1', kind: 'Pod', metadata: { name, labels: { ...labels, 'cs-test-studio/agent': name } },
                    spec: { restartPolicy: 'Never', containers: [{ name: 'agent', image: p.image, ports: [{ containerPort: 4720 }], env: [{ name: 'CS_AGENT_TOKEN', valueFrom: { secretKeyRef: { name, key: 'token' } } }, ...(p.zone ? [{ name: 'ZONE', value: p.zone }] : [])], ...resources }] } } }), 'Making the pod');
                made.push(async () => { await api({ method: 'DELETE', path: `/api/v1/namespaces/${ns}/pods/${name}?gracePeriodSeconds=5` }); });
                await ok(api({ method: 'POST', path: `/api/v1/namespaces/${ns}/services`, body: { apiVersion: 'v1', kind: 'Service', metadata: { name, labels }, spec: { type, selector: { 'cs-test-studio/agent': name }, ports: [{ port: 4720, targetPort: 4720 }] } } }), 'Making the service');
                made.push(async () => { await api({ method: 'DELETE', path: `/api/v1/namespaces/${ns}/services/${name}` }); });
                tokens[tokenEnv(i)] = token;
                generators.push({ name: `${p.zone ?? 'k8s'}-${i + 1}`, url: name, ...(p.zone ? { zone: p.zone } : {}), token: `{env:${tokenEnv(i)}}` });
            }
            // Running, then reachable: the pod ready, the service's node port or load balancer address.
            const until = Date.now() + (o.healthMs ?? 300_000);
            for (const g of generators) {
                const name = g.url;
                for (;;) {
                    if (stopped()) break;
                    if (Date.now() > until) throw new Error(`${name} did not get ready in time.`);
                    const pod = (await ok(api({ method: 'GET', path: `/api/v1/namespaces/${ns}/pods/${name}` }), 'Reading the pod')).json as { status?: { phase?: string; conditions?: Array<{ type: string; status: string }>; containerStatuses?: Array<{ state?: { waiting?: { reason?: string; message?: string } } }> } };
                    const waiting = pod.status?.containerStatuses?.[0]?.state?.waiting;
                    if (waiting && /ErrImagePull|ImagePullBackOff|InvalidImageName|CrashLoopBackOff/.test(waiting.reason ?? '')) throw new Error(`${name}: ${waiting.reason}${waiting.message ? ` (${waiting.message.slice(0, 160)})` : ''}`);
                    if (pod.status?.phase === 'Failed') throw new Error(`${name} failed to start.`);
                    if (pod.status?.phase === 'Running' && pod.status.conditions?.some((c) => c.type === 'Ready' && c.status === 'True')) break;
                    await sleep(2000);
                }
                for (;;) {
                    if (stopped()) break;
                    if (Date.now() > until) throw new Error(`The service of ${name} got no address in time.`);
                    const svc = (await ok(api({ method: 'GET', path: `/api/v1/namespaces/${ns}/services/${name}` }), 'Reading the service')).json as { spec?: { ports?: Array<{ nodePort?: number }> }; status?: { loadBalancer?: { ingress?: Array<{ ip?: string; hostname?: string }> } } };
                    if (type === 'NodePort' && svc.spec?.ports?.[0]?.nodePort) { g.url = `http://${reachAt}:${svc.spec.ports[0].nodePort}`; break; }
                    const ing = svc.status?.loadBalancer?.ingress?.[0];
                    if (type === 'LoadBalancer' && (ing?.ip || ing?.hostname)) { g.url = `http://${ing.ip ?? ing.hostname}:4720`; break; }
                    await sleep(2000);
                }
            }
        }
        if (stopped()) throw new Error('Stopped while the load generators were being made.');
        o.note?.(`Waiting for ${generators.length} load generator${generators.length === 1 ? '' : 's'} to answer…`);
        await Promise.all(generators.map((g, i) => waitHealthy(g.url, tokens[tokenEnv(i)], o.healthMs ?? 120_000, stopped)));
        return { generators, tokens, release };
    } catch (e) { await release(); throw e; }
}

/**
 * A run on generators made for it: they are made (the run shows how far), the run goes as on any generators, and
 * they are removed at the end, on an error, or on Stop (also while they were still being made).
 */
export function runProvisioned(p: ProvisionDef, o: Omit<import('./controller').DistributedOptions, 'generators'>, cb: { live: (s: import('./engine').Snapshot) => void; done: (r?: import('./engine').RunResult, message?: string) => void; note?: (m: string) => void }): import('./runs').RunHandle {
    let stopped = false;
    let inner: import('./runs').RunHandle | undefined;
    let made: Provisioned | undefined;
    const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`;
    void (async () => {
        try {
            made = await provision(p, o.values, { run, note: cb.note, stopped: () => stopped });
            if (stopped) { await made.release(); cb.done(undefined, 'Stopped before the load generators were ready (they were removed).'); return; }
            cb.note?.(`${made.generators.length} load generator${made.generators.length === 1 ? '' : 's'} made for this run (${p.provider}); removed when it ends.`);
            const { runDistributed } = require('./controller') as typeof import('./controller');
            inner = runDistributed({ ...o, generators: made.generators, values: { ...o.values, env: { ...o.values.env, ...made.tokens } } }, {
                live: cb.live,
                done: (r, m) => { void made!.release().finally(() => cb.done(r, m)); },
            });
        } catch (e) { cb.done(undefined, `On-demand load generators: ${(e as Error).message}`); }
    })();
    return {
        stop: () => { stopped = true; inner?.stop(); },
        adjust: (f) => inner?.adjust(f),
        dispose: () => { inner?.dispose(); void made?.release(); },
        generators: () => inner?.generators?.() ?? [],
    };
}
