import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { Exchange, gateFails, markAccepted, passiveScan } from '../src/security/passive';
import { exchangesFromApiJob, exchangesFromHar, exchangesFromTrace, scanPages } from '../src/security/sources';
import { findingsFromZap, zapScan } from '../src/security/zap';
import { htmlReport, junitReport, markdownReport, sarifReport, SecurityScan } from '../src/security/report';
import { readSettings, SecurityScans, writeSettings } from '../src/security/service';

const ex = (o: Partial<Exchange>): Exchange => ({ url: 'https://shop.example.com/', method: 'GET', status: 200, requestHeaders: {}, responseHeaders: {}, ...o });
const GOOD = { 'content-type': 'text/html; charset=utf-8', 'strict-transport-security': 'max-age=31536000; includeSubDomains', 'content-security-policy': "default-src 'self'; frame-ancestors 'self'", 'x-content-type-options': 'nosniff', server: 'nginx' };
const rules = (xs: Exchange[]) => passiveScan(xs).map((f) => f.rule).sort();

test('a well set-up site has no findings', () => {
    assert.deepEqual(rules([ex({ responseHeaders: GOOD, body: '<html><body>Hi</body></html>', setCookies: ['sid=abc123; Secure; HttpOnly; SameSite=Lax; Path=/'] })]), []);
});

test('headers: no HSTS, no CSP, no frame protection, no nosniff, versions shown; a short HSTS; a weak CSP', () => {
    assert.deepEqual(rules([ex({ responseHeaders: { 'content-type': 'text/html', server: 'Apache/2.4.41 (Ubuntu)', 'x-powered-by': 'Express' }, body: '<html></html>' })]),
        ['no-csp', 'no-frame-protection', 'no-hsts', 'no-nosniff', 'server-version']);
    const f = passiveScan([ex({ responseHeaders: { ...GOOD, 'strict-transport-security': 'max-age=3600', 'content-security-policy': "script-src 'self' 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'none'" }, body: '<html></html>' })]);
    assert.deepEqual(f.map((x) => x.rule).sort(), ['hsts-short', 'weak-csp']);
    assert.match(f.find((x) => x.rule === 'weak-csp')!.where[0].evidence!, /'unsafe-eval', 'unsafe-inline'/);
    // A nonce makes 'unsafe-inline' ignored by browsers: not weak.
    assert.deepEqual(rules([ex({ responseHeaders: { ...GOOD, 'content-security-policy': "script-src 'nonce-abc' 'unsafe-inline'; frame-ancestors 'self'" }, body: '<html></html>' })]), []);
});

test('local addresses are not blamed for plain HTTP or HSTS', () => {
    assert.deepEqual(rules([ex({ url: 'http://127.0.0.1:8080/api', responseHeaders: { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' }, body: '{}' })]), []);
    assert.deepEqual(rules([ex({ url: 'http://localhost/x', requestHeaders: { Authorization: 'Basic eDp5' }, responseHeaders: { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' }, body: '{}' })]), []);
});

test('transport: plain HTTP, and sign-in over plain HTTP', () => {
    const f = passiveScan([ex({ url: 'http://shop.example.com/login', method: 'POST', requestBody: '{"user":"a","password":"x"}', responseHeaders: { 'x-content-type-options': 'nosniff' } })]);
    assert.deepEqual(f.map((x) => x.rule), ['credentials-over-http', 'plain-http']);
    assert.equal(f[0].severity, 'high');
    assert.equal(f[0].where[0].evidence, 'a password field in the request body');
});

test('cookies: Secure, HttpOnly and SameSite on session cookies; deleted cookies ignored; csrf cookies may be read by scripts', () => {
    const f = passiveScan([ex({ responseHeaders: GOOD, setCookies: ['JSESSIONID=1A2B; Path=/', 'theme=dark; Secure', 'XSRF-TOKEN=t0k; Secure; SameSite=Strict', 'old=; Max-Age=0', 'track=1; SameSite=None'] })]);
    const by = Object.fromEntries(f.map((x) => [x.rule, x.where.map((w) => w.evidence!.split('=')[0])]));
    assert.deepEqual(Object.keys(by).sort(), ['cookie-no-httponly', 'cookie-no-samesite', 'cookie-no-secure', 'cookie-samesite-none-insecure']);
    assert.deepEqual(by['cookie-no-httponly'], ['Set-Cookie: JSESSIONID']);
    assert.deepEqual(by['cookie-no-secure'], ['Set-Cookie: JSESSIONID', 'Set-Cookie: track']);
    // The value never appears in the evidence.
    assert.ok(f.every((x) => x.where.every((w) => !/1A2B/.test(w.evidence ?? ''))));
});

test('CORS: any origin with credentials, the null origin, an echoed made-up origin', () => {
    const api = { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'strict-transport-security': 'max-age=31536000' };
    assert.deepEqual(rules([ex({ responseHeaders: { ...api, 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true' }, body: '{}' })]), ['cors-any-with-credentials']);
    assert.deepEqual(rules([ex({ responseHeaders: { ...api, 'access-control-allow-origin': 'null' }, body: '{}' })]), ['cors-null-origin']);
    assert.deepEqual(rules([ex({ requestHeaders: { Origin: 'https://cors-probe.invalid' }, responseHeaders: { ...api, 'access-control-allow-origin': 'https://cors-probe.invalid' }, body: '{}' })]), ['cors-reflected-origin']);
    assert.deepEqual(rules([ex({ requestHeaders: { Origin: 'https://cors-probe.invalid' }, responseHeaders: { ...api, 'access-control-allow-origin': 'https://cors-probe.invalid', 'access-control-allow-credentials': 'true' }, body: '{}' })]), ['cors-any-with-credentials']);
    // The app's own front end echoed back: normal, not flagged.
    assert.deepEqual(rules([ex({ requestHeaders: { Origin: 'https://app.example.com' }, responseHeaders: { ...api, 'access-control-allow-origin': 'https://app.example.com' }, body: '{}' })]), []);
});

test('content: secrets, stack traces, database errors, listings, mixed content, password forms, tokens in the address, unsigned JWTs, caching', () => {
    const api = { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', 'strict-transport-security': 'max-age=31536000' };
    const html = { ...GOOD };
    const unsigned = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from('{"sub":"1"}').toString('base64url')}.`;
    const f = passiveScan([
        ex({ url: 'https://shop.example.com/api/config', responseHeaders: api, body: '{"key":"AKIAIOSFODNN7EXAMPLQ","token":"ghp_abcdefghijklmnopqrstuvwxyz0123456789"}' }),
        ex({ url: 'https://shop.example.com/api/order/1', status: 500, responseHeaders: api, body: 'TypeError: x is undefined\n    at Object.handler (/srv/app/routes/order.js:42:13)\n    at next (/srv/app/node_modules/x.js:1:1)' }),
        ex({ url: 'https://shop.example.com/api/search', status: 500, responseHeaders: api, body: 'ERROR: syntax error at or near "\'" at character 41' }),
        ex({ url: 'https://shop.example.com/files/', responseHeaders: html, body: '<html><title>Index of /files</title></html>' }),
        ex({ url: 'https://shop.example.com/page', responseHeaders: html, body: '<html><script src="http://cdn.example.net/x.js"></script><form action="http://shop.example.com/login"><input type="password" name="p"></form></html>' }),
        ex({ url: 'https://shop.example.com/api/me?access_token=abc', requestHeaders: { Authorization: `Bearer ${unsigned}` }, responseHeaders: api, body: '{"name":"A"}' }),
    ], { knownSecrets: ['lab-only-pass-123'] });
    const got = f.map((x) => x.rule).sort();
    assert.deepEqual(got, ['directory-listing', 'error-details', 'form-to-http', 'jwt-unsigned', 'mixed-content', 'secret-in-response', 'sensitive-in-url', 'signed-in-cacheable']);
    const sec = f.find((x) => x.rule === 'secret-in-response')!;
    assert.equal(sec.severity, 'high');
    assert.ok(sec.where.every((w) => !/AKIAIOSFODNN7EXAMPLQ|ghp_abcdef/.test(w.evidence ?? '')), 'the secret is not shown');
    assert.deepEqual(f.find((x) => x.rule === 'error-details')!.where.map((w) => w.evidence), ['a JavaScript stack trace', 'a PostgreSQL error']);
    // A stored secret in an answer.
    assert.equal(passiveScan([ex({ responseHeaders: api, body: '{"p":"lab-only-pass-123"}' })], { knownSecrets: ['lab-only-pass-123'] })[0].where[0].evidence, 'one of your stored secrets: lab…23 (17 characters)');
    // Switched-off rules.
    assert.ok(!passiveScan([ex({ responseHeaders: { 'content-type': 'text/html' }, body: '<html>' })], { disabled: ['no-csp'] }).some((x) => x.rule === 'no-csp'));
});

test('one finding per rule and site, with the places; accepted risks do not fail the gate', () => {
    const xs = [1, 2, 3].map((i) => ex({ url: `https://a.example.com/p${i}`, responseHeaders: { 'content-type': 'text/html' }, body: '<html>' }));
    xs.push(ex({ url: 'https://b.example.com/', responseHeaders: { 'content-type': 'text/html' }, body: '<html>' }));
    const f = passiveScan(xs);
    const csp = f.filter((x) => x.rule === 'no-csp');
    assert.deepEqual(csp.map((x) => [x.origin, x.where.length]), [['https://a.example.com', 3], ['https://b.example.com', 1]]);
    assert.equal(gateFails(f, 'medium'), true);
    assert.equal(gateFails(f, 'high'), false);
    const acc = markAccepted(f, [{ rule: 'no-csp', origin: '*', reason: 'r', by: 'me', at: '2026-01-01' }, { rule: 'no-frame-protection', origin: 'https://a.example.com', reason: 'r', by: 'me', at: '2026-01-01' }, { rule: 'no-frame-protection', origin: 'https://b.example.com', reason: 'r', by: 'me', at: '2026-01-01' }]);
    assert.equal(gateFails(acc, 'medium'), false);
    assert.equal(gateFails(acc, 'low'), true, 'no-nosniff and no-hsts are low and not accepted');
});

test('reports: HTML escapes, SARIF 2.1.0 with rules and suppressions, JUnit failures at the gate, Markdown', () => {
    const findings = markAccepted(passiveScan([ex({ url: 'https://a.example.com/<x>', responseHeaders: { 'content-type': 'text/html', 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true' }, body: '<html>' })]), [{ rule: 'no-nosniff', origin: 'https://a.example.com', reason: 'legacy app', by: 'me', at: '2026-01-01T00:00:00Z' }]);
    const s: SecurityScan = { id: 'x1', project: 'shop', kind: 'page', target: 'https://a.example.com/', startedAt: '2026-11-29T10:00:00Z', state: 'finished', requests: 1, findings, failOn: 'medium' };
    const h = htmlReport(s);
    assert.match(h, /FAILED/);
    assert.ok(!h.includes('/<x>') && h.includes('/&lt;x&gt;'));
    const sarif = JSON.parse(sarifReport(s, '9.9'));
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].tool.driver.version, '9.9');
    assert.ok(sarif.runs[0].tool.driver.rules.some((r: { id: string }) => r.id === 'cors-any-with-credentials'));
    assert.equal(sarif.runs[0].results.find((r: { ruleId: string }) => r.ruleId === 'cors-any-with-credentials').level, 'error');
    assert.equal(sarif.runs[0].results.find((r: { ruleId: string }) => r.ruleId === 'no-nosniff').suppressions[0].justification, 'legacy app');
    const j = junitReport(s);
    // High (CORS) and medium (CSP, frame) fail; low (HSTS) passes; nosniff accepted is skipped.
    assert.match(j, /failures="3"/);
    assert.match(j, /skipped="1"/);
    assert.match(markdownReport(s), /\*\*failed\*\* the gate/);
});

test('API runs: the exchanges the runner kept', () => {
    const job = { name: 'Orders', steps: [
        { iteration: 1, requestId: 'r1', name: 'List', method: 'GET', url: 'https://api.example.com/orders', status: 200, passed: true, checks: [], detail: { request: { headers: { Authorization: 'Bearer ••••' } }, response: { statusText: 'OK', headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=1; Path=/' }, body: '[]', cut: false } } },
        { iteration: 1, requestId: 'r2', name: 'No detail', method: 'GET', url: 'https://api.example.com/x', status: 200, passed: true, checks: [] },
    ] };
    const xs = exchangesFromApiJob(job as never);
    assert.equal(xs.length, 1);
    assert.deepEqual(xs[0].setCookies, ['sid=1; Path=/']);
    assert.equal(xs[0].source, 'API run Orders: List');
    const r = passiveScan(xs).map((f) => f.rule);
    assert.ok(r.includes('cookie-no-httponly') && r.includes('signed-in-cacheable') && r.includes('no-hsts'), r.join());
});

test('HAR files: headers, cookies and text bodies', () => {
    const har = { log: { entries: [{ request: { method: 'POST', url: 'http://shop.example.com/login', headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }], postData: { text: 'user=a&password=b' } }, response: { status: 302, headers: [{ name: 'Set-Cookie', value: 'PHPSESSID=x; path=/' }, { name: 'Location', value: '/' }], content: { mimeType: 'text/html', text: '' } } }] } };
    const xs = exchangesFromHar(har, 'login.har');
    assert.equal(xs[0].requestBody, 'user=a&password=b');
    const r = passiveScan(xs).map((f) => f.rule).sort();
    assert.deepEqual(r, ['cookie-no-httponly', 'cookie-no-samesite', 'credentials-over-http', 'plain-http']);
});

/** A small shop with the usual mistakes, on HTTPS (localhost: HSTS is not asked of a local address). */
async function badShop(t: { skip(m: string): void }) {
    try { execFileSync('openssl', ['version']); } catch { t.skip('openssl is not installed'); return null; }
    let pw: { chromium: { launch(o?: unknown): Promise<unknown> } };
    try { pw = require('playwright'); } catch { t.skip('Playwright is not installed'); return null; }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sec-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { cwd: dir, stdio: 'pipe' });
    const pages: Record<string, string> = {
        '/': '<html><body><a href="/products">Products</a> <a href="/login">Sign in</a> <a href="/logout">Sign out</a> <a href="https://other.example/">Out</a></body></html>',
        '/products': '<html><body><script src="/app.js"></script><a href="/products?page=2">2</a></body></html>',
        '/products?page=2': '<html><body>page 2</body></html>',
        '/login': '<html><body><form method="post" action="/session"><input name="u"><input type="password" name="p"></form></body></html>',
    };
    const hits: string[] = [];
    const s = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (q, r) => {
        hits.push(`${q.method} ${q.url}`);
        if (q.url === '/logout') { r.writeHead(200); r.end('signed out'); return; }
        if (q.url === '/app.js') { r.writeHead(200, { 'Content-Type': 'application/javascript' }); r.end('fetch("/api/me").then(r=>r.json())'); return; }
        if (q.url === '/api/me') {
            const o = q.headers.origin;
            r.writeHead(200, { 'Content-Type': 'application/json', 'X-Powered-By': 'Express 4.17.1', ...(o ? { 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Credentials': 'true' } : {}) });
            // A stack trace inside JSON (its line breaks escaped).
            r.end('{"user":"a","debug":"Error: boom\\n    at Object.handler (/srv/app/me.js:12:7)"}'); return;
        }
        const body = pages[q.url ?? '/'];
        if (!body) { r.writeHead(404); r.end(); return; }
        r.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'connect.sid=s%3Aabc; Path=/' });
        r.end(body);
    });
    const port = await new Promise<number>((res) => s.listen(0, 'localhost', () => res((s.address() as { port: number }).port)));
    return { pw, port, hits, dir, close: () => new Promise<void>((r) => s.close(() => r())) };
}

test('a page scan: follows the links of the site (not sign-out, not other sites), reads every answer, probes CORS', { timeout: 120_000 }, async (t) => {
    const shop = await badShop(t);
    if (!shop) return;
    try {
        const r = await scanPages(shop.pw, { url: `https://localhost:${shop.port}/`, maxPages: 10, probeCors: true, ignoreHttpsErrors: true });
        assert.deepEqual(r.pages.map((p) => new URL(p).pathname + new URL(p).search).sort(), ['/', '/login', '/products', '/products?page=2']);
        assert.ok(!shop.hits.includes('GET /logout'), 'the sign-out link is not opened');
        assert.ok(shop.hits.includes('GET /api/me'), 'the page\'s own requests are read');
        const f = passiveScan(r.exchanges);
        const got = new Set(f.map((x) => x.rule));
        for (const k of ['no-csp', 'no-frame-protection', 'no-nosniff', 'cookie-no-secure', 'cookie-no-httponly', 'cookie-no-samesite', 'server-version', 'error-details', 'cors-any-with-credentials']) assert.ok(got.has(k), `${k} in ${[...got].join(', ')}`);
        assert.ok(r.exchanges.some((e) => e.source === 'CORS probe'));
    } finally { await shop.close(); }
});

test('a UI run\'s traces: the requests the browser made, with the bodies from the trace', { timeout: 120_000 }, async (t) => {
    const shop = await badShop(t);
    if (!shop) return;
    try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const b: any = await shop.pw.chromium.launch();
        const ctx = await b.newContext({ ignoreHTTPSErrors: true });
        await ctx.tracing.start({ snapshots: true });
        const p = await ctx.newPage();
        await p.goto(`https://localhost:${shop.port}/products`);
        await p.waitForLoadState('networkidle');
        const zip = path.join(shop.dir, 'trace.zip');
        await ctx.tracing.stop({ path: zip });
        await b.close();
        const xs = exchangesFromTrace(fs.readFileSync(zip), 'UI test "Products"');
        assert.ok(xs.some((x) => x.url.endsWith('/api/me') && /at Object\.handler/.test(x.body ?? '')), 'the API answer\'s body from the trace');
        assert.ok(xs.some((x) => x.setCookies?.some((c) => c.startsWith('connect.sid='))));
        const got = new Set(passiveScan(xs).map((f) => f.rule));
        assert.ok(got.has('error-details') && got.has('cookie-no-httponly') && got.has('no-csp'), [...got].join());
        assert.ok(passiveScan(xs).every((f) => f.where.every((w) => w.source === 'UI test "Products"')));
    } finally { await shop.close(); }
});

test('ZAP: spider, passive rules, the alerts as findings; the key in its header; a wrong key said', async () => {
    const calls: string[] = [];
    let spider = 0;
    const zap = http.createServer((q, r) => {
        const u = new URL(q.url!, 'http://x');
        calls.push(u.pathname);
        if (q.headers['x-zap-api-key'] !== 'k3y') { r.writeHead(403, { 'Content-Type': 'application/json' }); r.end('{"code":"bad_api_key","message":"Bad API key"}'); return; }
        const j = (x: unknown) => { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(x)); };
        if (u.pathname === '/JSON/core/view/version/') return j({ version: '2.16.0' });
        if (u.pathname === '/JSON/core/action/accessUrl/') return j({ Result: 'OK' });
        if (u.pathname === '/JSON/spider/action/scan/') return j({ scan: '3' });
        if (u.pathname === '/JSON/spider/view/status/') { spider = Math.min(100, spider + 50); return j({ status: String(spider) }); }
        if (u.pathname === '/JSON/pscan/view/recordsToScan/') return j({ recordsToScan: '0' });
        if (u.pathname === '/JSON/core/view/alerts/') {
            assert.equal(u.searchParams.get('baseurl'), 'https://shop.test');
            return j({ alerts: [
                { pluginId: '10038', alert: 'Content Security Policy (CSP) Header Not Set', risk: 'Medium', confidence: 'High', description: '<p>CSP is an added layer…</p>', solution: '<p>Set the header.</p>', url: 'https://shop.test/', method: 'GET', cweid: '693', tags: { OWASP_2021_A05: 'x' } },
                { pluginId: '10038', alert: 'Content Security Policy (CSP) Header Not Set', risk: 'Medium', confidence: 'High', description: 'd', solution: 's', url: 'https://shop.test/products', method: 'GET', cweid: '693' },
                { pluginId: '40012', alert: 'Cross Site Scripting (Reflected)', risk: 'High', confidence: 'Medium', description: 'x', solution: 'y', url: 'https://shop.test/search?q=x', method: 'GET', param: 'q', evidence: '<script>alert(1)</script>', cweid: '79' },
            ] });
        }
        j({});
    });
    const port = await new Promise<number>((res) => zap.listen(0, '127.0.0.1', () => res((zap.address() as { port: number }).port)));
    try {
        const r = await zapScan({ api: `http://127.0.0.1:${port}`, key: 'k3y', target: 'https://shop.test/', pollMs: 5 });
        assert.equal(r.version, '2.16.0');
        assert.equal(r.alerts, 3);
        assert.deepEqual(r.findings.map((f) => [f.rule, f.severity, f.where.length]), [['zap-40012', 'high', 1], ['zap-10038', 'medium', 2]]);
        assert.equal(r.findings[1].why, 'CSP is an added layer…');
        assert.equal(r.findings[1].owasp, 'A05:2021');
        assert.equal(r.findings[0].where[0].evidence, 'parameter q: <script>alert(1)</script>');
        assert.ok(!calls.includes('/JSON/ascan/action/scan/'), 'no active scan unless asked');
        await assert.rejects(zapScan({ api: `http://127.0.0.1:${port}`, key: 'wrong', target: 'https://shop.test/', pollMs: 5 }), /Bad API key \(the API key is wrong or missing\)/);
        assert.equal(findingsFromZap([]).length, 0);
    } finally { await new Promise<void>((res) => zap.close(() => res())); }
});

test('the Studio\'s scans: run in the background, kept, accepted risks applied as they are now, settings', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-secsvc-'));
    const s = new SecurityScans({ dir: path.join(repo, '.git', 'cs-studio', 'security'), repoRoot: repo, knownSecrets: () => [] });
    const started = s.start({ project: 'shop', kind: 'har', target: 'x.har' }, async () => ({ exchanges: [ex({ responseHeaders: { 'content-type': 'text/html' }, body: '<html>' })] }));
    assert.equal(started.state, 'running');
    const done = await s.done(started.id);
    assert.equal(done.state, 'finished');
    assert.equal(done.failOn, 'high');
    assert.ok(done.findings.some((f) => f.rule === 'no-csp'));
    writeSettings(repo, { ...readSettings(repo), accepted: [{ rule: 'no-csp', origin: 'https://shop.example.com', reason: 'later', by: 'me', at: '2026-01-01' }] });
    assert.equal(s.get(started.id)!.findings.find((f) => f.rule === 'no-csp')!.accepted!.reason, 'later', 'accepted after the scan: shown');
    const rows = s.list('shop');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].accepted, 1);
    const failing = await s.done(s.start({ project: 'shop', kind: 'har', target: 'y', failOn: 'medium' }, async () => { throw new Error('unreadable\nmore'); }).id);
    assert.equal(failing.state, 'failed');
    assert.equal(failing.error, 'unreadable');
    // A rule switched off is left out.
    writeSettings(repo, { ...readSettings(repo), disabled: ['no-frame-protection'] });
    const d2 = await s.done(s.start({ project: 'shop', kind: 'har', target: 'z' }, async () => ({ exchanges: [ex({ responseHeaders: { 'content-type': 'text/html' }, body: '<html>' })] })).id);
    assert.ok(!d2.findings.some((f) => f.rule === 'no-frame-protection'));
    s.remove(d2.id);
    assert.equal(s.get(d2.id), null);
    assert.equal(s.get('../x'), null, 'not a scan id: nothing read');
});
