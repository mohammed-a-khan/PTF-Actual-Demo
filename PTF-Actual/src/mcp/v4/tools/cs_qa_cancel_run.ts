import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { mutateRunState, readRunState } from '../runtime/RunState';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';

const InputSchema = z.object({
    runId: z.string().min(4),
    reason: z.string().max(500).optional(),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    priorPhase: z.string(),
    phase: z.literal('cancelled'),
    reason: z.string().optional(),
    cleanup: z.object({
        auditFlushed: z.boolean(),
        browserSessionReleased: z.boolean(),
    }),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_cancel_run',
    description: 'Cancel an in-progress run. Marks state as cancelled, flushes audit, releases held resources (browser, file locks). Use when user explicitly stops or when the model determines the run cannot make progress.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    maxOutputBytes: 1024,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const before = await readRunState(input.runId, ctx.csQaPaths);
        const priorPhase = before.phase;
        await mutateRunState(input.runId, (s) => {
            s.phase = 'cancelled';
            s.failureReason = input.reason ?? 'user cancelled';
            s.browserSessionRef = undefined;
        }, ctx.csQaPaths);

        await ctx.audit.append(input.runId, {
            ts: new Date().toISOString(),
            runId: input.runId,
            kind: 'user.cancel',
            nodeId: `cs_qa_cancel_run#${ctx.invocationId}`,
            input: { reason: input.reason },
        });
        await ctx.audit.flush();

        return {
            runId: input.runId,
            priorPhase,
            phase: 'cancelled',
            reason: input.reason,
            cleanup: {
                auditFlushed: true,
                // Browser session cleanup is best-effort here — the browser primitive
                // (Phase B3) handles its own lifecycle when its taskHandle is cancelled.
                browserSessionReleased: !before.browserSessionRef,
            },
        };
    },
});
