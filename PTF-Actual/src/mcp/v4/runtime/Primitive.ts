import type { z } from 'zod';
import type { PrimitiveContext } from './PrimitiveContext';
import type { DecisionType } from '../decisions/DecisionType';
import { assertDecisionTypeConsistency } from '../decisions/enforcement';
import type { RunPhase } from './RunState';

export interface Primitive<TInput = unknown, TOutput = unknown> {
    name: string;
    description: string;
    inputSchema: z.ZodType<TInput>;
    outputSchema: z.ZodType<TOutput>;
    /**
     * Optional phase precondition. If set, primitive only runs when the run's
     * phase is one of the listed values. Runtime rejects with 'precondition-failed'
     * and returns a hint back to the model.
     */
    requiresPhase?: RunPhase[];
    /**
     * Which decision type this primitive represents at its boundary:
     *  - 'deterministic': server decides alone
     *  - 'model-agentic-prep': returns {context, schema, hint} for model to reason
     *  - 'model-agentic-apply': accepts model-produced schema-conformant output
     *  - 'user-elicitation': triggers MCP elicitation UI
     */
    decisionType: DecisionType;
    /**
     * Estimated max output size in bytes. Enforced against the ≤5KB rule
     * (Copilot compaction concern). Larger outputs must reference artifact paths.
     */
    maxOutputBytes: number;
    run(ctx: PrimitiveContext, input: TInput): Promise<TOutput>;
}

const REGISTRY = new Map<string, Primitive<unknown, unknown>>();
const PRIMITIVE_CAP = 15;

export function registerPrimitive<TIn, TOut>(p: Primitive<TIn, TOut>): void {
    if (REGISTRY.has(p.name)) {
        throw new Error(`Primitive '${p.name}' already registered. Names must be unique.`);
    }
    if (REGISTRY.size >= PRIMITIVE_CAP) {
        throw new Error(
            `Primitive cap reached (${PRIMITIVE_CAP}). Cannot register '${p.name}'. ` +
            `Copilot's tool-selection accuracy drops sharply beyond ~15 tools; keep the surface tight.`,
        );
    }
    assertDecisionTypeConsistency(p);
    REGISTRY.set(p.name, p as Primitive<unknown, unknown>);
}

export function getPrimitive(name: string): Primitive<unknown, unknown> | undefined {
    return REGISTRY.get(name);
}

export function listPrimitives(): ReadonlyArray<Primitive<unknown, unknown>> {
    return Array.from(REGISTRY.values());
}

export function _clearPrimitives(): void {
    REGISTRY.clear();
}
