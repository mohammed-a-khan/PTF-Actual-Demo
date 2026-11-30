/**
 * Rough token estimator.
 *
 * ~4 chars per token approximation — overestimates on English, closer on code.
 * We don't ship tiktoken (avoids native binary + WASM install pain in enterprise
 * environments). This estimate is for cost telemetry / trend analysis, NOT for
 * Copilot budget authority (Copilot's own token counting is authoritative).
 *
 * Tokens estimated:
 *   - JSON-serialized input (excluding whitespace)
 *   - JSON-serialized output
 *   - Tool name (proxy for the schema tokens Copilot loads once per session)
 */

import { CHARS_PER_TOKEN_ROUGH } from '../constants';

export function estimateTokens(...parts: unknown[]): number {
    let total = 0;
    for (const p of parts) {
        const s = typeof p === 'string' ? p : safeStringify(p);
        // Strip whitespace runs — Copilot's tokenizer collapses them; over-counting
        // JSON pretty-printed structure by 30-50% is common if not.
        const compact = s.replace(/\s+/g, ' ');
        total += Math.ceil(compact.length / CHARS_PER_TOKEN_ROUGH);
    }
    return total;
}

function safeStringify(v: unknown): string {
    try {
        return JSON.stringify(v);
    } catch {
        return String(v);
    }
}
