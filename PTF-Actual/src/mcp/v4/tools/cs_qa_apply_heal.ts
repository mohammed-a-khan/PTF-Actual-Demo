import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { mutateRunState } from '../runtime/RunState';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { v4Error } from '../runtime/typed-errors';

const FixSchema = z.discriminatedUnion('mode', [
    z.object({
        mode: z.literal('replace'),
        file: z.string().min(1),
        find: z.string().min(1),
        replace: z.string(),
    }),
    z.object({
        mode: z.literal('rewrite'),
        file: z.string().min(1),
        newContent: z.string().min(1),
    }),
]);

const InputSchema = z.object({
    runId: z.string().min(4),
    failureId: z.string().min(1),
    fix: FixSchema,
    reasoning: z.string().min(10).max(1000),
    /** Optional workspace root; defaults to process.cwd(). */
    workspaceRoot: z.string().optional(),
    /** If true, immediately runs tests after applying (returns taskHandle). */
    autoRerun: z.boolean().optional(),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    applied: z.boolean(),
    file: z.string(),
    mode: z.string(),
    bytesChanged: z.number().int(),
    autoRerunTaskHandle: z.string().optional(),
    next: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_apply_heal',
    description: 'Apply a model-proposed fix to a generated file. Two modes: "replace" (find+replace substring — safest for surgical fixes) or "rewrite" (full file rewrite — use sparingly). Optionally auto-reruns tests after applying.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'model-agentic-apply',
    requiresPhase: ['healing', 'running', 'ran'],
    maxOutputBytes: 1024,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const workspaceRoot = input.workspaceRoot ?? process.cwd();
        const abs = path.resolve(workspaceRoot, input.fix.file);
        assertPathInsideWorkspace(abs, workspaceRoot);

        if (!fs.existsSync(abs)) {
            throw v4Error('file-not-found', `Fix target file does not exist: ${input.fix.file}`, 'fix.file');
        }
        const before = fs.readFileSync(abs, 'utf-8');
        let after: string;
        if (input.fix.mode === 'replace') {
            if (!before.includes(input.fix.find)) {
                throw v4Error(
                    'input-value',
                    `find substring not present in ${input.fix.file} — re-read the current file and adjust`,
                    'fix.find',
                    { fileSizeBytes: before.length, findPreview: input.fix.find.slice(0, 80) },
                );
            }
            after = before.split(input.fix.find).join(input.fix.replace);
        } else {
            after = input.fix.newContent;
        }
        if (after === before) {
            throw v4Error(
                'input-value',
                'Fix produced no change to the file — replace pair may be a no-op',
                'fix',
            );
        }
        fs.writeFileSync(abs, after, 'utf-8');

        await mutateRunState(input.runId, (s) => {
            s.phase = 'healing';
        }, ctx.csQaPaths);

        await ctx.audit.append(input.runId, {
            ts: new Date().toISOString(),
            runId: input.runId,
            kind: 'heal.applied',
            nodeId: `cs_qa_apply_heal#${ctx.invocationId}`,
            input: { failureId: input.failureId, file: input.fix.file, mode: input.fix.mode },
            output: { bytesBefore: before.length, bytesAfter: after.length },
            reasoning: input.reasoning,
        });

        let autoRerunTaskHandle: string | undefined;
        if (input.autoRerun) {
            const { startTask } = await import('../task-runtime/TaskRuntime');
            const { getTestRunner } = await import('../test-exec/TestRunner');
            const runner = getTestRunner();
            const { taskId } = await startTask({
                runId: input.runId,
                kind: 'run-tests',
                csQaPaths: ctx.csQaPaths,
                work: async (update, isCancelled) => {
                    await update({ progress: 5, message: 'Rerunning after heal' });
                    return runner.run({
                        cwd: workspaceRoot,
                        packageManager: 'npm',
                        scriptName: 'test',
                        logFilePath: path.join(ctx.csQaPaths.runs, input.runId, 'logs', `heal-rerun-${Date.now()}.log`),
                        reportFilePath: path.join(ctx.csQaPaths.runs, input.runId, 'artifacts', `test-report-heal-${Date.now()}.json`),
                        isCancelled,
                    });
                },
            });
            autoRerunTaskHandle = taskId;
        }

        return {
            runId: input.runId,
            applied: true,
            file: input.fix.file,
            mode: input.fix.mode,
            bytesChanged: Math.abs(after.length - before.length),
            autoRerunTaskHandle,
            next: autoRerunTaskHandle
                ? `Fix applied + rerun kicked (task ${autoRerunTaskHandle}). Poll with cs_qa_get_task.`
                : 'Fix applied. Call cs_qa_run_tests to verify.',
        };
    },
});

function assertPathInsideWorkspace(abs: string, workspaceRoot: string): void {
    const relative = path.relative(workspaceRoot, abs);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw v4Error(
            'file-path-escape',
            `Fix target path escapes workspace root: ${abs}`,
            'fix.file',
            { workspaceRoot, resolved: abs },
        );
    }
}
