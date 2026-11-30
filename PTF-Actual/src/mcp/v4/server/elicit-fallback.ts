import type { ElicitFn, ElicitationRequest } from '../runtime/PrimitiveContext';
import { v4Error } from '../runtime/typed-errors';

/**
 * Since MCP SDK v1.30 doesn't ship the 2026-07-28 spec's MRTR elicitation, we
 * expose a fallback that fails the tool call with a structured needs-input
 * marker in the error field. The client (Copilot) surfaces this as a chat
 * prompt to the user; the model then re-invokes the same primitive with an
 * additional argument carrying the user's response.
 *
 * Intended as a Phase E replacement point — swap this for a real MRTR elicit
 * when the SDK adopts the new spec.
 */
export function makeFallbackElicit(): ElicitFn {
    return async <TInput>(req: ElicitationRequest<TInput>): Promise<TInput> => {
        throw v4Error(
            'ado-write-not-confirmed',
            `Elicitation required but this MCP client does not support MCP elicitation. Ask the user: "${req.message}" — then re-invoke the primitive with the user's answer.`,
            req.id,
            { elicitRequest: { id: req.id, message: req.message, schema: req.schema, defaultValue: req.defaultValue } },
        );
    };
}
