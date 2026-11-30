import type { Design, DesignScenario, DesignPageObject } from '../design/design-schema';
import type { ExtractedSelector } from '../browser/SelectorExtractor';

export interface GenerateInputs {
    projectSlug: string;
    design: Design;
    /** Map from screen label → selectors extracted for that screen. */
    selectorsByLabel: Map<string, ExtractedSelector[]>;
}

export interface GeneratedFile {
    relPath: string;
    contents: string;
    kind: 'feature' | 'page-object' | 'step-def' | 'data-json';
}

/**
 * Deterministic code generation from an accepted Design + snapshotted selectors.
 * Emits framework-conforming CS Playwright code — the semantic verifier still
 * runs on the output as a defense-in-depth check.
 */
export function generateAllFiles(input: GenerateInputs): GeneratedFile[] {
    const files: GeneratedFile[] = [];

    for (const page of input.design.pages) {
        files.push(generatePageObject(input, page));
    }

    files.push(generateFeature(input));
    files.push(generateStepDefs(input));
    files.push(generateDataJson(input));

    return files;
}

function generatePageObject(input: GenerateInputs, page: DesignPageObject): GeneratedFile {
    const selectors: ExtractedSelector[] = [];
    const seenNames = new Set<string>();
    for (const screen of page.screens) {
        const found = input.selectorsByLabel.get(screen.label) ?? [];
        for (const sel of found) {
            if (seenNames.has(sel.fieldName)) continue;
            seenNames.add(sel.fieldName);
            selectors.push(sel);
        }
    }

    const fieldDecls = selectors.map((s) =>
`    @CSGetElement({ xpath: '${escapeSingle(s.xpath)}', description: '${escapeSingle(s.description)}' })
    public ${s.fieldName}!: CSWebElement;`,
    ).join('\n\n');

    const methodDecls = selectors
        .filter((s) => s.interactable)
        .map((s) => renderElementMethods(s))
        .join('\n\n');

    const contents = `import { CSBasePage, CSPage, CSGetElement } from '@mdakhan.mak/cs-playwright-test-framework/core';
import { CSWebElement } from '@mdakhan.mak/cs-playwright-test-framework/element';
import { CSReporter } from '@mdakhan.mak/cs-playwright-test-framework/reporting';

@CSPage('${page.slug}')
export class ${page.name} extends CSBasePage {
${fieldDecls}

    protected initializeElements(): void {
        CSReporter.debug('${page.name} elements initialized');
    }

${methodDecls}
}

export default ${page.name};
`;

    return {
        relPath: `test/${input.projectSlug}/pages/${slugToDir(page.slug)}/${page.name}.ts`,
        contents,
        kind: 'page-object',
    };
}

function renderElementMethods(sel: ExtractedSelector): string {
    const Field = capitalize(stripElementPrefix(sel.fieldName));
    if (sel.role === 'button') {
        return `    public async click${Field}(): Promise<void> {
        await this.${sel.fieldName}.waitForVisible(15000);
        await this.${sel.fieldName}.clickWithTimeout(30000);
    }`;
    }
    if (sel.role === 'checkbox') {
        return `    public async check${Field}(): Promise<void> {
        await this.${sel.fieldName}.waitForVisible(15000);
        await this.${sel.fieldName}.checkWithTimeout(30000);
    }`;
    }
    if (sel.role === 'combobox') {
        return `    public async select${Field}(value: string): Promise<void> {
        await this.${sel.fieldName}.waitForVisible(15000);
        await this.${sel.fieldName}.selectOptionWithTimeout(value, 30000);
    }`;
    }
    // default: input
    return `    public async enter${Field}(value: string): Promise<void> {
        await this.${sel.fieldName}.waitForVisible(15000);
        await this.${sel.fieldName}.fillWithTimeout(value, 30000);
    }`;
}

function generateFeature(input: GenerateInputs): GeneratedFile {
    const featureLines: string[] = [];
    const featureTag = `@${input.projectSlug}`;
    featureLines.push(`${featureTag}`);
    featureLines.push(`Feature: ${input.design.scenarios[0]?.title.split(' — ')[0] ?? 'Generated feature'}`);
    featureLines.push('');
    featureLines.push('  Scenarios generated from the accepted design.');
    featureLines.push('');

    for (const scen of input.design.scenarios) {
        featureLines.push(`  @${scen.id} ${scen.category}`);
        featureLines.push(`  Scenario Outline: ${scen.id} - ${scen.title}`);
        for (const step of scen.steps) {
            const kw = kindToKeyword(step.kind);
            featureLines.push(`    ${kw} ${step.text}`);
        }
        featureLines.push(`    Examples: {"type":"json","source":"test/${input.projectSlug}/data/{env}/${featureSlug(input.design)}/scenarios.json","path":"$","filter":"scenarioId=${scen.id} AND runFlag=Yes"}`);
        featureLines.push('');
    }

    return {
        relPath: `test/${input.projectSlug}/features/${featureSlug(input.design)}/${featureSlug(input.design)}.feature`,
        contents: featureLines.join('\n'),
        kind: 'feature',
    };
}

function generateStepDefs(input: GenerateInputs): GeneratedFile {
    // One step-def class covering all pages the design references
    const pageImports = input.design.pages.map((p) => `import { ${p.name} } from '../../pages/${slugToDir(p.slug)}/${p.name}';`).join('\n');
    const pageFields = input.design.pages.map((p) => `    @Page('${p.slug}') private ${lowerFirst(p.name)}!: ${p.name};`).join('\n');

    // Group steps by unique text — dedupe
    type StepEntry = {
        text: string;
        methodName: string;
        body: string;
    };
    const seen = new Set<string>();
    const entries: StepEntry[] = [];
    for (const scen of input.design.scenarios) {
        for (const s of scen.steps) {
            const norm = s.text.replace(/"[^"]*"/g, '{string}').trim();
            if (seen.has(norm)) continue;
            seen.add(norm);
            entries.push({
                text: norm,
                methodName: methodNameFromText(s.text),
                body: bodyForStep(s, scen, input),
            });
        }
    }

    // Also add verify steps from assertions
    for (const scen of input.design.scenarios) {
        for (const a of scen.assertions) {
            const text = `I verify ${a.element} ${modeToPhrase(a.mode)}${a.expected !== undefined ? ` "${a.expected}"` : ''}`;
            if (seen.has(text)) continue;
            seen.add(text);
            entries.push({
                text,
                methodName: `verify_${a.element}_${a.mode}`,
                body: bodyForAssertion(a, input),
            });
        }
    }

    const methods = entries.map((e) =>
`    @CSBDDStepDef('${escapeSingle(e.text)}')
    async ${e.methodName}(${methodParamList(e.text)}): Promise<void> {
${e.body}
    }`,
    ).join('\n\n');

    const contents = `import { CSBDDStepDef, Page, StepDefinitions } from '@mdakhan.mak/cs-playwright-test-framework/bdd';
import { expect } from '@mdakhan.mak/cs-playwright-test-framework/expect';
${pageImports}

@StepDefinitions
export class ${classNameFromDesign(input.design)}Steps {
${pageFields}

${methods}
}

export default ${classNameFromDesign(input.design)}Steps;
`;

    return {
        relPath: `test/${input.projectSlug}/steps/${featureSlug(input.design)}/${featureSlug(input.design)}.steps.ts`,
        contents,
        kind: 'step-def',
    };
}

function generateDataJson(input: GenerateInputs): GeneratedFile {
    const rows = input.design.scenarios.map((s) => ({
        scenarioId: s.id,
        runFlag: 'Yes',
        userName: 'Admin',
    }));
    return {
        relPath: `test/${input.projectSlug}/data/uat/${featureSlug(input.design)}/scenarios.json`,
        contents: JSON.stringify(rows, null, 2) + '\n',
        kind: 'data-json',
    };
}

function bodyForStep(step: { text: string; kind: string; dataParam?: string }, scen: DesignScenario, input: GenerateInputs): string {
    const primaryPage = scen.pagesInvolved[0];
    const pageField = primaryPage ? lowerFirst(primaryPage) : 'page';
    // Heuristic: if step text mentions a known page element name, invoke the matching method
    const match = tryMatchElement(step.text, scen, input);
    if (match) {
        return `        await this.${pageField}.${match.method}(${match.args});`;
    }
    return `        await this.${pageField}.verifyPage();`;
}

function bodyForAssertion(a: { element: string; mode: string; expected?: string | number | boolean; reasoning?: string }, input: GenerateInputs): string {
    const pageField = firstPageFieldReferencing(a.element, input);
    switch (a.mode) {
        case 'visible':
            return `        await expect(this.${pageField}.${a.element}).toBeVisible();`;
        case 'notVisible':
            return `        await expect(this.${pageField}.${a.element}).not.toBeVisible();`;
        case 'hasText':
            return `        await expect(this.${pageField}.${a.element}).toContainText(${JSON.stringify(String(a.expected ?? ''))});`;
        case 'notHasText':
            return `        await expect(this.${pageField}.${a.element}).not.toContainText(${JSON.stringify(String(a.expected ?? ''))});`;
        case 'countEquals':
            return `        await expect(this.${pageField}.${a.element}).toHaveCount(${Number(a.expected ?? 0)});`;
        case 'countZero':
            return `        await expect(this.${pageField}.${a.element}).toHaveCount(0);`;
        case 'enabled':
            return `        await expect(this.${pageField}.${a.element}).toBeEnabled();`;
        case 'disabled':
            return `        await expect(this.${pageField}.${a.element}).toBeDisabled();`;
        case 'checked':
            return `        await expect(this.${pageField}.${a.element}).toBeChecked();`;
        default:
            return `        await expect(this.${pageField}.${a.element}).toBeVisible(); // TODO: refine assertion for mode='${a.mode}'`;
    }
}

function tryMatchElement(text: string, scen: DesignScenario, input: GenerateInputs): { method: string; args: string } | undefined {
    const t = text.toLowerCase();
    const primaryPage = scen.pagesInvolved[0];
    if (!primaryPage) return undefined;
    const page = input.design.pages.find((p) => p.name === primaryPage);
    if (!page) return undefined;
    // Look at selectors from screens this page owns
    for (const screen of page.screens) {
        const sels = input.selectorsByLabel.get(screen.label) ?? [];
        for (const sel of sels) {
            const humanName = sel.fieldName.replace(/^(textBox|button|checkBox|dropDownList|radioButton|passwordField|header)/, '').toLowerCase();
            if (t.includes(humanName)) {
                const Field = capitalize(stripElementPrefix(sel.fieldName));
                if (sel.role === 'button') return { method: `click${Field}`, args: '' };
                if (sel.role === 'checkbox') return { method: `check${Field}`, args: '' };
                if (sel.role === 'combobox') return { method: `select${Field}`, args: 'value' };
                return { method: `enter${Field}`, args: 'value' };
            }
        }
    }
    return undefined;
}

function firstPageFieldReferencing(elementName: string, input: GenerateInputs): string {
    for (const page of input.design.pages) {
        for (const screen of page.screens) {
            const sels = input.selectorsByLabel.get(screen.label) ?? [];
            if (sels.some((s) => s.fieldName === elementName)) {
                return lowerFirst(page.name);
            }
        }
    }
    return lowerFirst(input.design.pages[0].name);
}

function methodParamList(text: string): string {
    const strMatches = (text.match(/\{string\}/g) ?? []).length;
    if (strMatches === 0) return '';
    return Array.from({ length: strMatches }, (_, i) => `value${i > 0 ? i + 1 : ''}: string`).join(', ');
}

function methodNameFromText(text: string): string {
    return text
        .replace(/"[^"]*"/g, '')
        .replace(/[^a-zA-Z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .map((w, i) => (i === 0 ? w.toLowerCase() : capitalize(w.toLowerCase())))
        .join('')
        .slice(0, 60) || 'step';
}

function modeToPhrase(mode: string): string {
    return mode.replace(/([A-Z])/g, ' $1').toLowerCase().trim();
}

function kindToKeyword(kind: string): string {
    switch (kind) {
        case 'given': return 'Given';
        case 'when': return 'When';
        case 'and': return 'And';
        case 'but': return 'But';
        case 'then': return 'Then';
        default: return 'And';
    }
}

function slugToDir(slug: string): string {
    const parts = slug.split('-');
    if (parts.length <= 1) return slug;
    return parts.slice(1).join('-');
}

function featureSlug(design: Design): string {
    return `story_${design.sourceId}`;
}

function classNameFromDesign(design: Design): string {
    return `Story${design.sourceId}`;
}

function stripElementPrefix(name: string): string {
    return name.replace(/^(textBox|button|checkBox|dropDownList|radioButton|passwordField|textArea|header|link|label)/, '');
}

function capitalize(s: string): string {
    return s ? s[0].toUpperCase() + s.slice(1) : '';
}

function lowerFirst(s: string): string {
    return s ? s[0].toLowerCase() + s.slice(1) : '';
}

function escapeSingle(s: string): string {
    return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
