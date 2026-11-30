/**
 * Output validator — defense against tool poisoning.
 *
 * The premise: even a "trusted" tool's output shouldn't be blindly trusted.
 * If a bug (or worse, a compromise) causes the tool to return an unexpected
 * shape, we want to fail fast rather than let bad data flow into the model.
 *
 * Zod schema mismatches on output are logged and thrown as `output-shape`
 * typed errors. Tool authors must keep the outputSchema in sync with reality.
 */

import type { ZodType } from 'zod';
import { typedError } from '../types/typed-errors';

export function validateOutput<T>(schema: ZodType<T>, raw: unknown, toolName: string): T {
    const result = schema.safeParse(raw);
    if (result.success) return result.data;

    const first = result.error.issues[0];
    const fieldPath = first?.path?.join('.') || '';
    throw typedError(
        'output-shape',
        `Tool '${toolName}' returned an unexpected shape at '${fieldPath || '(root)'}': ${first?.message || 'unknown validation error'}. This is a bug in the tool implementation.`,
        fieldPath,
        { issues: result.error.issues.slice(0, 5) },
    );
}
