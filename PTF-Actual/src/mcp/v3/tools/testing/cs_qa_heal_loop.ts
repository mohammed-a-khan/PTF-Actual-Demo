/**
 * cs_qa_heal_loop — bounded run→probe→patch→run loop primitive.
 *
 * This tool ORCHESTRATES a single healing attempt. The healer agent calls it
 * in a loop up to maxAttempts times, each iteration:
 *   1. Runs the target selector via cs_qa_run_test
 *   2. If failing, returns { needsPatch: true, failure } — the agent then
 *      consults Playwright MCP (browser_snapshot + verify + generate_locator)
 *      + cs_qa_rewrite_playwright_to_wrappers to craft a patch, applies it,
 *      and re-invokes this tool.
 *   3. On success returns { needsPatch: false, passed: true }.
 *   4. On regression vs prior best (more failures than before), returns
 *      { revertRecommended: true } — caller reverts before next attempt.
 *
 * The tool itself does NOT probe or write patches — that's the agent's job.
 * It ONLY runs tests + tracks state + enforces the bound. This keeps token
 * cost predictable: each iteration = one run_test payload + one small heal_loop
 * response, not a giant agent chain.
 *
 * Every attempt logs to .cct-qa/heal-attempts.jsonl.
 */

import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';

const InputSchema = z.object({
    selector: z.string().min(1).describe('Tag expression or path used by cs_qa_run_test.'),
    attemptNumber: z.number().int().min(1).max(10).describe('Which iteration this is. Agent increments each call.'),
    maxAttempts: z.number().int().min(1).max(10).optional().default(3),
    healBudgetMs: z.number().int().min(30000).max(1800000).optional().default(180000),
    /** Wall-clock ms since the healer session started. When >= healBudgetMs, tool returns budgetExhausted. */
    elapsedMs: z.number().int().min(0).optional().default(0),
    /** Prior attempt's failing test count — used for regression detection. Undefined on attempt 1. */
    priorFailedCount: z.number().int().min(0).optional(),
    /** Optional test cwd — defaults to workspace root. */
    cwd: z.string().optional(),
}).strict();
type Input = z.infer<typeof InputSchema>;

const FailureLite = z.object({
    title: z.string(),
    file: z.string().optional(),
    error: z.string(),
});

const OutputSchema = z.object({
    attemptNumber: z.number(),
    passed: z.boolean(),
    needsPatch: z.boolean(),
    revertRecommended: z.boolean(),
    budgetExhausted: z.boolean(),
    attemptsRemaining: z.number(),
    testCounts: z.object({ passed: z.number(), failed: z.number(), skipped: z.number() }),
    failures: z.array(FailureLite),
    /** The specific failure the healer should focus on this iteration (first non-skipped fail). */
    focusFailure: FailureLite.nullable(),
    nextAction: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_heal_loop',
    description: 'Bounded heal-loop state machine. Runs the test, compares to prior attempt, logs to .cct-qa/heal-attempts.jsonl, returns next-action guidance. Agent patches between calls.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'test-run-result',
    annotations: { destructiveHint: false, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const maxAttempts = input.maxAttempts ?? 3;
        const budget = input.healBudgetMs ?? 180000;

        if (input.elapsedMs >= budget) {
            writeAttempt(env.journalDir, input, 'budget-exhausted', {});
            return {
                attemptNumber: input.attemptNumber,
                passed: false,
                needsPatch: false,
                revertRecommended: false,
                budgetExhausted: true,
                attemptsRemaining: 0,
                testCounts: { passed: 0, failed: 0, skipped: 0 },
                failures: [],
                focusFailure: null,
                nextAction: `Heal budget of ${budget}ms exhausted (elapsed=${input.elapsedMs}ms). Abort loop, HITL: report unresolved failure to user.`,
            };
        }

        // Run the tests via the same runner cs_qa_run_test wraps — inline here to
        // avoid an extra tool round-trip. Runner + package manager from config.
        const cwd = input.cwd || env.workspaceRoot;
        const args = ['run', env.framework.runCommand, '--'];
        if (input.selector.startsWith('@') || /\band\b|\bor\b|\bnot\b/i.test(input.selector)) {
            args.push(`--tags="${input.selector}"`);
        } else {
            args.push(`--path=${input.selector}`);
        }

        spawnSync(env.framework.packageManager, args, {
            cwd,
            encoding: 'utf-8',
            timeout: Math.min(budget, 900000),
            shell: process.platform === 'win32',
        });

        const results = readResults(cwd);
        const counts = { passed: results.passed, failed: results.failed, skipped: results.skipped };
        const passed = counts.failed === 0;

        // Regression detection.
        const priorFailed = input.priorFailedCount;
        const revertRecommended = priorFailed !== undefined && counts.failed > priorFailed;

        // Focus on the first non-skipped failure for the agent's next patch attempt.
        const focus = results.failures[0] || null;
        const attemptsRemaining = Math.max(0, maxAttempts - input.attemptNumber);

        let nextAction: string;
        if (passed) {
            nextAction = 'All targeted tests pass. Compose HITL preview of the patch(es) applied and prompt user to confirm PR.';
        } else if (revertRecommended) {
            nextAction = `Failures INCREASED (was ${priorFailed}, now ${counts.failed}). REVERT the last patch, then retry with a different locator strategy. Attempts remaining: ${attemptsRemaining}.`;
        } else if (attemptsRemaining === 0) {
            nextAction = `Max attempts (${maxAttempts}) reached without green. HITL: report unresolved failure to user with full attempt log at .cct-qa/heal-attempts.jsonl.`;
        } else {
            nextAction = `Failing: ${counts.failed}. Focus on failure: "${focus?.title || 'unknown'}". Use playwright/browser_snapshot({scope:'region'}) + verify + generate_locator, then cs_qa_rewrite_playwright_to_wrappers, apply patch, then re-invoke this tool with attemptNumber=${input.attemptNumber + 1}, priorFailedCount=${counts.failed}, elapsedMs=<current elapsed>.`;
        }

        writeAttempt(env.journalDir, input, passed ? 'green' : revertRecommended ? 'regressed' : 'still-failing', counts);

        return {
            attemptNumber: input.attemptNumber,
            passed,
            needsPatch: !passed && !revertRecommended && attemptsRemaining > 0,
            revertRecommended,
            budgetExhausted: false,
            attemptsRemaining,
            testCounts: counts,
            failures: results.failures.slice(0, 10),
            focusFailure: focus,
            nextAction,
        };
    },
});

function readResults(cwd: string): { passed: number; failed: number; skipped: number; failures: { title: string; file?: string; error: string }[] } {
    const p = path.join(cwd, 'test-results', 'latest', 'results.json');
    const out = { passed: 0, failed: 0, skipped: 0, failures: [] as { title: string; file?: string; error: string }[] };
    if (!fs.existsSync(p)) return out;
    try {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as {
            summary?: { passed?: number; failed?: number; skipped?: number };
            perTest?: Array<{ title: string; status: string; error?: string; file?: string }>;
        };
        out.passed = parsed.summary?.passed || 0;
        out.failed = parsed.summary?.failed || 0;
        out.skipped = parsed.summary?.skipped || 0;
        for (const t of (parsed.perTest || [])) {
            if (t.status !== 'passed' && t.status !== 'skipped') {
                out.failures.push({ title: t.title, file: t.file, error: (t.error || '').split('\n')[0].slice(0, 300) });
            }
        }
    } catch { /* fall through */ }
    return out;
}

function writeAttempt(journalDir: string, input: Input, verdict: string, counts: { passed?: number; failed?: number; skipped?: number }): void {
    try {
        if (!fs.existsSync(journalDir)) fs.mkdirSync(journalDir, { recursive: true });
        const line = JSON.stringify({
            ts: new Date().toISOString(),
            tool: 'cs_qa_heal_loop',
            attemptNumber: input.attemptNumber,
            selector: input.selector,
            verdict,
            counts,
            elapsedMs: input.elapsedMs,
        }) + '\n';
        fs.appendFileSync(path.join(journalDir, 'heal-attempts.jsonl'), line, 'utf-8');
    } catch { /* journal write failure is non-fatal */ }
}
