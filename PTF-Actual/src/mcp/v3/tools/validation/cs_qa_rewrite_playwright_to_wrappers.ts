/**
 * cs_qa_rewrite_playwright_to_wrappers — mechanical rewrite of raw Playwright
 * calls to framework wrappers, where the rewrite is unambiguous.
 *
 * Rewrite scope (deterministic — no LLM needed):
 *   - `await page.click(sel)` → NO — sel-first form can't be mechanically
 *     targeted at a specific element; leaves a violation flag for the generator
 *     to resolve via page-object structure.
 *   - `await page.goto(url)` → `await this.navigate(url)` (page kind only)
 *   - `await page.waitForTimeout(n)` → violation flag; framework rule bans it
 *   - `page.locator(x)` → `CSElementFactory.createByXPath(x, 'auto-desc', page)`
 *     (page kind + spec kind only; step-defs get a violation flag because xpath
 *     construction doesn't belong there)
 *   - `import { ... } from '@playwright/test'` → violation flag for consumers to
 *     use `@mdakhan.mak/cs-playwright-test-framework/spec` re-exports
 *
 * Any rewrite the tool can't make deterministically produces a `violations[]`
 * entry so the caller (generator/migrator agent) knows to patch by hand.
 */

import { z } from 'zod';
import type { ToolRegistration } from '../../interceptor/types';
import { registerTool } from '../registry';
import { detectFileKind, type FileKind } from './violations';

const InputSchema = z.object({
    sourceText: z.string().min(1),
    /** Kind hint. If omitted we infer from targetPath. */
    targetKind: z.enum(['page', 'steps', 'spec', 'helper', 'auto']).optional().default('auto'),
    /** Used only for kind inference when targetKind='auto'. */
    targetPath: z.string().optional(),
}).strict();
type Input = z.infer<typeof InputSchema>;

const Violation = z.object({
    line: z.number(),
    excerpt: z.string(),
    reason: z.string(),
    fixHint: z.string(),
});

const OutputSchema = z.object({
    rewritten: z.string(),
    rewritesApplied: z.number(),
    violations: z.array(Violation),
    kind: z.enum(['page', 'steps', 'spec', 'feature', 'helper', 'other']),
});
type Output = z.infer<typeof OutputSchema>;

const registration: ToolRegistration<Input, Output> = {
    name: 'cs_qa_rewrite_playwright_to_wrappers',
    description: 'Rewrite raw Playwright API calls (page.goto/locator/etc) to framework wrappers. Emits violations for cases needing manual patching. Run before writing to disk.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'default',
    annotations: { readOnlyHint: false, idempotentHint: true },
    handler: async (input, _ctx) => {
        const kind: FileKind = (input.targetKind && input.targetKind !== 'auto')
            ? input.targetKind
            : detectFileKind(input.targetPath || '');

        let rewritten = input.sourceText;
        let rewrites = 0;
        const violations: z.infer<typeof Violation>[] = [];

        // 1. page.goto(url) → this.navigate(url), on page kind only.
        if (kind === 'page') {
            const gotoRe = /\bawait\s+(?:this\.)?page\.goto\s*\(\s*([^)]+)\)/g;
            rewritten = rewritten.replace(gotoRe, (_m, arg) => { rewrites += 1; return `await this.navigate(${arg})`; });
        }

        // 2. page.waitForTimeout — always a violation; not rewritten (bad pattern).
        annotateViolation(rewritten, /\b(?:this\.)?page\.waitForTimeout\s*\(/g, violations, {
            reason: 'waitForTimeout is a code smell. Use `expect.poll(async () => ...)` or a targeted `waitForVisible`.',
            fixHint: 'Replace with `await this.<element>.waitForVisible(<ms>)` or `expect.poll` gated on the actual state you want.',
        });

        // 3. page.locator(x) rewrite — page/spec/helper only.
        if (kind === 'page' || kind === 'spec' || kind === 'helper') {
            // Match `page.locator("...")` — allow inner content of the opposite quote type
            // (e.g. `page.locator("//button[@id='save']")`). Only excludes the OPENING quote.
            const locRe = /\bpage\.locator\s*\(\s*(['"])((?:(?!\1).)*)\1\s*\)/g;
            rewritten = rewritten.replace(locRe, (_m, _q, sel) => {
                rewrites += 1;
                // If it looks like an xpath (starts with //) use createByXPath; else warn.
                if (sel.startsWith('//') || sel.startsWith('(')) {
                    return `CSElementFactory.createByXPath('${sel}', 'auto-generated', page)`;
                }
                // CSS selector — flag for review; framework prefers xpath.
                return `CSElementFactory.createByXPath('${cssToXPathHint(sel)}', 'auto-generated (was CSS: ${sel})', page)`;
            });
        }

        // 4. page.locator in steps — violation, not rewritten.
        if (kind === 'steps') {
            annotateViolation(rewritten, /\bpage\.locator\s*\(/g, violations, {
                reason: 'Step files never construct elements. Element construction belongs on page objects.',
                fixHint: 'Add an @CSGetElement field to the page; call `this.<pageName>.<field>.<action>()` from the step.',
            });
            annotateViolation(rewritten, /\bpage\.(click|fill|type|hover|goto|dblclick|check|uncheck|selectOption|press)\s*\(/g, violations, {
                reason: 'Raw page action in a step file. Steps must be one-line delegations to page-object methods.',
                fixHint: 'Move the action into a public method on the corresponding page object.',
            });
        }

        // 5. @playwright/test import — always a violation.
        annotateViolation(rewritten, /from\s+['"]@playwright\/test['"]/g, violations, {
            reason: '`@playwright/test` import forbidden. Use the framework re-exports so tags + hooks work.',
            fixHint: `Change to \`from '@mdakhan.mak/cs-playwright-test-framework/spec'\` for describe/test/expect.`,
        });

        // 6. page.on('dialog') — always violation.
        annotateViolation(rewritten, /page\.on\s*\(\s*['"]dialog['"]/g, violations, {
            reason: 'Raw dialog handler forbidden. Use `basePage.acceptNextDialog()` primed BEFORE the trigger.',
            fixHint: 'Delete the `page.on("dialog", ...)` block. Add `await this.acceptNextDialog();` right before the click that triggers the dialog.',
        });

        return { rewritten, rewritesApplied: rewrites, violations, kind };
    },
};

registerTool(registration);
export default registration;

function annotateViolation(src: string, pattern: RegExp, out: z.infer<typeof Violation>[], meta: { reason: string; fixHint: string }): void {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(src)) !== null) {
        const lineNum = src.slice(0, m.index).split('\n').length;
        const lineText = src.split('\n')[lineNum - 1] || '';
        out.push({
            line: lineNum,
            excerpt: lineText.trim().slice(0, 120),
            reason: meta.reason,
            fixHint: meta.fixHint,
        });
    }
}

function cssToXPathHint(css: string): string {
    // Very shallow — enough to make a suggestion the LLM can refine.
    if (css.startsWith('#')) return `//*[@id='${css.slice(1)}']`;
    if (css.startsWith('.')) return `//*[contains(@class,'${css.slice(1)}')]`;
    if (css.match(/^[a-z][a-z0-9-]*$/i)) return `//${css}`;
    return `<needs manual xpath conversion from CSS: ${css}>`;
}
