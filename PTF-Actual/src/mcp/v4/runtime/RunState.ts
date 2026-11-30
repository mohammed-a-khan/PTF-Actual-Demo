import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { getCsQaPaths, runDir, ensureCsQaTree, type CsQaPaths } from './cs-qa-paths';
import { withFileLock } from './flock';
import { v4Error } from './typed-errors';

export const RUN_STATE_SCHEMA_VERSION = 1;

export const RunPhaseEnum = z.enum([
    'created',
    'ingesting',
    'ingested',
    'designing',
    'designed',
    'exploring',
    'generating',
    'generated',
    'running',
    'ran',
    'healing',
    'writing_ado_tcs',
    'finalizing',
    'completed',
    'cancelled',
    'failed',
    'interrupted',
]);
export type RunPhase = z.infer<typeof RunPhaseEnum>;

export const PendingDecisionSchema = z.object({
    id: z.string(),
    kind: z.enum(['type-m', 'type-u']),
    createdIso: z.string(),
    hint: z.string(),
    schemaRef: z.string().optional(),
});
export type PendingDecision = z.infer<typeof PendingDecisionSchema>;

export const ArtifactRefSchema = z.object({
    kind: z.enum(['file', 'screenshot', 'report', 'log', 'design', 'test-result']),
    relPath: z.string(),
    createdIso: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    tags: z.array(z.string()).default([]),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const RunStateSchema = z.object({
    schemaVersion: z.number().int().positive(),
    runId: z.string(),
    projectSlug: z.string(),
    workflow: z.enum(['requirements', 'migrate']),
    sourceKind: z.string(),
    sourceRef: z.record(z.string(), z.unknown()),
    createdIso: z.string(),
    updatedIso: z.string(),
    phase: RunPhaseEnum,
    lastPrimitive: z.string().optional(),
    pendingDecisions: z.array(PendingDecisionSchema).default([]),
    artifacts: z.array(ArtifactRefSchema).default([]),
    costCreditsSoFar: z.number().nonnegative().default(0),
    healingIterations: z.number().int().nonnegative().default(0),
    browserSessionRef: z.string().optional(),
    failureReason: z.string().optional(),
    resumeHint: z.string().optional(),
    /** Free-form workflow-specific data. Keys owned by whichever primitive wrote them. */
    scratch: z.record(z.string(), z.unknown()).default({}),
});
export type RunState = z.infer<typeof RunStateSchema>;

export interface CreateRunStateOptions {
    runId: string;
    projectSlug: string;
    workflow: RunState['workflow'];
    sourceKind: string;
    sourceRef: Record<string, unknown>;
    csQaPaths?: CsQaPaths;
}

export async function createRunState(opts: CreateRunStateOptions): Promise<RunState> {
    const paths = opts.csQaPaths ?? getCsQaPaths();
    ensureCsQaTree(paths);
    const dir = runDir(opts.runId, paths);
    fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });

    const nowIso = new Date().toISOString();
    const state: RunState = {
        schemaVersion: RUN_STATE_SCHEMA_VERSION,
        runId: opts.runId,
        projectSlug: opts.projectSlug,
        workflow: opts.workflow,
        sourceKind: opts.sourceKind,
        sourceRef: opts.sourceRef,
        createdIso: nowIso,
        updatedIso: nowIso,
        phase: 'created',
        pendingDecisions: [],
        artifacts: [],
        costCreditsSoFar: 0,
        healingIterations: 0,
        scratch: {},
    };

    const statePath = path.join(dir, 'state.json');
    await withFileLock(statePath, async () => {
        if (fs.existsSync(statePath)) {
            throw v4Error(
                'run-locked',
                `Run ${opts.runId} already exists — cannot re-create`,
                'runId',
                { existingPath: statePath },
            );
        }
        writeStateFile(statePath, state);
    });
    return state;
}

export async function readRunState(runId: string, csQaPaths?: CsQaPaths): Promise<RunState> {
    const paths = csQaPaths ?? getCsQaPaths();
    const statePath = path.join(runDir(runId, paths), 'state.json');
    if (!fs.existsSync(statePath)) {
        throw v4Error('run-not-found', `Run ${runId} not found at ${statePath}`, 'runId');
    }
    const raw = fs.readFileSync(statePath, 'utf-8');
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw v4Error(
            'run-state-corrupt',
            `Run state JSON parse failed: ${(e as Error).message}`,
            'runId',
            { runId, path: statePath },
        );
    }
    const result = RunStateSchema.safeParse(parsed);
    if (!result.success) {
        throw v4Error(
            'run-state-corrupt',
            `Run state schema validation failed`,
            'runId',
            { runId, issues: result.error.issues },
        );
    }
    return result.data;
}

export type StateMutator = (state: RunState) => void;

export async function mutateRunState(
    runId: string,
    mutator: StateMutator,
    csQaPaths?: CsQaPaths,
): Promise<RunState> {
    const paths = csQaPaths ?? getCsQaPaths();
    const statePath = path.join(runDir(runId, paths), 'state.json');
    return withFileLock(statePath, async () => {
        const current = await readRunStateNoLock(statePath, runId);
        mutator(current);
        current.updatedIso = new Date().toISOString();
        writeStateFile(statePath, current);
        return current;
    });
}

async function readRunStateNoLock(statePath: string, runId: string): Promise<RunState> {
    if (!fs.existsSync(statePath)) {
        throw v4Error('run-not-found', `Run ${runId} not found at ${statePath}`, 'runId');
    }
    const raw = fs.readFileSync(statePath, 'utf-8');
    const result = RunStateSchema.safeParse(JSON.parse(raw));
    if (!result.success) {
        throw v4Error(
            'run-state-corrupt',
            `Run state schema validation failed`,
            'runId',
            { runId, issues: result.error.issues },
        );
    }
    return result.data;
}

function writeStateFile(statePath: string, state: RunState): void {
    const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmpPath, statePath);
}

export function generateRunId(prefix: string = 'run'): string {
    const ts = Date.now().toString(36);
    const rand = Math.random().toString(36).slice(2, 10);
    return `${prefix}-${ts}-${rand}`;
}

export function assertPhaseAllows(state: RunState, allowed: RunPhase[], primitiveName: string): void {
    if (!allowed.includes(state.phase)) {
        throw v4Error(
            'precondition-failed',
            `Primitive '${primitiveName}' requires phase to be one of [${allowed.join(', ')}] but run is in phase '${state.phase}'`,
            'phase',
            {
                runId: state.runId,
                currentPhase: state.phase,
                allowedPhases: allowed,
                lastPrimitive: state.lastPrimitive,
                hint: state.resumeHint,
            },
        );
    }
}
