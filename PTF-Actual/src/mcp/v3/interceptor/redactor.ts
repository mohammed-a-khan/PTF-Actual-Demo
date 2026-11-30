/**
 * Secret redactor.
 *
 * Scrubs PATs, passwords, connection strings, and other sensitive values from
 * tool inputs/outputs BEFORE they land in journals or Copilot context.
 *
 * Redaction is by KEY, not by value — matching by value would over-redact
 * (any string that happens to look like a PAT gets nuked). Key-based matching
 * is deterministic and testable.
 */

const REDACT_KEY_PATTERNS: RegExp[] = [
    /^pat$/i,
    /token$/i,
    /secret$/i,
    /password$/i,
    /passwd$/i,
    /apikey$/i,
    /api[_-]?key$/i,
    /connection[_-]?string$/i,
    /connstr$/i,
    /^authorization$/i,
    /^auth$/i,
    /credentials?$/i,
    /^cookie$/i,
    /^x-api-key$/i,
];

const REDACTED = '[REDACTED]';

export function redact<T>(value: T): T {
    if (value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map((v) => redact(v)) as unknown as T;
    if (typeof value !== 'object') return value;

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (isRedactableKey(k) && typeof v === 'string' && v.length > 0) {
            out[k] = REDACTED;
        } else if (typeof v === 'object' && v !== null) {
            out[k] = redact(v);
        } else {
            out[k] = v;
        }
    }
    return out as T;
}

function isRedactableKey(key: string): boolean {
    return REDACT_KEY_PATTERNS.some((r) => r.test(key));
}
