/**
 * Azure DevOps adapter for MCP v2 — the LLM-facing ADO surface used by every
 * mode (`author`, `plan`, `run`, `review`, `heal`).
 *
 * Not to be confused with `src/ado/CSADOClient.ts` — that one is the
 * framework's test-lifecycle publisher (called by `CSADOPublisher` during
 * `npm test` to push per-scenario results to a live ADO test run). The two
 * do not share a type surface and are intentionally not unified:
 *
 *   - CSADOClient is well-worn on real Gateway runs and has its own type
 *     shapes (`TestResult`, `Bug`, `Attachment`) that leak into the publisher
 *     path. Merging risks a regression in a hot code path for no functional
 *     win.
 *   - CSAdoAdapter is typed for LLM consumption (`AdoWorkItem`,
 *     `AdoPullRequestChange`, ...) and adds features the framework runtime
 *     doesn't need: WIQL, PR-diff fetch, PR-comment posting, CONNECT-tunnel
 *     proxy support at MCP boot time, in-memory variant for tests.
 *
 * If MCP-side future work needs test-run publishing capabilities, ADD those
 * methods to this adapter — do not reach into CSADOClient. (First one is
 * already here: `addTestResultsToRun`.)
 *
 * Zero third-party deps (Node built-in `https` + a hand-rolled
 * `HttpsConnectProxyAgent`). No `https-proxy-agent` import.
 *
 * @module mcp/v2/adapters/CSAdoAdapter
 */

import * as https from 'https';
import * as http from 'http';
import * as net from 'net';
import * as tls from 'tls';
import { URL } from 'url';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AdoConfig {
    organization: string;
    project: string;
    personalAccessToken: string;
    /** Default: `https://dev.azure.com`. Override for on-prem Azure DevOps Server. */
    baseUrl?: string;
    /** Optional proxy override. When absent, ADO_PROXY_* config/env is consulted. */
    proxy?: AdoProxyConfig;
}

export interface AdoProxyConfig {
    enabled: boolean;
    protocol: 'http' | 'https';
    host: string;
    port: number;
    auth?: { username: string; password: string };
}

/** Structured shape of an ADO work item as this adapter returns it. Never `any`. */
export interface AdoWorkItem {
    id: number;
    /** e.g. `'User Story'`, `'Bug'`, `'Task'`, `'Test Case'`. */
    type: string;
    title: string;
    state: string;
    description?: string;
    acceptanceCriteria?: string;
    /** Assigned-to display name (or empty). */
    assignedTo?: string;
    tags: string[];
    /** UNIX ms of last change. */
    changedDateMs: number;
    /** Raw `System.*` + custom fields — kept for callers that need untyped access. */
    fields: Record<string, unknown>;
}

/** Structured test-case shape. */
export interface AdoTestCase {
    id: number;
    title: string;
    state: string;
    priority?: number;
    /** Ordered steps. Empty when the test case has no steps. */
    steps: AdoTestStep[];
    /** Rich fields populated by `getTestCaseFull` (undefined from thin reads). */
    description?: string;
    /** Preconditions HTML — stored in Microsoft.VSTS.TCM.SystemInfo. */
    preconditions?: string;
    areaPath?: string;
    iterationPath?: string;
    tags?: string[];
    automationName?: string;
    automationStorage?: string;
    automationType?: string;
    automationId?: string;
}

export interface AdoTestStep {
    action: string;
    expectedResult: string;
}

/** One entry from `listTestPlans` / `getTestPlan`. */
export interface AdoTestPlan {
    id: number;
    name: string;
    areaPath?: string;
    iterationPath?: string;
    /** Root suite id — every test plan has exactly one root suite created with it. */
    rootSuiteId?: number;
}

/** One entry from `listTestSuites`. Suite tree is flattened; use `parentSuiteId` to reconstruct. */
export interface AdoTestSuite {
    id: number;
    name: string;
    planId: number;
    parentSuiteId?: number;
    /** ADO suite type: 'StaticTestSuite' (manual add) | 'DynamicTestSuite' (WIQL) | 'RequirementTestSuite'. */
    suiteType?: string;
}

/** A test-case reference inside a suite (from `listTestCasesInSuite`). */
export interface AdoSuiteTestCase {
    workItemId: number;
    title: string;
    /**
     * The point id inside this suite for this test case. Present only when
     * ADO has assigned one — new test cases get their point on suite-add.
     */
    pointId?: number;
}

/** Valid work-item link relationship types (subset of what we use). */
export type AdoWorkItemLinkType =
    | 'Microsoft.VSTS.Common.TestedBy-Forward'   // test-case → user story
    | 'Microsoft.VSTS.Common.TestedBy-Reverse'   // user story → test-case
    | 'System.LinkTypes.Hierarchy-Forward'       // child
    | 'System.LinkTypes.Hierarchy-Reverse'       // parent
    | 'System.LinkTypes.Related'                 // generic related
    | 'System.LinkTypes.Duplicate-Forward'
    | 'System.LinkTypes.Duplicate-Reverse';

export interface AdoTestResult {
    testCaseId: number;
    outcome: 'Passed' | 'Failed' | 'Blocked' | 'NotApplicable';
    errorMessage?: string;
    stackTrace?: string;
    durationMs?: number;
    comment?: string;
}

export interface AdoPullRequestChange {
    /** Repo-relative path of the affected file. */
    path: string;
    /** `add` | `edit` | `delete` | `rename` per ADO's `changeType`. */
    changeType: string;
}

export interface AdoAttachmentRef {
    /** Attachment URL returned by ADO — pass this to link into a work item. */
    url: string;
    id: string;
}

/** Adapter contract — modes program against this, tests inject the in-memory variant. */
export interface AdoAdapter {
    /**
     * True iff config has all three required fields (org, project, PAT) AND a
     * `/_apis/projects/{project}` probe returns 200. Used by modes to gracefully
     * skip ADO integration when no config is present.
     */
    isConfigured(): Promise<boolean>;

    /** Read a single work item by id. Returns null on 404. Throws on other errors. */
    getWorkItem(id: number): Promise<AdoWorkItem | null>;

    /** WIQL query — returns matching work item ids only (call getWorkItem for details). */
    queryWorkItemIds(wiql: string): Promise<number[]>;

    /** Update a work item's fields. `fields` is a partial `{ System.State: 'Active', System.Tags: 'foo' }`-style map. */
    updateWorkItem(id: number, fields: Record<string, string | number | boolean>): Promise<AdoWorkItem>;

    /** Add a comment to a work item. */
    addWorkItemComment(id: number, text: string): Promise<void>;

    /** Read a test case by id. Returns null on 404. */
    getTestCase(id: number): Promise<AdoTestCase | null>;

    /**
     * Create a test case with the full QA-quality shape: title + description +
     * preconditions + typed steps + tags + area/iteration/priority + automation
     * traceability fields + optional parent user-story auto-link.
     *
     * The description/preconditions render as HTML in ADO's Description +
     * Preconditions fields. Steps go into the standard TCM.Steps XML. Automation
     * fields set `AutomatedTestName` / `AutomatedTestStorage` / `AutomatedTestId`
     * / `AutomatedTestType` + `AutomationStatus=Automated` so the case links
     * back to the .feature file and appears "automated" in ADO's test-plan UI.
     */
    createTestCase(input: {
        title: string;
        areaPath?: string;
        iterationPath?: string;
        priority?: number;
        steps: AdoTestStep[];
        description?: string;
        preconditions?: string;
        tags?: string[];
        automationName?: string;
        automationStorage?: string;
        automationType?: string;
        automationId?: string;
        /** After creation, link this new test case to each user-story id via TestedBy-Reverse. */
        linkedUserStoryIds?: number[];
    }): Promise<AdoTestCase>;

    // -----------------------------------------------------------------------
    // Test-management (v1.47.0) — plan, suite, case, points, links.
    // Together these back CSAdoMode's `publish_feature` operation.
    // -----------------------------------------------------------------------

    /** Create a new Test Plan. Returns the plan with its rootSuiteId populated. */
    createTestPlan(input: { name: string; areaPath?: string; iterationPath?: string }): Promise<AdoTestPlan>;

    /** List every Test Plan in the project. Cheap enough for "find by name" flows. */
    listTestPlans(): Promise<AdoTestPlan[]>;

    /**
     * Create a static test suite under an existing plan. When `parentSuiteId`
     * is omitted, the suite is created under the plan's root suite (which
     * every plan gets automatically).
     */
    createTestSuite(input: { planId: number; name: string; parentSuiteId?: number }): Promise<AdoTestSuite>;

    /** List every suite under a plan (flat). Includes the root suite. */
    listTestSuites(planId: number): Promise<AdoTestSuite[]>;

    /**
     * Add an EXISTING test-case work item to a suite. Idempotent-friendly:
     * ADO tolerates re-adding the same test case (returns the existing point).
     */
    addTestCaseToSuite(input: { planId: number; suiteId: number; testCaseId: number }): Promise<void>;

    /**
     * List every test case that lives in a suite. Returns the minimum needed
     * for idempotent diffing (workItemId + title). Callers who need step-level
     * detail should follow up with `getTestCaseFull(workItemId)` per row.
     */
    listTestCasesInSuite(planId: number, suiteId: number): Promise<AdoSuiteTestCase[]>;

    /**
     * Read a test case with EVERY field populated — steps parsed from the
     * TCM.Steps XML back into `AdoTestStep[]`, plus description / preconditions
     * / tags / automation-refs. Used by `publish_feature` to compute what
     * fields actually CHANGED before issuing a PATCH.
     */
    getTestCaseFull(id: number): Promise<AdoTestCase | null>;

    /**
     * Patch specific fields on an existing test case. Only fields set in the
     * `patch` object are sent to ADO — anything omitted is left alone. Steps
     * update via a separate call (`setTestCaseSteps`) because the XML
     * serialisation is worth isolating.
     */
    updateTestCase(id: number, patch: {
        title?: string;
        description?: string;
        preconditions?: string;
        areaPath?: string;
        iterationPath?: string;
        priority?: number;
        tags?: string[];
        automationName?: string;
        automationStorage?: string;
        automationType?: string;
        automationId?: string;
    }): Promise<AdoTestCase>;

    /**
     * Replace the ordered step list on an existing test case. ADO's
     * Microsoft.VSTS.TCM.Steps XML is regenerated from scratch — partial
     * updates aren't supported by the underlying REST surface.
     */
    setTestCaseSteps(id: number, steps: AdoTestStep[]): Promise<void>;

    /**
     * Create a work-item relation link (e.g. test-case tests a user story).
     * `relType` is the reference name ADO uses in the work-item relations
     * schema; the common ones for our workflow are pre-typed in
     * {@link AdoWorkItemLinkType}.
     */
    linkWorkItems(fromId: number, toId: number, relType: AdoWorkItemLinkType | string, comment?: string): Promise<void>;

    /** Create a bug work item. */
    createBug(input: { title: string; description: string; severity?: string; priority?: number; assignedTo?: string; reproSteps?: string }): Promise<number>;

    /** Upload a binary attachment. Returns the attachment ref that can be linked to work items. NEW capability. */
    uploadAttachment(input: { fileName: string; content: Buffer | string }): Promise<AdoAttachmentRef>;

    /** Attach a previously-uploaded file to a work item. */
    linkAttachmentToWorkItem(workItemId: number, attachment: AdoAttachmentRef, comment?: string): Promise<void>;

    /** List area and iteration paths available in the project (NEW capability). */
    listAreaAndIterationPaths(): Promise<{ areaPaths: string[]; iterationPaths: string[] }>;

    /**
     * Get file diffs for a pull request — critical for `review` / `pr_impact` modes.
     * Returns the list of files changed with their change types.
     */
    getPullRequestChanges(repositoryId: string, pullRequestId: number): Promise<AdoPullRequestChange[]>;

    /** Read a file from a repo at a given ref (branch/commit). Returns null on 404. */
    getRepoFileContent(repositoryId: string, filePath: string, ref?: string): Promise<string | null>;

    /** Post a set of test results to an existing ADO test run. Used by `run` mode. */
    addTestResultsToRun(runId: number, results: AdoTestResult[]): Promise<{ addedCount: number }>;

    /** Post a comment thread with one or more comments to an ADO PR. Used by `review` mode. */
    addPullRequestComment(input: {
        repositoryId: string;
        pullRequestId: number;
        content: string;
        /** Optional file+line anchor. When both set, comment attaches to that location. */
        filePath?: string;
        line?: number;
    }): Promise<{ threadId: number }>;
}

// ---------------------------------------------------------------------------
// Real implementation — HTTPS wrapper (no npm deps)
// ---------------------------------------------------------------------------

export class CSAdoAdapter implements AdoAdapter {
    private readonly cfg: AdoConfig;
    private readonly baseUrl: string;
    private proxyAgent: https.Agent | undefined;

    constructor(cfg: AdoConfig) {
        this.cfg = cfg;
        this.baseUrl = cfg.baseUrl ?? 'https://dev.azure.com';
        this.proxyAgent = resolveProxyAgent(cfg.proxy);
    }

    async isConfigured(): Promise<boolean> {
        if (!this.cfg.organization || !this.cfg.project || !this.cfg.personalAccessToken) return false;
        try {
            const r = await this.orgRequest('GET', `projects/${encodeURIComponent(this.cfg.project)}`);
            return r.statusCode >= 200 && r.statusCode < 300;
        } catch {
            return false;
        }
    }

    // ---- Work items ---------------------------------------------------------

    async getWorkItem(id: number): Promise<AdoWorkItem | null> {
        const r = await this.projectRequest('GET', `wit/workitems/${id}?$expand=fields`);
        if (r.statusCode === 404) return null;
        this.requireSuccess(r, `getWorkItem(${id})`);
        return workItemFromRaw(r.data);
    }

    async queryWorkItemIds(wiql: string): Promise<number[]> {
        const r = await this.projectRequest('POST', 'wit/wiql', { query: wiql }, '7.1');
        this.requireSuccess(r, 'queryWorkItemIds');
        const arr: any[] = (r.data && r.data.workItems) || [];
        return arr.map((w) => Number(w.id)).filter((n) => Number.isFinite(n));
    }

    async updateWorkItem(id: number, fields: Record<string, string | number | boolean>): Promise<AdoWorkItem> {
        const patch = Object.entries(fields).map(([path, value]) => ({
            op: 'replace',
            path: `/fields/${path}`,
            value,
        }));
        const r = await this.rawRequest('PATCH', this.projectApiUrl(`wit/workitems/${id}`), patch, {
            'Content-Type': 'application/json-patch+json',
        });
        this.requireSuccess(r, `updateWorkItem(${id})`);
        return workItemFromRaw(r.data);
    }

    async addWorkItemComment(id: number, text: string): Promise<void> {
        const r = await this.projectRequest('POST', `wit/workItems/${id}/comments`, { text }, '7.1-preview.4');
        this.requireSuccess(r, `addWorkItemComment(${id})`);
    }

    // ---- Test cases ---------------------------------------------------------

    async getTestCase(id: number): Promise<AdoTestCase | null> {
        // Test cases are work items too — same endpoint, different projection.
        const wi = await this.getWorkItem(id);
        if (!wi) return null;
        return {
            id: wi.id,
            title: wi.title,
            state: wi.state,
            priority: pickNumber(wi.fields, 'Microsoft.VSTS.Common.Priority'),
            steps: parseTestSteps(pickString(wi.fields, 'Microsoft.VSTS.TCM.Steps')),
        };
    }

    async createTestCase(input: Parameters<AdoAdapter['createTestCase']>[0]): Promise<AdoTestCase> {
        // ADO's test-case steps live in Microsoft.VSTS.TCM.Steps as an XML blob.
        const stepsXml = buildStepsXml(input.steps);
        const patch: Array<{ op: string; path: string; value: unknown }> = [
            { op: 'add', path: '/fields/System.Title', value: input.title },
            { op: 'add', path: '/fields/Microsoft.VSTS.TCM.Steps', value: stepsXml },
        ];
        if (input.areaPath) patch.push({ op: 'add', path: '/fields/System.AreaPath', value: input.areaPath });
        if (input.iterationPath) patch.push({ op: 'add', path: '/fields/System.IterationPath', value: input.iterationPath });
        if (input.priority !== undefined) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: input.priority });
        if (input.description) patch.push({ op: 'add', path: '/fields/System.Description', value: input.description });
        if (input.preconditions) {
            // ADO's "Preconditions" field is TCM.SystemInfo on the Test Case work item.
            patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.SystemInfo', value: input.preconditions });
        }
        if (input.tags && input.tags.length > 0) {
            patch.push({ op: 'add', path: '/fields/System.Tags', value: input.tags.join('; ') });
        }
        if (input.automationName || input.automationStorage) {
            // Setting AutomationStatus=Automated + the four Automated* fields makes
            // the test case appear "automated" in ADO's plan UI + enables the
            // linkage back to a specific .feature/scenario.
            patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.AutomationStatus', value: 'Automated' });
            if (input.automationName) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.AutomatedTestName', value: input.automationName });
            if (input.automationStorage) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.AutomatedTestStorage', value: input.automationStorage });
            if (input.automationType) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.AutomatedTestType', value: input.automationType });
            if (input.automationId) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.AutomatedTestId', value: input.automationId });
        }

        const r = await this.rawRequest('POST', this.projectApiUrl('wit/workitems/$Test Case'), patch, {
            'Content-Type': 'application/json-patch+json',
        });
        this.requireSuccess(r, 'createTestCase');
        const wi = workItemFromRaw(r.data);
        // Follow-up user-story links (best-effort; failures surface via linkWorkItems).
        if (input.linkedUserStoryIds && input.linkedUserStoryIds.length > 0) {
            for (const usId of input.linkedUserStoryIds) {
                await this.linkWorkItems(wi.id, usId, 'Microsoft.VSTS.Common.TestedBy-Reverse');
            }
        }
        return {
            id: wi.id,
            title: wi.title,
            state: wi.state,
            priority: input.priority,
            steps: input.steps,
            description: input.description,
            areaPath: input.areaPath,
            iterationPath: input.iterationPath,
            tags: input.tags,
            automationName: input.automationName,
            automationStorage: input.automationStorage,
            automationType: input.automationType,
            automationId: input.automationId,
        };
    }

    // -----------------------------------------------------------------------
    // Test-management (v1.47.0) — plan, suite, case, points, links.
    // Uses ADO's testplan REST v7.1 (the modern surface). NOTE: ADO exposes
    // TWO overlapping test APIs — the legacy /_apis/test (used by the runtime
    // CSADOClient) and the newer /_apis/testplan. This adapter uses testplan
    // because it's the one Microsoft's own docs recommend for new integrations
    // and it exposes plan/suite CRUD cleanly.
    // -----------------------------------------------------------------------

    async createTestPlan(input: { name: string; areaPath?: string; iterationPath?: string }): Promise<AdoTestPlan> {
        const body: Record<string, unknown> = { name: input.name };
        if (input.areaPath) body.areaPath = input.areaPath;
        if (input.iterationPath) body.iteration = input.iterationPath;
        const r = await this.projectRequest('POST', 'testplan/plans', body);
        this.requireSuccess(r, 'createTestPlan');
        return testPlanFromRaw(r.data);
    }

    async listTestPlans(): Promise<AdoTestPlan[]> {
        const r = await this.projectRequest('GET', 'testplan/plans');
        this.requireSuccess(r, 'listTestPlans');
        const arr: any[] = (r.data && r.data.value) || [];
        return arr.map(testPlanFromRaw);
    }

    async createTestSuite(input: { planId: number; name: string; parentSuiteId?: number }): Promise<AdoTestSuite> {
        // The testplan REST needs a parent suite id — use the plan's root suite when
        // the caller didn't specify one. We fetch plan-details lazily since a single
        // publish_feature call typically only creates ONE suite per invocation.
        let parentId = input.parentSuiteId;
        if (parentId === undefined) {
            const planR = await this.projectRequest('GET', `testplan/plans/${input.planId}`);
            this.requireSuccess(planR, `createTestSuite (fetch plan ${input.planId})`);
            parentId = planFieldRootSuiteId(planR.data);
            if (parentId === undefined) {
                throw new Error(`createTestSuite: could not resolve rootSuiteId for plan ${input.planId}`);
            }
        }
        const body = {
            suiteType: 'StaticTestSuite',
            name: input.name,
            parentSuite: { id: parentId },
        };
        const r = await this.projectRequest('POST', `testplan/plans/${input.planId}/suites`, body);
        this.requireSuccess(r, 'createTestSuite');
        return testSuiteFromRaw(r.data, input.planId);
    }

    async listTestSuites(planId: number): Promise<AdoTestSuite[]> {
        const r = await this.projectRequest('GET', `testplan/plans/${planId}/suites`);
        this.requireSuccess(r, 'listTestSuites');
        const arr: any[] = (r.data && r.data.value) || [];
        return arr.map((raw) => testSuiteFromRaw(raw, planId));
    }

    async addTestCaseToSuite(input: { planId: number; suiteId: number; testCaseId: number }): Promise<void> {
        // testplan REST expects `[{ workItem: { id: N } }]` in the POST body.
        const body = [{ workItem: { id: input.testCaseId } }];
        const r = await this.projectRequest(
            'POST',
            `testplan/plans/${input.planId}/suites/${input.suiteId}/TestCase`,
            body,
        );
        // ADO returns 200 with the new point rows OR 200 when the case is already there.
        // A 4xx here is a real problem — surface it as a typed error via requireSuccess.
        this.requireSuccess(r, `addTestCaseToSuite (plan ${input.planId} / suite ${input.suiteId} / case ${input.testCaseId})`);
    }

    async listTestCasesInSuite(planId: number, suiteId: number): Promise<AdoSuiteTestCase[]> {
        const r = await this.projectRequest(
            'GET',
            `testplan/plans/${planId}/suites/${suiteId}/TestCase`,
        );
        this.requireSuccess(r, 'listTestCasesInSuite');
        const arr: any[] = (r.data && r.data.value) || [];
        return arr.map((raw: any) => ({
            workItemId: Number((raw.workItem && raw.workItem.id) ?? raw.testCase?.id ?? 0),
            title: String((raw.workItem && raw.workItem.name) ?? raw.workItem?.workItemFields?.['System.Title'] ?? ''),
            pointId: raw.pointAssignments && Array.isArray(raw.pointAssignments) && raw.pointAssignments.length > 0
                ? Number(raw.pointAssignments[0].id)
                : undefined,
        }));
    }

    async getTestCaseFull(id: number): Promise<AdoTestCase | null> {
        const r = await this.projectRequest('GET', `wit/workitems/${id}?$expand=fields`);
        if (r.statusCode === 404) return null;
        this.requireSuccess(r, `getTestCaseFull(${id})`);
        const wi = workItemFromRaw(r.data);
        const f = wi.fields || {};
        const tagsRaw = pickString(f, 'System.Tags') ?? '';
        return {
            id: wi.id,
            title: wi.title,
            state: wi.state,
            priority: pickNumber(f, 'Microsoft.VSTS.Common.Priority'),
            steps: parseTestSteps(pickString(f, 'Microsoft.VSTS.TCM.Steps')),
            description: pickString(f, 'System.Description'),
            preconditions: pickString(f, 'Microsoft.VSTS.TCM.SystemInfo'),
            areaPath: pickString(f, 'System.AreaPath'),
            iterationPath: pickString(f, 'System.IterationPath'),
            tags: tagsRaw.length > 0 ? tagsRaw.split(';').map((t: string) => t.trim()).filter(Boolean) : [],
            automationName: pickString(f, 'Microsoft.VSTS.TCM.AutomatedTestName'),
            automationStorage: pickString(f, 'Microsoft.VSTS.TCM.AutomatedTestStorage'),
            automationType: pickString(f, 'Microsoft.VSTS.TCM.AutomatedTestType'),
            automationId: pickString(f, 'Microsoft.VSTS.TCM.AutomatedTestId'),
        };
    }

    async updateTestCase(id: number, patch: Parameters<AdoAdapter['updateTestCase']>[1]): Promise<AdoTestCase> {
        const ops: Array<{ op: string; path: string; value: unknown }> = [];
        const push = (fld: string, v: unknown): void => {
            if (v !== undefined) ops.push({ op: 'replace', path: `/fields/${fld}`, value: v });
        };
        push('System.Title', patch.title);
        push('System.Description', patch.description);
        push('Microsoft.VSTS.TCM.SystemInfo', patch.preconditions);
        push('System.AreaPath', patch.areaPath);
        push('System.IterationPath', patch.iterationPath);
        push('Microsoft.VSTS.Common.Priority', patch.priority);
        if (patch.tags !== undefined) push('System.Tags', patch.tags.join('; '));
        push('Microsoft.VSTS.TCM.AutomatedTestName', patch.automationName);
        push('Microsoft.VSTS.TCM.AutomatedTestStorage', patch.automationStorage);
        push('Microsoft.VSTS.TCM.AutomatedTestType', patch.automationType);
        push('Microsoft.VSTS.TCM.AutomatedTestId', patch.automationId);
        if (ops.length === 0) {
            // No-op update. Return current state.
            const cur = await this.getTestCaseFull(id);
            if (!cur) throw new Error(`updateTestCase: test case ${id} not found`);
            return cur;
        }
        const r = await this.rawRequest('PATCH', this.projectApiUrl(`wit/workitems/${id}`), ops, {
            'Content-Type': 'application/json-patch+json',
        });
        this.requireSuccess(r, `updateTestCase(${id})`);
        // Read back a full representation so callers see final field state.
        const full = await this.getTestCaseFull(id);
        if (!full) throw new Error(`updateTestCase: test case ${id} disappeared after patch`);
        return full;
    }

    async setTestCaseSteps(id: number, steps: AdoTestStep[]): Promise<void> {
        const stepsXml = buildStepsXml(steps);
        const ops = [{ op: 'replace', path: '/fields/Microsoft.VSTS.TCM.Steps', value: stepsXml }];
        const r = await this.rawRequest('PATCH', this.projectApiUrl(`wit/workitems/${id}`), ops, {
            'Content-Type': 'application/json-patch+json',
        });
        this.requireSuccess(r, `setTestCaseSteps(${id})`);
    }

    async linkWorkItems(fromId: number, toId: number, relType: AdoWorkItemLinkType | string, comment?: string): Promise<void> {
        const attributes: Record<string, unknown> = {};
        if (comment) attributes.comment = comment;
        const ops = [
            {
                op: 'add',
                path: '/relations/-',
                value: {
                    rel: relType,
                    url: `${this.baseUrl}/${this.cfg.organization}/${this.cfg.project}/_apis/wit/workItems/${toId}`,
                    attributes,
                },
            },
        ];
        const r = await this.rawRequest('PATCH', this.projectApiUrl(`wit/workitems/${fromId}`), ops, {
            'Content-Type': 'application/json-patch+json',
        });
        this.requireSuccess(r, `linkWorkItems(${fromId} → ${toId} via ${relType})`);
    }

    // ---- Bugs ---------------------------------------------------------------

    async createBug(input: {
        title: string;
        description: string;
        severity?: string;
        priority?: number;
        assignedTo?: string;
        reproSteps?: string;
    }): Promise<number> {
        const patch: Array<{ op: string; path: string; value: unknown }> = [
            { op: 'add', path: '/fields/System.Title', value: input.title },
            { op: 'add', path: '/fields/System.Description', value: input.description },
        ];
        if (input.severity) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.Common.Severity', value: input.severity });
        if (input.priority !== undefined) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: input.priority });
        if (input.assignedTo) patch.push({ op: 'add', path: '/fields/System.AssignedTo', value: input.assignedTo });
        if (input.reproSteps) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.ReproSteps', value: input.reproSteps });

        const r = await this.rawRequest('POST', this.projectApiUrl('wit/workitems/$Bug'), patch, {
            'Content-Type': 'application/json-patch+json',
        });
        this.requireSuccess(r, 'createBug');
        return Number(r.data.id);
    }

    // ---- Attachments --------------------------------------------------------

    async uploadAttachment(input: { fileName: string; content: Buffer | string }): Promise<AdoAttachmentRef> {
        const buf = typeof input.content === 'string' ? Buffer.from(input.content, 'utf-8') : input.content;
        const url = new URL(`${this.baseUrl}/${this.cfg.organization}/${this.cfg.project}/_apis/wit/attachments`);
        url.searchParams.set('fileName', input.fileName);
        url.searchParams.set('api-version', '7.1');
        const r = await this.rawBinaryRequest('POST', url, buf, 'application/octet-stream');
        this.requireSuccess(r, 'uploadAttachment');
        return { url: String(r.data.url), id: String(r.data.id) };
    }

    async linkAttachmentToWorkItem(workItemId: number, attachment: AdoAttachmentRef, comment?: string): Promise<void> {
        const patch = [{
            op: 'add',
            path: '/relations/-',
            value: {
                rel: 'AttachedFile',
                url: attachment.url,
                attributes: comment ? { comment } : {},
            },
        }];
        const r = await this.rawRequest('PATCH', this.projectApiUrl(`wit/workitems/${workItemId}`), patch, {
            'Content-Type': 'application/json-patch+json',
        });
        this.requireSuccess(r, `linkAttachmentToWorkItem(${workItemId})`);
    }

    // ---- Area / iteration paths --------------------------------------------

    async listAreaAndIterationPaths(): Promise<{ areaPaths: string[]; iterationPaths: string[] }> {
        const [areas, iters] = await Promise.all([
            this.projectRequest('GET', 'wit/classificationnodes/Areas?$depth=10'),
            this.projectRequest('GET', 'wit/classificationnodes/Iterations?$depth=10'),
        ]);
        this.requireSuccess(areas, 'listAreaPaths');
        this.requireSuccess(iters, 'listIterationPaths');
        return {
            areaPaths: flattenClassification(areas.data, this.cfg.project),
            iterationPaths: flattenClassification(iters.data, this.cfg.project),
        };
    }

    // ---- Pull request changes ----------------------------------------------

    async getPullRequestChanges(repositoryId: string, pullRequestId: number): Promise<AdoPullRequestChange[]> {
        // Get PR iterations, then the LATEST iteration's changes (that's what "changes in this PR" means to a reviewer).
        const itersR = await this.projectRequest('GET', `git/repositories/${encodeURIComponent(repositoryId)}/pullRequests/${pullRequestId}/iterations`);
        this.requireSuccess(itersR, `getPullRequestIterations(${pullRequestId})`);
        const iterations: any[] = (itersR.data && itersR.data.value) || [];
        if (iterations.length === 0) return [];
        const latestId = iterations[iterations.length - 1].id;
        const changesR = await this.projectRequest(
            'GET',
            `git/repositories/${encodeURIComponent(repositoryId)}/pullRequests/${pullRequestId}/iterations/${latestId}/changes`,
        );
        this.requireSuccess(changesR, `getPullRequestChanges(${pullRequestId})`);
        const changes: any[] = (changesR.data && changesR.data.changeEntries) || [];
        return changes.map((c) => ({
            path: c.item?.path ?? '',
            changeType: String(c.changeType ?? 'unknown'),
        }));
    }

    // ---- Repo file content --------------------------------------------------

    async getRepoFileContent(repositoryId: string, filePath: string, ref?: string): Promise<string | null> {
        const searchParams = new URLSearchParams({
            path: filePath,
            'api-version': '7.1',
            $format: 'text',
            includeContent: 'true',
        });
        if (ref) {
            searchParams.set('versionDescriptor.version', ref);
            searchParams.set('versionDescriptor.versionType', ref.length === 40 ? 'commit' : 'branch');
        }
        const url = new URL(`${this.baseUrl}/${this.cfg.organization}/${this.cfg.project}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/items?${searchParams.toString()}`);
        const r = await this.rawRequest('GET', url, undefined, { Accept: 'text/plain' });
        if (r.statusCode === 404) return null;
        this.requireSuccess(r, `getRepoFileContent(${filePath})`);
        // ADO returns raw text when $format=text + Accept: text/plain
        return typeof r.data === 'string' ? r.data : (r.data && typeof r.data.raw === 'string' ? r.data.raw : JSON.stringify(r.data));
    }

    // ---- Test result publishing --------------------------------------------

    async addTestResultsToRun(runId: number, results: AdoTestResult[]): Promise<{ addedCount: number }> {
        if (results.length === 0) return { addedCount: 0 };
        const body = results.map((r) => ({
            testCaseId: r.testCaseId,
            outcome: r.outcome,
            errorMessage: r.errorMessage,
            stackTrace: r.stackTrace,
            durationInMs: r.durationMs,
            comment: r.comment,
            state: 'Completed',
        }));
        const r = await this.projectRequest('POST', `test/runs/${runId}/results`, body, '7.1');
        this.requireSuccess(r, `addTestResultsToRun(${runId})`);
        const value: any[] = (r.data && r.data.value) || [];
        return { addedCount: value.length || results.length };
    }

    // ---- Pull request comments --------------------------------------------

    async addPullRequestComment(input: {
        repositoryId: string;
        pullRequestId: number;
        content: string;
        filePath?: string;
        line?: number;
    }): Promise<{ threadId: number }> {
        const threadBody: Record<string, unknown> = {
            comments: [{ parentCommentId: 0, content: input.content, commentType: 1 }],
            status: 1, // Active
        };
        if (input.filePath) {
            const pos = input.line && input.line > 0 ? input.line : 1;
            threadBody.threadContext = {
                filePath: input.filePath.startsWith('/') ? input.filePath : `/${input.filePath}`,
                rightFileStart: { line: pos, offset: 1 },
                rightFileEnd: { line: pos, offset: 1 },
            };
        }
        const r = await this.projectRequest(
            'POST',
            `git/repositories/${encodeURIComponent(input.repositoryId)}/pullRequests/${input.pullRequestId}/threads`,
            threadBody,
            '7.1',
        );
        this.requireSuccess(r, `addPullRequestComment(${input.pullRequestId})`);
        return { threadId: Number(r.data.id ?? 0) };
    }

    // ---- Internals ---------------------------------------------------------

    // Helpers promoted from `private` → `protected` 2026-08-07 so v3 extensions
    // (src/mcp/v3/adapters/CSAdoAdapterV3) can add missing endpoints without
    // re-implementing HTTPS + PAT + proxy machinery.
    protected projectApiUrl(path: string, apiVersion: string = '7.1'): URL {
        const url = new URL(`${this.baseUrl}/${this.cfg.organization}/${this.cfg.project}/_apis/${path}`);
        // Preserve any $expand / paging already on the path.
        if (!url.searchParams.has('api-version')) url.searchParams.set('api-version', apiVersion);
        return url;
    }

    protected async orgRequest(method: HttpMethod, path: string, body?: unknown, apiVersion: string = '7.1'): Promise<AdoResponse> {
        const url = new URL(`${this.baseUrl}/${this.cfg.organization}/_apis/${path}`);
        if (!url.searchParams.has('api-version')) url.searchParams.set('api-version', apiVersion);
        return this.rawRequest(method, url, body);
    }

    protected async projectRequest(method: HttpMethod, path: string, body?: unknown, apiVersion: string = '7.1'): Promise<AdoResponse> {
        return this.rawRequest(method, this.projectApiUrl(path, apiVersion), body);
    }

    protected async rawRequest(
        method: HttpMethod,
        url: URL,
        body?: unknown,
        headers: Record<string, string> = {},
    ): Promise<AdoResponse> {
        const bodyStr = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
        const finalHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Authorization': `Basic ${Buffer.from(`:${this.cfg.personalAccessToken}`).toString('base64')}`,
            ...headers,
        };
        if (bodyStr !== undefined) finalHeaders['Content-Length'] = String(Buffer.byteLength(bodyStr, 'utf-8'));
        return this.execute(url, method, bodyStr, finalHeaders);
    }

    private async rawBinaryRequest(method: HttpMethod, url: URL, body: Buffer, contentType: string): Promise<AdoResponse> {
        const headers: Record<string, string> = {
            'Content-Type': contentType,
            'Accept': 'application/json',
            'Authorization': `Basic ${Buffer.from(`:${this.cfg.personalAccessToken}`).toString('base64')}`,
            'Content-Length': String(body.length),
        };
        return this.execute(url, method, body, headers);
    }

    private async execute(url: URL, method: HttpMethod, body: string | Buffer | undefined, headers: Record<string, string>): Promise<AdoResponse> {
        // Transient-error retry: ECONNRESET, ECONNREFUSED, ETIMEDOUT, EPIPE.
        // Backoff 500ms, 1500ms, 3500ms. Only retries on network errors,
        // NOT on 4xx/5xx (those are the caller's decision).
        const RETRIABLE = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND']);
        const backoffMs = [500, 1500, 3500];
        for (let attempt = 0; attempt <= backoffMs.length; attempt++) {
            try {
                return await this.executeOnce(url, method, body, headers);
            } catch (err) {
                const code = (err as NodeJS.ErrnoException).code;
                if (attempt < backoffMs.length && code && RETRIABLE.has(code)) {
                    await new Promise((r) => setTimeout(r, backoffMs[attempt]));
                    continue;
                }
                throw err;
            }
        }
        // Unreachable — the loop returns or throws.
        throw new Error('execute: retry loop exhausted');
    }

    private executeOnce(url: URL, method: HttpMethod, body: string | Buffer | undefined, headers: Record<string, string>): Promise<AdoResponse> {
        return new Promise((resolve, reject) => {
            const options: https.RequestOptions = {
                hostname: url.hostname,
                port: url.port || 443,
                path: `${url.pathname}${url.search}`,
                method,
                headers,
                ...(this.proxyAgent ? { agent: this.proxyAgent } : {}),
            };
            const req = https.request(options, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    const raw = Buffer.concat(chunks).toString('utf-8');
                    let parsed: unknown = raw;
                    if ((res.headers['content-type'] ?? '').includes('application/json')) {
                        try { parsed = raw.length > 0 ? JSON.parse(raw) : {}; } catch { parsed = { raw }; }
                    }
                    resolve({ statusCode: res.statusCode ?? 500, data: parsed as any });
                });
            });
            req.on('error', reject);
            if (body !== undefined) req.write(body);
            req.end();
        });
    }

    protected requireSuccess(r: AdoResponse, op: string): void {
        if (r.statusCode < 200 || r.statusCode >= 300) {
            throw new Error(`ADO ${op} failed with ${r.statusCode}: ${briefError(r.data)}`);
        }
    }
}

// ---------------------------------------------------------------------------
// In-memory implementation for tests
// ---------------------------------------------------------------------------

export interface InMemoryAdoSeed {
    workItems?: Record<number, AdoWorkItem>;
    testCases?: Record<number, AdoTestCase>;
    /** Files keyed by `${repositoryId}::${filePath}`. */
    repoFiles?: Record<string, string>;
    prChanges?: Record<string, AdoPullRequestChange[]>; // key: `${repoId}::${prId}`
    areaPaths?: string[];
    iterationPaths?: string[];
    configured?: boolean;
    // v1.47.0 — test management seed.
    testPlans?: Record<number, AdoTestPlan>;
    testSuites?: Record<number, AdoTestSuite>;
    /** key: `${planId}::${suiteId}` → array of test-case work item ids */
    suiteMembership?: Record<string, number[]>;
    /** key: `${fromId}::${toId}::${relType}` → true when linked */
    workItemLinks?: Record<string, true>;
}

export class CSInMemoryAdoAdapter implements AdoAdapter {
    private readonly seed: InMemoryAdoSeed;
    /** Every mutation recorded for test assertion. */
    public readonly writes: Array<{ op: string; args: Record<string, unknown> }> = [];
    private nextId = 100000;

    constructor(seed: InMemoryAdoSeed = {}) {
        this.seed = {
            workItems: {},
            testCases: {},
            repoFiles: {},
            prChanges: {},
            areaPaths: [],
            iterationPaths: [],
            configured: true,
            testPlans: {},
            testSuites: {},
            suiteMembership: {},
            workItemLinks: {},
            ...seed,
        };
    }

    async isConfigured(): Promise<boolean> { return this.seed.configured ?? true; }

    async getWorkItem(id: number): Promise<AdoWorkItem | null> {
        return this.seed.workItems?.[id] ?? null;
    }

    async queryWorkItemIds(wiql: string): Promise<number[]> {
        this.writes.push({ op: 'queryWorkItemIds', args: { wiql } });
        return Object.keys(this.seed.workItems ?? {}).map(Number);
    }

    async updateWorkItem(id: number, fields: Record<string, string | number | boolean>): Promise<AdoWorkItem> {
        const wi = this.seed.workItems?.[id];
        if (!wi) throw new Error(`no work item ${id}`);
        const updated: AdoWorkItem = { ...wi, fields: { ...wi.fields, ...fields } };
        if (fields['System.State']) updated.state = String(fields['System.State']);
        if (fields['System.Title']) updated.title = String(fields['System.Title']);
        this.seed.workItems![id] = updated;
        this.writes.push({ op: 'updateWorkItem', args: { id, fields } });
        return updated;
    }

    async addWorkItemComment(id: number, text: string): Promise<void> {
        this.writes.push({ op: 'addWorkItemComment', args: { id, text } });
    }

    async getTestCase(id: number): Promise<AdoTestCase | null> {
        return this.seed.testCases?.[id] ?? null;
    }

    async createTestCase(input: Parameters<AdoAdapter['createTestCase']>[0]): Promise<AdoTestCase> {
        const id = this.nextId++;
        const tc: AdoTestCase = {
            id, title: input.title, state: 'Design',
            priority: input.priority, steps: input.steps,
            description: input.description,
            areaPath: input.areaPath,
            iterationPath: input.iterationPath,
            tags: input.tags ? [...input.tags] : undefined,
            automationName: input.automationName,
            automationStorage: input.automationStorage,
            automationType: input.automationType,
            automationId: input.automationId,
        };
        this.seed.testCases![id] = tc;
        this.writes.push({ op: 'createTestCase', args: { id, ...input } as any });
        // Simulate auto-links to user stories.
        for (const usId of input.linkedUserStoryIds ?? []) {
            await this.linkWorkItems(id, usId, 'Microsoft.VSTS.Common.TestedBy-Reverse');
        }
        return tc;
    }

    async createBug(input: Parameters<AdoAdapter['createBug']>[0]): Promise<number> {
        const id = this.nextId++;
        this.writes.push({ op: 'createBug', args: { id, ...input } as any });
        return id;
    }

    async uploadAttachment(input: Parameters<AdoAdapter['uploadAttachment']>[0]): Promise<AdoAttachmentRef> {
        const id = `att-${this.nextId++}`;
        this.writes.push({ op: 'uploadAttachment', args: { id, fileName: input.fileName } });
        return { id, url: `mem://attachments/${id}` };
    }

    async linkAttachmentToWorkItem(workItemId: number, attachment: AdoAttachmentRef, comment?: string): Promise<void> {
        this.writes.push({ op: 'linkAttachmentToWorkItem', args: { workItemId, attachmentId: attachment.id, comment } });
    }

    async listAreaAndIterationPaths(): Promise<{ areaPaths: string[]; iterationPaths: string[] }> {
        return {
            areaPaths: [...(this.seed.areaPaths ?? [])],
            iterationPaths: [...(this.seed.iterationPaths ?? [])],
        };
    }

    async getPullRequestChanges(repoId: string, prId: number): Promise<AdoPullRequestChange[]> {
        return [...(this.seed.prChanges?.[`${repoId}::${prId}`] ?? [])];
    }

    async getRepoFileContent(repoId: string, filePath: string): Promise<string | null> {
        return this.seed.repoFiles?.[`${repoId}::${filePath}`] ?? null;
    }

    async addTestResultsToRun(runId: number, results: AdoTestResult[]): Promise<{ addedCount: number }> {
        this.writes.push({ op: 'addTestResultsToRun', args: { runId, resultCount: results.length } });
        return { addedCount: results.length };
    }

    async addPullRequestComment(input: {
        repositoryId: string;
        pullRequestId: number;
        content: string;
        filePath?: string;
        line?: number;
    }): Promise<{ threadId: number }> {
        this.writes.push({ op: 'addPullRequestComment', args: { ...input } });
        return { threadId: this.nextId++ };
    }

    // -----------------------------------------------------------------------
    // v1.47.0 — test-management in-memory equivalents.
    // -----------------------------------------------------------------------

    async createTestPlan(input: { name: string; areaPath?: string; iterationPath?: string }): Promise<AdoTestPlan> {
        const id = this.nextId++;
        const rootSuiteId = this.nextId++;
        const plan: AdoTestPlan = {
            id,
            name: input.name,
            areaPath: input.areaPath,
            iterationPath: input.iterationPath,
            rootSuiteId,
        };
        this.seed.testPlans![id] = plan;
        // Every plan gets a root suite auto-created.
        this.seed.testSuites![rootSuiteId] = {
            id: rootSuiteId, name: input.name, planId: id, suiteType: 'StaticTestSuite',
        };
        this.writes.push({ op: 'createTestPlan', args: { id, name: input.name } });
        return plan;
    }

    async listTestPlans(): Promise<AdoTestPlan[]> {
        return Object.values(this.seed.testPlans ?? {});
    }

    async createTestSuite(input: { planId: number; name: string; parentSuiteId?: number }): Promise<AdoTestSuite> {
        const plan = this.seed.testPlans?.[input.planId];
        if (!plan) throw new Error(`no test plan ${input.planId}`);
        const parentId = input.parentSuiteId ?? plan.rootSuiteId;
        const id = this.nextId++;
        const suite: AdoTestSuite = {
            id, name: input.name, planId: input.planId,
            parentSuiteId: parentId, suiteType: 'StaticTestSuite',
        };
        this.seed.testSuites![id] = suite;
        this.writes.push({ op: 'createTestSuite', args: { id, planId: input.planId, name: input.name, parentSuiteId: parentId } });
        return suite;
    }

    async listTestSuites(planId: number): Promise<AdoTestSuite[]> {
        return Object.values(this.seed.testSuites ?? {}).filter((s) => s.planId === planId);
    }

    async addTestCaseToSuite(input: { planId: number; suiteId: number; testCaseId: number }): Promise<void> {
        const key = `${input.planId}::${input.suiteId}`;
        const members = this.seed.suiteMembership![key] ?? [];
        if (!members.includes(input.testCaseId)) members.push(input.testCaseId);
        this.seed.suiteMembership![key] = members;
        this.writes.push({ op: 'addTestCaseToSuite', args: { ...input } });
    }

    async listTestCasesInSuite(planId: number, suiteId: number): Promise<AdoSuiteTestCase[]> {
        const key = `${planId}::${suiteId}`;
        const ids = this.seed.suiteMembership![key] ?? [];
        return ids.map((wid) => {
            const tc = this.seed.testCases?.[wid];
            return {
                workItemId: wid,
                title: tc?.title ?? '',
                pointId: undefined,
            };
        });
    }

    async getTestCaseFull(id: number): Promise<AdoTestCase | null> {
        const tc = this.seed.testCases?.[id];
        if (!tc) return null;
        // Return a shallow clone so callers can't mutate our seed by accident.
        return {
            ...tc,
            steps: tc.steps ? [...tc.steps] : [],
            tags: tc.tags ? [...tc.tags] : undefined,
        };
    }

    async updateTestCase(id: number, patch: Parameters<AdoAdapter['updateTestCase']>[1]): Promise<AdoTestCase> {
        const tc = this.seed.testCases?.[id];
        if (!tc) throw new Error(`no test case ${id}`);
        const updated: AdoTestCase = {
            ...tc,
            title: patch.title ?? tc.title,
            description: patch.description ?? tc.description,
            areaPath: patch.areaPath ?? tc.areaPath,
            iterationPath: patch.iterationPath ?? tc.iterationPath,
            priority: patch.priority ?? tc.priority,
            tags: patch.tags ?? tc.tags,
            automationName: patch.automationName ?? tc.automationName,
            automationStorage: patch.automationStorage ?? tc.automationStorage,
            automationType: patch.automationType ?? tc.automationType,
            automationId: patch.automationId ?? tc.automationId,
        };
        // preconditions maps to TCM.SystemInfo — surface it as `description`-adjacent
        // via a shadow property so tests can assert what was patched. We just track the
        // write intent; the returned AdoTestCase doesn't expose a preconditions field
        // (real ADO returns it via System.Description follow-ups).
        this.seed.testCases![id] = updated;
        this.writes.push({ op: 'updateTestCase', args: { id, ...patch } as any });
        return updated;
    }

    async setTestCaseSteps(id: number, steps: AdoTestStep[]): Promise<void> {
        const tc = this.seed.testCases?.[id];
        if (!tc) throw new Error(`no test case ${id}`);
        tc.steps = [...steps];
        this.writes.push({ op: 'setTestCaseSteps', args: { id, stepCount: steps.length } });
    }

    async linkWorkItems(fromId: number, toId: number, relType: AdoWorkItemLinkType | string, comment?: string): Promise<void> {
        const key = `${fromId}::${toId}::${relType}`;
        this.seed.workItemLinks![key] = true;
        this.writes.push({ op: 'linkWorkItems', args: { fromId, toId, relType, comment } });
    }
}

// ---------------------------------------------------------------------------
// Internals — HTTP, parsing, formatting
// ---------------------------------------------------------------------------

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

interface AdoResponse {
    statusCode: number;
    data: any;
}

function workItemFromRaw(raw: any): AdoWorkItem {
    const f: Record<string, unknown> = (raw && raw.fields) || {};
    const changedDateRaw = pickString(f, 'System.ChangedDate') ?? '';
    const changedDateMs = changedDateRaw ? Date.parse(changedDateRaw) : 0;
    const tagsRaw = pickString(f, 'System.Tags') ?? '';
    return {
        id: Number(raw.id ?? 0),
        type: pickString(f, 'System.WorkItemType') ?? '',
        title: pickString(f, 'System.Title') ?? '',
        state: pickString(f, 'System.State') ?? '',
        description: pickString(f, 'System.Description'),
        acceptanceCriteria: pickString(f, 'Microsoft.VSTS.Common.AcceptanceCriteria'),
        assignedTo: pickAssignedTo(f),
        tags: tagsRaw.length > 0 ? tagsRaw.split(';').map((t: string) => t.trim()).filter(Boolean) : [],
        changedDateMs: Number.isFinite(changedDateMs) ? changedDateMs : 0,
        fields: f,
    };
}

function pickString(f: Record<string, unknown>, key: string): string | undefined {
    const v = f[key];
    return typeof v === 'string' ? v : undefined;
}

function pickNumber(f: Record<string, unknown>, key: string): number | undefined {
    const v = f[key];
    return typeof v === 'number' ? v : undefined;
}

function pickAssignedTo(f: Record<string, unknown>): string | undefined {
    const a = f['System.AssignedTo'];
    if (typeof a === 'string') return a;
    if (a && typeof a === 'object') {
        const disp = (a as any).displayName;
        return typeof disp === 'string' ? disp : undefined;
    }
    return undefined;
}

/**
 * ADO test-case steps are stored as an XML blob inside a single field. Parse
 * the simplest common shape: `<steps id="0" last="N"><step .../></steps>` with
 * two `<parameterizedString>` children per step (action + expected).
 */
function parseTestSteps(xml: string | undefined): AdoTestStep[] {
    if (!xml) return [];
    const stepMatches = xml.match(/<step\b[^>]*>[\s\S]*?<\/step>/g) ?? [];
    const out: AdoTestStep[] = [];
    for (const s of stepMatches) {
        const ps = Array.from(s.matchAll(/<parameterizedString[^>]*>([\s\S]*?)<\/parameterizedString>/g));
        const action = ps[0] ? decodeStepText(ps[0][1]) : '';
        const expected = ps[1] ? decodeStepText(ps[1][1]) : '';
        out.push({ action, expectedResult: expected });
    }
    return out;
}

function buildStepsXml(steps: AdoTestStep[]): string {
    if (steps.length === 0) return '';
    const stepEls = steps.map((s, i) => {
        const id = i + 2; // ADO steps are 1-indexed but the container's id is 1
        return `<step id="${id}" type="ActionStep">` +
            `<parameterizedString isformatted="true">${escapeStepText(s.action)}</parameterizedString>` +
            `<parameterizedString isformatted="true">${escapeStepText(s.expectedResult)}</parameterizedString>` +
            `<description/></step>`;
    }).join('');
    return `<steps id="0" last="${steps.length + 1}">${stepEls}</steps>`;
}

/**
 * Step text needs escaping TWICE, because `isformatted="true"` means ADO parses
 * the element's decoded content as HTML:
 *
 *   literal text   `login as "<userName>"`
 *   -> HTML escape `login as "&lt;userName&gt;"`
 *   -> XML escape  `login as &quot;&amp;lt;userName&amp;gt;&quot;`
 *   -> XML decode  `login as "&lt;userName&gt;"`
 *   -> HTML render `login as "<userName>"`     <-- what the tester should see
 *
 * Escaping only once (the old behaviour) left `&lt;userName&gt;` in the XML,
 * which decodes to a literal `<userName>` in the HTML layer — the browser then
 * treats it as an unknown tag and renders nothing, so the step showed up in ADO
 * as `login as ""`. Any step text containing < or > was silently eaten.
 */
function escapeStepText(s: string): string {
    return escapeXml(escapeHtmlText(s));
}

function escapeHtmlText(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function escapeXml(s: string): string {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function stripHtml(s: string): string {
    return s.replace(/<[^>]+>/g, '');
}

/**
 * Inverse of {@link escapeStepText}. The XML parse has already happened by the
 * time we hold this string, so what remains is the HTML layer: strip real markup
 * (ADO wraps step text in <P>/<DIV>), then decode entities once.
 *
 * This has to mirror the writer exactly. It previously only ran stripHtml, which
 * threw away any literal `<...>` in the text and never decoded entities — so a
 * step written as `a &amp; b` read back as `a &amp; b` instead of `a & b` and
 * compared unequal to the composed text on every run. That made diffTestCase
 * report 'steps' drift permanently, which is why a re-publish of unchanged
 * content still listed every case as updated.
 */
function decodeStepText(s: string): string {
    return decodeHtmlEntities(stripHtml(s)).trim();
}

function decodeHtmlEntities(s: string): string {
    return s
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&'); // last — otherwise &amp;lt; would decode twice
}

function flattenClassification(root: any, projectName: string): string[] {
    const out: string[] = [];
    walk(root, `${projectName}`);
    return out;

    function walk(node: any, prefix: string): void {
        if (!node) return;
        out.push(prefix);
        if (Array.isArray(node.children)) {
            for (const child of node.children) {
                walk(child, `${prefix}\\${child.name}`);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Plan + suite raw-response mappers (testplan REST v7.1).
// ADO's shape shifts across API versions and sub-endpoints — keep parsing
// tolerant + only pull the fields we actually need.
// ---------------------------------------------------------------------------

function testPlanFromRaw(raw: any): AdoTestPlan {
    return {
        id: Number(raw?.id ?? 0),
        name: String(raw?.name ?? ''),
        areaPath: typeof raw?.areaPath === 'string' ? raw.areaPath : undefined,
        iterationPath: typeof raw?.iteration === 'string' ? raw.iteration :
                       (typeof raw?.iterationPath === 'string' ? raw.iterationPath : undefined),
        rootSuiteId: planFieldRootSuiteId(raw),
    };
}

function planFieldRootSuiteId(raw: any): number | undefined {
    // Two spellings appear across versions — check both.
    if (raw && raw.rootSuite && raw.rootSuite.id !== undefined) return Number(raw.rootSuite.id);
    if (raw && raw.testCasesCount !== undefined && raw.rootSuiteId !== undefined) return Number(raw.rootSuiteId);
    if (raw && raw.rootSuiteId !== undefined) return Number(raw.rootSuiteId);
    return undefined;
}

function testSuiteFromRaw(raw: any, planId: number): AdoTestSuite {
    return {
        id: Number(raw?.id ?? 0),
        name: String(raw?.name ?? ''),
        planId,
        parentSuiteId: raw?.parentSuite && raw.parentSuite.id !== undefined
            ? Number(raw.parentSuite.id)
            : undefined,
        suiteType: typeof raw?.suiteType === 'string' ? raw.suiteType : undefined,
    };
}

function briefError(data: any): string {
    if (typeof data === 'string') return data.slice(0, 200);
    if (data && typeof data.message === 'string') return data.message.slice(0, 200);
    try { return JSON.stringify(data).slice(0, 200); } catch { return '<unrenderable>'; }
}

/**
 * Resolve proxy from explicit config OR standard `HTTPS_PROXY`/`ADO_PROXY_*` env vars.
 * Implements HTTP CONNECT tunnelling to reach HTTPS origins through an HTTP forward
 * proxy — the common corporate-proxy setup on VDIs — with zero npm dependencies.
 * SOCKS is out of scope; that needs a real proxy-agent library.
 */
/**
 * Local truthy-flag parser — accepts native booleans, numbers, or the strings
 * `"true"|"yes"|"1"|"on"|"y"` (case-insensitive). Kept inline here so the
 * adapter has no dependency on the config module (avoids a require cycle).
 * Matches `parseTruthyFlag` in `../config/CSMcpConfig.ts` — keep them in sync
 * if the accepted lenient forms ever change.
 */
function parseTruthyFlagLocal(value: unknown): boolean {
    if (value === undefined || value === null) return false;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    const normalized = String(value).trim().toLowerCase();
    return normalized === 'true' || normalized === 'yes' || normalized === '1' || normalized === 'on' || normalized === 'y';
}

function resolveProxyAgent(explicit: AdoProxyConfig | undefined): https.Agent | undefined {
    let host: string | undefined;
    let port: number | undefined;
    let auth: string | undefined;
    if (explicit && explicit.enabled && explicit.protocol !== 'https') {
        host = explicit.host;
        port = explicit.port;
        if (explicit.auth) auth = `${explicit.auth.username}:${explicit.auth.password}`;
    } else {
        // Env fallbacks — checked in order:
        //   1. HTTPS_PROXY / https_proxy / ADO_PROXY_URL — the URL form
        //      common in npm/pip/curl tooling
        //   2. ADO_PROXY_HOST + ADO_PROXY_PORT — the split form the CS
        //      framework uses in config/global.env; matches CSADOClient's
        //      legacy convention so consumers with existing docs Just Work
        const envProxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.ADO_PROXY_URL;
        if (envProxy) {
            try {
                const u = new URL(envProxy);
                host = u.hostname;
                port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
                if (u.username) auth = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password ?? '')}`;
            } catch { /* malformed proxy URL — fall through to split-env form */ }
        }
        if (!host || !port) {
            const envHost = process.env.ADO_PROXY_HOST?.trim();
            const envPortRaw = process.env.ADO_PROXY_PORT?.trim();
            const envPort = envPortRaw && /^\d+$/.test(envPortRaw) ? Number(envPortRaw) : undefined;
            const envEnabledRaw = process.env.ADO_PROXY_ENABLED?.trim();
            // ADO_PROXY_ENABLED absent + HOST/PORT set = intent-signal-on.
            // ADO_PROXY_ENABLED present = it decides (lenient parse: "true",
            // "yes", "1", "on" → true; anything else → false).
            const envEnabled = envEnabledRaw !== undefined && envEnabledRaw !== ''
                ? parseTruthyFlagLocal(envEnabledRaw)
                : true;
            if (envHost && envPort && envEnabled) {
                host = envHost;
                port = envPort;
                // Auth gate — mirrors JSON config's `authRequired`. Absent env
                // = auto-include auth when username+password are both set (back
                // compat). Present env = it decides.
                const envAuthReqRaw = process.env.ADO_PROXY_AUTH_REQUIRED?.trim();
                const envUser = process.env.ADO_PROXY_USERNAME?.trim();
                const envPass = process.env.ADO_PROXY_PASSWORD?.trim();
                const authRequired = envAuthReqRaw !== undefined && envAuthReqRaw !== ''
                    ? parseTruthyFlagLocal(envAuthReqRaw)
                    : !!(envUser && envPass);
                if (authRequired && envUser && envPass) auth = `${envUser}:${envPass}`;
            }
        }
    }
    if (!host || !port) return undefined;
    return new HttpsConnectProxyAgent({ proxyHost: host, proxyPort: port, proxyAuth: auth });
}

/**
 * Custom https.Agent that tunnels HTTPS connections through an HTTP CONNECT proxy.
 * Node's built-in `https.Agent` won't do this on its own — you'd normally reach for
 * `https-proxy-agent` on npm. This implementation is ~40 lines, zero deps, and
 * covers the corporate-proxy VDI case.
 */
class HttpsConnectProxyAgent extends https.Agent {
    private readonly proxyHost: string;
    private readonly proxyPort: number;
    private readonly proxyAuth?: string;

    constructor(opts: { proxyHost: string; proxyPort: number; proxyAuth?: string }) {
        super({ keepAlive: true });
        this.proxyHost = opts.proxyHost;
        this.proxyPort = opts.proxyPort;
        this.proxyAuth = opts.proxyAuth;
    }

    createConnection(reqOpts: any, cb?: (err: Error | null, socket: any) => void): any {
        // Node's Agent.createConnection callback type varies across versions; loosen
        // signature here — the runtime contract is (err | null, socket) which we honour.
        const done = cb ?? (() => { /* Node <= 16 sometimes calls without cb */ });
        const targetHost = String(reqOpts.hostname ?? reqOpts.host);
        const targetPort = Number(reqOpts.port ?? 443);
        // 1. Open a TCP connection to the proxy.
        const proxySocket = net.connect(this.proxyPort, this.proxyHost, () => {
            // 2. Send CONNECT request.
            const authHeader = this.proxyAuth
                ? `\r\nProxy-Authorization: Basic ${Buffer.from(this.proxyAuth).toString('base64')}`
                : '';
            proxySocket.write(
                `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
                `Host: ${targetHost}:${targetPort}${authHeader}\r\n` +
                `\r\n`,
            );
        });
        let buf = '';
        const onData = (chunk: Buffer) => {
            buf += chunk.toString('utf-8');
            if (buf.indexOf('\r\n\r\n') < 0) return;
            proxySocket.removeListener('data', onData);
            // 3. Verify 200 OK.
            const status = buf.split('\r\n')[0];
            if (!/^HTTP\/1\.[01] 200/.test(status)) {
                proxySocket.destroy();
                done(new Error(`proxy CONNECT failed: ${status}`), null);
                return;
            }
            // 4. Upgrade to TLS over the tunnelled socket.
            const tlsSocket = tls.connect({
                socket: proxySocket,
                host: targetHost,
                servername: targetHost,
                ALPNProtocols: ['http/1.1'],
            });
            tlsSocket.on('secureConnect', () => done(null, tlsSocket));
            tlsSocket.on('error', (err) => done(err, null));
        };
        proxySocket.on('data', onData);
        proxySocket.on('error', (err) => done(err, null));
        // Return a stub — Node's agent flow accepts callback-driven creation.
        return undefined as any;
    }
}
void http; // reserved for future non-TLS pass-through (never happens in ADO)

// ---------------------------------------------------------------------------
// Config helper — resolves org/project/PAT from explicit input, then config
// manager, then process.env. Mirrors the pattern the existing MCP tools use.
// ---------------------------------------------------------------------------

/**
 * Build an `AdoConfig` from partial input. Missing fields are resolved via
 * `CSConfigurationManager` (if available) then `process.env` (`ADO_ORGANIZATION`,
 * `ADO_PROJECT`, `ADO_PAT`). Throws with a specific missing-field list if any
 * required field is still absent — the same error shape the pre-existing MCP
 * tools throw, so consumers get consistent messages.
 */
export function resolveAdoConfig(partial: Partial<AdoConfig> = {}): AdoConfig {
    const organization = partial.organization || readConfigKey('ADO_ORGANIZATION');
    const project = partial.project || readConfigKey('ADO_PROJECT');
    const personalAccessToken = partial.personalAccessToken || readConfigKey('ADO_PAT');
    const baseUrl = partial.baseUrl || readConfigKey('ADO_ORGANIZATION_URL') || 'https://dev.azure.com';

    const missing: string[] = [];
    if (!organization) missing.push('organization (ADO_ORGANIZATION)');
    if (!project) missing.push('project (ADO_PROJECT)');
    if (!personalAccessToken) missing.push('personalAccessToken (ADO_PAT)');
    if (missing.length > 0) {
        throw new Error(
            `CSAdoAdapter: missing required ADO configuration: ${missing.join(', ')}. ` +
            'Provide via constructor arg, project .env, or process env vars.',
        );
    }
    return { organization, project, personalAccessToken, baseUrl };
}

function readConfigKey(key: string): string {
    try {
        const { CSConfigurationManager } = require('../../../core/CSConfigurationManager');
        const val = CSConfigurationManager.getInstance().get(key, '');
        if (val && typeof val === 'string' && val.trim().length > 0) return val.trim();
    } catch { /* config manager not initialised in test contexts — fall through */ }
    const env = process.env[key];
    return typeof env === 'string' ? env.trim() : '';
}
