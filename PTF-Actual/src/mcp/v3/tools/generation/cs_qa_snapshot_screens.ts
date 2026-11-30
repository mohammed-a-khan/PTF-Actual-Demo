/**
 * cs_qa_snapshot_screens — atomic "walk the browser + extract selectors" tool.
 *
 * Copilot's agentic /generate-from-story workflow invokes this ONCE with the
 * list of screens it wants inspected. This tool internally launches Playwright,
 * auto-logs into demo apps, walks each URL, snapshots the DOM, extracts +
 * verifies selectors, saves per-screen screenshots.
 *
 * Returns compact per-screen results Copilot uses to design page-objects.
 *
 * Why atomic (not part of a mega-tool): browser sessions are expensive to
 * spin up. Grouping N screens into one call amortizes that cost while keeping
 * the tool single-purpose.
 */

import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { typedError } from '../../types/typed-errors';
import { BrowserSession, DEMO_APP_DEFAULTS } from '../../generation/browser-session';
import { extractSelectors } from '../../generation/selector-extractor';

const PreStep = z.object({
    action: z.enum(['click', 'fill', 'waitFor', 'waitForTimeout', 'select', 'check', 'uncheck']).describe('Interaction type. click/fill/waitFor/select/check/uncheck take a selector. waitForTimeout takes only value (ms).'),
    selector: z.string().optional().describe('XPath (starts with //) or CSS selector. Required for all actions except waitForTimeout.'),
    value: z.string().optional().describe('For fill: text to type. For select: option label/value. For waitForTimeout: milliseconds (as string).'),
    timeoutMs: z.number().int().positive().max(60000).optional().describe('Per-step timeout override (default 15000).'),
});

const ScreenInput = z.object({
    label: z.string().min(1).describe('Human-friendly label for this screen (e.g. "AddEmployee"). Used for the screenshot filename.'),
    url: z.string().url().describe('Full URL to navigate to after login.'),
    preSteps: z.array(PreStep).max(30).optional().describe('Optional interactions to perform BEFORE extracting selectors — e.g. click Add, fill required fields, click Save, waitFor tabs. Reveals downstream screens (post-save tabs, dialogs, wizards) that the raw URL alone cannot show.'),
});

const InputSchema = z.object({
    /** Project name — determines auto-login for known demos (orangehrm/saucedemo). */
    projectName: z.string().min(1),
    /** Screens to walk in order. Session persists across screens (cookie-shared). */
    screens: z.array(ScreenInput).min(1).max(20),
    /** Optional credentials for non-demo apps or override of demo defaults. */
    credentials: z.object({
        username: z.string(),
        password: z.string(),
    }).optional(),
    /** Playwright headless mode. Default false — user watches the walk. */
    headless: z.boolean().optional().default(false),
    /** Screenshot destination root (relative to workspace). Default: test/<projectName>/temp/generation-screenshots */
    screenshotDir: z.string().optional(),
}).strict();

type Input = z.infer<typeof InputSchema>;

const SelectorOut = z.object({
    fieldName: z.string(),
    role: z.string(),
    accessibleName: z.string(),
    xpath: z.string(),
    description: z.string(),
    interactable: z.boolean(),
    locatorHint: z.string(),
});

const ScreenResult = z.object({
    label: z.string(),
    requestedUrl: z.string(),
    landedUrl: z.string(),
    pageTitle: z.string(),
    selectorCount: z.number(),
    selectors: z.array(SelectorOut),
    screenshotPath: z.string().optional(),
    warning: z.string().optional(),
});

const OutputSchema = z.object({
    projectName: z.string(),
    screensWalked: z.number(),
    loginPerformed: z.boolean(),
    screens: z.array(ScreenResult),
    diagnostics: z.array(z.string()),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_snapshot_screens',
    description: 'Walk one or more URLs with a real browser + auto-login for known demos + extract verified selectors from each. Every returned selector uniquely resolves in the live DOM. Screenshots saved per screen for visual proof. Use before generating page-objects.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'meta',
    annotations: { destructiveHint: false, openWorldHint: true },
    handler: async (input) => {
        const env = loadEnv();
        const diagnostics: string[] = [];
        const screenshotDir = input.screenshotDir
            ? path.resolve(env.workspaceRoot, input.screenshotDir)
            : path.join(env.workspaceRoot, 'test', input.projectName, 'temp', 'generation-screenshots');

        const demo = DEMO_APP_DEFAULTS[input.projectName.toLowerCase()];
        const session = new BrowserSession({ headless: input.headless ?? false });
        const results: z.infer<typeof ScreenResult>[] = [];
        let loginPerformed = false;

        try {
            await session.start();

            if (demo) {
                const loggedIn = await session.loginIfDemo(input.projectName, input.credentials);
                loginPerformed = loggedIn;
                diagnostics.push(loggedIn ? `Auto-logged into ${input.projectName} demo` : 'Login attempt failed — extraction may be limited');
            } else if (input.credentials && input.screens.length > 0) {
                // Non-demo: navigate to first URL, attempt generic login
                await session.navigate(input.screens[0].url);
                try {
                    const page = session.getPage();
                    await page.fill('input[type="text"], input[type="email"], input[name*="user" i]', input.credentials.username);
                    await page.fill('input[type="password"]', input.credentials.password);
                    await page.click('button[type="submit"], input[type="submit"]');
                    await page.waitForLoadState('domcontentloaded');
                    loginPerformed = true;
                    diagnostics.push('Generic login flow completed');
                } catch {
                    diagnostics.push('Generic login attempt failed — proceeding without auth');
                }
            }

            for (const screen of input.screens) {
                try {
                    await session.navigate(screen.url);
                    const page = session.getPage();
                    await page.waitForTimeout(800);

                    const preStepReport: string[] = [];
                    if (screen.preSteps && screen.preSteps.length > 0) {
                        for (let i = 0; i < screen.preSteps.length; i++) {
                            const step = screen.preSteps[i];
                            const stepTimeout = step.timeoutMs ?? 15000;
                            try {
                                const locator = step.selector ? page.locator(step.selector) : null;
                                switch (step.action) {
                                    case 'click':
                                        if (!locator) throw new Error('click requires selector');
                                        await locator.first().click({ timeout: stepTimeout });
                                        break;
                                    case 'fill':
                                        if (!locator) throw new Error('fill requires selector');
                                        await locator.first().fill(step.value ?? '', { timeout: stepTimeout });
                                        break;
                                    case 'waitFor':
                                        if (!locator) throw new Error('waitFor requires selector');
                                        await locator.first().waitFor({ state: 'visible', timeout: stepTimeout });
                                        break;
                                    case 'waitForTimeout':
                                        await page.waitForTimeout(parseInt(step.value ?? '500', 10));
                                        break;
                                    case 'select':
                                        if (!locator) throw new Error('select requires selector');
                                        await locator.first().selectOption(step.value ?? '', { timeout: stepTimeout });
                                        break;
                                    case 'check':
                                        if (!locator) throw new Error('check requires selector');
                                        await locator.first().check({ timeout: stepTimeout });
                                        break;
                                    case 'uncheck':
                                        if (!locator) throw new Error('uncheck requires selector');
                                        await locator.first().uncheck({ timeout: stepTimeout });
                                        break;
                                }
                                preStepReport.push(`  ✓ step[${i}] ${step.action}${step.selector ? ' ' + step.selector : ''}`);
                            } catch (e) {
                                const msg = e instanceof Error ? e.message : String(e);
                                preStepReport.push(`  ✗ step[${i}] ${step.action}: ${msg}`);
                                throw new Error(`preStep[${i}] ${step.action} failed: ${msg}`);
                            }
                        }
                        await page.waitForTimeout(500);
                    }

                    const landedUrl = page.url();
                    const pageTitle = await page.title();

                    const shotName = `${sanitize(screen.label)}.png`;
                    const shotPath = path.join(screenshotDir, shotName);
                    await session.screenshot(shotPath);

                    const selectors = await extractSelectors(page);
                    let warning: string | undefined;
                    if (selectors.length === 0) {
                        const inputCount = await page.locator('input, textarea, select').count();
                        const buttonCount = await page.locator('button, [role="button"]').count();
                        warning = `Zero selectors extracted. Live DOM has ${inputCount} inputs + ${buttonCount} buttons but none matched uniqueness+quality bar. Likely SPA hydration incomplete OR shadow-DOM.`;
                    }

                    results.push({
                        label: screen.label,
                        requestedUrl: screen.url,
                        landedUrl,
                        pageTitle,
                        selectorCount: selectors.length,
                        selectors,
                        screenshotPath: shotPath,
                        warning,
                    });

                    const preStepSummary = preStepReport.length > 0 ? ` (${preStepReport.length} preSteps)` : '';
                    diagnostics.push(`✓ ${screen.label}: ${selectors.length} selectors extracted from ${landedUrl}${preStepSummary}`);
                    if (preStepReport.length > 0) diagnostics.push(...preStepReport);
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    results.push({
                        label: screen.label,
                        requestedUrl: screen.url,
                        landedUrl: '(navigation failed)',
                        pageTitle: '',
                        selectorCount: 0,
                        selectors: [],
                        warning: `Navigation/extraction failed: ${msg}`,
                    });
                    diagnostics.push(`✗ ${screen.label}: ${msg}`);
                }
            }
        } finally {
            await session.stop();
        }

        return {
            projectName: input.projectName,
            screensWalked: results.length,
            loginPerformed,
            screens: results,
            diagnostics,
        };
    },
});

function sanitize(s: string): string {
    return s.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60);
}
