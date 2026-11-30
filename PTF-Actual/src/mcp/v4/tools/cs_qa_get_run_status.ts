import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { readRunState } from '../runtime/RunState';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';

const InputSchema = z.object({
    runId: z.string().min(4),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    phase: z.string(),
    workflow: z.string(),
    sourceKind: z.string(),
    projectSlug: z.string(),
    createdIso: z.string(),
    updatedIso: z.string(),
    lastPrimitive: z.string().optional(),
    pendingDecisionCount: z.number().int().nonnegative(),
    artifactCount: z.number().int().nonnegative(),
    healingIterations: z.number().int().nonnegative(),
    costCreditsSoFar: z.number().nonnegative(),
    failureReason: z.string().optional(),
    resumeHint: z.string().optional(),
    /** Latest artifact refs (for LLM to know what's available). Capped at 10. */
    recentArtifacts: z.array(z.object({
        kind: z.string(),
        relPath: z.string(),
        sizeBytes: z.number(),
    })),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_get_run_status',
    description: 'Read current state of an in-progress or completed run. Use to check progress after long operations, verify preconditions before the next primitive, or resume after MCP restart.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    maxOutputBytes: 3072,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const state = await readRunState(input.runId, ctx.csQaPaths);
        return {
            runId: state.runId,
            phase: state.phase,
            workflow: state.workflow,
            sourceKind: state.sourceKind,
            projectSlug: state.projectSlug,
            createdIso: state.createdIso,
            updatedIso: state.updatedIso,
            lastPrimitive: state.lastPrimitive,
            pendingDecisionCount: state.pendingDecisions.length,
            artifactCount: state.artifacts.length,
            healingIterations: state.healingIterations,
            costCreditsSoFar: state.costCreditsSoFar,
            failureReason: state.failureReason,
            resumeHint: state.resumeHint,
            recentArtifacts: state.artifacts
                .slice(-10)
                .map((a) => ({ kind: a.kind, relPath: a.relPath, sizeBytes: a.sizeBytes })),
        };
    },
});
