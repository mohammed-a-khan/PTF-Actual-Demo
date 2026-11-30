import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { assertPhaseAllows, mutateRunState, readRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { startTask } from '../task-runtime/TaskRuntime';
import { getTestRunner } from '../test-exec/TestRunner';

const InputSchema = z.object({
    runId: z.string().min(4),
    tags: z.array(z.string()).optional(),
    scriptName: z.string().optional(),
    packageManager: z.enum(['npm', 'yarn', 'pnpm']).optional(),
    workspaceRoot: z.string().optional(),
    timeoutMs: z.number().int().positive().max(30 * 60_000).optional(),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    phase: z.string(),
    taskHandle: z.string(),
    resumeHint: z.string(),
    next: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_run_tests',
    description: 'Kick off a test run for the generated files. Returns immediately with a taskHandle — the actual work happens asynchronously. Model polls via cs_qa_get_task until status is completed/failed/cancelled.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    requiresPhase: ['generated', 'ran', 'healing'],
    maxOutputBytes: 1024,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const state = await readRunState(input.runId, ctx.csQaPaths);
        assertPhaseAllows(state, ['generated', 'ran', 'healing'], 'cs_qa_run_tests');

        const workspaceRoot = input.workspaceRoot ?? process.cwd();
        const scriptName = input.scriptName ?? 'test';
        const packageManager = input.packageManager ?? 'npm';
        const tags = input.tags ?? [`@story:${state.sourceRef.id ?? state.runId}`];

        const logFilePath = path.join(runDir(input.runId, ctx.csQaPaths), 'logs', `run-tests-${Date.now()}.log`);
        const reportFilePath = path.join(runDir(input.runId, ctx.csQaPaths), 'artifacts', `test-report-${Date.now()}.json`);

        await mutateRunState(input.runId, (s) => {
            s.phase = 'running';
            s.resumeHint = `Test run in progress. Poll with cs_qa_get_task.`;
        }, ctx.csQaPaths);

        const { taskId } = await startTask({
            runId: input.runId,
            kind: 'run-tests',
            csQaPaths: ctx.csQaPaths,
            work: async (update, isCancelled) => {
                await update({ progress: 5, message: 'Launching test runner…' });
                const runner = getTestRunner();
                const result = await runner.run({
                    cwd: workspaceRoot,
                    packageManager,
                    scriptName,
                    extraArgs: tags.length > 0 ? [`--tags=${tags.join(',')}`] : undefined,
                    logFilePath,
                    reportFilePath,
                    timeoutMs: input.timeoutMs,
                    onProgress: () => { /* streams via file; caller polls */ },
                    isCancelled,
                });
                await update({ progress: 100, message: `exit=${result.exitCode}` });
                return result;
            },
        });

        await ctx.audit.append(input.runId, {
            ts: new Date().toISOString(),
            runId: input.runId,
            kind: 'browser.action',
            nodeId: `cs_qa_run_tests#${ctx.invocationId}`,
            input: { tags, scriptName, packageManager },
            output: { taskHandle: taskId, logFilePath },
        });

        return {
            runId: input.runId,
            phase: 'running',
            taskHandle: taskId,
            resumeHint: `Poll cs_qa_get_task({runId, taskHandle: '${taskId}'}) until status is completed/failed/cancelled.`,
            next: `Call cs_qa_get_task with the taskHandle. When complete, check result.parsedSummary — if failures>0, use cs_qa_prep_heal for each failure.`,
        };
    },
});
