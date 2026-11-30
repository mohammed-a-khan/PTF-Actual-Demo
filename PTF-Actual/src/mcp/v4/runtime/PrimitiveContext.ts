import type {
    IMemoryStore,
    IAuditWriter,
    IGovernanceEnforcer,
    ICostAccountant,
    ICancellationToken,
    IRunStateAccessor,
} from './interfaces';
import type { CsQaPaths } from './cs-qa-paths';

export interface PrimitiveContext {
    runId: string;
    csQaPaths: CsQaPaths;
    memory: IMemoryStore;
    audit: IAuditWriter;
    governance: IGovernanceEnforcer;
    cost: ICostAccountant;
    cancellation: ICancellationToken;
    runState: IRunStateAccessor;
    /**
     * Elicitation hook — set by the MCP server integration. When called, causes
     * the current tool response to be an inputRequired payload; the actual
     * elicitation UI is rendered by Copilot. Server integration provides the
     * concrete implementation (MCP SDK version dependent).
     *
     * Returns the user's response after re-entry, or throws on cancel/dismiss.
     */
    elicit: ElicitFn;
    /** Correlation id per primitive invocation — used in audit events. */
    invocationId: string;
    /** Currently-executing primitive's name — set by runtime, read-only. */
    primitiveName: string;
}

export type ElicitFn = <TInput>(request: ElicitationRequest<TInput>) => Promise<TInput>;

export interface ElicitationRequest<TInput> {
    id: string;
    message: string;
    schema: unknown;
    defaultValue?: TInput;
    dismissBehavior: 'pause-run' | 'reject-tool' | 'use-default';
}

export function makeCancellationToken(): {
    token: ICancellationToken;
    cancel: (reason?: string) => void;
} {
    let cancelled = false;
    let cancelReason: string | undefined;
    const listeners: Array<() => void> = [];
    const token: ICancellationToken = {
        get isCancelled() { return cancelled; },
        onCancel(cb) {
            if (cancelled) { cb(); return; }
            listeners.push(cb);
        },
        throwIfCancelled() {
            if (cancelled) {
                const err = new Error(`Run cancelled${cancelReason ? `: ${cancelReason}` : ''}`);
                (err as Error & { code?: string }).code = 'run-cancelled';
                throw err;
            }
        },
    };
    return {
        token,
        cancel(reason) {
            if (cancelled) return;
            cancelled = true;
            cancelReason = reason;
            for (const l of listeners) {
                try { l(); } catch { /* ignore listener errors */ }
            }
        },
    };
}
