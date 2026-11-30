/**
 * Typed error union for v3 tools.
 *
 * Design principle: tools throw `TypedError` with a machine-parseable `code`
 * plus a human-readable `message`. The interceptor surfaces the code to the
 * LLM so it can correct specific fields rather than re-guess whole submissions.
 */

export type TypedErrorCode =
    // Input validation
    | 'input-shape'
    | 'input-value'
    | 'input-cap-exceeded'
    // Output validation
    | 'output-shape'
    | 'output-cap-exceeded'
    // Config / env
    | 'config-missing'
    | 'config-invalid'
    // ADO / external system
    | 'ado-not-configured'
    | 'ado-not-found'
    | 'ado-conflict'
    | 'ado-rate-limited'
    | 'ado-server-error'
    | 'ado-network-error'
    // File system
    | 'file-not-found'
    | 'file-path-escape'
    | 'file-write-error'
    // DB
    | 'db-not-configured'
    | 'db-forbidden-statement'
    | 'db-query-error'
    // HITL
    | 'hitl-token-invalid'
    | 'hitl-token-expired'
    | 'hitl-token-mismatch'
    // Generic
    | 'unknown';

export interface TypedError {
    code: TypedErrorCode;
    /** Field path (dot notation) whose value caused the error. Empty for whole-request errors. */
    field: string;
    message: string;
    /** Optional structured details the LLM can use to construct a fix. */
    details?: Record<string, unknown>;
}

export class CSMcpV3Error extends Error {
    constructor(readonly typed: TypedError) {
        super(typed.message);
        this.name = 'CSMcpV3Error';
    }
}

/** Convenience factory for common shapes. */
export function typedError(code: TypedErrorCode, message: string, field: string = '', details?: Record<string, unknown>): CSMcpV3Error {
    return new CSMcpV3Error({ code, field, message, details });
}
