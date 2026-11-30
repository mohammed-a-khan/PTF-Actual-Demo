import { getCsQaPaths, ensureCsQaTree } from '../runtime/cs-qa-paths';
import { FileKnowledgeStore } from '../memory/KnowledgeStore';
import { FileAuditWriter } from '../audit/AuditWriter';
import { GovernanceEnforcer } from '../gov/GovernanceEnforcer';
import { InMemoryCostAccountant } from '../gov/CostHint';
import { makeCancellationToken, type PrimitiveContext, type ElicitFn } from '../runtime/PrimitiveContext';
import { readRunState, mutateRunState } from '../runtime/RunState';
import { v4Error } from '../runtime/typed-errors';

let invocationCounter = 0;

export interface BuildContextOptions {
    /** Elicit function bridging to the MCP client. */
    elicit: ElicitFn;
    /** Extra secret keys to always redact (per-project override). */
    extraSecretKeys?: string[];
    /** Provided runId for primitives that operate on an existing run. */
    runId?: string;
    /** Primitive name for the invocation — read-only, set by server. */
    primitiveName: string;
}

/**
 * Build a fully-wired PrimitiveContext. Called once per tool call by the
 * MCP server; reuses the process-scoped memory + audit + cost stores.
 */
export function buildPrimitiveContext(opts: BuildContextOptions): PrimitiveContext {
    const paths = getCsQaPaths();
    ensureCsQaTree(paths);

    const memory = new FileKnowledgeStore(paths);
    const gov = new GovernanceEnforcer({
        memory,
        elicit: opts.elicit,
        extraSecretKeys: opts.extraSecretKeys,
    });
    const redactor = (v: unknown) => gov.redact(v);
    const audit = new FileAuditWriter({ paths, redactor });
    const cost = getSharedCost();
    const { token: cancelToken } = makeCancellationToken();

    const invocationId = `${Date.now().toString(36)}-${(++invocationCounter).toString(36)}`;

    return {
        runId: opts.runId ?? '',
        csQaPaths: paths,
        memory,
        audit,
        governance: gov,
        cost,
        cancellation: cancelToken,
        runState: {
            read: () => {
                if (!opts.runId) throw v4Error('run-not-found', 'No runId in context', 'runId');
                // Sync read via internal helper (readRunState is async, but state files are small)
                const state = readStateSync(opts.runId, paths);
                return state;
            },
            mutate: async (fn) => {
                if (!opts.runId) throw v4Error('run-not-found', 'No runId in context', 'runId');
                return mutateRunState(opts.runId, fn, paths);
            },
        },
        elicit: opts.elicit,
        invocationId,
        primitiveName: opts.primitiveName,
    };
}

// Shared, process-scoped cost accountant so warnings persist across tool calls
let SHARED_COST: InMemoryCostAccountant | undefined;
function getSharedCost(): InMemoryCostAccountant {
    if (!SHARED_COST) SHARED_COST = new InMemoryCostAccountant();
    return SHARED_COST;
}

// Async readRunState wrapped sync — used only in runState.read where the primitive
// declares a synchronous accessor. For actual mutations we always await.
function readStateSync(runId: string, paths: ReturnType<typeof getCsQaPaths>): ReturnType<typeof readRunStateSync> {
    return readRunStateSync(runId, paths);
}

// Sync version — avoid the async import to keep read fast
function readRunStateSync(runId: string, paths: ReturnType<typeof getCsQaPaths>) {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const { runDir } = require('../runtime/cs-qa-paths');
    const { RunStateSchema } = require('../runtime/RunState');
    const p = path.join(runDir(runId, paths), 'state.json');
    if (!fs.existsSync(p)) throw v4Error('run-not-found', `Run ${runId} not found at ${p}`, 'runId');
    const raw = fs.readFileSync(p, 'utf-8');
    const parsed = RunStateSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw v4Error('run-state-corrupt', 'State schema validation failed', 'runId');
    return parsed.data;
}
