/**
 * HMAC preview+confirm token issuer.
 *
 * Defense-in-depth fallback for cases where MCP elicitation isn't a good fit
 * (batch operations, non-interactive scripts, CI pipelines).
 *
 * A token binds (tool, params, actor, issuedAt) with an HMAC signature. The
 * confirm-side tool validates the signature + freshness before executing.
 *
 * If no HMAC secret is configured, a per-process ephemeral secret is generated
 * — tokens don't survive server restart, which is fine for the interactive
 * chat use case (the user is unlikely to leave a preview un-confirmed across
 * a full restart).
 */

import * as crypto from 'crypto';
import { HITL_TOKEN_TTL_MS } from '../constants';
import { typedError } from '../types/typed-errors';

let processSecret: string | undefined;

function getSecret(configured?: string): string {
    if (configured) return configured;
    if (!processSecret) processSecret = crypto.randomBytes(32).toString('hex');
    return processSecret;
}

export interface TokenPayload {
    tool: string;
    /** Canonicalized params for HMAC binding. */
    paramsHash: string;
    actor: string;
    issuedAt: number;
}

/**
 * Issue a token. The `params` are hashed (not embedded) so the token itself is short
 * and doesn't leak params into logs.
 */
export function issueToken(tool: string, params: unknown, actor: string, configuredSecret?: string): string {
    const paramsHash = crypto.createHash('sha256').update(JSON.stringify(canonicalize(params))).digest('hex').slice(0, 32);
    const payload: TokenPayload = { tool, paramsHash, actor, issuedAt: Date.now() };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
    const sig = crypto.createHmac('sha256', getSecret(configuredSecret)).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
}

export interface VerifyResult {
    valid: boolean;
    payload?: TokenPayload;
    reason?: 'malformed' | 'bad-signature' | 'expired' | 'params-mismatch' | 'tool-mismatch' | 'actor-mismatch';
}

/**
 * Verify a token against the current params + expected tool + actor. Returns
 * validation status; caller decides whether to throw based on context.
 */
export function verifyToken(
    token: string,
    expectedTool: string,
    expectedParams: unknown,
    expectedActor: string,
    configuredSecret?: string,
    now: number = Date.now(),
): VerifyResult {
    const parts = token.split('.');
    if (parts.length !== 2) return { valid: false, reason: 'malformed' };
    const [encoded, sig] = parts;

    const expected = crypto.createHmac('sha256', getSecret(configuredSecret)).update(encoded).digest('base64url');
    if (!timingSafeEqualStr(sig, expected)) return { valid: false, reason: 'bad-signature' };

    let payload: TokenPayload;
    try {
        payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8'));
    } catch {
        return { valid: false, reason: 'malformed' };
    }

    if (now - payload.issuedAt > HITL_TOKEN_TTL_MS) return { valid: false, payload, reason: 'expired' };
    if (payload.tool !== expectedTool) return { valid: false, payload, reason: 'tool-mismatch' };
    if (payload.actor !== expectedActor) return { valid: false, payload, reason: 'actor-mismatch' };

    const expectedParamsHash = crypto.createHash('sha256').update(JSON.stringify(canonicalize(expectedParams))).digest('hex').slice(0, 32);
    if (payload.paramsHash !== expectedParamsHash) return { valid: false, payload, reason: 'params-mismatch' };

    return { valid: true, payload };
}

/** Convenience — verify or throw a typed error. */
export function verifyOrThrow(
    token: string,
    expectedTool: string,
    expectedParams: unknown,
    expectedActor: string,
    configuredSecret?: string,
): TokenPayload {
    const r = verifyToken(token, expectedTool, expectedParams, expectedActor, configuredSecret);
    if (r.valid && r.payload) return r.payload;

    const code = r.reason === 'expired' ? 'hitl-token-expired'
        : r.reason === 'malformed' ? 'hitl-token-invalid'
        : 'hitl-token-mismatch';
    throw typedError(code, `HITL confirm token rejected: ${r.reason}`, 'token', { reason: r.reason });
}

/**
 * Canonicalize a value so object-key order doesn't affect the hash.
 */
function canonicalize(v: unknown): unknown {
    if (v === null || v === undefined) return v;
    if (Array.isArray(v)) return v.map(canonicalize);
    if (typeof v !== 'object') return v;
    const keys = Object.keys(v as Record<string, unknown>).sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = canonicalize((v as Record<string, unknown>)[k]);
    return out;
}

function timingSafeEqualStr(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
    } catch {
        return false;
    }
}

/** Test-only helper — reset the process-scoped ephemeral secret. */
export function _resetProcessSecret(): void {
    processSecret = undefined;
}
