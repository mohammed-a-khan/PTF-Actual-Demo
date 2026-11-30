/**
 * MCP elicitation helper — the primary HITL UX for v3.
 *
 * Wraps `server.elicitInput(...)` (MCP SDK 1.30+, SEP-2322) so tools can pause
 * mid-execution and prompt the user via a native modal. Copilot's MCP client
 * supports elicitation (V4 validation confirmed).
 *
 * Two flavors:
 *   - askConfirm(server, message) → returns true iff user clicks Accept
 *   - askForm(server, message, schema) → returns user-filled form data
 *
 * If the client doesn't support elicitation, `elicitInput` will reject; the
 * helpers translate that into an actionable typed error so the tool can fall
 * back to the HMAC preview+confirm pattern (see ../hmac).
 */

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { typedError } from '../types/typed-errors';

export interface ConfirmResult {
    accepted: boolean;
    /** True if the client answered decline (as opposed to cancel/dismissed). */
    declined: boolean;
    /** True if the client dismissed without an explicit choice. */
    cancelled: boolean;
}

/**
 * Ask the user a yes/no confirmation. Returns { accepted, declined, cancelled }.
 */
export async function askConfirm(server: Server, message: string): Promise<ConfirmResult> {
    try {
        const result = await server.elicitInput({
            mode: 'form',
            message,
            requestedSchema: {
                type: 'object',
                properties: {
                    confirmed: {
                        type: 'boolean',
                        description: 'Set true to proceed. Cancel or set false to abort.',
                    },
                },
                required: ['confirmed'],
            },
        });
        return {
            accepted: result.action === 'accept' && result.content?.confirmed === true,
            declined: result.action === 'decline' || (result.action === 'accept' && result.content?.confirmed === false),
            cancelled: result.action === 'cancel',
        };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw typedError('unknown', `Elicitation failed: ${message}. If the client does not support elicitation, use the HMAC preview+confirm pattern instead.`, '', { hint: 'fallback-to-hmac' });
    }
}

export interface FormSchemaField {
    type: 'string' | 'number' | 'integer' | 'boolean';
    description?: string;
    enum?: readonly (string | number)[];
}

export interface FormResult<T extends Record<string, unknown>> {
    accepted: boolean;
    data?: T;
    declined: boolean;
    cancelled: boolean;
}

/**
 * Ask the user to fill a small structured form.
 * schema is a flat object of field-name → primitive spec (nesting not allowed by MCP elicitation spec).
 */
export async function askForm<T extends Record<string, unknown>>(
    server: Server,
    message: string,
    schema: Record<string, FormSchemaField>,
    required?: string[],
): Promise<FormResult<T>> {
    try {
        // The SDK's PrimitiveSchemaDefinition is a discriminated union too strict for
        // our polymorphic helper. Cast through unknown; askForm callers author the
        // schema in code, so the runtime shape is our contract to keep correct.
        const result = await server.elicitInput({
            mode: 'form',
            message,
            requestedSchema: {
                type: 'object',
                properties: schema as unknown as Record<string, never>,
                required: required || Object.keys(schema),
            },
        });
        return {
            accepted: result.action === 'accept',
            data: result.action === 'accept' ? (result.content as unknown as T) : undefined,
            declined: result.action === 'decline',
            cancelled: result.action === 'cancel',
        };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw typedError('unknown', `Elicitation failed: ${message}`, '', { hint: 'fallback-to-hmac' });
    }
}
