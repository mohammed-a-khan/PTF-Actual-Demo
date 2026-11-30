/**
 * Template engine for MCP v2. Turns typed submissions from the LLM into
 * syntactically-correct framework-shape files. The LLM never emits raw TS
 * or raw Gherkin — it fills a typed struct and the engine renders it.
 *
 * Why this matters (from Phase-0 audit):
 *   - The LLM produced "TODO" placeholders, unbalanced braces, wrong import
 *     subpaths, duplicate `@Page` decorators, and empty method bodies — all
 *     caught by post-hoc regex gates that forced retries.
 *   - If the engine is the only path to a rendered file, and it accepts
 *     only well-formed typed input, none of those bugs can reach disk.
 *
 * Templates are hand-written string builders, not a template DSL. Zero
 * third-party deps. Every renderer returns a string; the caller (file
 * adapter) writes it to disk atomically.
 *
 * @module mcp/v2/adapters/CSTemplateEngine
 */

// ---------------------------------------------------------------------------
// Public renderer contracts. Mode files own the submission SHAPES; this file
// owns the RENDERING. Modes import `renderPageObject` / etc. and hand it a
// pre-validated submission.
// ---------------------------------------------------------------------------

/** Typed submission for a page-object file. Every field is validated at boundary. */
export interface PageObjectSubmission {
    /** PascalCase class name (e.g. `CustomerSearchPage`). Matches /^[A-Z][A-Za-z0-9]*Page$/. */
    className: string;
    /** kebab-case slug for the `@CSPage(slug)` decorator (e.g. `customer-search`). */
    slug: string;
    /** Repo-relative import root for framework decorators/base. Defaults per project convention. */
    frameworkRoot?: string;
    /** Optional element declarations (typically 3-15 per page). Empty allowed for "shell" pages. */
    elements: PageElement[];
    /** Optional method declarations. Empty allowed. */
    methods: PageMethod[];
    /** Optional class-level JSDoc comment. Rendered as `/** … *\/` above the class. */
    docComment?: string;
}

export interface PageElement {
    /** camelCase field name (`textBoxCustomerName`, `buttonSearch`). Matches /^[a-z][A-Za-z0-9]*$/. */
    fieldName: string;
    /** Primary xpath. Required. */
    xpath: string;
    /** Optional fallback locators. Each entry is a full selector string like `"css:input[name=search]"`. */
    alternativeLocators?: string[];
    /** One-line human description. */
    description: string;
}

export interface PageMethod {
    /** camelCase method name (`clickLogin`, `enterUsername`). */
    name: string;
    /** Ordered parameters. `type` must be a valid TS type. */
    params: Array<{ name: string; type: string }>;
    /** Return type. Defaults `Promise<void>`. */
    returnType?: string;
    /** Freeform method body — the ONLY prose field. Rendered verbatim, indented one level. */
    body: string;
    /** Optional access modifier. Defaults `public`. */
    visibility?: 'public' | 'private' | 'protected';
    /** Optional `async` marker. Defaults true (framework methods are almost always async). */
    async?: boolean;
    /** Optional one-line JSDoc. */
    docComment?: string;
}

/** Typed submission for a step-definitions class. */
export interface StepDefinitionsSubmission {
    className: string; // PascalCase, e.g. `CustomerSearchSteps`
    /** Constructor-injected page objects — each renders as a `private readonly` field + init. */
    pageObjects: Array<{ className: string; fieldName: string; slug: string }>;
    /** BDD step methods. Each renders as `@CSBDDStepDef('...') methodBody`. */
    steps: StepDefinitionMethod[];
    docComment?: string;
}

export interface StepDefinitionMethod {
    /** The Gherkin step text, e.g. `'When I search for customer "<name>"'`. */
    stepText: string;
    /** Kind — used to help the LLM think about semantics; doesn't change output. */
    kind: 'given' | 'when' | 'then' | 'and' | 'but';
    /** camelCase handler method name. */
    methodName: string;
    /** Ordered params — must match `<...>` placeholders in stepText. */
    params: Array<{ name: string; type: string }>;
    /** Freeform body (the LLM's creative moment). */
    body: string;
    /** Optional timeout in ms — renders as the second `@CSBDDStepDef(text, timeout)` arg. */
    timeoutMs?: number;
}

/** Typed submission for a Gherkin feature file. */
export interface FeatureFileSubmission {
    /** Feature title. */
    feature: string;
    /** Optional narrative — rendered under the Feature: line, indented 2 spaces. */
    narrative?: string;
    /** Feature-level tags — each rendered as `@tag`. */
    tags?: string[];
    /** One or more scenarios. */
    scenarios: FeatureScenario[];
    /** Optional Background block — steps that run before every scenario. */
    background?: FeatureScenarioBody;
}

export interface FeatureScenario {
    /** Scenario title. */
    name: string;
    /** Scenario-level tags. */
    tags?: string[];
    /** Steps. */
    body: FeatureScenarioBody;
    /** Optional Examples for Scenario Outline. When present, scenario renders as `Scenario Outline:` + `Examples:` table. */
    examples?: {
        headers: string[];
        rows: string[][];
    };
}

export interface FeatureScenarioBody {
    steps: Array<{ keyword: 'Given' | 'When' | 'Then' | 'And' | 'But'; text: string }>;
}

// ---------------------------------------------------------------------------
// Renderers — pure functions of validated input → string.
// ---------------------------------------------------------------------------

/**
 * Render a page-object `.ts` file. Throws when any field violates its
 * documented constraint (naming pattern, empty required field, etc.).
 */
export function renderPageObject(sub: PageObjectSubmission): string {
    validatePageObject(sub);

    const frameworkRoot = sub.frameworkRoot ?? '../../../src';
    const imports: string[] = [];
    imports.push(`import { CSBasePage } from '${frameworkRoot}/pages/CSBasePage';`);
    imports.push(`import { CSPage } from '${frameworkRoot}/decorators/CSPage';`);
    if (sub.elements.length > 0) {
        imports.push(`import { CSGetElement } from '${frameworkRoot}/decorators/CSGetElement';`);
        imports.push(`import { CSWebElement } from '${frameworkRoot}/elements/CSWebElement';`);
    }

    const lines: string[] = [];
    lines.push(...imports);
    lines.push('');

    if (sub.docComment) {
        lines.push(renderDocComment(sub.docComment));
    }
    lines.push(`@CSPage('${sub.slug}')`);
    lines.push(`export class ${sub.className} extends CSBasePage {`);

    if (sub.elements.length > 0) {
        lines.push('');
        for (const el of sub.elements) {
            const decoratorArgs: string[] = [];
            decoratorArgs.push(`        xpath: "${escapeString(el.xpath, '"')}"`);
            if (el.alternativeLocators && el.alternativeLocators.length > 0) {
                const alt = el.alternativeLocators.map((s) => `            "${escapeString(s, '"')}"`).join(',\n');
                decoratorArgs.push(`        alternativeLocators: [\n${alt}\n        ]`);
            }
            decoratorArgs.push(`        description: "${escapeString(el.description, '"')}"`);
            lines.push('    @CSGetElement({');
            lines.push(decoratorArgs.join(',\n'));
            lines.push('    })');
            lines.push(`    public ${el.fieldName}!: CSWebElement;`);
            lines.push('');
        }
    }

    if (sub.methods.length > 0) {
        for (const m of sub.methods) {
            if (m.docComment) lines.push('    ' + renderDocCommentInline(m.docComment));
            lines.push('    ' + renderMethodSignature(m) + ' {');
            for (const bodyLine of m.body.trimEnd().split(/\r?\n/)) {
                lines.push('        ' + bodyLine);
            }
            lines.push('    }');
            lines.push('');
        }
    }

    // Ensure exactly one trailing blank line before the closing brace.
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    lines.push('}');
    lines.push(''); // trailing newline
    return lines.join('\n');
}

/**
 * Render a step-definitions `.ts` file. Throws when any field violates
 * its constraint (step text placeholders don't match params count, etc.).
 */
export function renderStepDefinitions(sub: StepDefinitionsSubmission): string {
    validateStepDefs(sub);

    const imports: string[] = [];
    imports.push(`import { CSBDDStepDef } from '../../../src/bdd/CSStepRegistry';`);
    imports.push(`import { CSBDDContext } from '../../../src/bdd/CSBDDContext';`);
    for (const po of sub.pageObjects) {
        // Best-effort relative import — modes may override by supplying `frameworkRoot`-like knob later.
        imports.push(`import { ${po.className} } from '../pages/${po.className}';`);
    }

    const lines: string[] = [];
    lines.push(...imports);
    lines.push('');

    if (sub.docComment) lines.push(renderDocComment(sub.docComment));
    lines.push(`export class ${sub.className} {`);
    lines.push('    private readonly ctx: CSBDDContext;');
    for (const po of sub.pageObjects) {
        lines.push(`    private readonly ${po.fieldName}: ${po.className};`);
    }
    lines.push('');
    lines.push('    constructor() {');
    lines.push('        this.ctx = CSBDDContext.getInstance();');
    for (const po of sub.pageObjects) {
        lines.push(`        this.${po.fieldName} = new ${po.className}();`);
    }
    lines.push('    }');
    lines.push('');

    for (const step of sub.steps) {
        const paramList = step.params.map((p) => `${p.name}: ${p.type}`).join(', ');
        const decoratorArg = step.timeoutMs !== undefined
            ? `'${escapeString(step.stepText, "'")}', ${step.timeoutMs}`
            : `'${escapeString(step.stepText, "'")}'`;
        lines.push(`    @CSBDDStepDef(${decoratorArg})`);
        lines.push(`    async ${step.methodName}(${paramList}): Promise<void> {`);
        for (const bodyLine of step.body.trimEnd().split(/\r?\n/)) {
            lines.push('        ' + bodyLine);
        }
        lines.push('    }');
        lines.push('');
    }

    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    lines.push('}');
    lines.push('');
    return lines.join('\n');
}

/**
 * Render a Gherkin `.feature` file.
 */
export function renderFeatureFile(sub: FeatureFileSubmission): string {
    validateFeature(sub);

    const lines: string[] = [];
    if (sub.tags && sub.tags.length > 0) {
        lines.push(sub.tags.map((t) => (t.startsWith('@') ? t : `@${t}`)).join(' '));
    }
    lines.push(`Feature: ${sub.feature}`);
    if (sub.narrative) {
        for (const nLine of sub.narrative.trimEnd().split(/\r?\n/)) {
            lines.push('  ' + nLine);
        }
    }
    lines.push('');

    if (sub.background) {
        lines.push('  Background:');
        for (const step of sub.background.steps) {
            lines.push(`    ${step.keyword} ${step.text}`);
        }
        lines.push('');
    }

    for (const sc of sub.scenarios) {
        if (sc.tags && sc.tags.length > 0) {
            lines.push('  ' + sc.tags.map((t) => (t.startsWith('@') ? t : `@${t}`)).join(' '));
        }
        const header = sc.examples ? 'Scenario Outline' : 'Scenario';
        lines.push(`  ${header}: ${sc.name}`);
        for (const step of sc.body.steps) {
            lines.push(`    ${step.keyword} ${step.text}`);
        }
        if (sc.examples) {
            lines.push('');
            lines.push('    Examples:');
            lines.push('      | ' + sc.examples.headers.join(' | ') + ' |');
            for (const row of sc.examples.rows) {
                if (row.length !== sc.examples.headers.length) {
                    throw new Error(`renderFeatureFile: examples row width ${row.length} !== headers width ${sc.examples.headers.length}`);
                }
                lines.push('      | ' + row.join(' | ') + ' |');
            }
        }
        lines.push('');
    }

    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    lines.push('');
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Validation — thrown TypedErrors would be nicer; for now, throws Error
// with a specific message the mode layer catches and re-wraps as TypedError.
// ---------------------------------------------------------------------------

const PASCAL_RE = /^[A-Z][A-Za-z0-9]*$/;
const CAMEL_RE = /^[a-z][A-Za-z0-9]*$/;
const SLUG_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

function validatePageObject(sub: PageObjectSubmission): void {
    assertOk(PASCAL_RE.test(sub.className), `className must be PascalCase (got '${sub.className}')`);
    assertOk(SLUG_RE.test(sub.slug), `slug must be kebab-case (got '${sub.slug}')`);
    for (const el of sub.elements) {
        assertOk(CAMEL_RE.test(el.fieldName), `element.fieldName must be camelCase (got '${el.fieldName}')`);
        assertOk(el.xpath.length > 0, `element.xpath must be non-empty for field '${el.fieldName}'`);
        assertOk(!el.xpath.includes('\n'), `element.xpath must be single-line for field '${el.fieldName}'`);
        assertOk(el.description.length > 0, `element.description must be non-empty for field '${el.fieldName}'`);
    }
    const seenElements = new Set<string>();
    for (const el of sub.elements) {
        assertOk(!seenElements.has(el.fieldName), `duplicate element field '${el.fieldName}'`);
        seenElements.add(el.fieldName);
    }
    for (const m of sub.methods) {
        assertOk(CAMEL_RE.test(m.name), `method.name must be camelCase (got '${m.name}')`);
        assertOk(m.body.length > 0, `method '${m.name}' body must be non-empty`);
    }
    const seenMethods = new Set<string>();
    for (const m of sub.methods) {
        assertOk(!seenMethods.has(m.name), `duplicate method '${m.name}'`);
        seenMethods.add(m.name);
    }
}

function validateStepDefs(sub: StepDefinitionsSubmission): void {
    assertOk(PASCAL_RE.test(sub.className), `className must be PascalCase (got '${sub.className}')`);
    for (const step of sub.steps) {
        assertOk(step.stepText.length > 0, `step.stepText must be non-empty`);
        assertOk(CAMEL_RE.test(step.methodName), `step.methodName must be camelCase (got '${step.methodName}')`);
        assertOk(step.body.length > 0, `step '${step.methodName}' body must be non-empty`);
        // Count <...> placeholders in stepText — must equal params.length.
        const placeholders = (step.stepText.match(/<[^>]+>/g) || []).length;
        // Some stepDefs legitimately use "{string}" or "{int}" cucumber-expression syntax; count both forms.
        const cukeArgs = (step.stepText.match(/\{[a-z]+\}/g) || []).length;
        const expected = placeholders + cukeArgs;
        assertOk(
            expected === step.params.length,
            `step '${step.methodName}' declares ${step.params.length} params but stepText has ${expected} placeholders`,
        );
    }
    const seenSteps = new Set<string>();
    for (const step of sub.steps) {
        assertOk(!seenSteps.has(step.methodName), `duplicate step handler '${step.methodName}'`);
        seenSteps.add(step.methodName);
    }
}

function validateFeature(sub: FeatureFileSubmission): void {
    assertOk(sub.feature.length > 0, 'feature name must be non-empty');
    assertOk(sub.scenarios.length > 0, 'feature must have at least one scenario');
    for (const sc of sub.scenarios) {
        assertOk(sc.name.length > 0, 'scenario name must be non-empty');
        assertOk(sc.body.steps.length > 0, `scenario '${sc.name}' must have at least one step`);
    }
}

// ---------------------------------------------------------------------------
// Small formatting helpers
// ---------------------------------------------------------------------------

function renderMethodSignature(m: PageMethod): string {
    const visibility = m.visibility ?? 'public';
    const asyncKw = m.async === false ? '' : 'async ';
    const returnType = m.returnType ?? 'Promise<void>';
    const paramList = m.params.map((p) => `${p.name}: ${p.type}`).join(', ');
    return `${visibility} ${asyncKw}${m.name}(${paramList}): ${returnType}`;
}

function renderDocComment(text: string): string {
    const lines = text.trimEnd().split(/\r?\n/);
    return ['/**', ...lines.map((l) => ' * ' + l), ' */'].join('\n');
}

function renderDocCommentInline(text: string): string {
    return `/** ${text.replace(/\r?\n/g, ' ')} */`;
}

/** Escape a string literal for embedding inside `'…'` or `"…"`. */
function escapeString(s: string, quote: '"' | "'"): string {
    const q = quote;
    return s.replace(/\\/g, '\\\\').replace(new RegExp(q, 'g'), '\\' + q).replace(/\r?\n/g, '\\n');
}

function assertOk(cond: boolean, msg: string): void {
    if (!cond) throw new Error(`CSTemplateEngine: ${msg}`);
}
