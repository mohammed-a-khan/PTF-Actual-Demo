/**
 * ADO Test Runs + Results module — 5 tools.
 *
 * Batches results in groups of 50 (ADO REST limit) via the underlying adapter.
 */

import { z } from 'zod';
import { registerToolIf } from '../registry';
import { getAdoAdapter } from '../../adapters/factory';import { adoDomainEnabled } from './domain-gate';

const ENABLED = adoDomainEnabled('test-runs');


const TestRunLite = z.object({
    id: z.number(),
    name: z.string(),
    state: z.string(),
    planId: z.number().optional(),
    startedDate: z.string().optional(),
    completedDate: z.string().optional(),
});

const TestResultLite = z.object({
    id: z.number(),
    testCaseTitle: z.string().optional(),
    outcome: z.string(),
    durationMs: z.number().optional(),
    errorMessage: z.string().optional(),
});

// ---------------------------------------------------------------------------
// 1. cs_qa_ado_testrun_create
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testrun_create',
    description: 'Create an ADO Test Run. Typically paired with a planId + pointIds pre-fetched from the suite. Returns the run in "InProgress" state ready for results to be posted.',
    inputSchema: z.object({
        name: z.string().min(1).max(255),
        planId: z.number().int().positive().optional(),
        pointIds: z.array(z.number().int().positive()).optional(),
        automated: z.boolean().optional().default(true),
        buildId: z.number().int().positive().optional(),
    }).strict(),
    outputSchema: z.object({ run: TestRunLite }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const run = await ado.createTestRun(input);
        return { run };
    },
});

// ---------------------------------------------------------------------------
// 2. cs_qa_ado_testrun_list
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testrun_list',
    description: 'List recent test runs, optionally filtered by planId. Compact projection.',
    inputSchema: z.object({
        planId: z.number().int().positive().optional(),
        topN: z.number().int().min(1).max(200).optional().default(20),
    }).strict(),
    outputSchema: z.object({
        runs: z.array(TestRunLite),
        count: z.number(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const runs = await ado.listTestRuns({ planId: input.planId, top: input.topN ?? 20 });
        return { runs, count: runs.length };
    },
});

// ---------------------------------------------------------------------------
// 3. cs_qa_ado_testresult_publish_batch
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testresult_publish_batch',
    description: 'Post per-test outcomes to an existing Test Run. ADO limits to 50 results per REST call — this tool batches server-side. Accepts up to 500 results total per invocation.',
    inputSchema: z.object({
        runId: z.number().int().positive(),
        results: z.array(z.object({
            testCaseId: z.number().int().positive().describe('ADO test case (work-item) id.'),
            outcome: z.enum(['Passed', 'Failed', 'Blocked', 'NotApplicable']),
            durationMs: z.number().int().min(0).optional(),
            errorMessage: z.string().max(4000).optional(),
            stackTrace: z.string().max(8000).optional(),
            comment: z.string().max(2000).optional(),
        })).min(1).max(500),
    }).strict(),
    outputSchema: z.object({
        runId: z.number(),
        addedCount: z.number(),
        totalRequested: z.number(),
    }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        let totalAdded = 0;
        // Batch in 50s.
        for (let i = 0; i < input.results.length; i += 50) {
            const chunk = input.results.slice(i, i + 50);
            const r = await ado.addTestResultsToRun(input.runId, chunk);
            totalAdded += r.addedCount;
        }
        return { runId: input.runId, addedCount: totalAdded, totalRequested: input.results.length };
    },
});

// ---------------------------------------------------------------------------
// 4. cs_qa_ado_testrun_complete
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testrun_complete',
    description: 'Transition a Test Run to Completed state. Call after all results are posted.',
    inputSchema: z.object({ runId: z.number().int().positive() }).strict(),
    outputSchema: z.object({ run: TestRunLite }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const run = await ado.completeTestRun(input.runId);
        return { run };
    },
});

// ---------------------------------------------------------------------------
// 5. cs_qa_ado_testresult_get
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testresult_get',
    description: 'Fetch per-result detail from a completed run. Compact projection (id, title, outcome, duration, errorMessage).',
    inputSchema: z.object({
        runId: z.number().int().positive(),
        topN: z.number().int().min(1).max(500).optional().default(50),
    }).strict(),
    outputSchema: z.object({
        runId: z.number(),
        results: z.array(TestResultLite),
        count: z.number(),
    }),
    payloadCategory: 'test-run-result',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const results = await ado.getTestResults(input.runId, { top: input.topN ?? 50 });
        return { runId: input.runId, results, count: results.length };
    },
});
