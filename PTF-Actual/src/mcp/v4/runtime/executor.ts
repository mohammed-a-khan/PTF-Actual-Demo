import type { Primitive } from './Primitive';
import type { PrimitiveContext } from './PrimitiveContext';
import { assertPhaseAllows, mutateRunState, readRunState } from './RunState';
import { checkResponseSize, toStructuredContent, wrapResponse, type ToolResponseEnvelope } from './ToolResponseWrapper';
import { isV4Error, v4Error, type CSQaV4Error } from './typed-errors';

export interface ExecuteOptions {
    runId?: string;
    invocationId: string;
}

export interface StructuredExecutionResult {
    structuredContent: ToolResponseEnvelope<unknown>;
}

export async function executePrimitive<TIn, TOut>(
    primitive: Primitive<TIn, TOut>,
    ctx: PrimitiveContext,
    rawInput: unknown,
): Promise<StructuredExecutionResult> {
    const startTs = Date.now();
    await ctx.audit.append(ctx.runId, {
        ts: new Date(startTs).toISOString(),
        runId: ctx.runId,
        kind: 'primitive.start',
        nodeId: `${primitive.name}#${ctx.invocationId}`,
        input: safeRedact(ctx, rawInput),
    });

    let input: TIn;
    try {
        input = primitive.inputSchema.parse(rawInput);
    } catch (e) {
        const err = v4Error(
            'input-shape',
            `Input to '${primitive.name}' failed schema validation`,
            '',
            { issues: extractZodIssues(e) },
        );
        await auditError(ctx, primitive.name, err);
        return toErrorResponse(err);
    }

    if (primitive.requiresPhase && ctx.runId) {
        try {
            const state = ctx.runState.read();
            assertPhaseAllows(state, primitive.requiresPhase, primitive.name);
        } catch (e) {
            if (isV4Error(e)) {
                await auditError(ctx, primitive.name, e);
                return toErrorResponse(e);
            }
            throw e;
        }
    }

    ctx.cancellation.throwIfCancelled();

    let output: TOut;
    try {
        output = await primitive.run(ctx, input);
    } catch (e) {
        const err = isV4Error(e)
            ? e
            : v4Error(
                'unknown',
                `Primitive '${primitive.name}' threw: ${(e as Error).message}`,
                '',
                { stack: (e as Error).stack },
            );
        await auditError(ctx, primitive.name, err);
        return toErrorResponse(err);
    }

    const outputCheck = primitive.outputSchema.safeParse(output);
    if (!outputCheck.success) {
        const err = v4Error(
            'output-shape',
            `Output of '${primitive.name}' failed schema validation`,
            '',
            { issues: outputCheck.error.issues },
        );
        await auditError(ctx, primitive.name, err);
        return toErrorResponse(err);
    }

    const envelope = wrapResponse(outputCheck.data);
    let bytes: number;
    try {
        bytes = checkResponseSize(envelope);
    } catch (e) {
        if (isV4Error(e)) {
            await auditError(ctx, primitive.name, e);
            return toErrorResponse(e);
        }
        throw e;
    }

    if (ctx.runId) {
        try {
            await mutateRunState(ctx.runId, (s) => {
                s.lastPrimitive = primitive.name;
            }, ctx.csQaPaths);
        } catch (e) {
            // Best-effort: primitives that pre-date the run (e.g. start_run itself)
            // legitimately have no state to update. Never let this break the audit
            // trail — audit is the source of truth for post-hoc analysis.
        }
    }

    await ctx.audit.append(ctx.runId, {
        ts: new Date().toISOString(),
        runId: ctx.runId,
        kind: 'primitive.end',
        nodeId: `${primitive.name}#${ctx.invocationId}`,
        output: safeRedact(ctx, envelope),
        costEstimate: { approxCreditsUsd: estimateCredits(bytes) },
    });

    return toStructuredContent(envelope);
}

function safeRedact(ctx: PrimitiveContext, v: unknown): unknown {
    try { return ctx.governance.redact(v); } catch { return { _redactionFailed: true }; }
}

async function auditError(ctx: PrimitiveContext, primitiveName: string, err: CSQaV4Error): Promise<void> {
    await ctx.audit.append(ctx.runId, {
        ts: new Date().toISOString(),
        runId: ctx.runId,
        kind: 'primitive.error',
        nodeId: `${primitiveName}#${ctx.invocationId}`,
        error: { code: err.typed.code, message: err.typed.message, field: err.typed.field },
    });
}

function toErrorResponse(err: CSQaV4Error): StructuredExecutionResult {
    return toStructuredContent(wrapResponse(
        {
            error: {
                code: err.typed.code,
                field: err.typed.field,
                message: err.typed.message,
                details: err.typed.details,
            },
        },
        { _notes: `Primitive rejected with code=${err.typed.code}. Read 'error.field' + 'error.details' to correct and retry.` },
    ));
}

function extractZodIssues(e: unknown): unknown {
    if (e && typeof e === 'object' && 'issues' in e) return (e as { issues: unknown }).issues;
    return [];
}

/** Rough credit estimate — replaces client-only accounting we don't have access to. */
function estimateCredits(outputBytes: number): number {
    const approxTokens = Math.ceil(outputBytes / 4);
    return Math.round(approxTokens * 0.00001 * 100) / 100;
}

async function _readState(runId: string): Promise<unknown> {
    return readRunState(runId);
}
