/** Two-way sync between scenarios and test cases (src/ado/syncReview.ts). */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { adoContent, baselineOf, checkPulled, classify, replaceBlock, scenarioBlock, scenarioFingerprint, stepChanges } from '../src/ado/syncReview';
import { extractStepDefs } from '../src/lang/steps';

const FEATURE = `Feature: Orders

  Background:
    Given I am logged in as "admin"

  @TestCaseId:77
  Scenario: Approve an order
    When I open the orders page
    # a comment
    And I approve order "42"
    Then the order status should be "Approved"

  @TestCaseId:78
  Scenario Outline: Reject <id>
    When I reject order "<id>"
    Examples:
      | id |
      | 1  |
`;

test('scenario block: from its Scenario line to the next tag line, trailing blanks left out', () => {
    const b = scenarioBlock(FEATURE, 7)!;
    assert.equal(b.lines[0].trim(), 'Scenario: Approve an order');
    assert.equal(b.lines.at(-1)!.trim(), 'Then the order status should be "Approved"');
    assert.equal(scenarioBlock(FEATURE, 8), null);
    assert.equal(scenarioBlock(FEATURE, 14)!.lines.at(-1)!.trim(), '| 1  |');
});

test('fingerprint: comments and spacing do not count; steps, the Background and examples do', () => {
    const f = scenarioFingerprint(FEATURE, 7);
    assert.equal(scenarioFingerprint(FEATURE.replace('# a comment', '# another').replace('    When I open', '      When   I open'), 7), f);
    assert.notEqual(scenarioFingerprint(FEATURE.replace('"42"', '"43"'), 7), f);
    assert.notEqual(scenarioFingerprint(FEATURE.replace('"admin"', '"clerk"'), 7), f, 'the Background is part of it');
    assert.notEqual(scenarioFingerprint(FEATURE.replace('| 1  |', '| 2  |'), 14), scenarioFingerprint(FEATURE, 14));
    assert.equal(scenarioFingerprint(FEATURE.replace('| 1  |', '| 2  |'), 7), f, "another scenario's change is not this one's");
});

const s = (action: string, expected = '') => ({ action, expected });

test('step changes: same, changed, added, removed', () => {
    const before = [s('Open the orders page'), s('Approve order 42', 'Status is Approved'), s('Sign out')];
    const after = [s('Open the orders page'), s('Approve order 42', 'Status is Approved and a mail is sent'), s('Check the audit log'), s('Sign out')];
    const c = stepChanges(before, after);
    assert.deepEqual(c.map((x) => x.op), ['same', 'changed', 'added', 'same']);
    assert.equal(c[1].after!.expected, 'Status is Approved and a mail is sent');
    assert.deepEqual(stepChanges(before, before.slice(1)).map((x) => x.op), ['removed', 'same', 'same']);
    assert.deepEqual(stepChanges([s('a  b')], [s('a b')]).map((x) => x.op), ['same'], 'spacing is not a change');
});

test('classify: the three-way comparison', () => {
    const tc = { title: 'Approve an order', steps: [s('Open the orders page'), s('Approve order 42', 'Approved')], parameters: { names: ['id'], rows: [{ id: '1' }] } };
    const fp = scenarioFingerprint(FEATURE, 7);
    const base = baselineOf(tc, fp);
    const ado = (t = tc, rev = 5) => ({ rev, content: adoContent(t) });
    assert.equal(classify({ base, baseRev: 5, scenarioNow: fp, ado: ado() }).state, 'in-sync');
    assert.equal(classify({ base, baseRev: 5, scenarioNow: fp, ado: ado(tc, 6) }).state, 'in-sync', 'a new revision with the same content (state, assignee) is not a change');
    assert.equal(classify({ base, baseRev: 5, scenarioNow: 'other', ado: ado() }).state, 'code-changed');
    const edited = { ...tc, steps: [...tc.steps, s('Check the audit log')] };
    const r = classify({ base, baseRev: 5, scenarioNow: fp, ado: ado(edited, 7) });
    assert.equal(r.state, 'ado-changed'); assert.deepEqual(r.adoChanged, ['steps']);
    assert.equal(classify({ base, baseRev: 5, scenarioNow: 'other', ado: ado(edited, 7) }).state, 'both-changed');
    assert.deepEqual(classify({ base, baseRev: 5, scenarioNow: fp, ado: ado({ ...tc, title: 'Approve', parameters: { names: ['id'], rows: [{ id: '2' }] } }, 8) }).adoChanged, ['title', 'parameters']);
    assert.equal(classify({ scenarioNow: fp, ado: ado() }).state, 'no-baseline');
    assert.equal(classify({ base, baseRev: 5, scenarioNow: fp, ado: null }).state, 'missing');
});

const DEFS = extractStepDefs(`
@CSBDDStepDef('I am logged in as {string}') a() {}
@CSBDDStepDef('I open the orders page') b() {}
@CSBDDStepDef('I approve order {string}') c() {}
@CSBDDStepDef('the order status should be {string}') d() {}
@CSBDDStepDef('I reject order {string}') e() {}
`, 'steps/orders.steps.ts', false);

test('the pulled scenario is checked: one scenario, no tags, steps that match definitions, file indentation', () => {
    const answer = { scenario: '```\nScenario: Approve an order\n  When I open the orders page\n  And I approve order "42"\n  Then the order status should be "Approved"\n  And the audit log shows "approved 42"\n```', summary: 'Added the audit check.', newSteps: ['the audit log shows "approved 42"'] };
    const r = checkPulled({ ...answer, scenario: answer.scenario.replace(/```\n?/g, '') }, { name: 'Approve an order', defs: DEFS, indent: '  ' });
    assert.ok(!('error' in r));
    if ('error' in r) return;
    assert.equal(r.block[0], '  Scenario: Approve an order');
    assert.equal(r.block[1], '    When I open the orders page');
    assert.deepEqual(r.unmatched, ['the audit log shows "approved 42"']);
    assert.deepEqual(r.newSteps, ['the audit log shows "approved 42"']);
    const outline = checkPulled({ scenario: 'Scenario Outline: Reject <id>\n  When I reject order "<id>"\n  Examples:\n    | id |\n    | 1 |' }, { name: 'Reject <id>', defs: DEFS, indent: '  ' });
    assert.ok(!('error' in outline) && outline.unmatched.length === 0, 'placeholders match {string}');
    const tagged = checkPulled({ scenario: '@smoke\nScenario: X\n  When I open the orders page' }, { name: 'X', defs: DEFS, indent: '' });
    assert.ok(!('error' in tagged) && tagged.block[0] === 'Scenario: X', 'tags in the answer are dropped: the file keeps its own');
    for (const [a, why] of [[{}, /no scenario/], [{ scenario: 'When I open the orders page' }, /Scenario line/], [{ scenario: 'Scenario: X\nFeature: Y' }, /more than one/], [{ scenario: 'Scenario: X\n  When I log in with "hunter22"' }, /secret/]] as const) {
        const r2 = checkPulled(a, { name: 'X', defs: DEFS, indent: '', secrets: ['hunter22'] });
        assert.ok('error' in r2 && why.test(r2.error), JSON.stringify(a));
    }
});

test('replaceBlock swaps only that scenario and keeps line endings', () => {
    const crlf = FEATURE.replace(/\n/g, '\r\n');
    const out = replaceBlock(crlf, 7, ['  Scenario: Approve an order', '    When I open the orders page']);
    assert.ok(out.includes('\r\n  Scenario: Approve an order\r\n    When I open the orders page\r\n\r\n  @TestCaseId:78'));
    assert.ok(out.includes('Scenario Outline: Reject <id>'));
    assert.throws(() => replaceBlock(FEATURE, 8, ['x']), /No scenario/);
});
