/**
 * Deterministic code generators — match the CS Playwright framework
 * conventions exactly. Superseded by v4 semantic verifier + memory-stored
 * framework conventions — see docs/architecture/agentic-qa-platform-v1.md.
 *
 * Every emitted file is framework-conforming by construction:
 *   - Page-objects: @CSPage + extends CSBasePage + @CSGetElement fields with
 *     type-prefixed camelCase names (textBoxX, buttonX, headerX, etc)
 *   - Step-defs: @StepDefinitions + @Page-decorated private page fields +
 *     literal-string @CSBDDStepDef (not regex) with {string}/{int} placeholders
 *   - Feature: @<project> @<module> @<sub> tags, Scenario Outline, JSON Examples
 *     with runFlag=Yes filter, login/logout bookends
 *   - Data JSON: array of {scenarioId, runFlag, userName, ...} objects
 *   - All files end with `export default` for named class exports
 *   - Zero raw Playwright, zero relative src/ paths, zero JSDoc bloat
 */

import type { ExtractedSelector } from './selector-extractor';

export interface StoryLike {
    id: number;
    title: string;
    acceptanceCriteria: string[];
}

export interface GeneratedFileSet {
    featurePath: string;
    featureContent: string;
    pageObjectPath: string;
    pageObjectContent: string;
    stepDefsPath: string;
    stepDefsContent: string;
    dataJsonPath: string;
    dataJsonContent: string;
}

export function generateFileSet(input: {
    story: StoryLike;
    projectName: string;
    /** Sub-module tag (@<app> @<module> @<slug>) — defaults to project name. */
    moduleTag?: string;
    /** Subdir under test/<project>/features|steps|pages|data/{env}/. Defaults to project name. */
    subDir?: string;
    pageName: string;
    pageSlug: string;
    targetUrlPath: string;
    selectors: ExtractedSelector[];
}): GeneratedFileSet {
    const { story, projectName, pageName, pageSlug, targetUrlPath, selectors } = input;
    const moduleTag = input.moduleTag || projectName;
    const subDir = input.subDir || projectName;
    const slug = slugify(story.title);
    const stepFileName = kebab(slug);
    return {
        featurePath: `test/${projectName}/features/${subDir}/${slug}.feature`,
        featureContent: generateFeature({ story, moduleTag, projectName, subDir, slug, pageName, selectors }),
        pageObjectPath: `test/${projectName}/pages/${subDir}/${pageName}Page.ts`,
        pageObjectContent: generatePageObject({ pageName, pageSlug, targetUrlPath, selectors }),
        stepDefsPath: `test/${projectName}/steps/${subDir}/${stepFileName}.steps.ts`,
        stepDefsContent: generateStepDefs({ story, pageName, pageSlug, subDir, slug, selectors }),
        dataJsonPath: `test/${projectName}/data/uat/${subDir}/${slug}_scenarios.json`,
        dataJsonContent: generateDataJson({ story }),
    };
}

// ---------------------------------------------------------------------------
// Feature (.feature) file
// ---------------------------------------------------------------------------

function generateFeature(input: {
    story: StoryLike;
    moduleTag: string;
    projectName: string;
    subDir: string;
    slug: string;
    pageName: string;
    selectors: ExtractedSelector[];
}): string {
    const { story, moduleTag, projectName, subDir, slug, pageName, selectors } = input;
    const featureTag = kebab(pageName);
    const lines: string[] = [];
    // Feature-level tags: @<project> @<module> @<sub-module> — first tag mirrors project name
    lines.push(`@${input.projectName} @${moduleTag} @${featureTag}`);
    lines.push(`Feature: ${story.title}`);
    lines.push('');
    // Prose description — 2-3 lines summarizing scope
    lines.push(`  End-to-end coverage of the ${humanize(pageName)} screen for story #${story.id}:`);
    lines.push(`  ${story.acceptanceCriteria.length} acceptance criteria validated against the live application`);
    lines.push(`  with framework-wrapper compliance and role-appropriate user context.`);
    lines.push('');
    lines.push(`  # ============================================================================`);
    lines.push(`  # Story ${story.id} — acceptance criteria`);
    lines.push(`  # ============================================================================`);
    lines.push('');

    story.acceptanceCriteria.forEach((ac, idx) => {
        const acNum = idx + 1;
        const cleaned = cleanText(ac);
        const title = extractTitleFromAc(cleaned);
        const scenarioTag = `@TS_${story.id}_${String(acNum).padStart(2, '0')}`;
        const categoryTag = deriveCategoryTag(cleaned);
        const gherkinSteps = acToGherkinSteps(cleaned, selectors, pageName);
        lines.push(`  ${scenarioTag} ${categoryTag}`);
        lines.push(`  Scenario Outline: TS_${story.id}_${String(acNum).padStart(2, '0')} - ${title}`);
        lines.push(`    When I login to Gateway as "<userName>"`);
        lines.push(`    And I navigate to the ${humanize(pageName)} module`);
        for (const step of gherkinSteps) lines.push(`    ${step}`);
        lines.push(`    When I logout from Gateway`);
        lines.push(`    Examples: {"type": "json", "source": "test/${projectName}/data/{env}/${subDir}/${slug}_scenarios.json", "path": "$", "filter": "scenarioId=TS_${story.id}_${String(acNum).padStart(2, '0')} AND runFlag=Yes"}`);
        lines.push('');
    });

    return lines.join('\n');
}

function acToGherkinSteps(ac: string, selectors: ExtractedSelector[], pageName: string): string[] {
    const steps: string[] = [];
    const sentences = ac.replace(/([.!?])\s+/g, '$1|').split('|').map(s => s.trim()).filter(Boolean);
    let sawWhen = false;
    for (const s of sentences.slice(0, 8)) {
        const kind = classifyStep(s);
        if (kind === 'skip') continue;
        const matched = findMatchingSelector(s, selectors);
        const cleaned = s.replace(/[.!?]$/, '').trim();
        if (kind === 'when') {
            const stepText = matched ? phraseActionForSelector(matched, cleaned) : lowerFirst(cleaned);
            steps.push(`${sawWhen ? 'And' : 'And'} ${stepText}`);
            sawWhen = true;
        } else if (kind === 'then') {
            const stepText = matched ? phraseAssertionForSelector(matched, cleaned) : lowerFirst(cleaned);
            steps.push(`Then ${stepText}`);
        }
    }
    if (steps.length === 0) {
        steps.push(`And I exercise the acceptance criterion actions on the ${humanize(pageName)} screen`);
        steps.push(`Then the ${humanize(pageName)} screen reaches the expected state`);
    } else if (!steps.some(g => g.startsWith('Then '))) {
        steps.push(`Then the expected outcome for the acceptance criterion is observed`);
    }
    return steps;
}

function deriveCategoryTag(ac: string): string {
    const s = ac.toLowerCase();
    if (/valid/.test(s) && /error|required|invalid|reject/.test(s)) return '@negative';
    if (/click|save|submit|delete|add|create/.test(s)) return '@crud';
    if (/role|user|admin|access|permission/.test(s)) return '@role-gate';
    if (/db|database|persist|verify.*database/.test(s)) return '@db';
    if (/navigat|redirect|open|tab/.test(s)) return '@navigation';
    if (/sort|order/.test(s)) return '@sort';
    return '@happy-path';
}

// ---------------------------------------------------------------------------
// Page-object (.ts) file
// ---------------------------------------------------------------------------

function generatePageObject(input: {
    pageName: string;
    pageSlug: string;
    targetUrlPath: string;
    selectors: ExtractedSelector[];
}): string {
    const { pageName, pageSlug, targetUrlPath, selectors } = input;
    const lines: string[] = [];
    lines.push(`import { CSBasePage, CSPage, CSGetElement } from '@mdakhan.mak/cs-playwright-test-framework/core';`);
    lines.push(`import { CSWebElement } from '@mdakhan.mak/cs-playwright-test-framework/element';`);
    lines.push(`import { CSReporter } from '@mdakhan.mak/cs-playwright-test-framework/reporting';`);
    lines.push('');
    lines.push(`@CSPage('${pageSlug}')`);
    lines.push(`export class ${pageName}Page extends CSBasePage {`);
    lines.push('');
    for (const s of selectors) {
        const fieldName = frameworkFieldName(s);
        const description = escapeSingleQuotes(s.description || s.accessibleName || fieldName);
        const xpath = escapeSingleQuotes(s.xpath);
        // Multi-line decorator format (framework convention)
        lines.push(`    @CSGetElement({`);
        lines.push(`        xpath: '${xpath}',`);
        lines.push(`        description: '${description}',`);
        lines.push(`    })`);
        lines.push(`    public ${fieldName}!: CSWebElement;`);
        lines.push('');
    }
    lines.push(`    protected initializeElements(): void {`);
    lines.push(`        CSReporter.debug('${pageName}Page elements initialized');`);
    lines.push(`    }`);
    lines.push('');
    // Navigation
    lines.push(`    public async navigateTo(): Promise<void> {`);
    lines.push(`        await this.navigateToUrl('${escapeSingleQuotes(targetUrlPath)}');`);
    lines.push(`        await this.verifyHeader();`);
    lines.push(`    }`);
    lines.push('');
    // Verify header
    const anchor = selectors.find(s => s.role === 'heading') || selectors[0];
    lines.push(`    public async verifyHeader(): Promise<void> {`);
    if (anchor) {
        const anchorField = frameworkFieldName(anchor);
        lines.push(`        await this.${anchorField}.waitForVisible(30000);`);
        lines.push(`        CSReporter.pass('${pageName}Page is visible');`);
    } else {
        lines.push(`        CSReporter.pass('${pageName}Page navigated');`);
    }
    lines.push(`    }`);
    lines.push('');
    // Interaction methods for interactable selectors
    const emittedMethods = new Set<string>();
    for (const s of selectors.filter(x => x.interactable)) {
        const fieldName = frameworkFieldName(s);
        if (s.role === 'button') {
            const methodName = `click${stripPrefix(fieldName, 'button')}`;
            if (!emittedMethods.has(methodName)) {
                emittedMethods.add(methodName);
                lines.push(`    public async ${methodName}(): Promise<void> {`);
                lines.push(`        await this.${fieldName}.waitForVisible(15000);`);
                lines.push(`        await this.${fieldName}.clickWithTimeout(30000);`);
                lines.push(`    }`);
                lines.push('');
            }
        } else if (s.role === 'textbox' || s.role === 'password') {
            const methodName = `enter${stripPrefix(fieldName, 'textBox')}`;
            if (!emittedMethods.has(methodName)) {
                emittedMethods.add(methodName);
                lines.push(`    public async ${methodName}(value: string): Promise<void> {`);
                lines.push(`        await this.${fieldName}.waitForVisible(15000);`);
                lines.push(`        await this.${fieldName}.fill(value);`);
                lines.push(`    }`);
                lines.push('');
            }
        } else if (s.role === 'checkbox') {
            const methodName = `toggle${stripPrefix(fieldName, 'checkBox')}`;
            if (!emittedMethods.has(methodName)) {
                emittedMethods.add(methodName);
                lines.push(`    public async ${methodName}(checked: boolean): Promise<void> {`);
                lines.push(`        await this.${fieldName}.waitForVisible(15000);`);
                lines.push(`        if (checked) await this.${fieldName}.check(); else await this.${fieldName}.uncheck();`);
                lines.push(`    }`);
                lines.push('');
            }
        } else if (s.role === 'combobox') {
            const methodName = `select${stripPrefix(fieldName, 'dropDownList')}`;
            if (!emittedMethods.has(methodName)) {
                emittedMethods.add(methodName);
                lines.push(`    public async ${methodName}(label: string): Promise<void> {`);
                lines.push(`        await this.${fieldName}.waitForVisible(15000);`);
                lines.push(`        await this.${fieldName}.selectOptionByLabel(label);`);
                lines.push(`    }`);
                lines.push('');
            }
        }
    }
    // Boolean visibility queries — one per non-interactable anchor
    for (const s of selectors.filter(x => !x.interactable).slice(0, 5)) {
        const fieldName = frameworkFieldName(s);
        const methodName = `is${stripPrefix(fieldName, 'header')}Visible`;
        if (!emittedMethods.has(methodName)) {
            emittedMethods.add(methodName);
            lines.push(`    public async ${methodName}(): Promise<boolean> {`);
            lines.push(`        try {`);
            lines.push(`            await this.${fieldName}.waitForVisible(5000);`);
            lines.push(`            return true;`);
            lines.push(`        } catch {`);
            lines.push(`            return false;`);
            lines.push(`        }`);
            lines.push(`    }`);
            lines.push('');
        }
    }
    lines.push(`}`);
    lines.push('');
    lines.push(`export default ${pageName}Page;`);
    lines.push('');
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Step-defs (.steps.ts) file
// ---------------------------------------------------------------------------

function generateStepDefs(input: {
    story: StoryLike;
    pageName: string;
    pageSlug: string;
    subDir: string;
    slug: string;
    selectors: ExtractedSelector[];
}): string {
    const { story, pageName, pageSlug, selectors } = input;
    const className = `${pascalCase(input.slug)}Steps`;
    const pageFieldName = camelCase(pageName) + 'Page';
    const lines: string[] = [];
    lines.push(`import { CSBDDStepDef, Page, StepDefinitions, CSBDDContext } from '@mdakhan.mak/cs-playwright-test-framework/bdd';`);
    lines.push(`import { CSReporter } from '@mdakhan.mak/cs-playwright-test-framework/reporting';`);
    lines.push(`import { ${pageName}Page } from '../pages/${input.subDir}/${pageName}Page';`);
    lines.push('');
    // Context key constants
    lines.push(`const CTX_STORY_ID = 'story.${story.id}.id';`);
    lines.push('');
    lines.push(`@StepDefinitions`);
    lines.push(`export class ${className} {`);
    lines.push('');
    lines.push(`    @Page('${pageSlug}')`);
    lines.push(`    private ${pageFieldName}!: ${pageName}Page;`);
    lines.push('');
    lines.push(`    private context = CSBDDContext.getInstance();`);
    lines.push('');

    // Module navigation step
    lines.push(`    @CSBDDStepDef('I navigate to the ${humanize(pageName)} module')`);
    lines.push(`    async navigateTo${pageName}(): Promise<void> {`);
    lines.push(`        await this.${pageFieldName}.navigateTo();`);
    lines.push(`        CSReporter.pass('Navigated to ${humanize(pageName)} module');`);
    lines.push(`    }`);
    lines.push('');

    // Concrete step-defs bound to page methods (deduped)
    const emittedStepTexts = new Set<string>();
    for (const s of selectors) {
        const fieldName = frameworkFieldName(s);
        const label = s.accessibleName;
        if (s.role === 'button') {
            const stepText = `I click the "${label}" button`;
            if (!emittedStepTexts.has(stepText)) {
                emittedStepTexts.add(stepText);
                const methodName = `click${stripPrefix(fieldName, 'button')}`;
                lines.push(`    @CSBDDStepDef('${escapeSingleQuotes(stepText)}')`);
                lines.push(`    async ${camelCase('click_' + stripPrefix(fieldName, 'button'))}(): Promise<void> {`);
                lines.push(`        await this.${pageFieldName}.${methodName}();`);
                lines.push(`        CSReporter.pass('Clicked ${label} button');`);
                lines.push(`    }`);
                lines.push('');
            }
            const verifyText = `the "${label}" button should be visible`;
            if (!emittedStepTexts.has(verifyText)) {
                emittedStepTexts.add(verifyText);
                lines.push(`    @CSBDDStepDef('${escapeSingleQuotes(verifyText)}')`);
                lines.push(`    async verify${stripPrefix(fieldName, 'button')}ButtonVisible(): Promise<void> {`);
                lines.push(`        await this.${pageFieldName}.${fieldName}.waitForVisible(15000);`);
                lines.push(`        CSReporter.pass('${label} button is visible');`);
                lines.push(`    }`);
                lines.push('');
            }
        } else if (s.role === 'textbox' || s.role === 'password') {
            const stepText = `I enter {string} into the "${label}" field`;
            if (!emittedStepTexts.has(stepText)) {
                emittedStepTexts.add(stepText);
                const methodName = `enter${stripPrefix(fieldName, 'textBox')}`;
                lines.push(`    @CSBDDStepDef('${escapeSingleQuotes(stepText)}')`);
                lines.push(`    async ${camelCase('enter_' + stripPrefix(fieldName, 'textBox'))}(value: string): Promise<void> {`);
                lines.push(`        await this.${pageFieldName}.${methodName}(value);`);
                lines.push(`        CSReporter.pass(\`Entered value into ${label}\`);`);
                lines.push(`    }`);
                lines.push('');
            }
        } else if (s.role === 'checkbox') {
            const checkText = `I check the "${label}" checkbox`;
            if (!emittedStepTexts.has(checkText)) {
                emittedStepTexts.add(checkText);
                const methodName = `toggle${stripPrefix(fieldName, 'checkBox')}`;
                lines.push(`    @CSBDDStepDef('${escapeSingleQuotes(checkText)}')`);
                lines.push(`    async check${stripPrefix(fieldName, 'checkBox')}(): Promise<void> {`);
                lines.push(`        await this.${pageFieldName}.${methodName}(true);`);
                lines.push(`    }`);
                lines.push('');
            }
        } else if (s.role === 'combobox') {
            const selectText = `I select {string} from the "${label}" dropdown`;
            if (!emittedStepTexts.has(selectText)) {
                emittedStepTexts.add(selectText);
                const methodName = `select${stripPrefix(fieldName, 'dropDownList')}`;
                lines.push(`    @CSBDDStepDef('${escapeSingleQuotes(selectText)}')`);
                lines.push(`    async ${camelCase('select_' + stripPrefix(fieldName, 'dropDownList'))}(value: string): Promise<void> {`);
                lines.push(`        await this.${pageFieldName}.${methodName}(value);`);
                lines.push(`    }`);
                lines.push('');
            }
        } else if (s.role === 'heading') {
            const stepText = `the "${label}" header should be visible`;
            if (!emittedStepTexts.has(stepText)) {
                emittedStepTexts.add(stepText);
                lines.push(`    @CSBDDStepDef('${escapeSingleQuotes(stepText)}')`);
                lines.push(`    async verify${stripPrefix(fieldName, 'header')}HeaderVisible(): Promise<void> {`);
                lines.push(`        await this.${pageFieldName}.${fieldName}.waitForVisible(15000);`);
                lines.push(`        CSReporter.pass('${label} header is visible');`);
                lines.push(`    }`);
                lines.push('');
            }
        }
    }

    // Catch-all fallbacks for generic AC phrasings
    lines.push(`    @CSBDDStepDef('I exercise the acceptance criterion actions on the ${humanize(pageName)} screen')`);
    lines.push(`    async exerciseCriterionActions(): Promise<void> {`);
    lines.push(`        CSReporter.info('AC-specific actions — refine this step-def to concrete page-method calls for the criterion.');`);
    lines.push(`    }`);
    lines.push('');
    lines.push(`    @CSBDDStepDef('the ${humanize(pageName)} screen reaches the expected state')`);
    lines.push(`    async verifyScreenState(): Promise<void> {`);
    lines.push(`        await this.${pageFieldName}.verifyHeader();`);
    lines.push(`    }`);
    lines.push('');
    lines.push(`    @CSBDDStepDef('the expected outcome for the acceptance criterion is observed')`);
    lines.push(`    async verifyOutcome(): Promise<void> {`);
    lines.push(`        CSReporter.info('AC-specific assertion — refine this step-def with the specific expected result.');`);
    lines.push(`    }`);
    lines.push('');
    lines.push(`}`);
    lines.push('');
    lines.push(`export default ${className};`);
    lines.push('');
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Data JSON
// ---------------------------------------------------------------------------

function generateDataJson(input: { story: StoryLike }): string {
    const { story } = input;
    const rows = story.acceptanceCriteria.map((_, idx) => ({
        scenarioId: `TS_${story.id}_${String(idx + 1).padStart(2, '0')}`,
        runFlag: 'Yes',
        userName: '<test-user-account>',
    }));
    return JSON.stringify(rows, null, 2) + '\n';
}

// ---------------------------------------------------------------------------
// Framework field-name derivation — matches type-prefix convention
// ---------------------------------------------------------------------------

function frameworkFieldName(s: ExtractedSelector): string {
    const clean = cleanFieldName(s.accessibleName || s.fieldName);
    const camelClean = camelCase(clean);
    const pascalClean = capitalize(camelClean);
    switch (s.role) {
        case 'button':   return `button${pascalClean}`;
        case 'textbox':  return `textBox${pascalClean}`;
        case 'password': return `textBoxPassword`;
        case 'checkbox': return `checkBox${pascalClean}`;
        case 'radio':    return `radio${pascalClean}`;
        case 'combobox': return `dropDownList${pascalClean}`;
        case 'heading':  return `header${pascalClean}`;
        case 'link':     return `link${pascalClean}`;
        default:         return `element${pascalClean}`;
    }
}

function cleanFieldName(s: string): string {
    // Remove common noise: dots, colons, parens, currency, chevrons
    return s.replace(/[.:()<>\[\]\/\\&;,]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function stripPrefix(fieldName: string, prefix: string): string {
    if (fieldName.startsWith(prefix)) return fieldName.slice(prefix.length);
    return fieldName;
}

// ---------------------------------------------------------------------------
// AC classification + selector matching (kept from prior version)
// ---------------------------------------------------------------------------

function classifyStep(sentence: string): 'when' | 'then' | 'skip' {
    const s = sentence.toLowerCase();
    if (/\b(click|enter|type|fill|select|choose|submit|upload|toggle|check|uncheck|open|navigate|log ?in|log ?out|search|save|cancel|delete|create)\b/.test(s)) return 'when';
    if (/\b(should|must|is displayed|is visible|is shown|appears|displays|redirects?|is created|is not created|is saved|error|validation|success|toast|message|contains|equals)\b/.test(s)) return 'then';
    return 'skip';
}

function findMatchingSelector(sentence: string, selectors: ExtractedSelector[]): ExtractedSelector | null {
    const s = sentence.toLowerCase();
    let best: ExtractedSelector | null = null;
    let bestScore = 0;
    for (const sel of selectors) {
        const tokens = (sel.accessibleName || '').toLowerCase().split(/\s+/).filter(t => t.length > 2);
        const score = tokens.filter(t => s.includes(t)).length;
        if (score > bestScore) { bestScore = score; best = sel; }
    }
    return bestScore > 0 ? best : null;
}

function phraseActionForSelector(sel: ExtractedSelector, original: string): string {
    const label = sel.accessibleName;
    const o = original.toLowerCase();
    if (sel.role === 'button' && /click|submit|save/.test(o)) return `I click the "${label}" button`;
    if ((sel.role === 'textbox' || sel.role === 'password') && /(enter|fill|type)/.test(o)) return `I enter "sample-value" into the "${label}" field`;
    if (sel.role === 'checkbox') return `I check the "${label}" checkbox`;
    if (sel.role === 'combobox') return `I select "Option-1" from the "${label}" dropdown`;
    return lowerFirst(original);
}

function phraseAssertionForSelector(sel: ExtractedSelector, original: string): string {
    if (sel.role === 'heading') return `the "${sel.accessibleName}" header should be visible`;
    if (sel.role === 'button') return `the "${sel.accessibleName}" button should be visible`;
    if (/error|validation|invalid/i.test(original)) return `the validation error near "${sel.accessibleName}" should be visible`;
    return `the "${sel.accessibleName}" element should be visible`;
}

function cleanText(s: string): string {
    return s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractTitleFromAc(cleaned: string): string {
    const firstStop = Math.min(
        ...['.', '!', '?'].map(p => {
            const i = cleaned.indexOf(p);
            return i < 0 ? Number.MAX_SAFE_INTEGER : i;
        })
    );
    const raw = firstStop < 60 ? cleaned.slice(0, firstStop) : cleaned.slice(0, 60);
    return raw.replace(/^AC[\s\-:]*\d+[\s\-:]*/i, '').trim();
}

// ---------------------------------------------------------------------------
// String helpers
// ---------------------------------------------------------------------------

export function slugify(s: string): string {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
}
function kebab(s: string): string {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}
function pascalCase(s: string): string {
    return s.split(/[_\-\s]+/).filter(Boolean).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('');
}
function camelCase(s: string): string {
    const p = pascalCase(s);
    return p.charAt(0).toLowerCase() + p.slice(1);
}
function capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
}
function lowerFirst(s: string): string {
    return s.charAt(0).toLowerCase() + s.slice(1);
}
function humanize(s: string): string {
    return s.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase()).trim();
}
function escapeSingleQuotes(s: string): string {
    return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
