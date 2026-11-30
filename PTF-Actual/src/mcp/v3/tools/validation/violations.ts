/**
 * Framework-convention violation catalog + line-based detector.
 *
 * Rules loaded from project memory (feedback_no_raw_page_locator, feedback_use_framework_wrappers,
 * feedback_element_waits_on_pages_never_steps, feedback_no_xpath_in_steps,
 * feedback_no_documenting_ever, feedback_framework_dialog_wrapper, and others).
 * Each rule fires at a specific file kind so a step-def-only rule never lights
 * up on a page object.
 */

export type FileKind = 'page' | 'steps' | 'spec' | 'feature' | 'helper' | 'other';

export interface Rule {
    id: string;
    severity: 'error' | 'warning';
    /** File kinds this rule applies to. Empty = all. */
    appliesTo: readonly FileKind[];
    /** RegExp to match against each source line. */
    pattern: RegExp;
    /** Human-readable message. */
    message: string;
    /** How to fix — one short sentence the LLM can act on. */
    fixHint: string;
}

export interface Violation {
    ruleId: string;
    severity: 'error' | 'warning';
    line: number;
    column: number;
    excerpt: string;
    message: string;
    fixHint: string;
}

/** Detect file kind from path (heuristic, cheap). */
export function detectFileKind(pathLike: string): FileKind {
    const p = pathLike.toLowerCase();
    if (p.endsWith('.feature')) return 'feature';
    if (p.includes('/steps/') || p.endsWith('.steps.ts')) return 'steps';
    if (p.includes('/pages/') || p.endsWith('.page.ts')) return 'page';
    if (p.endsWith('.spec.ts')) return 'spec';
    if (p.includes('/helpers/') || p.endsWith('.helper.ts')) return 'helper';
    return 'other';
}

export const RULES: readonly Rule[] = [
    // No raw Playwright API in framework files (page/steps/helper)
    {
        id: 'no-raw-page-locator',
        severity: 'error',
        appliesTo: ['page', 'steps', 'helper', 'spec'],
        pattern: /\bpage\.locator\s*\(/,
        message: 'Raw `page.locator(...)` is forbidden. Use `CSElementFactory.createByXPath(xpath, description, page)` or an `@CSGetElement(...)` decorator on a page-object field.',
        fixHint: 'Replace `page.locator(sel)` with `CSElementFactory.createByXPath("<xpath>", "<description>", page)`.',
    },
    {
        id: 'no-raw-page-click',
        severity: 'error',
        appliesTo: ['page', 'steps', 'helper', 'spec'],
        pattern: /\bpage\.(click|dblclick|hover|fill|type|check|uncheck|selectOption|press|goto)\s*\(/,
        message: 'Raw `page.<action>(...)` is forbidden. Use a page-object method wrapping `CSElementFactory` + `CSWebElement` wrappers.',
        fixHint: 'Add a public method on the page object that calls the framework wrapper (`clickWithTimeout`, `fillWithTimeout`, etc.).',
    },
    {
        id: 'no-page-evaluate-in-steps',
        severity: 'error',
        appliesTo: ['steps'],
        pattern: /\b(?:this\.)?page\.evaluate\s*\(/,
        message: '`page.evaluate` in a step file is forbidden. Framework rule: element waits/evaluate belong on the PAGE, not in step definitions.',
        fixHint: 'Move the evaluate call into a method on the corresponding page object; the step should call that method.',
    },
    {
        id: 'no-waitForTimeout-in-steps',
        severity: 'error',
        appliesTo: ['steps'],
        pattern: /\b(?:this\.)?page\.waitForTimeout\s*\(/,
        message: '`waitForTimeout` in a step file is forbidden. Framework rule: waits belong on pages via `waitForVisible` / `expect.poll`.',
        fixHint: 'Move the wait into a page-object method (or `expect.poll(async () => ...)` in the page).',
    },
    {
        id: 'no-createByXPath-in-steps',
        severity: 'error',
        appliesTo: ['steps'],
        pattern: /\bCSElementFactory\.createByXPath\s*\(/,
        message: '`CSElementFactory.createByXPath` in a step file is forbidden. Framework rule: xpath construction belongs on pages, not in steps.',
        fixHint: 'Add an `@CSGetElement(...)` field or a getter method on the page; the step calls that.',
    },
    {
        id: 'no-raw-dialog-listener',
        severity: 'error',
        appliesTo: ['page', 'steps', 'helper', 'spec'],
        pattern: /page\.on\s*\(\s*['"]dialog['"]/,
        message: 'Raw `page.on("dialog", ...)` is forbidden. Use `basePage.acceptNextDialog()` primed BEFORE the click that triggers the dialog.',
        fixHint: 'Replace with `await this.acceptNextDialog();` immediately before the trigger action.',
    },
    // JSDoc / block comments forbidden in generated code
    {
        id: 'no-jsdoc-generated',
        severity: 'warning',
        appliesTo: ['page', 'steps'],
        pattern: /^\s*\/\*\*/,
        message: 'JSDoc / block comment in generated code. Framework rule: no documenting — names are the doc.',
        fixHint: 'Delete the block comment. If the "why" is truly non-obvious, use a single-line `//` comment.',
    },
    // Test files must not carry app-source references
    {
        id: 'no-app-source-ref',
        severity: 'warning',
        appliesTo: ['page', 'steps', 'feature', 'helper'],
        pattern: /(?:controller|hbm|jdbc|validator|application\.properties|src\/main\/java|src\/main\/scala)/i,
        message: 'App-source reference in a test artefact. Framework rule: cite AFDD sections only in gap docs, never in committed test code.',
        fixHint: 'Remove the reference. Move any needed AFDD citation to a companion .md gap document.',
    },
    // Timezone rule
    {
        id: 'no-raw-new-date',
        severity: 'warning',
        appliesTo: ['page', 'steps', 'helper'],
        pattern: /\bnew\s+Date\s*\(\s*\)/,
        message: 'Raw `new Date()` is forbidden for user-facing timestamps. Framework default timezone is America/New_York via `CSDateTimeUtility`.',
        fixHint: 'Use `CSDateTimeUtility.now()` or an explicit method that respects framework timezone conventions.',
    },
];

export function detectViolations(source: string, kind: FileKind): Violation[] {
    const applicable = RULES.filter((r) => r.appliesTo.length === 0 || r.appliesTo.includes(kind));
    if (applicable.length === 0) return [];
    const violations: Violation[] = [];
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Skip pure-comment lines for the raw-API rules (they might document counter-examples).
        const trimmed = line.trim();
        const inComment = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
        for (const rule of applicable) {
            if (inComment && rule.id !== 'no-jsdoc-generated') continue;
            const m = rule.pattern.exec(line);
            if (m) {
                violations.push({
                    ruleId: rule.id,
                    severity: rule.severity,
                    line: i + 1,
                    column: (m.index || 0) + 1,
                    excerpt: line.trim().slice(0, 120),
                    message: rule.message,
                    fixHint: rule.fixHint,
                });
            }
        }
    }
    return violations;
}
