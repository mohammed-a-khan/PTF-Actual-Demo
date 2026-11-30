import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { assertPhaseAllows, mutateRunState, readRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { getTask } from '../task-runtime/TaskRuntime';
import { tryPatterns, hashFailure } from '../heal/patterns';

const InputSchema = z.object({
    runId: z.string().min(4),
    taskHandle: z.string().min(4),
    failureId: z.string().min(1),
    /** Absolute file path if the model knows which file failed (from stack). */
    filePath: z.string().optional(),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.discriminatedUnion('healed', [
    z.object({
        healed: z.literal(true),
        runId: z.string(),
        pattern: z.string(),
        appliedFix: z.string(),
        filesTouched: z.array(z.string()),
        next: z.string(),
    }),
    z.object({
        healed: z.literal(false),
        runId: z.string(),
        needsFix: z.literal(true),
        failure: z.object({
            failureId: z.string(),
            scenarioId: z.string().optional(),
            title: z.string(),
            error: z.string(),
            stackExcerpt: z.string().optional(),
            filePath: z.string().optional(),
            line: z.number().optional(),
            signature: z.string(),
        }),
        patternProposal: z.string().optional(),
        healSchemaRef: z.string(),
        hint: z.string(),
        next: z.string(),
    }),
]);
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_prep_heal',
    description: 'Try to auto-fix a test failure using deterministic patterns. On pattern match with applied=true, run is auto-healed. On match without apply OR pattern miss, returns failure context + schema for the model to propose a fix. Model responds via cs_qa_apply_heal.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'model-agentic-prep',
    requiresPhase: ['running', 'ran', 'healing'],
    maxOutputBytes: 4096,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const state = await readRunState(input.runId, ctx.csQaPaths);
        assertPhaseAllows(state, ['running', 'ran', 'healing'], 'cs_qa_prep_heal');

        const task = await getTask(input.runId, input.taskHandle, ctx.csQaPaths);
        const summary = task.result as { parsedSummary?: { failures?: Array<Record<string, unknown>> } } | undefined;
        const failures = summary?.parsedSummary?.failures ?? [];
        const failure = failures.find((f) => String(f.id) === input.failureId);
        if (!failure) {
            throw new Error(`failureId '${input.failureId}' not found in task ${input.taskHandle}. Available: [${failures.map((f) => String(f.id)).join(', ')}]`);
        }

        const failureInput = {
            failureId: input.failureId,
            scenarioId: typeof failure.scenarioId === 'string' ? failure.scenarioId : undefined,
            title: String(failure.title ?? ''),
            error: String(failure.error ?? ''),
            stack: typeof failure.stack === 'string' ? failure.stack : undefined,
            screenshotPath: typeof failure.screenshotPath === 'string' ? failure.screenshotPath : undefined,
            filePath: input.filePath,
            line: typeof failure.line === 'number' ? failure.line : undefined,
        };

        await mutateRunState(input.runId, (s) => {
            s.phase = 'healing';
            s.healingIterations += 1;
        }, ctx.csQaPaths);

        const attempt = tryPatterns(failureInput);
        if (attempt?.applied) {
            await ctx.audit.append(input.runId, {
                ts: new Date().toISOString(), runId: input.runId,
                kind: 'heal.applied',
                nodeId: `cs_qa_prep_heal#${ctx.invocationId}`,
                input: { failureId: input.failureId, pattern: attempt.pattern },
                output: { filesTouched: attempt.filesTouched, proposal: attempt.proposal },
            });
            await ctx.memory.appendLearnedHeal({
                signature: attempt.signature,
                pattern: attempt.pattern,
                projectSlug: state.projectSlug,
                fixJson: { auto: true, proposal: attempt.proposal ?? '' },
                successCount: 1,
                firstSeenIso: new Date().toISOString(),
                lastAppliedIso: new Date().toISOString(),
            });
            return {
                healed: true,
                runId: input.runId,
                pattern: attempt.pattern,
                appliedFix: attempt.proposal ?? '(no description)',
                filesTouched: attempt.filesTouched,
                next: 'Fix auto-applied. Call cs_qa_run_tests to rerun.',
            };
        }

        // Pattern matched but couldn't auto-apply, OR no pattern matched
        return {
            healed: false,
            runId: input.runId,
            needsFix: true,
            failure: {
                failureId: input.failureId,
                scenarioId: failureInput.scenarioId,
                title: failureInput.title,
                error: failureInput.error.slice(0, 800),
                stackExcerpt: (failureInput.stack ?? '').split('\n').slice(0, 5).join('\n'),
                filePath: failureInput.filePath,
                line: failureInput.line,
                signature: attempt?.signature ?? hashFailure(failureInput),
            },
            patternProposal: attempt?.proposal,
            healSchemaRef: 'cs_qa_apply_heal.fix',
            hint: attempt
                ? `Deterministic pattern '${attempt.pattern}' matched but needs your judgement: ${attempt.proposal}. Propose a fix via cs_qa_apply_heal.`
                : 'No deterministic pattern matched. Read failure.error + stackExcerpt, propose a specific fix (file path + newContent OR replace/find pair) via cs_qa_apply_heal.',
            next: 'Call cs_qa_apply_heal({runId, failureId, fix: {file, mode: "replace", find, replace} OR {file, mode: "rewrite", newContent}, reasoning}).',
        };
    },
});

/** Test/debug helper — read a run's test-report artifact directly. */
export async function _readLatestReport(runId: string, csQaPaths: ReturnType<typeof import('../runtime/cs-qa-paths').getCsQaPaths>): Promise<unknown> {
    const dir = runDir(runId, csQaPaths);
    const artifactsDir = path.join(dir, 'artifacts');
    if (!fs.existsSync(artifactsDir)) return null;
    const files = fs.readdirSync(artifactsDir).filter((f) => f.startsWith('test-report-')).sort();
    if (files.length === 0) return null;
    return JSON.parse(fs.readFileSync(path.join(artifactsDir, files[files.length - 1]), 'utf-8'));
}
