/** Bug writer: a failure as a bug a person would have filed (src/quality/bugWriter.ts). */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ATTACH_DEFAULT_MAX, applyBugWording, BugFacts, bugHtml, bugPrompt, readableError, ruleBugDraft, seenAgainHtml, systemInfoHtml } from '../src/quality/bugWriter';
import { AdoClient, AdoRequest } from '../src/ado/client';

const facts = (over: Partial<BugFacts> = {}): BugFacts => ({
    tag: 'cs-failure-abc123', signature: 'expected visible <n>', category: 'assertion', sample: 'Error: Dashboard not visible',
    failures: 3, runs: 2, firstSeen: '2026-11-01T10:00:00Z', lastSeen: '2026-11-03T10:00:00Z',
    scenarios: [{ name: 'Sign in with a valid user_Iteration-2', feature: 'Sign in', file: 'test/shop/features/login.feature', line: 12, testCases: [77, 77], stories: [9] }],
    latest: {
        run: 'run-42', at: '2026-11-03T10:00:00Z', scenario: 'Sign in with a valid user',
        steps: [
            { text: 'Given I open the sign in page', status: 'passed' },
            { text: 'When I enter the user name "standard"', status: 'passed' },
            { text: 'And I wait for the banner', status: 'skipped' },
            { text: 'Then the dashboard should be visible', status: 'failed', error: 'x' },
            { text: 'And the menu should be shown', status: 'not run' },
        ],
        failedStep: { name: 'Then the dashboard should be visible', error: '\u001b[31mError: Dashboard not visible\u001b[0m\n    at Object.<anonymous> (steps.ts:10:5)\n    at node_modules/x.js:1:1' },
        files: [
            { kind: 'screenshot', file: 'shots/fail.png', name: 'fail.png', size: 20_000 },
            { kind: 'har', file: 'net/run.har', name: 'run.har', size: ATTACH_DEFAULT_MAX + 1 },
            { kind: 'report', file: 'index.html', name: 'index.html', size: 10 },
        ],
    },
    env: { name: 'sit', baseUrl: 'https://shop.example.test' }, system: { Browser: 'chromium', Commit: 'abc1234' },
    ...over,
});

test('rule draft: the steps as run up to the failing one, a check worded as a check, the title names what is not true', () => {
    const d = ruleBugDraft(facts());
    assert.equal(d.steps.length, 3, 'skipped and not-run steps are left out, and nothing after the failure');
    assert.ok(d.steps[2].failed && d.steps[2].text.startsWith('Check: '));
    assert.ok(!d.steps[0].failed);
    assert.match(d.title, /^\[sit\] Sign in with a valid user: ".+" is not true$/);
    assert.doesNotMatch(d.title, /Iteration/);
    assert.equal(d.actual, 'Dashboard not visible', 'colour codes, prefix and stack frames are left out');
    assert.equal(d.severity, '2 - High'); assert.equal(d.priority, 2);
    assert.deepEqual(d.links, { testCases: [77], stories: [9] });
    assert.deepEqual(d.attach.map((a) => [a.name, a.pick]), [['fail.png', true], ['run.har', false]], 'reports are not evidence; large files are not ticked');
    assert.ok(d.tags.includes('cs-failure-abc123'));
    assert.match(d.preconditions[0], /sit \(https:\/\/shop\.example\.test\)/);
});

test('rule draft: an action that fails, a set-up failure, no steps at all', () => {
    const f = facts({ category: 'environment' });
    f.latest!.steps = [{ text: 'When I click the "Leave" menu item', status: 'failed' }];
    f.latest!.failedStep = { name: 'When I click the "Leave" menu item', error: 'locator.click: Error: strict mode violation: resolved to 4 elements:\n  1) <a>Leave</a>\n  2) <p>Leave</p>\n  3) <b>Leave</b>\n  4) <i>Leave</i>' };
    const d = ruleBugDraft(f);
    assert.match(d.title, /: ".+" fails$/);
    assert.equal(d.severity, '3 - Medium');
    assert.match(d.actual, /^strict mode violation/);
    assert.match(d.actual, /… and 2 more$/, 'a long list of matched elements is cut to two');
    const none = ruleBugDraft(facts({ latest: undefined }));
    assert.equal(none.steps.length, 1); assert.ok(none.steps[0].failed);
    assert.ok(none.notes.some((n) => /steps were not found/.test(n)));
    assert.ok(none.notes.some((n) => /No screenshot/.test(n)));
});

test('readableError keeps the message, not the noise', () => {
    assert.equal(readableError('TimeoutError: Timed out 5000ms\nCall log:\n  - waiting for locator'), 'Timed out 5000ms');
});

test('HTML: the failing step is marked, text is escaped, evidence and source are listed', () => {
    const f = facts(); const d = ruleBugDraft(f);
    d.actual = '<script>alert(1)</script>';
    const h = bugHtml(d, f);
    assert.match(h, /<b>Check: .+<\/b> ← <span[^>]*>fails here<\/span>/);
    assert.ok(h.includes('&lt;script&gt;') && !h.includes('<script>'));
    assert.match(h, /screenshot: fail\.png/); assert.doesNotMatch(h, /run\.har/);
    assert.match(h, /login\.feature:12/);
    const s = systemInfoHtml(f);
    assert.match(s, /chromium/); assert.match(s, /3 in 2 runs/);
    assert.match(seenAgainHtml(d, f), /Seen again<\/b> in sit, run run-42/);
});

test('Copilot wording: used when it keeps to the rules, the facts stay', () => {
    const d = ruleBugDraft(facts());
    const ok = applyBugWording(d, { title: '[sit] Dashboard does not open after sign in', summary: 'Users cannot reach the dashboard.', likelyCause: 'Probably a product defect.', steps: ['Open the sign in page', 'Sign in as the standard user', 'Look for the dashboard'] });
    assert.equal(ok.wording, 'copilot'); assert.equal(ok.analysis, 'Probably a product defect.');
    assert.equal(ok.steps[2].text, 'Look for the dashboard'); assert.ok(ok.steps[2].failed, 'the failing mark stays');
    assert.equal(ok.actual, d.actual); assert.deepEqual(ok.attach, d.attach);
    const fewer = applyBugWording(d, { title: 't', summary: 's', steps: ['only one'] });
    assert.deepEqual(fewer.steps, d.steps, 'a different number of steps keeps the draft\'s');
    for (const [answer, why] of [[undefined, /no title/], [{ title: 'x', summary: 'uses hunter22' }, /secret/], [{ title: 'x', summary: "page.getByRole('button')" }, /code/]] as const) {
        const r = applyBugWording(d, answer, ['hunter22']);
        assert.equal(r.wording, 'rules'); assert.ok(r.notes.some((n) => why.test(n)));
    }
});

test('uploadAttachment sends the bytes as they are', async () => {
    const seen: AdoRequest[] = [];
    const c = new AdoClient({ orgUrl: 'https://dev.azure.com/acme', project: 'p', pat: 'x', transport: async (r) => { seen.push(r); return { status: 201, body: '{"id":"a1","url":"https://dev.azure.com/acme/_apis/wit/attachments/a1"}' }; } });
    const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
    const r = await c.uploadAttachment('my shot:1.png', bytes);
    assert.equal(r.id, 'a1');
    assert.equal(seen[0].method, 'POST');
    assert.match(seen[0].url, /_apis\/wit\/attachments\?fileName=my%20shot_1\.png/);
    assert.equal(seen[0].headers['Content-Type'], 'application/octet-stream');
    assert.ok(seen[0].bytes?.equals(bytes)); assert.equal(seen[0].body, undefined);
    const bad = new AdoClient({ orgUrl: 'https://dev.azure.com/acme', project: 'p', pat: 'x', transport: async () => ({ status: 403, body: '' }) });
    await assert.rejects(bad.uploadAttachment('a.png', bytes), /Work Items \(Read & write\)/);
});

test('Copilot severity: taken with its reason when it is one of the four, priority follows', () => {
    const d = ruleBugDraft(facts());
    for (const sev of ['1 - Critical', '1', 'critical']) {
        const r = applyBugWording(d, { title: 't', summary: 's', severity: sev, severityReason: 'Nobody can sign in.' });
        assert.equal(r.severity, '1 - Critical', sev); assert.equal(r.priority, 1); assert.equal(r.severityReason, 'Nobody can sign in.');
    }
    const odd = applyBugWording(d, { title: 't', summary: 's', severity: 'Blocker' });
    assert.equal(odd.severity, d.severity); assert.equal(odd.severityReason, undefined);
    assert.match(bugHtml({ ...applyBugWording(d, { title: 't', summary: 's', likelyCause: 'c', severity: '4', severityReason: 'Only the test.' }) }, facts()), /Severity 4 - Low: Only the test\./);
    assert.equal(applyBugWording(d, { title: 't', summary: 's', severityReason: 'password is hunter22' }, ['hunter22']).wording, 'rules', 'a secret in the reason is refused too');
});

test('the prompt carries what the failing step really does', () => {
    const f = facts({ code: { step: 'the dashboard should be visible', code: 'await this.dashboardHeader.waitFor()', elements: [{ name: 'DashboardPage.dashboardHeader', description: 'Dashboard header' }], sql: [{ key: 'Q_USER', query: 'select 1' }] } });
    const p = JSON.parse(bugPrompt(f, ruleBugDraft(f)));
    assert.equal(p.failingStepCode.elements[0].description, 'Dashboard header');
    assert.match(p.failingStepCode.code, /dashboardHeader/);
    assert.equal(p.failingStepCode.sql[0].key, 'Q_USER');
    assert.equal(JSON.parse(bugPrompt(facts(), ruleBugDraft(facts()))).failingStepCode, undefined);
});

test('Copilot writes the expected result too; blank lines leave the error', () => {
    const d = ruleBugDraft(facts());
    assert.equal(applyBugWording(d, { title: 't', summary: 's', expected: 'The dashboard opens.' }).expected, 'The dashboard opens.');
    assert.equal(applyBugWording(d, { title: 't', summary: 's' }).expected, d.expected);
    assert.equal(readableError('strict mode violation: 3 elements:\n\n\n  1) <a>x</a>\n  2) <b>x</b>\n  3) <i>x</i>'), 'strict mode violation: 3 elements:\n1) <a>x</a>\n2) <b>x</b>\n… and 1 more');
});
