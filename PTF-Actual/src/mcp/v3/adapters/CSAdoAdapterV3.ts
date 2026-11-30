/**
 * v3 extension of the salvaged CSAdoAdapter.
 *
 * Adds endpoints the v3 tool surface needs that weren't on the v2 adapter:
 *   - createWorkItem (generic — any type)
 *   - batchGetWorkItems (POST /wit/workitemsbatch)
 *   - downloadAttachment (GET /wit/attachments/{guid})
 *   - getTestPlan
 *   - createTestRun / listTestRuns / completeTestRun / getTestResults
 *   - getCurrentIteration
 *
 * Reuses the protected `projectRequest` / `rawRequest` / `requireSuccess`
 * helpers from the base adapter — same PAT auth + CONNECT-tunnel proxy +
 * self-signed cert handling.
 */

import { URL } from 'url';
import {
    CSAdoAdapter,
    type AdoWorkItem,
    type AdoTestPlan,
    type AdoAttachmentRef,
} from '../../_salvage/adapters/CSAdoAdapter';

export interface AdoIteration {
    id: string;
    name: string;
    path: string;
    startDate?: string;
    finishDate?: string;
    timeFrame?: 'past' | 'current' | 'future';
}

export interface AdoTestRun {
    id: number;
    name: string;
    state: string;
    planId?: number;
    startedDate?: string;
    completedDate?: string;
}

export interface AdoTestResultDetail {
    id: number;
    testCaseTitle?: string;
    outcome: string;
    durationMs?: number;
    errorMessage?: string;
}

export interface AdoWorkItemComment {
    id: number;
    text: string;
    createdBy?: string;
    createdDateMs: number;
}

export interface AdoWorkItemRelation {
    relType: string;
    targetId?: number;
    targetUrl: string;
    comment?: string;
}

export class CSAdoAdapterV3 extends CSAdoAdapter {

    /**
     * Fetch comments on a work item (discussion thread). Returns oldest-first.
     * Uses the wit/workItems/{id}/comments preview endpoint (7.1-preview.4).
     */
    async getWorkItemComments(id: number): Promise<AdoWorkItemComment[]> {
        const r = await this.projectRequest('GET', `wit/workItems/${id}/comments`, undefined, '7.1-preview.4');
        if (r.statusCode === 404) return [];
        this.requireSuccess(r, `getWorkItemComments(${id})`);
        const arr = (r.data as { comments?: unknown[] }).comments || [];
        return arr.map(raw => {
            const d = raw as Record<string, unknown>;
            const createdBy = d.createdBy ? String((d.createdBy as { displayName: unknown }).displayName || '') : undefined;
            const createdDate = d.createdDate ? String(d.createdDate) : '';
            return {
                id: Number(d.id),
                text: stripHtml(String(d.text || '')),
                createdBy,
                createdDateMs: createdDate ? Date.parse(createdDate) : 0,
            };
        }).sort((a, b) => a.createdDateMs - b.createdDateMs);
    }

    /**
     * Fetch a work item's relations (linked items — bugs, related stories, parent, children, attachments).
     * Uses $expand=relations on the standard workitem endpoint.
     */
    async getWorkItemRelations(id: number): Promise<AdoWorkItemRelation[]> {
        const r = await this.projectRequest('GET', `wit/workitems/${id}?$expand=relations`);
        if (r.statusCode === 404) return [];
        this.requireSuccess(r, `getWorkItemRelations(${id})`);
        const rels = (r.data as { relations?: unknown[] }).relations || [];
        return rels.map(raw => {
            const d = raw as Record<string, unknown>;
            const url = String(d.url || '');
            // ADO relation URLs look like https://.../workItems/{id} — extract id
            const idMatch = /\/workItems\/(\d+)$/.exec(url);
            const attrs = (d.attributes as Record<string, unknown>) || {};
            return {
                relType: String(d.rel || ''),
                targetId: idMatch ? Number(idMatch[1]) : undefined,
                targetUrl: url,
                comment: attrs.comment ? String(attrs.comment) : undefined,
            };
        });
    }

    /** Create a work item of the given type (Bug/Task/User Story/Feature/Epic/Test Case/etc). */
    async createWorkItem(input: {
        type: string;
        title: string;
        areaPath?: string;
        iterationPath?: string;
        assignedTo?: string;
        priority?: number;
        tags?: string[];
        /** Free-form field patches: `{ 'Custom.WorkCategory': 'QA' }`. */
        fields?: Record<string, string | number | boolean>;
    }): Promise<AdoWorkItem> {
        const patch: Array<{ op: string; path: string; value: unknown }> = [
            { op: 'add', path: '/fields/System.Title', value: input.title },
        ];
        if (input.areaPath)      patch.push({ op: 'add', path: '/fields/System.AreaPath',      value: input.areaPath });
        if (input.iterationPath) patch.push({ op: 'add', path: '/fields/System.IterationPath', value: input.iterationPath });
        if (input.assignedTo)    patch.push({ op: 'add', path: '/fields/System.AssignedTo',    value: input.assignedTo });
        if (input.priority !== undefined) patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: input.priority });
        if (input.tags && input.tags.length) patch.push({ op: 'add', path: '/fields/System.Tags', value: input.tags.join('; ') });
        if (input.fields) {
            for (const [k, v] of Object.entries(input.fields)) {
                patch.push({ op: 'add', path: `/fields/${k}`, value: v });
            }
        }
        const escapedType = encodeURIComponent(`$${input.type}`);
        const r = await this.rawRequest('POST', this.projectApiUrl(`wit/workitems/${escapedType}`), patch, {
            'Content-Type': 'application/json-patch+json',
        });
        this.requireSuccess(r, `createWorkItem(${input.type})`);
        return workItemFromRawShallow(r.data);
    }

    /**
     * Batch-fetch work items by ids (up to 200 per call — ADO limit).
     * Uses POST /wit/workitemsbatch — the modern batch endpoint that returns
     * only the requested fields.
     */
    async batchGetWorkItems(ids: number[], fields?: string[]): Promise<AdoWorkItem[]> {
        if (ids.length === 0) return [];
        if (ids.length > 200) throw new Error('batchGetWorkItems: max 200 ids per call');
        const body: Record<string, unknown> = { ids };
        if (fields && fields.length) body.fields = fields;
        const r = await this.projectRequest('POST', 'wit/workitemsbatch', body);
        this.requireSuccess(r, 'batchGetWorkItems');
        const raw = (r.data as { value?: unknown[] }).value || [];
        return raw.map(workItemFromRawShallow);
    }

    /** Download attachment content by GUID. Returns null on 404. */
    async downloadAttachment(guid: string, opts: { asText?: boolean } = { asText: true }): Promise<string | Buffer | null> {
        const url = this.projectApiUrl(`wit/attachments/${guid}`);
        url.searchParams.set('download', 'true');
        const r = await this.rawRequest('GET', url);
        if (r.statusCode === 404) return null;
        this.requireSuccess(r, `downloadAttachment(${guid})`);
        if (opts.asText) return typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
        return Buffer.from(typeof r.data === 'string' ? r.data : JSON.stringify(r.data));
    }

    /** Get a single test plan by id. Returns null on 404. */
    async getTestPlan(id: number): Promise<AdoTestPlan | null> {
        const r = await this.projectRequest('GET', `testplan/plans/${id}`);
        if (r.statusCode === 404) return null;
        this.requireSuccess(r, `getTestPlan(${id})`);
        const d = r.data as Record<string, unknown>;
        return {
            id: Number(d.id),
            name: String(d.name),
            areaPath: (d.areaPath as string) || undefined,
            iterationPath: (d.iteration as string) || undefined,
            rootSuiteId: d.rootSuite ? Number((d.rootSuite as { id: number }).id) : undefined,
        };
    }

    /** Create a test run under a plan. */
    async createTestRun(input: {
        name: string;
        planId?: number;
        pointIds?: number[];
        automated?: boolean;
        buildId?: number;
    }): Promise<AdoTestRun> {
        // Per ADO REST 7.1 (validated against
        // https://learn.microsoft.com/en-us/rest/api/azure/devops/test/runs/create?view=azure-devops-server-rest-7.1):
        // ShallowReference.id is typed `string` (not number). Passing an integer
        // can 400 on strict Server builds — cast to string here.
        const body: Record<string, unknown> = {
            name: input.name,
            automated: input.automated ?? true,
        };
        if (input.planId) body.plan = { id: String(input.planId) };
        if (input.pointIds && input.pointIds.length) body.pointIds = input.pointIds;
        if (input.buildId) body.build = { id: String(input.buildId) };
        const r = await this.projectRequest('POST', 'test/runs', body);
        this.requireSuccess(r, 'createTestRun');
        return testRunFromRaw(r.data);
    }

    /** List test runs, optionally filtered by planId. */
    async listTestRuns(opts: { planId?: number; top?: number } = {}): Promise<AdoTestRun[]> {
        const url = this.projectApiUrl('test/runs');
        if (opts.planId) url.searchParams.set('planId', String(opts.planId));
        url.searchParams.set('$top', String(opts.top ?? 20));
        const r = await this.rawRequest('GET', url);
        this.requireSuccess(r, 'listTestRuns');
        const arr = (r.data as { value?: unknown[] }).value || [];
        return arr.map(testRunFromRaw);
    }

    /** Complete a test run (transition state to Completed). */
    async completeTestRun(runId: number): Promise<AdoTestRun> {
        const url = this.projectApiUrl(`test/runs/${runId}`);
        const r = await this.rawRequest('PATCH', url, { state: 'Completed' });
        this.requireSuccess(r, `completeTestRun(${runId})`);
        return testRunFromRaw(r.data);
    }

    /** Get per-result detail rows from a completed run. */
    async getTestResults(runId: number, opts: { top?: number } = {}): Promise<AdoTestResultDetail[]> {
        const url = this.projectApiUrl(`test/runs/${runId}/results`);
        if (opts.top) url.searchParams.set('$top', String(opts.top));
        const r = await this.rawRequest('GET', url);
        this.requireSuccess(r, `getTestResults(${runId})`);
        const arr = (r.data as { value?: unknown[] }).value || [];
        return arr.map((raw) => {
            const d = raw as Record<string, unknown>;
            return {
                id: Number(d.id),
                testCaseTitle: (d.testCaseTitle as string) || undefined,
                outcome: String(d.outcome || 'Unknown'),
                durationMs: d.durationInMs !== undefined ? Number(d.durationInMs) : undefined,
                errorMessage: (d.errorMessage as string) || undefined,
            };
        });
    }

    /**
     * Get the current sprint iteration for a team. `team` defaults to the
     * project's default team name (ADO convention: `<project> Team`).
     */
    async getCurrentIteration(team?: string): Promise<AdoIteration | null> {
        // Team-scoped endpoint — build path directly (project-team-scoped).
        const cfg = this.getCfgForV3();
        const teamPath = team || `${cfg.project} Team`;
        const url = new URL(`${this.getBaseUrlForV3()}/${cfg.organization}/${cfg.project}/${encodeURIComponent(teamPath)}/_apis/work/teamsettings/iterations`);
        url.searchParams.set('$timeframe', 'current');
        url.searchParams.set('api-version', '7.1');
        const r = await this.rawRequest('GET', url);
        if (r.statusCode === 404) return null;
        this.requireSuccess(r, 'getCurrentIteration');
        const arr = (r.data as { value?: unknown[] }).value || [];
        const first = arr[0] as Record<string, unknown> | undefined;
        if (!first) return null;
        const attrs = (first.attributes as Record<string, unknown>) || {};
        return {
            id: String(first.id),
            name: String(first.name),
            path: String(first.path),
            startDate: (attrs.startDate as string) || undefined,
            finishDate: (attrs.finishDate as string) || undefined,
            timeFrame: (attrs.timeFrame as 'past' | 'current' | 'future') || 'current',
        };
    }

    // ---- PR / Git additions (validated against ADO Server REST 7.1) ----

    /** List pull requests in a repo, filtered by status. */
    async listPullRequests(input: {
        repositoryId: string;
        status?: 'active' | 'abandoned' | 'completed' | 'all';
        top?: number;
    }): Promise<Array<{ id: number; title: string; status: string; sourceBranch: string; targetBranch: string; createdBy?: string }>> {
        const url = this.projectApiUrl(`git/repositories/${encodeURIComponent(input.repositoryId)}/pullrequests`);
        if (input.status) url.searchParams.set('searchCriteria.status', input.status);
        if (input.top) url.searchParams.set('$top', String(input.top));
        const r = await this.rawRequest('GET', url);
        this.requireSuccess(r, 'listPullRequests');
        const arr = (r.data as { value?: unknown[] }).value || [];
        return arr.map((raw) => {
            const d = raw as Record<string, unknown>;
            return {
                id: Number(d.pullRequestId),
                title: String(d.title || ''),
                status: String(d.status || ''),
                sourceBranch: String(d.sourceRefName || ''),
                targetBranch: String(d.targetRefName || ''),
                createdBy: d.createdBy ? String((d.createdBy as { displayName: unknown }).displayName || '') : undefined,
            };
        });
    }

    /**
     * Create a pull request. Optional workItemRefs auto-link the PR to work items.
     * Per ADO REST 7.1 Swagger: refs must be prefixed `refs/heads/<branch>`.
     */
    async createPullRequest(input: {
        repositoryId: string;
        sourceBranch: string;
        targetBranch: string;
        title: string;
        description?: string;
        workItemIds?: number[];
        isDraft?: boolean;
    }): Promise<{ id: number; url: string; sourceBranch: string; targetBranch: string }> {
        const src = input.sourceBranch.startsWith('refs/') ? input.sourceBranch : `refs/heads/${input.sourceBranch}`;
        const tgt = input.targetBranch.startsWith('refs/') ? input.targetBranch : `refs/heads/${input.targetBranch}`;
        const body: Record<string, unknown> = {
            sourceRefName: src,
            targetRefName: tgt,
            title: input.title,
            description: input.description || '',
            isDraft: input.isDraft ?? false,
        };
        if (input.workItemIds && input.workItemIds.length) {
            body.workItemRefs = input.workItemIds.map((id) => ({ id: String(id) }));
        }
        const url = this.projectApiUrl(`git/repositories/${encodeURIComponent(input.repositoryId)}/pullrequests`);
        const r = await this.rawRequest('POST', url, body);
        this.requireSuccess(r, 'createPullRequest');
        const d = r.data as Record<string, unknown>;
        return {
            id: Number(d.pullRequestId),
            url: String(d.url || ''),
            sourceBranch: String(d.sourceRefName || src),
            targetBranch: String(d.targetRefName || tgt),
        };
    }

    /** Approve (or set vote on) a PR as the current caller. vote: 10=Approve, 5=ApproveWithSuggestions, 0=NoVote, -5=WaitForAuthor, -10=Reject. */
    async setPullRequestVote(input: {
        repositoryId: string;
        pullRequestId: number;
        reviewerId: string;
        vote: 10 | 5 | 0 | -5 | -10;
    }): Promise<void> {
        const url = this.projectApiUrl(`git/repositories/${encodeURIComponent(input.repositoryId)}/pullrequests/${input.pullRequestId}/reviewers/${encodeURIComponent(input.reviewerId)}`);
        const r = await this.rawRequest('PUT', url, { vote: input.vote, id: input.reviewerId });
        this.requireSuccess(r, `setPullRequestVote(${input.pullRequestId})`);
    }

    /** Browse items under a repo path (default recursionLevel: OneLevel). */
    async browseRepoItems(input: {
        repositoryId: string;
        scopePath?: string;
        recursionLevel?: 'None' | 'OneLevel' | 'Full';
        ref?: string;
    }): Promise<Array<{ path: string; isFolder: boolean; objectId: string }>> {
        const url = this.projectApiUrl(`git/repositories/${encodeURIComponent(input.repositoryId)}/items`);
        if (input.scopePath) url.searchParams.set('scopePath', input.scopePath);
        url.searchParams.set('recursionLevel', input.recursionLevel || 'OneLevel');
        if (input.ref) {
            url.searchParams.set('versionDescriptor.version', input.ref);
            url.searchParams.set('versionDescriptor.versionType', 'branch');
        }
        const r = await this.rawRequest('GET', url);
        if (r.statusCode === 404) return [];
        this.requireSuccess(r, 'browseRepoItems');
        const arr = (r.data as { value?: unknown[] }).value || [];
        return arr.map((raw) => {
            const d = raw as Record<string, unknown>;
            return { path: String(d.path || ''), isFolder: Boolean(d.isFolder), objectId: String(d.objectId || '') };
        });
    }

    /** Create a new branch from an existing commit sha (or ref's tip). */
    async createBranch(input: {
        repositoryId: string;
        newBranchName: string;
        fromCommitSha: string;
    }): Promise<{ ref: string; objectId: string }> {
        const newRef = input.newBranchName.startsWith('refs/') ? input.newBranchName : `refs/heads/${input.newBranchName}`;
        const url = this.projectApiUrl(`git/repositories/${encodeURIComponent(input.repositoryId)}/refs`);
        // ADO ref-update REST: POST array of {name, oldObjectId (all zeros to create), newObjectId}
        const body = [{
            name: newRef,
            oldObjectId: '0000000000000000000000000000000000000000',
            newObjectId: input.fromCommitSha,
        }];
        const r = await this.rawRequest('POST', url, body);
        this.requireSuccess(r, 'createBranch');
        const arr = (r.data as { value?: unknown[] }).value || [];
        const first = arr[0] as Record<string, unknown> | undefined;
        if (!first || first.success === false) {
            throw new Error(`createBranch failed: ${JSON.stringify(first)}`);
        }
        return { ref: newRef, objectId: input.fromCommitSha };
    }

    /** Get the tip commit sha for a branch. Returns null if branch absent. */
    async getBranchTipSha(input: { repositoryId: string; branch: string }): Promise<string | null> {
        const branch = input.branch.replace(/^refs\/heads\//, '');
        const url = this.projectApiUrl(`git/repositories/${encodeURIComponent(input.repositoryId)}/refs`);
        url.searchParams.set('filter', `heads/${branch}`);
        const r = await this.rawRequest('GET', url);
        if (r.statusCode === 404) return null;
        this.requireSuccess(r, 'getBranchTipSha');
        const arr = (r.data as { value?: unknown[] }).value || [];
        const first = arr[0] as Record<string, unknown> | undefined;
        return first ? String(first.objectId || '') : null;
    }

    // Small accessor shims so we can build URLs from outside the base class
    // without exposing cfg publicly on the base (which the salvage guarantees
    // we don't want to change).
    private getCfgForV3(): { organization: string; project: string } {
        return (this as unknown as { cfg: { organization: string; project: string } }).cfg;
    }
    private getBaseUrlForV3(): string {
        return (this as unknown as { baseUrl: string }).baseUrl;
    }
}

function workItemFromRawShallow(raw: unknown): AdoWorkItem {
    const d = raw as Record<string, unknown>;
    const fields = (d.fields as Record<string, unknown>) || {};
    const changed = fields['System.ChangedDate'];
    const changedDateMs = typeof changed === 'string' ? Date.parse(changed) : Number(changed) || 0;
    const tagsBlob = fields['System.Tags'];
    const tags = typeof tagsBlob === 'string'
        ? tagsBlob.split(';').map((s) => s.trim()).filter(Boolean)
        : [];
    return {
        id: Number(d.id),
        type: String(fields['System.WorkItemType'] || ''),
        title: String(fields['System.Title'] || ''),
        state: String(fields['System.State'] || ''),
        description: fields['System.Description'] as string | undefined,
        acceptanceCriteria: fields['Microsoft.VSTS.Common.AcceptanceCriteria'] as string | undefined,
        assignedTo: extractAssignedToDisplay(fields['System.AssignedTo']),
        tags,
        changedDateMs,
        fields,
    };
}

function extractAssignedToDisplay(v: unknown): string | undefined {
    if (!v) return undefined;
    if (typeof v === 'string') return v;
    if (typeof v === 'object' && v !== null && 'displayName' in v) {
        return String((v as { displayName: unknown }).displayName || '');
    }
    return undefined;
}

function testRunFromRaw(raw: unknown): AdoTestRun {
    const d = raw as Record<string, unknown>;
    return {
        id: Number(d.id),
        name: String(d.name || ''),
        state: String(d.state || ''),
        planId: d.plan ? Number((d.plan as { id: number }).id) : undefined,
        startedDate: (d.startedDate as string) || undefined,
        completedDate: (d.completedDate as string) || undefined,
    };
}

// Re-export commonly needed types for convenience.
export type { AdoWorkItem, AdoTestPlan, AdoTestSuite, AdoTestCase, AdoTestStep, AdoSuiteTestCase, AdoAttachmentRef } from '../../_salvage/adapters/CSAdoAdapter';

function stripHtml(s: string): string {
    return String(s)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(li|p|div|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{2,}/g, '\n\n')
        .trim();
}
