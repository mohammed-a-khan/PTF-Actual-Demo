import { v4Error } from './typed-errors';

export const MAX_RESPONSE_BYTES = 5 * 1024;

export interface ToolResponseEnvelope<TResult> {
    result: TResult;
    next?: string;
    _costHint?: CostHint;
    _notes?: string;
    _resumeHint?: string;
    _artifactRefs?: ArtifactRefLite[];
    _needsInput?: NeedsInputMarker;
}

export interface CostHint {
    estimatedCreditsThisCall: number;
    runningTotalCredits: number;
    breakdown?: Record<string, number>;
}

export interface ArtifactRefLite {
    kind: string;
    path: string;
    sizeBytes: number;
}

/**
 * Present when a primitive needs USER input (Type-U). The MCP-integration layer
 * translates this into an MCP elicitation on the return path. If the transport
 * doesn't support elicitation, the layer materializes as a plain hint to the
 * model to prompt the user in chat.
 */
export interface NeedsInputMarker {
    kind: 'user-elicitation';
    prompt: string;
    schema: unknown;
    id: string;
    defaultValue?: unknown;
}

export function wrapResponse<T>(
    result: T,
    opts: Omit<ToolResponseEnvelope<T>, 'result'> = {},
): ToolResponseEnvelope<T> {
    return { result, ...opts };
}

export function checkResponseSize<T>(env: ToolResponseEnvelope<T>): number {
    const serialized = JSON.stringify(env);
    const bytes = Buffer.byteLength(serialized, 'utf-8');
    if (bytes > MAX_RESPONSE_BYTES) {
        throw v4Error(
            'output-cap-exceeded',
            `Tool response is ${bytes} bytes; cap is ${MAX_RESPONSE_BYTES}. Move large payloads to ~/.cs-qa/runs/{runId}/artifacts/ and return the path via _artifactRefs.`,
            '',
            { bytes, cap: MAX_RESPONSE_BYTES, resultShape: Object.keys(env.result ?? {}) },
        );
    }
    return bytes;
}

/**
 * Convert an envelope to the MCP structuredContent shape.
 * Per vscode #290063 we NEVER return both content[] and structuredContent —
 * only structuredContent. Prose belongs in _notes.
 */
export function toStructuredContent<T>(env: ToolResponseEnvelope<T>): {
    structuredContent: ToolResponseEnvelope<T>;
} {
    return { structuredContent: env };
}
