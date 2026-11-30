export type V4ErrorCode =
    | 'input-shape'
    | 'input-value'
    | 'output-shape'
    | 'output-cap-exceeded'
    | 'precondition-failed'
    | 'run-not-found'
    | 'run-state-corrupt'
    | 'run-locked'
    | 'run-cancelled'
    | 'resume-token-invalid'
    | 'decision-type-mismatch'
    | 'db-forbidden-statement'
    | 'ado-write-not-confirmed'
    | 'ado-not-configured'
    | 'ado-not-found'
    | 'ado-network-error'
    | 'file-not-found'
    | 'file-write-error'
    | 'file-path-escape'
    | 'lock-timeout'
    | 'task-not-found'
    | 'task-still-running'
    | 'schema-validation-failed'
    | 'verifier-rejected'
    | 'browser-unavailable'
    | 'ingestor-unsupported-source'
    | 'ingestor-parse-failed'
    | 'unknown';

export interface V4TypedError {
    code: V4ErrorCode;
    field: string;
    message: string;
    details?: Record<string, unknown>;
}

export class CSQaV4Error extends Error {
    constructor(readonly typed: V4TypedError) {
        super(typed.message);
        this.name = 'CSQaV4Error';
    }
}

export function v4Error(
    code: V4ErrorCode,
    message: string,
    field: string = '',
    details?: Record<string, unknown>,
): CSQaV4Error {
    return new CSQaV4Error({ code, field, message, details });
}

export function isV4Error(e: unknown): e is CSQaV4Error {
    return e instanceof CSQaV4Error;
}
