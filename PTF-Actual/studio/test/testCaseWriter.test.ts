/** Test case writer: scenarios as test cases a person would have written (src/ado/testCaseWriter.ts). */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { actionText, applyWording, maskCode, automationIdOf, draftHash, expectedText, gatherFacts, isBookkeepingTag, isCheck, methodBody, parseScenario, readable, ruleDraft, sqlIn } from '../src/ado/testCaseWriter';
import { nameGuid } from '../src/ado/testPlans';
import { filterRows } from '../src/data/rowFilter';
import { extractStepDefs } from '../src/lang/steps';

const FEATURE = `@shop @P2
Feature: Orders

  Background:
    Given I am logged in as "<user>"

  @TestCaseId:77 @RunId:{5} @ac1
  Scenario Outline: Approve an order <orderId>
    When I open the orders page
    And I approve order "<orderId>"
    Then the order status should be "Approved"
    And I should see the following columns:
      | Order | Status |
    Examples: {"type": "json", "source": "test/shop/data/orders.json", "path": "$.data[*]", "filter": "runFlag=Yes AND region=EU"}

  Scenario: Table rows
    Given I enter username "<user>" and password "<password>"
    Examples:
      | user | password |
      | ann  | s3cret!  |
`;

const STEPS = `export class OrderSteps {
    @CSBDDStepDef('I approve order {string}')
    async approve(id: string) {
        const rows = await this.db.query('DB_QUERY_ORDER_BY_ID', [id]);
        await this.ordersPage.approve(id);
    }
    @CSBDDStepDef('I open the orders page')
    async open() { await this.ordersPage.navigate(); }
}`;

test('the framework\'s data filter: AND / OR, operators, case-insensitive columns and values, numbers', () => {
    const rows = [{ RunFlag: 'Yes', region: 'EU', n: '5' }, { RunFlag: 'yes', region: 'US', n: '40' }, { RunFlag: 'No', region: 'EU', n: '100' }];
    const pick = (f: string) => filterRows(rows, f).map((r) => r.n).join(',');
    assert.equal(pick('runFlag=Yes AND region=EU'), '5');
    assert.equal(pick('runFlag=Yes'), '5,40', 'values compared case-insensitively, as the framework does');
    assert.equal(pick('region=US OR n>=100'), '40,100');
    assert.equal(pick('n>=40'), '40,100', 'numbers as numbers');
    assert.equal(pick('region~u'), '5,40,100');
    assert.equal(pick('region:EU,APAC'), '5,100');
    assert.equal(pick('nope=1'), '');
});

test('parse a scenario: Background, tags, a JSON or table Examples, a step\'s own table', () => {
    const sc = parseScenario(FEATURE, 8)!;
    assert.equal(sc.name, 'Approve an order <orderId>');
    assert.deepEqual(sc.featureTags, ['@shop', '@P2']);
    assert.deepEqual(sc.tags, ['@TestCaseId:77', '@RunId:{5}', '@ac1']);
    assert.deepEqual(sc.steps.map((s) => [s.keyword, s.background]), [['Given', true], ['When', false], ['And', false], ['Then', false], ['And', false]]);
    assert.deepEqual(sc.steps[4].table, [['Order', 'Status']]);
    assert.deepEqual(sc.examples, { source: 'test/shop/data/orders.json', type: 'json', path: '$.data[*]', filter: 'runFlag=Yes AND region=EU', sheet: undefined });
    const t = parseScenario(FEATURE, 16)!;
    assert.deepEqual(t.table, [{ user: 'ann', password: 's3cret!' }]);
    assert.equal(parseScenario(FEATURE, 9), null, 'not a scenario line');
    assert.equal(isBookkeepingTag('@TestCaseId:77'), true); assert.equal(isBookkeepingTag('@ac1'), false);
});

test('wording rules: actions as instructions, checks as what is seen, placeholders and secrets in words', () => {
    assert.equal(actionText('I click on the Login button'), 'Click the Login button');
    assert.equal(actionText('I click Search button'), 'Click the Search button');
    assert.equal(actionText('I enter "ann" in Username field'), 'Enter "ann" in the Username field');
    assert.equal(actionText('I am logged in to Orange HRM application'), 'Log in to Orange HRM');
    assert.equal(actionText('I navigate to the admin page'), 'Go to admin page');
    assert.equal(actionText('AI "Type \'Admin\' in the Username field"'), "Enter 'Admin' in the Username field");
    assert.equal(expectedText('I should see the Dashboard page'), 'Dashboard page is shown');
    assert.equal(expectedText('the order status should be "Approved"'), 'The order status is "Approved"');
    assert.equal(expectedText('I should NOT be logged in'), 'The user is not logged in');
    assert.equal(expectedText('I should remain on the login page'), 'The login page is still shown');
    assert.equal(isCheck('I should see "Logout" option'), true); assert.equal(isCheck('I click Logout'), false);
    assert.equal(readable('Type \'{config:APP_PASSWORD}\' in the Password field'), 'Type the configured APP_PASSWORD value in the Password field');
    assert.equal(actionText('I enter username "Admin" and password "admin123"'), 'Enter username "Admin" and password "(from the secure test data)"', 'the value next to a password never goes in');
});

test('facts and the rules\' draft: every filtered row as parameters, SQL per step, secrets masked, bookkeeping tags out, the Studio\'s automation id', async () => {
    const defs = extractStepDefs(STEPS, 'test/shop/steps/order.steps.ts', false);
    const files: Record<string, string> = { 'test/shop/steps/order.steps.ts': STEPS };
    const deps = {
        readFile: (rel: string) => files[rel] ?? null, stepDefs: [...defs, { pattern: 'I am logged in as {string}', file: 'x', line: 1, builtIn: true, regex: /^I am logged in as "([^"]*)"$/ }, { pattern: 'the order status should be {string}', file: 'x', line: 1, builtIn: true, regex: /^the order status should be "([^"]*)"$/ }, { pattern: 'I should see the following columns:', file: 'x', line: 1, builtIn: true, regex: /^I should see the following columns:$/ }],
        config: { BASE_URL: 'https://shop.example.test', DB_QUERY_ORDER_BY_ID: 'SELECT status FROM orders WHERE id = ?', DB_PASSWORD: '***' },
        rows: async () => [{ runFlag: 'Yes', region: 'EU', user: 'ann', orderId: 'O-1', password: 'pw1' }, { runFlag: 'Yes', region: 'US', user: 'bob', orderId: 'O-2', password: 'pw2' }, { runFlag: 'yes', region: 'eu', user: 'cy', orderId: 'O-3', password: 'pw3' }],
        env: 'qa',
    };
    const f = await gatherFacts('test/shop/features/orders.feature', FEATURE, 8, deps);
    assert.deepEqual(f.rows.map((r) => r.orderId), ['O-1', 'O-3'], 'the filter as the framework applies it');
    assert.equal(f.rows[0].password, '(from the secure test data)', 'a secret column never leaves');
    assert.equal(f.rowsTotal, 3);
    assert.deepEqual(f.steps.find((s) => s.text.startsWith('I approve'))!.sql, [{ key: 'DB_QUERY_ORDER_BY_ID', query: 'SELECT status FROM orders WHERE id = ?' }]);
    assert.deepEqual(f.tags, ['@shop', '@P2', '@ac1'], 'no @TestCaseId / @RunId');
    assert.equal(f.automationId, nameGuid('test/shop/features/orders.feature\u0000Approve an order <orderId>'), 'the AutomatedTestId the Studio already gives the scenario');
    assert.equal(f.automationId, automationIdOf('./test/shop/features/orders.feature', 'Approve an order <orderId>'));
    const d = ruleDraft(f);
    assert.equal(d.title, 'Approve an order');
    assert.deepEqual(d.steps.map((s) => s.action), ['Log in as @user', 'Open the orders page', 'Approve order @orderId (the test data comes from the database: DB_QUERY_ORDER_BY_ID)']);
    assert.match(d.steps[2].expected, /^The order status is "Approved"\nThe following columns are shown|^The order status is "Approved"\n.*Order \/ Status/);
    assert.deepEqual(d.parameters, { names: ['user', 'orderId'], rows: [{ user: 'ann', orderId: 'O-1' }, { user: 'cy', orderId: 'O-3' }] });
    assert.match(d.description, /<h3>Technical details<\/h3>.*DB_QUERY_ORDER_BY_ID.*SELECT status FROM orders/s, 'the SQL in Technical details, not in the steps');
    assert.match(d.description, /https:\/\/shop\.example\.test/);
    assert.doesNotMatch(JSON.stringify(d), /pw1|pw2|pw3/);
    assert.equal(d.priority, 2);
    assert.deepEqual(d.tags, ['shop', 'P2', 'ac1']);
    assert.equal(draftHash(d), draftHash({ ...d, notes: ['x'], wording: 'copilot' } as typeof d), 'the hash is what the test case holds');
    assert.match(methodBody(STEPS, 2), /DB_QUERY_ORDER_BY_ID/);
    assert.deepEqual(sqlIn("x('NOT_A_QUERY')", { NOT_A_QUERY: 'hello' }), []);
});

test('Copilot\'s wording is used only when it keeps the rules', () => {
    const d = { title: 'T', steps: [{ action: 'Log in as @user', expected: '' }, { action: 'Approve order @orderId', expected: 'The status is Approved' }], parameters: { names: ['user', 'orderId'], rows: [] }, description: '', preconditions: '', tags: [], wording: 'rules' as const, notes: [] };
    const good = applyWording(d, { title: 'Approve an order as a manager', steps: [{ action: 'Log in as @user', expected: 'The home page is shown' }, { action: 'Approve the order @orderId', expected: 'The order shows the status Approved' }] });
    assert.equal(good.wording, 'copilot'); assert.equal(good.title, 'Approve an order as a manager');
    for (const [answer, why] of [
        [{ steps: [{ action: 'When I log in as @user', expected: '' }, { action: 'Approve @orderId', expected: '' }] }, /Gherkin/],
        [{ steps: [{ action: 'Log in as ann', expected: '' }, { action: 'Approve @orderId', expected: '' }] }, /dropped the parameter @user/],
        [{ steps: [{ action: 'Log in as @user', expected: '' }, { action: 'await this.page.click() for @orderId', expected: '' }] }, /code/],
        [{ steps: [{ action: 'Log in as @user', expected: 'SELECT status FROM orders' }, { action: 'Approve @orderId', expected: '' }] }, /SQL/],
        [{ steps: [{ action: 'Log in as @user with hunter22', expected: '' }, { action: 'Approve @orderId', expected: '' }] }, /secret/],
        ['no json', /no steps/],
    ] as Array<[unknown, RegExp]>) {
        const r = applyWording(d, answer, ['hunter22']);
        assert.equal(r.wording, 'rules'); assert.match(r.notes.at(-1)!, why);
        assert.deepEqual(r.steps, d.steps, 'the rules\' draft stays');
    }
});

test('one question to Copilot: a session without tools, its answer, then it ends; JSON found in the answer', async () => {
    const { askOnce, jsonIn } = await import('../src/agents/oneShot');
    let started: { mission: { tools: unknown[]; readOnly?: boolean; unattended?: boolean; listener?: (e: unknown) => void } } | null = null; let aborted = false;
    const agent = {
        async start(o: never) { started = o; return { id: 's1' }; },
        async send(_id: string, text: string) { setImmediate(() => { started!.mission.listener!({ type: 'assistant', text: `Here it is:\n\`\`\`json\n{"echo": ${JSON.stringify(text)}}\n\`\`\``, seq: 1, at: 1 }); started!.mission.listener!({ type: 'idle', seq: 2, at: 2 }); }); },
        async abort() { aborted = true; },
        usageOf: () => ({ usage: { calls: 1, inputTokens: 1, outputTokens: 1, cost: 0, model: 'm' }, busy: false, pending: 0 }),
    };
    const r = await askOnce(agent as never, { repoRoot: '/r', title: 'T', instructions: 'I', message: 'hello' });
    assert.deepEqual(jsonIn(r.answer), { echo: 'hello' });
    assert.deepEqual([started!.mission.tools, started!.mission.readOnly, started!.mission.unattended, aborted, r.calls], [[], true, true, true, 1]);
    assert.equal(jsonIn('no json at all'), undefined);
    const slow = await askOnce({ ...agent, async send() { /* never answers */ } } as never, { repoRoot: '/r', title: 'T', instructions: 'I', message: 'x', timeoutMs: 50 });
    assert.match(slow.error!, /No answer within/);
});

test('what a step really does: its code and the page methods it calls, elements with their descriptions, secrets masked', async () => {
    const { stepCode, maskCode, expectedFromCode } = await import('../src/ado/testCaseWriter');
    const steps = `export class LoginSteps {
    @Page('login') private loginPage!: LoginPage;
    @CSBDDStepDef('I log in')
    async login() {
        await this.loginPage.signIn();
    }
}`;
    const page = { className: 'LoginPage', id: 'login', file: 'p.ts', methods: [], text: `class LoginPage {
    public async signIn(): Promise<void> {
        await this.username.fill('admin');
        await this.password.fill(password = 'hunter22');
        await this.loginButton.click();
        await this.dashboardHeading.waitForVisible();
    }
}`, elements: [{ prop: 'username', description: 'User name field' }, { prop: 'loginButton', description: 'Login button' }, { prop: 'dashboardHeading', description: 'Dashboard heading' }] };
    const r = stepCode(steps, 3, [page]);
    assert.match(r.code, /this\.loginPage\.signIn\(\)[\s\S]*\/\/ LoginPage\.signIn\(\)[\s\S]*loginButton\.click/);
    assert.deepEqual(r.elements.map((e) => e.description), ['User name field', 'Login button', 'Dashboard heading']);
    assert.equal(maskCode(r.code).includes('hunter22'), false, 'a value next to a password name is masked');
    assert.equal(maskCode("fill('S3cr3t!x')", ['S3cr3t!x']), "fill('***')", 'a stored secret value is masked anywhere');
    assert.equal(expectedFromCode(r), 'Dashboard heading is shown.', 'what the code waits for is what the tester sees');
});

test('maskCode hides password values but not a reporter\'s pass()', () => {
    assert.equal(maskCode("CSReporter.pass('Logged in'); login(password: 'hunter22')"), "CSReporter.pass('Logged in'); login(password: '***')");
});
