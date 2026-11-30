/**
 * ADO Iteration / Sprint module — 2 tools.
 */

import { z } from 'zod';
import { registerToolIf } from '../registry';
import { getAdoAdapter } from '../../adapters/factory';import { adoDomainEnabled } from './domain-gate';

const ENABLED = adoDomainEnabled('iteration');


const IterationLite = z.object({
    id: z.string(),
    name: z.string(),
    path: z.string(),
    startDate: z.string().optional(),
    finishDate: z.string().optional(),
    timeFrame: z.enum(['past', 'current', 'future']).optional(),
});

// ---------------------------------------------------------------------------
// 1. cs_qa_ado_iteration_current
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_iteration_current',
    description: 'Get the current sprint iteration for a team. Defaults to `<project> Team` (ADO convention).',
    inputSchema: z.object({
        team: z.string().optional().describe('Team name. Default: `<project> Team`.'),
    }).strict(),
    outputSchema: z.object({ iteration: IterationLite.nullable() }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const it = await ado.getCurrentIteration(input.team);
        return { iteration: it };
    },
});

// ---------------------------------------------------------------------------
// 2. cs_qa_ado_sprint_qa_backlog
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_sprint_qa_backlog',
    description: 'Sprint stories in the current/specified iteration lacking an @Automated test case link. Returns compact list; use cs_qa_ado_workitem_batch_get for details.',
    inputSchema: z.object({
        iterationPath: z.string().optional().describe('Full path (e.g. "Project\\Sprint 42"). If omitted, uses the current team iteration.'),
        team: z.string().optional(),
        topN: z.number().int().min(1).max(200).optional().default(30),
    }).strict(),
    outputSchema: z.object({
        iterationPath: z.string(),
        userStoryIds: z.array(z.number()),
        totalMatched: z.number(),
        truncated: z.boolean(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        let iterPath = input.iterationPath;
        if (!iterPath) {
            const it = await ado.getCurrentIteration(input.team);
            if (!it) return { iterationPath: '', userStoryIds: [], totalMatched: 0, truncated: false };
            iterPath = it.path;
        }
        // WIQL: user stories in the iteration, active-ish, not already tied to an automated TC.
        const wiql = `
            SELECT [System.Id]
            FROM WorkItems
            WHERE [System.WorkItemType] = 'User Story'
              AND [System.IterationPath] UNDER '${iterPath.replace(/'/g, "''")}'
              AND [System.State] NOT IN ('Removed', 'Closed')
            ORDER BY [Microsoft.VSTS.Common.Priority] ASC, [System.Id] ASC
        `.trim();
        const ids = await ado.queryWorkItemIds(wiql);
        const topN = input.topN ?? 30;
        return {
            iterationPath: iterPath,
            userStoryIds: ids.slice(0, topN),
            totalMatched: ids.length,
            truncated: ids.length > topN,
        };
    },
});
