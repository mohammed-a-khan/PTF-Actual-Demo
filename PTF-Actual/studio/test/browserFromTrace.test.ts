import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { crc32 } from '../src/core/zip';
import { browserPathFromTrace, reportSteps, traceCalls } from '../src/load/browserFromTrace';
import { validBrowserPath } from '../src/load/browserPath';

/** A one-file ZIP (stored, not compressed), as a trace.zip holds trace.trace. */
function zipOf(name: string, data: Buffer): Buffer {
    const n = Buffer.from(name), crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(n.length, 28);
    const body = Buffer.concat([local, n, data]);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(body.length, 16);
    return Buffer.concat([body, central, n, end]);
}

const WALL = Date.parse('2026-12-01T10:00:00.000Z');
const ev = (id: number, t: number, cls: string, method: string, params: object) => JSON.stringify({ type: 'before', callId: `c${id}`, startTime: 1000 + t, class: cls, method, params });
const TRACE = [
    JSON.stringify({ type: 'context-options', wallTime: WALL, monotonicTime: 1000 }),
    ev(1, 100, 'Frame', 'goto', { url: 'https://shop.example.test/login' }),
    ev(2, 300, 'Frame', 'waitForSelector', { selector: '#user', state: 'visible', timeout: 10000 }),
    ev(3, 320, 'Frame', 'fill', { selector: '#user', value: 'buyer1' }),
    ev(4, 340, 'Frame', 'fill', { selector: 'input[name="password"]', value: 'Sup3rSecret!' }),
    ev(5, 360, 'Frame', 'click', { selector: 'internal:role=button[name="Sign in"i]' }),
    JSON.stringify({ type: 'after', callId: 'c5', endTime: 1400 }),
    ev(6, 380, 'Frame', 'click', { selector: '#flaky' }),
    JSON.stringify({ type: 'after', callId: 'c6', endTime: 1400, error: { message: 'Timeout' } }),
    ev(7, 900, 'Frame', 'textContent', { selector: 'h1' }),
    ev(8, 1200, 'Frame', 'click', { selector: 'internal:text="Orders"i' }),
    ev(9, 1250, 'Frame', 'setInputFiles', { selector: '#file' }),
    ev(10, 1300, 'Frame', 'expect', { selector: 'h1', expression: 'to.have.text', expectedText: [{ string: 'Orders' }], isNot: false }),
].join('\n');

test('a traced BDD scenario: browser actions grouped by its steps, failed attempts and reads left out, secrets never written', () => {
    const calls = traceCalls(zipOf('trace.trace', Buffer.from(TRACE)));
    assert.equal(calls[0].t, WALL + 100, 'trace times on the wall clock');
    assert.ok(calls.find((c) => c.method === 'click' && c.params.selector === '#flaky')!.failed);
    const steps = reportSteps({ steps: [
        { name: 'Given I sign in as a buyer', duration: 700, actions: [{ timestamp: new Date(WALL + 95).toISOString() }] },
        { name: 'When I open my orders', duration: 300, actions: [{ timestamp: new Date(WALL + 1190).toISOString() }] },
        { name: 'Then I see my orders', duration: 5, actions: [] },
    ] });
    const made = browserPathFromTrace('Buyer orders', calls, steps, { secrets: { BUYER_USER: 'buyer1' } });
    const p = validBrowserPath(made.path);
    assert.equal(p.startUrl, 'https://shop.example.test/login');
    assert.deepEqual(p.actions.map((a) => [a.type, a.description, (a.thenActions ?? []).map((x) => x.type)]), [
        ['step', 'Given I sign in as a buyer', ['wait_for', 'fill', 'fill', 'click']],
        ['step', 'When I open my orders', ['click', 'assertion']],
    ]);
    const fills = p.actions[0].thenActions!.filter((x) => x.type === 'fill').map((x) => x.value);
    assert.deepEqual(fills, ['{env:BUYER_USER}', '{env:LOAD_PASSWORD}'], 'a known secret by name; a password typed in the run never written');
    assert.ok(!JSON.stringify(made.path).includes('Sup3rSecret!'));
    assert.ok(made.skipped.some((x) => /LOAD_PASSWORD/.test(x)) && made.skipped.some((x) => /file upload/.test(x)));
    assert.ok(made.steps.some((x) => x.skipped && /Then I see my orders/.test(x.text)), 'a step with no browser action is said');
    assert.throws(() => browserPathFromTrace('x', calls.filter((c) => c.method !== 'goto'), steps), /opened no page/);
    assert.throws(() => traceCalls(zipOf('other.txt', Buffer.from('x'))), /Not a Playwright trace/);
});

test('a traced BDD scenario that signs in (a gateway login): the password step is offered as the sign-in, and chosen it runs once per user', () => {
    const calls = traceCalls(zipOf('trace.trace', Buffer.from(TRACE)));
    const steps = reportSteps({ steps: [
        { name: 'Given I sign in as a buyer', duration: 700, actions: [{ timestamp: new Date(WALL + 95).toISOString() }] },
        { name: 'When I open my orders', duration: 300, actions: [{ timestamp: new Date(WALL + 1190).toISOString() }] },
    ] });
    const plain = browserPathFromTrace('Buyer orders', calls, steps, { secrets: { BUYER_USER: 'buyer1' } });
    assert.equal(plain.signInGuess, 0, 'the step that types a password');
    assert.deepEqual(plain.path.signIn, []);
    const once = browserPathFromTrace('Buyer orders', calls, steps, { secrets: { BUYER_USER: 'buyer1' }, signInUntil: 0 });
    const p = validBrowserPath(once.path);
    assert.deepEqual(p.signIn.map((a) => a.description), ['Given I sign in as a buyer']);
    assert.deepEqual(p.actions.map((a) => a.description), ['When I open my orders']);
    const all = browserPathFromTrace('Buyer orders', calls, steps, { signInUntil: 1 });
    assert.ok(all.skipped.some((x) => /Every step is part of the sign-in/.test(x)));
});
