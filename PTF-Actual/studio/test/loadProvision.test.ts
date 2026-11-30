/** Load generators made for a run and removed after it: Docker (a real Engine when there is one) and Kubernetes (its API, answered here). */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { createAgent } from '../src/load/agent';
import { runProvisioned, validProvision, ProvisionDef } from '../src/load/provision';
import { newScenario, validScenario, LoadScenario } from '../src/load/scenario';
import { newRequest } from '../src/api/model';
import type { RunResult } from '../src/load/engine';

const WORKER = ['worker.ts', 'worker.js'].map((f) => path.join(__dirname, '..', 'src', 'load', f)).find((f) => fs.existsSync(f))!;
const listen = (s: net.Server, host = '127.0.0.1') => new Promise<number>((r) => s.listen(0, host, () => r((s.address() as net.AddressInfo).port)));
const sc = (p: Partial<LoadScenario> = {}): LoadScenario => ({ ...newScenario('Spread', 'test/p/api/a.collection.json'), requests: ['home'], thinkTime: { min: 0, max: 0 }, slas: [], policy: { type: 'constant', users: 4, duration: 3 }, ...p });
const run = (p: ProvisionDef, appUrl: string, notes: string[]) => new Promise<{ r?: RunResult; m?: string }>((resolve) => {
    const def = sc();
    runProvisioned(p, { scenarioFile: 'test/p/load/spread.load.json', project: 'p', env: 'qa', definition: def, leadSeconds: 2,
        input: { scenario: def, collection: { baseUrl: appUrl, auth: { type: 'none' } }, requests: [{ ...newRequest('Home', 'home'), url: '/', checks: [] }], values: { vars: {}, config: {}, env: {} }, rows: [] },
        values: { vars: {}, config: {}, env: { KUBE_TOKEN: 'kube-token' } } }, { live: () => undefined, done: (r, m) => resolve({ r, m }), note: (m) => notes.push(m) });
});

test('on-demand generators: valid definitions only (the token a reference, a node address for NodePort, not with a fixed list)', () => {
    assert.equal(validProvision({ provider: 'docker', count: 2, image: 'cs-load-agent:1' }), null);
    assert.match(validProvision({ provider: 'kubernetes', count: 2, image: 'x', apiServer: 'https://k8s:6443', token: 'abc', publicHost: 'n1' })!, /never the token itself/);
    assert.match(validProvision({ provider: 'kubernetes', count: 2, image: 'x', apiServer: 'https://k8s:6443', token: '{env:KUBE_TOKEN}' })!, /node's address/);
    assert.match(validProvision({ provider: 'docker', count: 0, image: 'x' })!, /1 to 50/);
    assert.throws(() => validScenario({ ...sc(), provision: { provider: 'docker', count: 2, image: 'x' }, generators: [{ name: 'a', url: 'http://a:1', token: '{env:T}' }] }), /not both/);
});

test('docker: containers of the load-agent image made for the run, the test spread over them, removed after', { timeout: 180_000 }, async (t) => {
    const image = process.env.CS_TEST_DOCKER_IMAGE;
    try { if (!image) throw new Error(); execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }); } catch { t.skip('a Docker Engine with the load-agent image is needed: set CS_TEST_DOCKER_IMAGE'); return; }
    let hits = 0;
    // The system under test listens where the containers reach it (the Docker bridge gateway).
    const gw = execFileSync('docker', ['network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}'], { encoding: 'utf8' }).trim();
    const app = http.createServer((_q, r) => { hits++; setTimeout(() => r.end('ok'), 3); });
    const port = await listen(app, '0.0.0.0');
    const before = execFileSync('docker', ['ps', '-aq', '--filter', 'label=cs-test-studio.run'], { encoding: 'utf8' }).trim();
    try {
        const notes: string[] = [];
        const { r, m } = await run({ provider: 'docker', count: 2, image, zone: 'lab' }, `http://${gw}:${port}`, notes);
        assert.ok(r, m);
        assert.ok(r!.total.count > 20 && r!.total.errors === 0, JSON.stringify({ count: r!.total.count, errors: r!.total.errors, m }));
        assert.ok(hits >= r!.total.count - 4, `${hits} answered, ${r!.total.count} counted`);
        assert.ok(notes.some((n) => /Making load generator 2 of 2 \(Docker\)/.test(n)) && notes.some((n) => /2 load generators made for this run \(docker\)/.test(n)), notes.join(' | '));
        const after = execFileSync('docker', ['ps', '-aq', '--filter', 'label=cs-test-studio.run'], { encoding: 'utf8' }).trim();
        assert.equal(after, before, 'the containers are removed after the run');
    } finally { app.close(); }
});

test('kubernetes: a secret, a pod and a service per generator; ready, reached on its node port, the test spread, all removed', { timeout: 120_000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k8s-'));
    let hits = 0;
    const app = http.createServer((_q, r) => { hits++; setTimeout(() => r.end('ok'), 3); });
    const appPort = await listen(app);
    // A Kubernetes API: a pod is "started" as a real load agent here, ready after two reads; its service's node port is that agent's port.
    const objects = new Map<string, Record<string, unknown>>();
    const agents = new Map<string, { server: http.Server; port: number; reads: number }>();
    const calls: string[] = [];
    const kube = http.createServer((q, r) => {
        let body = '';
        q.on('data', (c) => { body += c; });
        q.on('end', async () => {
            calls.push(`${q.method} ${q.url}`);
            if (q.headers.authorization !== 'Bearer kube-token') { r.writeHead(401); r.end('{"message":"Unauthorized"}'); return; }
            const m = /^\/api\/v1\/namespaces\/(\w+)\/(secrets|pods|services)(?:\/([\w-]+))?/.exec(q.url!.split('?')[0]);
            const json = (x: unknown, s = 200) => { r.writeHead(s, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(x)); };
            if (!m) return json({ message: 'not found' }, 404);
            const [, , kind, name] = m;
            if (q.method === 'POST') {
                const o = JSON.parse(body); const n = o.metadata.name; objects.set(`${kind}/${n}`, o);
                if (kind === 'pods') {
                    const secret = objects.get(`secrets/${n}`) as { stringData: { token: string } };
                    const server = createAgent({ token: secret.stringData.token, dir: path.join(tmp, n), workerFile: WORKER, version: 't' });
                    agents.set(n, { server, port: await listen(server), reads: 0 });
                }
                return json(o, 201);
            }
            if (q.method === 'GET' && kind === 'pods') { const a = agents.get(name!)!; a.reads++; return json({ status: a.reads < 2 ? { phase: 'Pending' } : { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] } }); }
            if (q.method === 'GET' && kind === 'services') return json({ spec: { ports: [{ port: 4720, nodePort: agents.get(name!)!.port }] } });
            if (q.method === 'DELETE') { objects.delete(`${kind}/${name}`); if (kind === 'pods') { agents.get(name!)?.server.close(); agents.delete(name!); } return json({}); }
            json({ message: 'unexpected' }, 400);
        });
    });
    const kubePort = await listen(kube);
    try {
        const notes: string[] = [];
        const { r, m } = await run({ provider: 'kubernetes', count: 2, image: 'registry.lab/cs-load-agent:1', apiServer: `http://127.0.0.1:${kubePort}`, token: '{env:KUBE_TOKEN}', namespace: 'perf', publicHost: '127.0.0.1', cpu: '2', memory: '4Gi' }, `http://127.0.0.1:${appPort}`, notes);
        assert.ok(r, `${m} ${calls.join(' | ')}`);
        assert.ok(r!.total.count > 20 && r!.total.errors === 0 && hits >= r!.total.count - 4, `${r!.total.count} / ${hits}`);
        // What was asked of the cluster: per generator a secret, a pod (token from the secret, resources) and a NodePort service.
        const pod = [...calls].find((c) => c.startsWith('POST /api/v1/namespaces/perf/pods'));
        assert.ok(pod);
        assert.equal(objects.size, 0, `all removed: ${[...objects.keys()].join(', ')}`);
        assert.equal(calls.filter((c) => c.startsWith('DELETE')).length, 6, '2 secrets, 2 pods, 2 services');
        assert.ok(notes.some((n) => /Kubernetes, perf/.test(n)));
    } finally { app.close(); kube.close(); for (const a of agents.values()) a.server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
