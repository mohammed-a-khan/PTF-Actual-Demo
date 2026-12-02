/** In-Studio recording HTTP capture: a finished recording keeps a HAR, which becomes a protocol (API requests)
 * load collection the HAR-import way — values correlated per user — with no recording address in front of the service. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RecorderSessions } from '../src/recorder/session';
import { importHar } from '../src/api/har';
import { allRequests } from '../src/api/model';
import { readEvidence } from '../src/run/evidence';

/** A HAR as Playwright writes one for a short journey: sign in (a token in the reply), then a call that sends it. */
function har(token: string): string {
    const entry = (method: string, url: string, resType: string, reqHeaders: Array<[string, string]>, status: number, mime: string, text: string) => ({
        startedDateTime: new Date().toISOString(), time: 5, _resourceType: resType,
        request: { method, url, httpVersion: 'HTTP/1.1', headers: reqHeaders.map(([name, value]) => ({ name, value })), queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
        response: { status, statusText: '', httpVersion: 'HTTP/1.1', headers: [], cookies: [], content: { size: text.length, mimeType: mime, text }, redirectURL: '', headersSize: -1, bodySize: text.length },
        cache: {}, timings: { send: 0, wait: 5, receive: 0 },
    });
    return JSON.stringify({ log: { version: '1.2', creator: { name: 'Playwright', version: '1' }, entries: [
        entry('GET', 'https://shop.example.com/login', 'document', [], 200, 'text/html', '<html></html>'),
        entry('GET', 'https://shop.example.com/app.js', 'script', [], 200, 'application/javascript', 'x'),
        entry('POST', 'https://shop.example.com/api/login', 'fetch', [['content-type', 'application/json']], 200, 'application/json', JSON.stringify({ token })),
        entry('GET', 'https://shop.example.com/api/profile', 'fetch', [['authorization', `Bearer ${token}`]], 200, 'application/json', JSON.stringify({ name: 'qa' })),
    ] } });
}

test('a finished in-Studio recording keeps a HAR that harText reads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-har-'));
    const sessions = new RecorderSessions({ repoRoot: dir, dir });
    const id = 'ab12cd34ef56';
    // A finished studio recording as the Studio leaves it on disk.
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, url: 'https://shop.example.com/login', state: 'finished', startedAt: new Date().toISOString(), testIdAttribute: 'data-testid', engine: 'studio', apiCapture: true }));
    fs.writeFileSync(path.join(dir, `${id}.spec.ts`), '');
    fs.writeFileSync(sessions.harFile(id), har('tok-abc-123'));

    assert.equal(sessions.harFile(id), path.join(dir, `${id}.har`));
    assert.ok(sessions.harText(id)?.includes('api/login'), 'harText returns the captured HAR');
    assert.equal(sessions.harText('nosuchrecording'), null, 'no HAR → null');
    const rec = sessions.get(id);
    assert.equal(rec?.apiCapture, true, 'the recording is marked as having captured HTTP');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('the captured HAR becomes a protocol collection: the sign-in token correlated, static files dropped', () => {
    const token = 'tok-9f2c1b7d';
    const { collection, report } = importHar(har(token), { pages: true, name: 'Recorded session' });
    const reqs = allRequests(collection.items).map((x) => x.request);
    const urls = reqs.map((r) => r.url);
    assert.ok(urls.some((u) => /\/api\/login/.test(u)), 'the sign-in request is imported');
    assert.ok(urls.some((u) => /\/api\/profile/.test(u)), 'the authenticated request is imported');
    assert.ok(!urls.some((u) => /app\.js/.test(u)), 'the static script is dropped');
    assert.ok(urls.some((u) => /\/login$/.test(u)), 'the HTML page is kept (pages: true)');
    // The token the sign-in returns and the next request sends is correlated, so each virtual user uses its own.
    assert.ok(report.correlations.length >= 1, 'the dynamic token is correlated');
    const profile = reqs.find((r) => /\/api\/profile/.test(r.url))!;
    const authHeader = profile.headers.find((h) => h.key.toLowerCase() === 'authorization');
    assert.ok(authHeader && /\{\{/.test(authHeader.value), 'the authenticated request sends the correlated value, not the recorded token');
    assert.ok(!(authHeader && authHeader.value.includes(token)), 'the hard-coded token is not left in the request');
});

test('a BDD scenario run keeps a HAR (HAR_CAPTURE_MODE=always) that readEvidence surfaces and converts to a protocol collection', () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'run-har-'));
    const resultsRoot = path.join(repoRoot, 'test-results-2026');
    const reportDir = path.join(resultsRoot, 'reports');
    fs.mkdirSync(reportDir, { recursive: true });
    fs.mkdirSync(path.join(resultsRoot, 'har'), { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'report-data.json'), JSON.stringify({ suite: { scenarios: [{ name: 'Place an order', status: 'passed', startTime: new Date().toISOString(), endTime: new Date().toISOString(), steps: [] }] } }));
    const token = 'tok-77aa33';
    fs.writeFileSync(path.join(resultsRoot, 'har', 'network-ctx1-2026-12-02T10-00-00-000Z.har'), har(token));

    // The route's glue: find the run's HAR via readEvidence, resolve it, convert it.
    const ev = readEvidence(repoRoot, reportDir, { ran: ['place-order.feature'] });
    const harFiles = ev.run.filter((f) => f.kind === 'har');
    assert.equal(harFiles.length, 1, 'the run HAR is surfaced as an artifact');
    const entries: unknown[] = [];
    for (const f of harFiles) {
        const abs = path.join(repoRoot, ev.resultsRoot, f.file);
        entries.push(...JSON.parse(fs.readFileSync(abs, 'utf8')).log.entries);
    }
    const { collection, report } = importHar(JSON.stringify({ log: { version: '1.2', creator: { name: 'CS', version: '1' }, entries } }), { pages: true, name: 'Place an order (protocol)' });
    const reqs = allRequests(collection.items).map((x) => x.request);
    assert.ok(reqs.some((r) => /\/api\/login/.test(r.url)) && reqs.some((r) => /\/api\/profile/.test(r.url)), 'the run\'s API calls become requests');
    assert.ok(report.correlations.length >= 1, 'the token is correlated for the protocol test');
    fs.rmSync(repoRoot, { recursive: true, force: true });
});
