/**
 * Input validator — thin Zod wrapper that emits our TypedError shape on failure.
 *
 * Design: keep tools authoring plain Zod schemas. The interceptor uses this
 * helper so the model gets a machine-parseable `input-shape` or `input-value`
 * error with the exact field path, not a Zod dump.
 */

import type { ZodType } from 'zod';
import { typedError } from '../types/typed-errors';

export function validateInput<T>(schema: ZodType<T>, raw: unknown, toolName: string): T {
    const result = schema.safeParse(raw);
    if (result.success) return result.data;

    const first = result.error.issues[0];
    const fieldPath = first?.path?.join('.') || '';
    const message = `Input validation failed for tool '${toolName}' at '${fieldPath || '(root)'}': ${first?.message || 'unknown validation error'}`;
    throw typedError(
        first?.code === 'invalid_type' ? 'input-shape' : 'input-value',
        message,
        fieldPath,
        { issues: result.error.issues.slice(0, 5) },
    );
}
