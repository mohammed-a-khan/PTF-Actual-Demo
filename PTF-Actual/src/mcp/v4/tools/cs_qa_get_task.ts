import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { getTask, TaskStatusEnum } from '../task-runtime/TaskRuntime';

const InputSchema = z.object({
    runId: z.string().min(4),
    taskHandle: z.string().min(4),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    taskId: z.string(),
    kind: z.string(),
    status: TaskStatusEnum,
    progress: z.number(),
    message: z.string(),
    createdIso: z.string(),
    startedIso: z.string().optional(),
    finishedIso: z.string().optional(),
    resultSummary: z.object({
        exitCode: z.number().nullable().optional(),
        durationMs: z.number().optional(),
        total: z.number().optional(),
        passed: z.number().optional(),
        failed: z.number().optional(),
        skipped: z.number().optional(),
        failureCount: z.number().optional(),
        logFilePath: z.string().optional(),
        reportFilePath: z.string().optional(),
    }).optional(),
    error: z.object({ code: z.string(), message: z.string(), field: z.string().optional() }).optional(),
    next: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_get_task',
    description: 'Poll a long-running task (test run, browser walk). Returns current status + progress + result summary once complete. Result is compact — full logs live at the returned logFilePath.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    maxOutputBytes: 2048,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const t = await getTask(input.runId, input.taskHandle, ctx.csQaPaths);
        const summary = summarizeResult(t.result);
        return {
            runId: input.runId,
            taskId: t.taskId,
            kind: t.kind,
            status: t.status,
            progress: t.progress,
            message: t.message,
            createdIso: t.createdIso,
            startedIso: t.startedIso,
            finishedIso: t.finishedIso,
            resultSummary: summary,
            error: t.error,
            next: buildNext(t.status, summary),
        };
    },
});

function summarizeResult(result: unknown): Output['resultSummary'] | undefined {
    if (!result || typeof result !== 'object') return undefined;
    const r = result as Record<string, unknown>;
    const parsed = r.parsedSummary as Record<string, unknown> | undefined;
    return {
        exitCode: typeof r.exitCode === 'number' ? r.exitCode : r.exitCode === null ? null : undefined,
        durationMs: typeof r.durationMs === 'number' ? r.durationMs : undefined,
        total: parsed && typeof parsed.total === 'number' ? parsed.total : undefined,
        passed: parsed && typeof parsed.passed === 'number' ? parsed.passed : undefined,
        failed: parsed && typeof parsed.failed === 'number' ? parsed.failed : undefined,
        skipped: parsed && typeof parsed.skipped === 'number' ? parsed.skipped : undefined,
        failureCount: parsed && Array.isArray(parsed.failures) ? parsed.failures.length : undefined,
        logFilePath: typeof r.logFilePath === 'string' ? r.logFilePath : undefined,
        reportFilePath: typeof r.reportFilePath === 'string' ? r.reportFilePath : undefined,
    };
}

function buildNext(status: string, summary: Output['resultSummary']): string {
    if (status === 'pending' || status === 'running') return 'Task still running — poll again shortly.';
    if (status === 'cancelled') return 'Task cancelled. Inspect logFilePath if needed.';
    if (status === 'failed') return 'Task failed. Inspect error + logFilePath, then call cs_qa_prep_heal or cs_qa_cancel_run.';
    // completed
    if (!summary) return 'Task complete. Inspect result.';
    if ((summary.failed ?? 0) > 0 || (summary.exitCode !== null && summary.exitCode !== 0)) {
        return `Tests finished with ${summary.failed ?? 0} failures + ${summary.passed ?? 0} passed. Call cs_qa_prep_heal({runId, failureId}) for each failure to try automatic healing.`;
    }
    return `All ${summary.passed ?? 0} tests green. Call cs_qa_finalize_run or cs_qa_write_ado_tcs to persist test cases to ADO.`;
}
