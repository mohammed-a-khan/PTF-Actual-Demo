/**
 * ADO Defect module — 5 tools.
 *
 * Bug creation follows the HMAC preview+confirm pattern (defense-in-depth).
 * Triage + linking are direct writes (small blast radius, no HITL modal).
 */

import { z } from 'zod';
import { registerToolIf } from '../registry';
import { getAdoAdapter } from '../../adapters/factory';
import { issueToken, verifyOrThrow } from '../../hmac';
import { loadEnv } from '../../config/env';import { adoDomainEnabled } from './domain-gate';

const ENABLED = adoDomainEnabled('defects');


// ---------------------------------------------------------------------------
// 1. cs_qa_find_dupe_bug — WIQL by title similarity + tags
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_find_dupe_bug',
    description: 'Find likely duplicate bugs by title-keyword match + area/tag filters. Use BEFORE cs_qa_preview_bug to avoid duplicate filings. Returns top-N candidates with ids + titles.',
    inputSchema: z.object({
        title: z.string().min(3).describe('Bug title (or symptom keywords). First 3+ non-stopword tokens are used for the search.'),
        areaPath: z.string().optional().describe('Restrict to bugs under this area path.'),
        tags: z.array(z.string()).optional(),
        includeClosed: z.boolean().optional().default(false),
        topN: z.number().int().min(1).max(20).optional().default(5),
    }).strict(),
    outputSchema: z.object({
        candidates: z.array(z.object({ id: z.number(), title: z.string() })),
        wiqlUsed: z.string(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        // Extract keywords: split on non-word, drop stopwords, keep 3-6 longest tokens.
        const stopwords = new Set(['the', 'and', 'for', 'with', 'when', 'that', 'this', 'from', 'into', 'error', 'issue']);
        const tokens = input.title.toLowerCase().split(/\W+/)
            .filter((t) => t.length >= 3 && !stopwords.has(t))
            .sort((a, b) => b.length - a.length)
            .slice(0, 5);

        const wiqlParts: string[] = [`[System.WorkItemType] = 'Bug'`];
        if (tokens.length > 0) {
            const titleClauses = tokens.map((t) => `[System.Title] CONTAINS '${t.replace(/'/g, "''")}'`).join(' AND ');
            wiqlParts.push(`(${titleClauses})`);
        }
        if (input.areaPath) wiqlParts.push(`[System.AreaPath] UNDER '${input.areaPath.replace(/'/g, "''")}'`);
        if (input.tags && input.tags.length) {
            const tagClauses = input.tags.map((t) => `[System.Tags] CONTAINS '${t.replace(/'/g, "''")}'`).join(' AND ');
            wiqlParts.push(`(${tagClauses})`);
        }
        if (!input.includeClosed) {
            wiqlParts.push(`[System.State] NOT IN ('Closed', 'Removed', 'Resolved')`);
        }
        const wiql = `SELECT [System.Id] FROM WorkItems WHERE ${wiqlParts.join(' AND ')} ORDER BY [System.ChangedDate] DESC`;
        const ids = await ado.queryWorkItemIds(wiql);
        const topN = input.topN ?? 5;
        const limited = ids.slice(0, topN);

        // Batch-fetch titles for the candidates.
        const items = limited.length > 0 ? await ado.batchGetWorkItems(limited, ['System.Title']) : [];
        return {
            candidates: items.map((wi) => ({ id: wi.id, title: wi.title })),
            wiqlUsed: wiql,
        };
    },
});

// ---------------------------------------------------------------------------
// 2. cs_qa_preview_bug
// ---------------------------------------------------------------------------

const BugParams = z.object({
    title: z.string().min(1).max(255),
    description: z.string().min(1).max(4000),
    severity: z.enum(['1 - Critical', '2 - High', '3 - Medium', '4 - Low']).optional(),
    priority: z.number().int().min(1).max(4).optional(),
    assignedTo: z.string().optional(),
    reproSteps: z.string().max(4000).optional(),
    linkStoryId: z.number().int().positive().optional(),
    linkTestCaseId: z.number().int().positive().optional(),
});

registerToolIf(ENABLED, {
    name: 'cs_qa_preview_bug',
    description: 'Preview a bug creation. Returns preview + HMAC token (TTL 15 min). Follow up with cs_qa_confirm_bug({token, ...same params}). Run cs_qa_find_dupe_bug FIRST to avoid duplicates.',
    inputSchema: BugParams.strict(),
    outputSchema: z.object({
        preview: BugParams,
        token: z.string(),
        note: z.string(),
    }),
    payloadCategory: 'ado-write',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const token = issueToken('cs_qa_confirm_bug', input, ctx.actor, env.hmacSecret);
        return {
            preview: input,
            token,
            note: 'Review the preview. To file the bug, call cs_qa_confirm_bug with { token, ...identical params }. Token expires in 15 min.',
        };
    },
});

// ---------------------------------------------------------------------------
// 3. cs_qa_confirm_bug
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_confirm_bug',
    description: 'File a bug previously previewed via cs_qa_preview_bug. Auto-links to the parent user story and/or test case if supplied at preview time.',
    inputSchema: BugParams.extend({ token: z.string().min(1) }).strict(),
    outputSchema: z.object({
        bugId: z.number(),
        linked: z.array(z.object({ toId: z.number(), relType: z.string() })),
    }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const { token, ...rest } = input;
        verifyOrThrow(token, 'cs_qa_confirm_bug', rest, ctx.actor, env.hmacSecret);
        const ado = getAdoAdapter();
        const bugId = await ado.createBug({
            title: rest.title,
            description: rest.description,
            severity: rest.severity,
            priority: rest.priority,
            assignedTo: rest.assignedTo,
            reproSteps: rest.reproSteps,
        });
        const linked: { toId: number; relType: string }[] = [];
        if (rest.linkStoryId) {
            await ado.linkWorkItems(bugId, rest.linkStoryId, 'System.LinkTypes.Hierarchy-Reverse');
            linked.push({ toId: rest.linkStoryId, relType: 'System.LinkTypes.Hierarchy-Reverse' });
        }
        if (rest.linkTestCaseId) {
            await ado.linkWorkItems(bugId, rest.linkTestCaseId, 'Microsoft.VSTS.Common.TestedBy-Reverse');
            linked.push({ toId: rest.linkTestCaseId, relType: 'Microsoft.VSTS.Common.TestedBy-Reverse' });
        }
        return { bugId, linked };
    },
});

// ---------------------------------------------------------------------------
// 4. cs_qa_triage_bug — state transitions per triage policy
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_triage_bug',
    description: 'Apply a triage decision to a bug. Small blast radius — direct write, no HITL preview.',
    inputSchema: z.object({
        bugId: z.number().int().positive(),
        action: z.enum(['assign', 'defer', 'reopen', 'close-not-a-bug', 'close-fixed', 'close-duplicate']),
        assignTo: z.string().optional().describe('Required when action=assign.'),
        resolvedReason: z.string().optional(),
        comment: z.string().optional(),
    }).strict(),
    outputSchema: z.object({ bugId: z.number(), action: z.string(), appliedFields: z.record(z.string(), z.union([z.string(), z.number()])) }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const fields: Record<string, string | number | boolean> = {};
        switch (input.action) {
            case 'assign':
                if (!input.assignTo) throw new Error('assignTo required for action=assign');
                fields['System.State'] = 'Active';
                fields['System.AssignedTo'] = input.assignTo;
                break;
            case 'defer':
                fields['System.State'] = 'Deferred';
                break;
            case 'reopen':
                fields['System.State'] = 'Active';
                break;
            case 'close-not-a-bug':
                fields['System.State'] = 'Closed';
                fields['Microsoft.VSTS.Common.ResolvedReason'] = 'Not a bug';
                break;
            case 'close-fixed':
                fields['System.State'] = 'Closed';
                fields['Microsoft.VSTS.Common.ResolvedReason'] = 'Fixed';
                break;
            case 'close-duplicate':
                fields['System.State'] = 'Closed';
                fields['Microsoft.VSTS.Common.ResolvedReason'] = 'Duplicate';
                break;
        }
        await ado.updateWorkItem(input.bugId, fields);
        if (input.comment) await ado.addWorkItemComment(input.bugId, input.comment);
        return { bugId: input.bugId, action: input.action, appliedFields: fields as Record<string, string | number> };
    },
});

// ---------------------------------------------------------------------------
// 5. cs_qa_ado_bug_link_to_tc
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_bug_link_to_tc',
    description: 'Link a bug to a test case via TestedBy-Reverse (the standard "this bug was found by this TC" relation).',
    inputSchema: z.object({
        bugId: z.number().int().positive(),
        testCaseId: z.number().int().positive(),
        comment: z.string().optional(),
    }).strict(),
    outputSchema: z.object({ linked: z.literal(true), bugId: z.number(), testCaseId: z.number() }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        await ado.linkWorkItems(input.bugId, input.testCaseId, 'Microsoft.VSTS.Common.TestedBy-Reverse', input.comment);
        return { linked: true as const, bugId: input.bugId, testCaseId: input.testCaseId };
    },
});
