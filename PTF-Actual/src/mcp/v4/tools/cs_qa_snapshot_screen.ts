import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { assertPhaseAllows, mutateRunState, readRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { getOrStartSession, hasSession } from '../browser/PlaywrightSession';
import { loginIfKnownDemo, isKnownDemo } from '../browser/DemoLoginRegistry';
import { executePreSteps, PreStepSchema } from '../browser/PreStepExecutor';
import { extractAndVerifySelectors, ExtractedSelectorSchema } from '../browser/SelectorExtractor';

const InputSchema = z.object({
    runId: z.string().min(4),
    label: z.string().min(1).max(80),
    url: z.string().url(),
    preSteps: z.array(PreStepSchema).max(30).optional(),
    /** Headless mode override. Default: headed so user sees the walk. */
    headless: z.boolean().optional(),
    credentials: z.object({ username: z.string(), password: z.string() }).optional(),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    label: z.string(),
    landedUrl: z.string(),
    pageTitle: z.string(),
    selectorCount: z.number().int(),
    selectors: z.array(ExtractedSelectorSchema),
    screenshotRelPath: z.string(),
    preStepReports: z.array(z.object({
        index: z.number(),
        action: z.string(),
        selector: z.string().optional(),
        ok: z.boolean(),
    })),
    warning: z.string().optional(),
    next: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_snapshot_screen',
    description: 'Drive a real browser to one screen and extract verified xpath selectors. Use one call per screen. For post-save tabs, dialogs, or wizard steps that only appear after actions, pass preSteps to reach them before extraction. Browser session is kept hot across same-run snapshot calls.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    requiresPhase: ['designed', 'exploring'],
    maxOutputBytes: 5120,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const state = await readRunState(input.runId, ctx.csQaPaths);
        assertPhaseAllows(state, ['designed', 'exploring'], 'cs_qa_snapshot_screen');

        const isFreshSession = !hasSession(input.runId);
        const sess = await getOrStartSession(input.runId, {
            headless: input.headless ?? false,
        });

        // First-touch: auto-login for known demos
        if (isFreshSession && isKnownDemo(state.projectSlug)) {
            await loginIfKnownDemo(state.projectSlug, sess, input.credentials);
        }

        await mutateRunState(input.runId, (s) => {
            s.phase = 'exploring';
            if (!s.browserSessionRef) s.browserSessionRef = `session-${input.runId}`;
        }, ctx.csQaPaths);

        await sess.navigate(input.url);
        const page = sess.getPage();
        await page.waitForTimeout(600);

        let preStepReports: Array<{ index: number; action: string; selector?: string; ok: boolean }> = [];
        if (input.preSteps && input.preSteps.length > 0) {
            preStepReports = await executePreSteps(page, input.preSteps);
            await page.waitForTimeout(400);
        }

        const landedUrl = page.url();
        const pageTitle = await page.title();

        const screenshotRel = path.join('artifacts', 'screenshots', `${sanitizeLabel(input.label)}.png`);
        const screenshotAbs = path.join(runDir(input.runId, ctx.csQaPaths), screenshotRel);
        await sess.screenshot(screenshotAbs);

        const selectors = await extractAndVerifySelectors(page);
        let warning: string | undefined;
        if (selectors.length === 0) {
            const inputCount = await page.locator('input, textarea, select').count();
            const buttonCount = await page.locator('button, [role="button"]').count();
            warning = `Zero unique-verified selectors extracted. DOM has ${inputCount} inputs + ${buttonCount} buttons but none met the uniqueness bar. Likely: SPA hydration incomplete OR selectors need different pre-steps.`;
        }

        await mutateRunState(input.runId, (s) => {
            s.artifacts.push({
                kind: 'screenshot',
                relPath: screenshotRel,
                createdIso: new Date().toISOString(),
                sizeBytes: fs.existsSync(screenshotAbs) ? fs.statSync(screenshotAbs).size : 0,
                tags: [input.label],
            });
            const scratch = s.scratch as { snapshotSelectors?: Record<string, unknown> };
            if (!scratch.snapshotSelectors) scratch.snapshotSelectors = {};
            scratch.snapshotSelectors[input.label] = selectors;
        }, ctx.csQaPaths);

        await ctx.audit.append(input.runId, {
            ts: new Date().toISOString(),
            runId: input.runId,
            kind: 'browser.action',
            nodeId: `cs_qa_snapshot_screen#${ctx.invocationId}`,
            input: { label: input.label, url: input.url, preStepCount: input.preSteps?.length ?? 0 },
            output: { landedUrl, selectorCount: selectors.length, warning },
        });

        return {
            runId: input.runId,
            label: input.label,
            landedUrl,
            pageTitle,
            selectorCount: selectors.length,
            selectors,
            screenshotRelPath: screenshotRel,
            preStepReports,
            warning,
            next: warning
                ? 'Zero selectors — retry with different preSteps OR mark this screen as unreachable and OMIT scenarios that depended on it.'
                : 'Call cs_qa_snapshot_screen for the next screen in design.pages, or cs_qa_generate_files when all screens have been snapshotted.',
        };
    },
});

function sanitizeLabel(s: string): string {
    return s.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60);
}
