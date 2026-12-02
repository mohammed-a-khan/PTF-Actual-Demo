import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as ts from 'typescript';
import { extractStepDefs } from '../src/lang/steps';
import { alike, analyseLibrary, bodyKey, planFixes, renameElementReads, stepMethods, wordingKey, type Fix, type SourceFile } from '../src/framework/library';

const STEPS = `import { StepDefinitions, Page, CSBDDStepDef } from '@x/bdd';
import { HomePage, CartPage } from '../pages/Pages';

@StepDefinitions
export class ShopSteps {
    @Page('home') private home!: HomePage;

    /** Opens the shop. */
    @CSBDDStepDef('I open the shop')
    async open(): Promise<void> { await this.home.navigate(); }

    @CSBDDStepDef('I click the {string} button')
    async click(name: string): Promise<void> { await this.home.button(name).click(); }

    @CSBDDStepDef('I click on the {string} button')
    async clickOn(label: string): Promise<void> {
        // the same, another wording
        await this.home.button(label).click();
    }

    @CSBDDStepDef('I search for {string}')
    async search(q: string): Promise<void> { await this.home.searchBox.fill(q); await this.home.searchButton.click(); }

    @CSBDDStepDef('I look for {string}')
    async lookFor(q: string): Promise<void> { await this.home.searchField.fill(q); await this.home.searchButton.click(); }

    @CSBDDStepDef('I wait {int} seconds')
    async wait(n: number): Promise<void> { await new Promise((r) => setTimeout(r, n * 1000)); }

    @CSBDDStepDef('I never get used')
    async never(): Promise<void> { }
}
`;
const MORE = `import { CSBDDStepDef } from '@x/bdd';
export class OtherSteps {
    @CSBDDStepDef('I open the  Shop')
    async openAgain(): Promise<void> { await this.x.navigate(); }
}
`;
const PAGES = `import { CSBasePage, CSPage, CSGetElement } from '@x/core';

@CSPage('home')
export class HomePage extends CSBasePage {
    @CSGetElement({ css: '#q', description: 'Search box' })
    public searchBox!: any;
    @CSGetElement({ css: '#q', description: 'Search field' })
    public searchField!: any;
    @CSGetElement({ css: 'button.search', description: 'Search button' })
    public searchButton!: any;
    @CSGetElement({ css: '#promo', description: 'Promo banner' })
    public promo!: any;
    button(n: string) { return this.searchField; }
}

@CSPage('cart')
export class CartPage extends CSBasePage {
    @CSGetElement({ css: '#total' })
    public total!: any;
}
`;
const FEATURE = `Feature: Shop
  Scenario: Find a pen
    Given I open the shop
    When I click on the "Search" button
    And I click the "Go" button
    And I search for "pen"
    And I look for "ink"
    And I wait 2 seconds
`;
const BUILTIN = `export class Fw { @CSBDDStepDef('I wait {int} seconds') async w(n: number) {} @CSBDDStepDef('I go to {string}') async g(u: string) {} }`;

function lib() {
    const code: SourceFile[] = [{ path: 'test/shop/steps/shop.steps.ts', text: STEPS }, { path: 'test/shop/steps/other.steps.ts', text: MORE }, { path: 'test/shop/pages/Pages.ts', text: PAGES }];
    const features: SourceFile[] = [{ path: 'test/shop/features/shop.feature', text: FEATURE }];
    const mine = [...extractStepDefs(STEPS, code[0].path, false), ...extractStepDefs(MORE, code[1].path, false)];
    const builtIns = extractStepDefs(BUILTIN, 'node_modules/fw/steps.js', true);
    // The framework loads the team's steps before its own.
    const defsFor = () => [...mine, ...builtIns];
    return { code, features, mine, builtIns, defsFor, input: { defsFor, defs: mine, builtIns, features, code } };
}

test('library: wordings, bodies and step methods', () => {
    assert.equal(wordingKey('I click  the {string} Button'), 'i click the {} button');
    assert.ok(alike('I click the {string} button', 'I click on the {string} button'));
    assert.ok(!alike('I click the {string} button', 'I click the {int} button'), 'other values');
    assert.ok(!alike('I open the shop', 'I close the cart'));
    assert.ok(!alike('the test result should be {string}', 'the current browser should be {string}'), 'other nouns: other steps');
    assert.ok(alike('I press the {string} button', 'I click on {string} button'), 'a synonym and filler words');
    assert.ok(!alike('I click {string}', 'I double click {string}'), 'a meaningful word added');
    const ms = stepMethods(ts, STEPS, 'a.ts');
    assert.deepEqual(ms.map((m) => [m.pattern, m.method]).slice(0, 3), [['I open the shop', 'open'], ['I click the {string} button', 'click'], ['I click on the {string} button', 'clickOn']]);
    assert.equal(bodyKey(ms[1]), bodyKey(ms[2]), 'same code, other parameter names and a comment');
    assert.notEqual(bodyKey(ms[3]), bodyKey(ms[4]));
    assert.ok(STEPS.slice(ms[0].start, ms[0].end).startsWith('    /** Opens the shop. */\n    @CSBDDStepDef'), 'its comment goes with it');
});

test('library: unused, the same wording twice, the same as a framework step, alike steps; page objects and elements', () => {
    const l = lib();
    const r = analyseLibrary(ts, l.input);
    const by = Object.fromEntries(r.findings.map((f) => [f.id, f]));
    const kinds = r.findings.map((f) => `${f.kind}: ${f.title}`).sort();
    assert.deepEqual(kinds, [
        'alike-steps: "I click on the {string} button" and "I click the {string} button" are alike',
        'alike-steps: "I look for {string}" and "I search for {string}" are alike',
        'same-as-framework: "I wait {int} seconds" repeats a framework step',
        'same-locator: HomePage.searchField and .searchBox find the same element',
        'same-wording: "I open the  Shop" is defined twice',
        'unused-element: HomePage.promo is not used',
        'unused-page: Page object CartPage is not used',
        'unused-step: "I never get used" is not used',
    ]);
    // The same code, a few words apart: mergeable; another code: shown only.
    const click = r.findings.find((f) => f.kind === 'alike-steps' && f.title.includes('click'))!;
    assert.equal(click.fix?.kind, 'merge-step');
    assert.equal(r.findings.find((f) => f.kind === 'alike-steps' && f.title.includes('look'))!.fix, undefined);
    assert.match(r.findings.find((f) => f.kind === 'alike-steps' && f.title.includes('look'))!.detail, /code differs/);
    assert.equal(by['same-as-framework:test/shop/steps/shop.steps.ts:27'].fix?.kind, 'merge-step');
    assert.equal(r.findings.find((f) => f.kind === 'same-wording')!.fix?.kind, 'remove-step', 'never runs: removed');
    assert.deepEqual([r.totals.steps, r.totals.unusedSteps, r.totals.duplicateSteps, r.totals.unusedPages, r.totals.unusedElements, r.totals.duplicateElements], [8, 1, 4, 1, 1, 1]);
});

test('library fixes: one change per file, feature steps keep their values, reads follow a merged element, the code that changed since is reported', () => {
    const l = lib();
    const r = analyseLibrary(ts, l.input);
    const fixes = r.findings.filter((f) => f.fix).map((f) => f.fix!) as Fix[];
    const files = new Map([...l.code, ...l.features].map((f) => [f.path, f.text]));
    const plan = planFixes(ts, fixes, (p) => files.get(p) ?? null, l.features, l.defsFor, l.code);
    assert.deepEqual(plan.problems, []);
    const after = Object.fromEntries(plan.edits.map((e) => [e.path, e.after]));
    // Feature: merged wordings, values kept.
    assert.equal(after['test/shop/features/shop.feature'], FEATURE.replace('I click on the "Search" button', 'I click the "Search" button'));
    assert.deepEqual(plan.features, ['test/shop/features/shop.feature']);
    // Steps: the merged, unused and framework-repeating definitions are gone; the others stay.
    const steps = after['test/shop/steps/shop.steps.ts']!;
    assert.doesNotMatch(steps, /I click on the|I never get used|I wait \{int\} seconds/);
    assert.match(steps, /'I click the \{string\} button'/);
    assert.match(steps, /'I look for \{string\}'/);
    assert.doesNotMatch(steps, /\n\s*\n\s*\n/, 'no double blank lines left');
    // The element merge keeps the first one: reads of searchField become searchBox, in the steps (through @Page('home')) and the page.
    assert.match(steps, /async lookFor\(q: string\): Promise<void> \{ await this\.home\.searchBox\.fill\(q\)/);
    assert.doesNotMatch(steps, /searchField/);
    const pages = after['test/shop/pages/Pages.ts']!;
    assert.doesNotMatch(pages, /searchField|promo|CartPage/);
    assert.match(pages, /return this\.searchBox;/);
    // The removed page object leaves the imports.
    assert.match(steps, /import \{ HomePage \} from '\.\.\/pages\/Pages';/);
    // The other step file: its duplicate removed, the file kept (a class is left).
    assert.doesNotMatch(after['test/shop/steps/other.steps.ts']!, /I open the {2}Shop/);
    // Everything still parses.
    for (const e of plan.edits) if (e.after && e.path.endsWith('.ts')) assert.equal((ts.createSourceFile(e.path, e.after, ts.ScriptTarget.Latest, true) as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length, 0, e.path);
    // A definition gone since the analysis: reported.
    const p2 = planFixes(ts, [{ kind: 'remove-step', file: 'test/shop/steps/shop.steps.ts', pattern: 'I am not there', line: 3 }], (p) => files.get(p) ?? null, l.features, l.defsFor, l.code);
    assert.deepEqual(p2.problems, ['"I am not there" is no longer in test/shop/steps/shop.steps.ts.']);
    assert.equal(renameElementReads('@Page(\'home\') private h!: HomePage; x = this.h.a; y = other.a;', 'home', 'HomePage', 'a', 'b'), '@Page(\'home\') private h!: HomePage; x = this.h.b; y = other.a;');
});
