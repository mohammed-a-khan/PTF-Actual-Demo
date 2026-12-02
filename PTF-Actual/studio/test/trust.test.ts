import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as ts from 'typescript';
import { assertionChanges, assertionKey, bddSummary, reuseWarnings, scenariosOf, verdictOf, type ChangedFile } from '../src/agents/trust';

const FEATURE_BEFORE = `Feature: Checkout
  Background:
    Given I open the shop

  Scenario: Pay by card
    When I pay "4.50" by card
    Then the order is "paid"
    And the receipt shows "4.50"

  Scenario: Refund
    When I refund the order
    Then the order is "refunded"

  Scenario Outline: Vouchers
    When I apply the voucher "<code>"
    Then the total is "<total>"
    Examples:
      | code | total |
      | TEN  | 9.00  |
      | HALF | 5.00  |
`;
const FEATURE_AFTER = `Feature: Checkout
  Background:
    Given I open the shop

  Scenario: Pay by card
    When I pay "4.50" by card
    Then the order is "pending"

  Scenario Outline: Vouchers
    When I apply the voucher "<code>"
    Then the total is "<total>"
    Examples:
      | code | total |
      | TEN  | 9.00  |

  Scenario: Pay by voucher only
    When I pay with the voucher "FULL"
    Then the order is "paid"
`;
const STEPS_BEFORE = `export class S {
    @CSBDDStepDef('the order is {string}')
    async order(s: string) { const t = await this.p.status.text(); expect(t).toBe(s); }

    @CSBDDStepDef('the receipt shows {string}')
    async receipt(s: string) { if (!(await this.p.receipt.text()).includes(s)) throw new Error('no ' + s); }
}`;
const STEPS_AFTER = `export class S {
    @CSBDDStepDef('the order is {string}')
    async order(s: string) { const t = await this.p.status.text(); expect(t).toContain(s.slice(0, 2)); }

    @CSBDDStepDef('the receipt shows {string}')
    async receipt(s: string) { await this.p.receipt.text(); }

    @CSBDDStepDef('I pay with the voucher {string}')
    async voucher(c: string) { await this.p.voucher.fill(c); }

    @CSBDDStepDef('I click on the {string} button')
    async press(n: string) { await this.p.button(n).click(); }
}`;
const PAGE_BEFORE = `@CSPage('cart')\nexport class CartPage extends CSBasePage {\n    @CSGetElement({ css: '#total' })\n    public total!: any;\n    @CSGetElement({ css: '#old' })\n    public old!: any;\n}`;
const PAGE_AFTER = `@CSPage('cart')\nexport class CartPage extends CSBasePage {\n    @CSGetElement({ css: '#total' })\n    public total!: any;\n    @CSGetElement({ testId: 'voucher' })\n    public voucher!: any;\n}`;

const FILES: ChangedFile[] = [
    { path: 'test/shop/features/checkout.feature', status: 'M', before: FEATURE_BEFORE, after: FEATURE_AFTER },
    { path: 'test/shop/steps/shop.steps.ts', status: 'M', before: STEPS_BEFORE, after: STEPS_AFTER },
    { path: 'test/shop/pages/CartPage.ts', status: 'M', before: PAGE_BEFORE, after: PAGE_AFTER },
    { path: 'test/shop/features/new.feature', status: 'A', before: null, after: 'Feature: New\n  Scenario: x\n    Then y\n' },
];

test('scenarios: steps with And resolved, Background left out, example rows', () => {
    const s = scenariosOf(FEATURE_BEFORE);
    assert.deepEqual(s.map((x) => x.name), ['Pay by card', 'Refund', 'Vouchers']);
    assert.deepEqual(s[0].steps.map((x) => x.keyword), ['When', 'Then', 'Then']);
    assert.deepEqual(s[2].examples, ['| TEN | 9.00 |', '| HALF | 5.00 |']);
});

test('what the tests check: a changed and a removed Then, a removed scenario, fewer examples, weakened and removed assertions', () => {
    const a = assertionChanges(ts, FILES);
    assert.deepEqual(a.map((x) => [x.kind, x.where, x.before, x.after]), [
        ['then-changed', 'Scenario "Pay by card"', 'Then the order is "paid"', 'Then the order is "pending"'],
        ['then-removed', 'Scenario "Pay by card"', 'Then the receipt shows "4.50"', undefined],
        ['scenario-removed', 'Scenario "Refund"', '2 steps, 1 checks', undefined],
        ['examples-removed', 'Scenario Outline "Vouchers"', '1 example row(s) fewer: | HALF | 5.00 |', undefined],
        ['assertion-changed', 'Step "the order is {string}"', 'expect(t).toBe(s)', 'expect(t).toContain(s.slice(0, 2))'],
        ['assertion-removed', 'Step "the receipt shows {string}"', "if (!(await this.p.receipt.text()).includes(s)) throw new Error('no ' + s)", undefined],
    ].map((r) => r.map((x) => x)) as never);
    // Only new files or new scenarios: nothing checks less.
    assert.deepEqual(assertionChanges(ts, [FILES[3]]), []);
    assert.equal(assertionKey(a), assertionKey(assertionChanges(ts, FILES)), 'the same changes, the same key');
    assert.notEqual(assertionKey(a), assertionKey(a.slice(1)));
});

test('reuse and the change in BDD terms', () => {
    const existing = [{ pattern: 'I click the {string} button', file: 'test/shop/steps/common.steps.ts', line: 4 }, { pattern: 'the order is {string}', file: 'test/shop/steps/shop.steps.ts', line: 2 }];
    const r = reuseWarnings(ts, FILES, existing);
    assert.deepEqual(r.map((x) => [x.pattern, x.like, x.same]), [['I click on the {string} button', 'I click the {string} button', false]]);
    const b = bddSummary(ts, FILES);
    assert.deepEqual(b.scenarios.map((s) => [s.change, s.name, s.checks]), [['changed', 'Pay by card', 1], ['changed', 'Vouchers', 1], ['added', 'Pay by voucher only', 1], ['removed', 'Refund', 1], ['added', 'x', 1]]);
    assert.deepEqual(b.steps.newDefinitions, ['I pay with the voucher {string}', 'I click on the {string} button']);
    assert.deepEqual(b.elements, [{ page: 'CartPage', prop: 'voucher', change: 'added' }, { page: 'CartPage', prop: 'old', change: 'removed' }]);
});

test('the verdict: verified, needs a sign-off for these changes only, signed off, not verified', () => {
    const a = assertionChanges(ts, FILES);
    assert.equal(verdictOf({ ranTests: true, passed: true, assertions: [] }).verdict, 'verified');
    assert.equal(verdictOf({ ranTests: true, passed: true, assertions: a }).verdict, 'needs-sign-off');
    const signOff = { by: 'mohammed', at: '2026-12-02T10:00:00Z', key: assertionKey(a) };
    assert.equal(verdictOf({ ranTests: true, passed: true, assertions: a, signOff }).verdict, 'signed-off');
    assert.equal(verdictOf({ ranTests: true, passed: true, assertions: a.slice(0, 2), signOff }).verdict, 'needs-sign-off', 'a sign-off is for the changes it saw');
    assert.equal(verdictOf({ ranTests: false, passed: true, assertions: [] }).verdict, 'not-verified');
    assert.match(verdictOf({ ranTests: true, passed: false, assertions: [] }).why, /did not pass/);
});
