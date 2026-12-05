import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';
import { connection, DEFAULT_NETWORK } from '../src/core/network';
import { startRunGateway } from '../src/core/runGateway';

/**
 * A lab "company network": api.lab.test exists only behind the company proxy (which asks for a login); connecting
 * directly fails. A test run started from the Studio goes through the run gateway, which uses the Studio's network
 * settings (here a manual proxy with its sign-in), as the API screen's Send does.
 */
const listen = (s: net.Server) => new Promise<number>((ok) => s.listen(0, '127.0.0.1', () => ok((s.address() as net.AddressInfo).port)));

function labProxy(httpPort: number, httpsPort: number) {
    const seen: string[] = [];
    const login = `Basic ${Buffer.from('labuser:labpass').toString('base64')}`;
    const s = http.createServer((req, res) => {
        if (req.headers['proxy-authorization'] !== login) { res.writeHead(407, { 'Proxy-Authenticate': 'Basic' }); res.end(); return; }
        seen.push(`GET ${req.url}`);
        const u = new URL(req.url!);
        const up = http.request({ host: '127.0.0.1', port: httpPort, path: u.pathname + u.search, method: req.method, headers: { ...req.headers, 'x-came-through': 'lab-proxy' } }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
        req.pipe(up);
    });
    s.on('connect', (req, client: net.Socket) => {
        if (req.headers['proxy-authorization'] !== login) { client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n'); return; }
        seen.push(`CONNECT ${req.url}`);
        const up = net.connect(/:443$/.test(req.url ?? '') ? httpsPort : httpPort, '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(client); client.pipe(up); });
        up.on('error', () => client.destroy()); client.on('error', () => up.destroy());
    });
    return { s, seen };
}

// The compiled preload (dist/src/run), as test runs load it.
const preload = ['--require', path.join(__dirname, '..', 'src', 'run', 'runProxyPreload.js')];

const CHILD = `
const http = require('http'), https = require('https');
const get = (mod, url, opts) => new Promise((ok) => {
  const done = (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => ok(res.statusCode + ' ' + b)); };
  const r = typeof url === 'string' ? mod.request(url, opts, done) : mod.request(url, done);
  r.on('error', (e) => ok('error ' + e.code)); r.end();
});
const unused = (mod, url, opts) => new Promise((ok) => {
  const r = mod.request(url, opts, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => ok(res.statusCode + ' ' + b)); });
  r.on('error', (e) => ok('error ' + e.code)); r.end();
});
(async () => {
  const out = [];
  out.push(await get(http, 'http://api.lab.test/hello?x=1', {}));
  out.push(await get(https, 'https://api.lab.test/secure', { rejectUnauthorized: false }));
  // The framework's way: its own kept-alive agent with TLS settings.
  out.push(await get(https, { hostname: 'api.lab.test', path: '/pooled', method: 'GET', agent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }) }, {}));
  out.push(await get(https, 'https://api.lab.test/checked', {}));
  console.log(JSON.stringify(out));
})();`;

const runChild = (env: Record<string, string>, withPreload: boolean) => new Promise<string[]>((ok, bad) => {
    const c = spawn(process.execPath, [...(withPreload ? preload : []), '-e', CHILD], { env: { ...process.env, ...env } });
    let o = '', e = '';
    c.stdout.on('data', (d) => (o += d)); c.stderr.on('data', (d) => (e += d));
    c.on('close', () => { try { ok(JSON.parse(o.trim().split('\n').pop()!)); } catch { bad(new Error(`child: ${o} ${e}`)); } });
});

test('a test run reaches a server only the company proxy can reach, through the Studio gateway (as Send does)', { timeout: 60_000 }, async (t) => {
    let key: string, cert: string;
    try {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=api.lab.test', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
        key = fs.readFileSync(path.join(dir, 'k.pem'), 'utf8'); cert = fs.readFileSync(path.join(dir, 'c.pem'), 'utf8');
    } catch { t.skip('openssl is not available'); return; }
    const target = http.createServer((q, r) => r.end(`http:${q.url}:${q.headers['x-came-through'] ?? 'direct'}:${q.headers.host}`));
    const secure = https.createServer({ key, cert }, (q, r) => r.end(`https:${q.url}`));
    const hp = await listen(target), sp = await listen(secure);
    const { s: proxy, seen } = labProxy(hp, sp);
    const pp = await listen(proxy);
    const conn = () => connection({ ...DEFAULT_NETWORK, proxyMode: 'manual', proxyUrl: `http://127.0.0.1:${pp}`, proxyUser: 'labuser' }, {}, 'labpass');
    const errors: string[] = [];
    const gw = await startRunGateway(conn, { onError: (w, m) => errors.push(`${w}: ${m}`) });
    try {
        // Without the gateway the run connects directly: the host is not reachable (the 403 / no route of a company network).
        const direct = await runChild({}, false);
        assert.ok(direct.every((x) => x.startsWith('error')), JSON.stringify(direct));

        const via = await runChild({ CS_STUDIO_RUN_GATEWAY: gw.url }, true);
        // Plain HTTP goes through a tunnel as Send does (so x-came-through is not added): it reached the host behind the proxy.
        assert.equal(via[0], '200 http:/hello?x=1:direct:api.lab.test');
        assert.equal(via[1], '200 https:/secure');
        assert.equal(via[2], '200 https:/pooled', 'a request with its own agent keeps its TLS settings');
        // Certificate checks stay the request's own: TLS is end to end, the gateway does not weaken them.
        assert.match(via[3], /^error (DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/);
        assert.ok(seen.includes('CONNECT api.lab.test:80') && seen.filter((x) => x === 'CONNECT api.lab.test:443').length >= 2, JSON.stringify(seen));

        // Another program on the computer cannot use the gateway (and so the user's proxy sign-in) without its key.
        const stolen = await new Promise<number>((ok) => http.get({ host: '127.0.0.1', port: gw.port, path: 'http://api.lab.test/hello' }, (r) => { r.resume(); ok(r.statusCode!); }));
        assert.equal(stolen, 407);
        const wrongKey = new URL(gw.url); wrongKey.password = 'guess';
        const bad = await runChild({ CS_STUDIO_RUN_GATEWAY: wrongKey.href }, true);
        assert.ok(bad[0].startsWith('407') && bad[1].startsWith('error'), JSON.stringify(bad));
        assert.ok(gw.stats.refused >= 2);
        assert.deepEqual(errors, []);
    } finally { await gw.close(); proxy.close(); target.close(); secure.close(); }
});

test('the gateway says why a server could not be reached (proxy refused the sign-in)', { timeout: 30_000 }, async () => {
    const target = http.createServer((_q, r) => r.end('x'));
    const hp = await listen(target);
    const { s: proxy } = labProxy(hp, hp);
    const pp = await listen(proxy);
    const errors: string[] = [];
    const gw = await startRunGateway(() => connection({ ...DEFAULT_NETWORK, proxyMode: 'manual', proxyUrl: `http://127.0.0.1:${pp}`, proxyUser: 'labuser' }, {}, 'wrong'), { onError: (w, m) => errors.push(`${w}: ${m}`) });
    try {
        const out = await runChild({ CS_STUDIO_RUN_GATEWAY: gw.url }, true);
        assert.match(out[1], /^error/);
        assert.ok(errors.some((e) => /api\.lab\.test:443: .*407/.test(e)), JSON.stringify(errors));
    } finally { await gw.close(); proxy.close(); target.close(); }
});
