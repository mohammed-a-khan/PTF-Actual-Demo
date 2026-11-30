import type { z } from 'zod';
import type { Primitive } from '../runtime/Primitive';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import type { DecisionType } from './DecisionType';
import { v4Error } from '../runtime/typed-errors';

/**
 * Validates that a primitive's declared decisionType matches what it does.
 * Called by registerPrimitive at registration time; catches miscategorization
 * before the primitive can be invoked with wrong semantics at runtime.
 */
export function assertDecisionTypeConsistency<TIn, TOut>(p: Primitive<TIn, TOut>): void {
    const t = p.decisionType;
    const nameLower = p.name.toLowerCase();
    if (t === 'model-agentic-prep') {
        if (!nameLower.includes('prep')) {
            throw invariantError(p.name, `decisionType 'model-agentic-prep' requires the name to include 'prep' — the model reads the primitive name to infer intent per SKILL guidance.`);
        }
    }
    if (t === 'model-agentic-apply') {
        if (!nameLower.includes('apply')) {
            throw invariantError(p.name, `decisionType 'model-agentic-apply' requires the name to include 'apply'.`);
        }
    }
    if (t === 'user-elicitation') {
        // no name constraint but semantics are: primitive returns a _needsInput envelope
    }
}

/**
 * Type-M sites use this at run() to build the "prep" payload that the model
 * reads and reasons over between rounds. The next tool call (apply_*) will
 * validate the model's response against applySchema.
 */
export interface PrepPayload<TApplySchema> {
    /** Human-readable context the model reads. */
    context: string;
    /** JSON schema the model's apply-call response MUST conform to. Zod's parsed shape. */
    applySchema: TApplySchema;
    /** Short imperative telling the model what to do next. */
    hint: string;
    /** Reference-only structured data (facts, options, prior artifacts). */
    facts?: unknown;
}

/**
 * Guard: reject a Type-D branch that discovers it needs the model.
 * Used inside deterministic primitives when their input reveals a hidden Type-M gap.
 */
export function requireModelDecision(reason: string, hint: string): never {
    throw v4Error(
        'decision-type-mismatch',
        `This deterministic primitive requires a model decision: ${reason}. Restructure by exposing a Type-M prep/apply pair.`,
        '',
        { hint },
    );
}

/**
 * Guard: reject a Type-D branch that discovers it needs a user.
 * Used inside deterministic primitives to force restructuring instead of silently
 * missing user consent.
 */
export function requireUserDecision(reason: string, hint: string): never {
    throw v4Error(
        'decision-type-mismatch',
        `This deterministic primitive requires user input: ${reason}. Restructure by exposing a Type-U elicitation.`,
        '',
        { hint },
    );
}

/**
 * Guard: elicitation-typed primitive that fails to actually elicit → miscategorized.
 * Called by executor if a user-elicitation primitive returns without triggering elicit.
 */
export function assertElicitationHappened(
    primitive: Primitive<unknown, unknown>,
    elicitCallCount: number,
): void {
    if (primitive.decisionType === 'user-elicitation' && elicitCallCount === 0) {
        throw v4Error(
            'decision-type-mismatch',
            `Primitive '${primitive.name}' declared decisionType='user-elicitation' but never called ctx.elicit(). Change decisionType or add elicitation.`,
            '',
        );
    }
    if (primitive.decisionType !== 'user-elicitation' && elicitCallCount > 0) {
        throw v4Error(
            'decision-type-mismatch',
            `Primitive '${primitive.name}' called ctx.elicit() but decisionType is '${primitive.decisionType}'. Change decisionType to 'user-elicitation'.`,
            '',
        );
    }
}

function invariantError(primitiveName: string, message: string): Error {
    const e = new Error(`Decision-type invariant violated for '${primitiveName}': ${message}`);
    (e as Error & { code?: string }).code = 'decision-type-invariant';
    return e;
}
