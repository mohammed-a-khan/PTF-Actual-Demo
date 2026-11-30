/**
 * cs_qa_explore — bounded state tracker for the exploratory-tester agent.
 *
 * Design mirrors cs_qa_heal_loop: NOT a state machine, just a state TRACKER.
 * The agent drives Playwright MCP for the actual navigation + interactions;
 * this tool tracks:
 *   - what has been visited (URLs + hashes)
 *   - remaining depth / width / duration budgets
 *   - flows completed so far (delegated to cs_qa_capture_flow for quality gates)
 *
 * Every call returns: nextAction guidance + remaining budgets + whether to
 * stop. Agent invokes iteratively.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';

const VisitedEntrySchema = z.object({
    url: z.string(),
    depth: z.number().int().min(0),
    tsMs: z.number().int(),
});
type VisitedEntry = z.infer<typeof VisitedEntrySchema>;

const InputSchema = z.object({
    /** Starting URL of the current exploration session. */
    startUrl: z.string().url(),
    /** Depth cap — how many clicks deep from startUrl. Default 4. */
    maxDepth: z.number().int().min(1).max(10).optional().default(4),
    /** Width cap — how many flows to attempt in one session. Default 10. */
    maxWidth: z.number().int().min(1).max(50).optional().default(10),
    /** Wall-clock cap. Default 15 min. */
    maxDurationMs: z.number().int().min(60000).max(3600000).optional().default(900000),
    /** Elapsed ms since session start (agent tracks). */
    elapsedMs: z.number().int().min(0),
    /** Everything visited so far (agent maintains + passes back). */
    visited: z.array(VisitedEntrySchema).optional().default([]),
    /** Number of flows captured + validated so far. */
    capturedFlowCount: z.number().int().min(0).optional().default(0),
    /** Current URL the agent is on. Used to compute depth. */
    currentUrl: z.string().url().optional(),
}).strict();
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    shouldStop: z.boolean(),
    reason: z.string(),
    budgetRemainingMs: z.number(),
    depthRemaining: z.number(),
    widthRemaining: z.number(),
    currentDepth: z.number(),
    nextAction: z.string().describe('Guidance for the agent — either continue exploring or wrap up.'),
    /** Suggested URL fragments to prefer next (anti-loop). */
    preferUnvisited: z.array(z.string()),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_explore',
    description: 'Bounded exploration tracker. Agent drives Playwright MCP; this tool tracks depth/width/duration budgets, returns nextAction, journals to .cct-qa/explore.jsonl.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'meta',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const maxDepth = input.maxDepth ?? 4;
        const maxWidth = input.maxWidth ?? 10;
        const budget = input.maxDurationMs ?? 900000;
        const visited = input.visited || [];
        const captured = input.capturedFlowCount || 0;

        const budgetRemainingMs = budget - input.elapsedMs;
        const widthRemaining = Math.max(0, maxWidth - captured);
        const currentDepth = input.currentUrl
            ? (visited.find((v) => v.url === input.currentUrl)?.depth ?? 0)
            : 0;
        const depthRemaining = Math.max(0, maxDepth - currentDepth);

        let shouldStop = false;
        let reason = '';
        let nextAction = '';

        if (budgetRemainingMs <= 0) {
            shouldStop = true;
            reason = `Duration budget exhausted (${input.elapsedMs}ms >= ${budget}ms).`;
            nextAction = `STOP. Ran ${visited.length} URLs, captured ${captured} flows. Emit HITL preview of results.`;
        } else if (widthRemaining === 0) {
            shouldStop = true;
            reason = `Width cap reached (${captured}/${maxWidth} flows captured).`;
            nextAction = `STOP. Emit HITL preview of ${captured} captured flows.`;
        } else if (depthRemaining === 0 && !input.currentUrl) {
            // First call — no depth issue
            nextAction = `START. Navigate to ${input.startUrl}. Take scoped browser_snapshot, identify one unvisited flow, execute it, then call cs_qa_capture_flow to validate + emit.`;
        } else {
            // Anti-loop: prefer URLs the agent hasn't visited yet.
            const visitedUrls = new Set(visited.map((v) => v.url));
            const preferUnvisited: string[] = [];
            // Nothing sophisticated — agent knows the page; we just remind it to prefer novelty.
            nextAction = `CONTINUE. Depth ${currentDepth}/${maxDepth}, width ${captured}/${maxWidth}, ${Math.round(budgetRemainingMs / 1000)}s left. `
                + (visited.length > 0
                    ? `Prefer unvisited URLs. Already visited: ${visited.slice(-5).map((v) => v.url).join(', ')}${visited.length > 5 ? ` (+${visited.length - 5} more)` : ''}.`
                    : `First iteration — navigate to ${input.startUrl}.`);
        }

        const preferUnvisited: string[] = [];

        try {
            const journalPath = path.join(env.journalDir, 'explore.jsonl');
            if (!fs.existsSync(env.journalDir)) fs.mkdirSync(env.journalDir, { recursive: true });
            fs.appendFileSync(journalPath, JSON.stringify({
                ts: new Date().toISOString(),
                startUrl: input.startUrl,
                currentUrl: input.currentUrl,
                visitedCount: visited.length,
                capturedFlowCount: captured,
                elapsedMs: input.elapsedMs,
                budgetRemainingMs,
                shouldStop,
                reason: reason || 'continue',
            }) + '\n', 'utf-8');
        } catch { /* journal write is non-fatal */ }

        void ctx;
        return {
            shouldStop,
            reason: reason || 'continue',
            budgetRemainingMs,
            depthRemaining,
            widthRemaining,
            currentDepth,
            nextAction,
            preferUnvisited,
        };
    },
});
