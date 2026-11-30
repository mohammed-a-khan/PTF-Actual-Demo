/** The page when a step failed, read from a Playwright trace (src/quality/pageAtFailure.ts), and its use in the bug writer. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as zlib from 'zlib';
import { crc32, readZipEntry } from '../src/core/zip';
import { pageAtFailure, traceTextOf } from '../src/quality/pageAtFailure';
import { BUG_INSTRUCTIONS, BugFacts, bugPrompt, ruleBugDraft } from '../src/quality/bugWriter';

/** A ZIP of deflated entries. */
function makeZip(entries: Array<{ name: string; data: string }>): Buffer {
    const locals: Buffer[] = [], centrals: Buffer[] = [];
    let offset = 0;
    for (const e of entries) {
        const data = Buffer.from(e.data), body = zlib.deflateRawSync(data), name = Buffer.from(e.name), crc = crc32(data);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(8, 8);
        lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
        locals.push(lh, name, body);
        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(8, 10);
        ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
        centrals.push(ch, name);
        offset += 30 + name.length + body.length;
    }
    const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, end]);
}

const line = (o: object) => JSON.stringify(o);
const frame = (html: unknown, extra: object = {}) => line({ type: 'frame-snapshot', snapshot: { callId: 'c', snapshotName: 's', pageId: 'p', frameId: 'f1', frameUrl: 'https://hr.example.test/auth/login', isMainFrame: true, html, ...extra } });
// First snapshot: the sign-in page. Second: the same page after a failed sign-in, reusing nodes of the first ([[1, i]]).
const first = ['HTML', {}, ['HEAD', {}, ['TITLE', {}, 'HR app']], ['BODY', {},
    ['DIV', { class: 'menu' }, ['SPAN', {}, 'Admin'], ['SPAN', {}, 'PIM']],
    ['DIV', { hidden: '' }, 'Hidden text'],
    ['SCRIPT', {}, 'var token = 1'],
    ['FORM', {}, ['LABEL', {}, 'Password'], ['INPUT', { type: 'password', __playwright_value_: 's3cret-pw' }]]]];
// Post-order of `first`: 0 'HR app', 1 TITLE, 2 HEAD, 3 'Admin', 4 SPAN, 5 'PIM', 6 SPAN, 7 DIV.menu, …
const second = ['HTML', {}, [[1, 2]], ['BODY', {},
    [[1, 7]],
    ['DIV', { class: 'oxd-alert oxd-alert--error', role: 'alert' }, ['P', { class: 'oxd-alert-content-text' }, 'Invalid credentials']],
    ['DIV', { 'aria-hidden': 'true', class: 'toast-error' }, 'Old toast'],
    ['P', {}, 'Signed in as s3cret-pw']]];
const trace = [
    line({ type: 'context-options', browserName: 'chromium', playwrightVersion: '1.60.0', options: { viewport: { width: 1920, height: 1080 } } }),
    'not json',
    frame(first),
    line({ type: 'before', callId: 'c2' }),
    frame(['HTML', {}, ['BODY', {}, 'An iframe']], { frameId: 'f2', isMainFrame: false }),
    frame(second),
].join('\n');

test('page at failure: the last main-frame snapshot, references to earlier snapshots resolved, the browser that ran', () => {
    const p = pageAtFailure(trace, ['s3cret-pw'])!;
    assert.equal(p.url, 'https://hr.example.test/auth/login');
    assert.equal(p.title, 'HR app', 'the title through a reference to the earlier HEAD');
    assert.match(p.text, /^Admin PIM$/m, 'the menu from the earlier snapshot, its items apart');
    assert.match(p.text, /Invalid credentials/);
    assert.deepEqual(p.messages, ['Invalid credentials'], 'the innermost message; hidden toasts are not shown');
    assert.equal(p.browser, 'chromium (Playwright 1.60.0)'); assert.equal(p.viewport, '1920x1080');
    assert.doesNotMatch(p.text, /Hidden text|var token|An iframe|Old toast/);
    assert.doesNotMatch(JSON.stringify(p), /s3cret-pw/, 'form values are never read and secrets on the page are masked');
    assert.match(p.text, /Signed in as •••/);
});

test('page at failure: no snapshots, bad references and deep pages do not break it', () => {
    assert.equal(pageAtFailure(''), null);
    assert.deepEqual(pageAtFailure(line({ type: 'context-options', browserName: 'firefox' })), { messages: [], text: '', browser: 'firefox' });
    const p = pageAtFailure(frame(['HTML', {}, [[5, 0]], [[0, 999]], ['BODY', {}, 'ok']]))!;
    assert.equal(p.text, 'ok');
    let deep: unknown = 'bottom';
    for (let i = 0; i < 2000; i++) deep = ['DIV', {}, deep];
    assert.doesNotThrow(() => pageAtFailure(frame(['HTML', {}, deep])));
});

test('trace zip: trace.trace is read without extracting; a zip without one gives null', () => {
    const zip = makeZip([{ name: 'resources/a.jpeg', data: 'x' }, { name: 'trace.trace', data: trace }]);
    assert.equal(traceTextOf(zip), trace);
    assert.equal(readZipEntry(zip, 'trace.trace', 10), null, 'larger than allowed');
    assert.equal(traceTextOf(makeZip([{ name: 'other.txt', data: 'x' }])), null);
    assert.equal(traceTextOf(Buffer.from('not a zip')), null);
});

test('bug writer: the page goes to Copilot, its messages to Actual, and the instructions weigh it over the error', () => {
    const facts: BugFacts = {
        tag: 'cs-failure-1', signature: 'Login verification failed', category: 'other', sample: 'Login verification failed - Dashboard not visible',
        failures: 1, runs: 1, firstSeen: '2026-11-28T10:00:00Z', lastSeen: '2026-11-28T10:00:00Z',
        scenarios: [{ name: 'Sign in', feature: 'Sign in', testCases: [], stories: [] }],
        env: { name: 'dev' }, system: {},
        page: { url: 'https://hr.example.test/auth/login', title: 'HR app', messages: ['Invalid credentials'], text: 'Login\nInvalid credentials' },
    };
    const d = ruleBugDraft(facts);
    assert.equal(d.actual, 'Login verification failed - Dashboard not visible\nThe page showed: "Invalid credentials"');
    const prompt = JSON.parse(bugPrompt(facts, d));
    assert.deepEqual(prompt.pageAtFailure, { address: 'https://hr.example.test/auth/login', title: 'HR app', messages: ['Invalid credentials'], visibleText: 'Login\nInvalid credentials' });
    assert.equal(JSON.parse(bugPrompt({ ...facts, page: undefined }, d)).pageAtFailure, undefined);
    assert.match(BUG_INSTRUCTIONS, /pageAtFailure/);
    assert.match(BUG_INSTRUCTIONS, /must not claim more than the evidence/);
    assert.match(BUG_INSTRUCTIONS, /returns an empty list/);
});
