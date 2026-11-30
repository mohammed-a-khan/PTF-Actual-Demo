import type { RunState } from './RunState';

export interface IMemoryStore {
    readProject(projectSlug: string): Promise<ProjectMemory | undefined>;
    writeProject(projectSlug: string, mem: ProjectMemory): Promise<void>;
    readLearnedHeals(): Promise<LearnedHeal[]>;
    appendLearnedHeal(heal: LearnedHeal): Promise<void>;
}

export interface ProjectMemory {
    projectSlug: string;
    apps: AppRegistryEntry[];
    frameworkConventions?: Record<string, unknown>;
    lastUpdatedIso: string;
}

export interface AppRegistryEntry {
    name: string;
    baseUrl: string;
    credentialsRef?: string;
    screens: AppScreen[];
}

export interface AppScreen {
    label: string;
    url: string;
    xpathAnchors: string[];
    lastSeenIso: string;
}

export interface LearnedHeal {
    signature: string;
    pattern: string;
    projectSlug?: string;
    fixJson: Record<string, unknown>;
    successCount: number;
    firstSeenIso: string;
    lastAppliedIso: string;
}

export interface IAuditWriter {
    append(runId: string, event: AuditEvent): Promise<void>;
    flush(): Promise<void>;
}

export type AuditEventKind =
    | 'primitive.start'
    | 'primitive.end'
    | 'primitive.error'
    | 'elicitation.request'
    | 'elicitation.response'
    | 'file.write'
    | 'file.read'
    | 'ado.write'
    | 'ado.read'
    | 'browser.action'
    | 'heal.attempt'
    | 'heal.applied'
    | 'verify.reject'
    | 'verify.accept'
    | 'cost.warning'
    | 'user.cancel'
    | 'run.paused'
    | 'run.resumed'
    | 'db.query'
    | 'db.rejected';

export interface AuditEvent {
    ts: string;
    runId: string;
    nodeId?: string;
    kind: AuditEventKind;
    input?: unknown;
    output?: unknown;
    costEstimate?: CostEstimate;
    evidence?: string[];
    reasoning?: string;
    error?: { code: string; message: string; field?: string };
}

export interface CostEstimate {
    inputTokens?: number;
    outputTokens?: number;
    approxCreditsUsd?: number;
    breakdown?: Record<string, number>;
}

export interface IGovernanceEnforcer {
    checkSql(sql: string): void;
    checkAdoWrite(preview: AdoWritePreview, confirmToken: string | undefined): Promise<void>;
    redact(payload: unknown): unknown;
    frameworkRules(projectSlug: string): Promise<FrameworkRuleset>;
}

export interface AdoWritePreview {
    endpoint: string;
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body: unknown;
    humanSummary: string;
}

export interface FrameworkRuleset {
    forbiddenImports: string[];
    requiredDecorators: string[];
    stepDefNameRules: Array<{ pattern: RegExp; requiredAssertion: RegExp }>;
}

export interface ICostAccountant {
    accrue(runId: string, credits: number, breakdown: Record<string, number>): void;
    getRunTotal(runId: string): number;
    checkThresholds(runId: string): CostThreshold | undefined;
}

export type CostThreshold = 100 | 250 | 500;

export interface ICancellationToken {
    readonly isCancelled: boolean;
    onCancel(cb: () => void): void;
    throwIfCancelled(): void;
}

export interface IRunStateAccessor {
    read(): RunState;
    mutate(fn: (state: RunState) => void): Promise<RunState>;
}
