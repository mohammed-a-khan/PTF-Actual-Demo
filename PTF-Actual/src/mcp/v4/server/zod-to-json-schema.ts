import { z } from 'zod';

/**
 * Convert a Zod schema to a JSON Schema shape compatible with MCP's
 * inputSchema field. Uses Zod v4's built-in toJSONSchema helper where
 * available; falls back to a lightweight shape descriptor.
 */
export function zodToJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
    const helper = (z as unknown as { toJSONSchema?: (s: unknown) => Record<string, unknown> }).toJSONSchema;
    if (typeof helper === 'function') {
        try {
            return helper(schema);
        } catch {
            // fall through to shallow describer
        }
    }
    return { type: 'object', description: 'Input schema — call the tool; server validates and returns per-field errors on mismatch.' };
}
