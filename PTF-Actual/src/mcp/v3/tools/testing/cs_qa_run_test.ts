/**
 * cs_qa_run_test — execute framework tests via child_process, return compact fail list.
 *
 * NOT raw Playwright — invokes the framework's runner (`cs-playwright-test`)
 * with tag or path selectors. Result payload is COMPACT — counts + top-N
 * failing tests with error one-liner (NOT full traces). Full trace lives in
 * test-results/latest/ on disk; if the caller needs it, they read the file
 * via cs_qa_ado_repo_read_file after a push, or shell out separately.
 *
 * Framework rule: this tool is what `healer` + `run` pipelines call. Don't
 * call raw Playwright from any agent.
 */

import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';

const InputSchema = z.object({
    /** Playwright-style test selector. Prefer tags (`@Smoke and not @Slow`) over paths. */
    tags: z.string().optional().describe('Cucumber tag expression, e.g. "@Regression and not @Slow".'),
    path: z.string().optional().describe('Spec path glob. Prefer tags when possible — paths bypass tag-based filtering.'),
    project: z.string().optional().describe('Project name (--project=X).'),
    /** Hard wall-clock cap in seconds. Prevents runaway suites. Default 15 min. */
    timeoutSec: z.number().int().min(30).max(3600).optional().default(900),
    /** Max failing tests to include in the compact output. Full list on disk. */
    maxFailuresReturned: z.number().int().min(1).max(50).optional().default(10),
}).strict().refine((v) => v.tags || v.path, {
    message: 'Provide at least one of tags or path.',
});
type Input = z.infer<typeof InputSchema>;

const FailureSummary = z.object({
    title: z.string(),
    file: z.string().optional(),
    error: z.string().describe('First line of the error message. Full stack lives in test-results/latest/.'),
});

const OutputSchema = z.object({
    passed: z.number(),
    failed: z.number(),
    skipped: z.number(),
    durationMs: z.number(),
    timedOut: z.boolean(),
    exitCode: z.number(),
    failures: z.array(FailureSummary),
    resultsPath: z.string().optional(),
    truncatedFailures: z.number(),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_run_test',
    description: 'Run tests via the CS Playwright runner. Returns counts + top failure summaries; full trace at test-results/latest/. Prefer tags over paths.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'test-run-result',
    annotations: { destructiveHint: false, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        // Runner + package manager come from cs-playwright-mcp.config.json
        // framework.{runCommand,packageManager} — defaults: 'test' + 'npm'.
        const args = ['run', env.framework.runCommand, '--'];
        if (input.tags) args.push(`--tags="${input.tags}"`);
        if (input.path) args.push(`--path=${input.path}`);
        if (input.project) args.push(`--project=${input.project}`);

        const started = Date.now();
        const result = spawnSync(env.framework.packageManager, args, {
            cwd: env.workspaceRoot,
            encoding: 'utf-8',
            timeout: input.timeoutSec * 1000,
            shell: process.platform === 'win32',
        });
        const durationMs = Date.now() - started;
        const timedOut = result.error?.message?.includes('ETIMEDOUT') === true
            || (result.signal !== null && result.signal !== undefined);

        // Parse the framework's results.json — the canonical shape.
        const resultsPath = path.join(env.workspaceRoot, 'test-results', 'latest', 'results.json');
        let passed = 0;
        let failed = 0;
        let skipped = 0;
        const failures: z.infer<typeof FailureSummary>[] = [];
        if (fs.existsSync(resultsPath)) {
            try {
                const raw = fs.readFileSync(resultsPath, 'utf-8');
                const parsed = JSON.parse(raw) as {
                    summary?: { passed?: number; failed?: number; skipped?: number };
                    perTest?: Array<{ title: string; status: string; error?: string; file?: string }>;
                };
                passed = parsed.summary?.passed || 0;
                failed = parsed.summary?.failed || 0;
                skipped = parsed.summary?.skipped || 0;
                const failList = (parsed.perTest || []).filter((t) => t.status !== 'passed' && t.status !== 'skipped');
                for (const t of failList.slice(0, input.maxFailuresReturned)) {
                    failures.push({
                        title: t.title,
                        file: t.file,
                        error: (t.error || '').split('\n')[0].slice(0, 300),
                    });
                }
            } catch { /* parse failure — leave counters at 0 */ }
        }

        return {
            passed,
            failed,
            skipped,
            durationMs,
            timedOut,
            exitCode: result.status ?? -1,
            failures,
            resultsPath: fs.existsSync(resultsPath) ? resultsPath : undefined,
            truncatedFailures: Math.max(0, failed - failures.length),
        };
    },
});
