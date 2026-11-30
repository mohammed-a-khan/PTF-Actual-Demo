export type DecisionType =
    | 'deterministic'
    | 'model-agentic-prep'
    | 'model-agentic-apply'
    | 'user-elicitation';

export function requiresModelReasoning(t: DecisionType): boolean {
    return t === 'model-agentic-prep';
}

export function requiresUserInteraction(t: DecisionType): boolean {
    return t === 'user-elicitation';
}

export function isDeterministic(t: DecisionType): boolean {
    return t === 'deterministic';
}

export function acceptsModelOutput(t: DecisionType): boolean {
    return t === 'model-agentic-apply';
}
