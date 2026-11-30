/**
 * Payload cap enforcer.
 *
 * When a tool's serialized output exceeds its category cap, apply the configured
 * policy:
 *   - 'truncate-with-uri' — keep first N bytes, wrap in {truncated: true, uri: '<resource>', ...}
 *   - 'refuse' — throw so the tool call surfaces as an error to the model
 *   - 'warn-and-narrow' — same as truncate but the message asks the model to narrow the query
 *
 * v2's mistake was defining these caps but never enforcing them. Fixed here.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { capFor } from '../constants';
import type { PayloadCap } from '../constants';
import { typedError } from '../types/typed-errors';

export interface CapResult<T> {
    /** Value to actually return to the model — may be a truncated wrapper. */
    value: unknown;
    /** True if the original was rewritten. */
    truncated: boolean;
    /** Bytes of the value being returned. */
    bytes: number;
    /** Original bytes before any truncation. */
    originalBytes: number;
    /** If truncated, this is the resource URI where the full payload was persisted. */
    resourceUri?: string;
}

/**
 * Enforce a category cap on the serialized output. Full data is persisted to
 * `<journalDir>/resources/<hash>.json` when a truncation resource URI is issued.
 */
export function enforce<T>(
    output: T,
    category: string,
    journalDir: string,
    override?: PayloadCap,
): CapResult<T> {
    const cap = override || capFor(category);
    const serialized = JSON.stringify(output);
    const originalBytes = Buffer.byteLength(serialized, 'utf-8');

    if (originalBytes <= cap.maxBytes) {
        return { value: output, truncated: false, bytes: originalBytes, originalBytes };
    }

    if (cap.policy === 'refuse') {
        throw typedError('output-cap-exceeded',
            `Tool result exceeded the '${category}' cap of ${cap.maxBytes} bytes (was ${originalBytes}). Narrow the query or request a smaller scope.`,
            '',
            { category, cap: cap.maxBytes, actualBytes: originalBytes },
        );
    }

    // Persist the full payload so the model (or a follow-up tool) can fetch on demand.
    const resourceUri = persistResource(serialized, journalDir);

    const truncatedString = serialized.slice(0, cap.maxBytes - 200); // reserve room for wrapper
    let truncatedValue: unknown;
    try {
        // Try to parse the truncated string — if it doesn't parse cleanly, fall back to string preview.
        // In practice most JSON gets cut mid-object, so we return a wrapper with the string preview instead.
        truncatedValue = JSON.parse(truncatedString);
    } catch {
        truncatedValue = truncatedString + '...';
    }

    const message = cap.policy === 'warn-and-narrow'
        ? `Result exceeded ${cap.maxBytes} bytes — narrow the query (scope, filter, or use a targeted variant). Full payload at ${resourceUri}.`
        : `Result truncated to ${cap.maxBytes} bytes. Full payload at ${resourceUri}.`;

    const wrapper = {
        truncated: true,
        message,
        category,
        originalBytes,
        cap: cap.maxBytes,
        resourceUri,
        preview: truncatedValue,
    };
    const wrapperBytes = Buffer.byteLength(JSON.stringify(wrapper), 'utf-8');

    return {
        value: wrapper,
        truncated: true,
        bytes: wrapperBytes,
        originalBytes,
        resourceUri,
    };
}

function persistResource(serialized: string, journalDir: string): string {
    const resDir = path.join(journalDir, 'resources');
    if (!fs.existsSync(resDir)) fs.mkdirSync(resDir, { recursive: true });
    const hash = crypto.createHash('sha1').update(serialized).digest('hex').slice(0, 16);
    const file = path.join(resDir, `${hash}.json`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, serialized, 'utf-8');
    return `cs-qa-resource://${hash}`;
}
