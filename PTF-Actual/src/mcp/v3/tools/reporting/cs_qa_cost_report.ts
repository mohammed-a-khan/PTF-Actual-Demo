/**
 * cs_qa_cost_report — histogram of per-tool + per-workflow token spend from
 * .cct-qa/cost.jsonl.
 *
 * Reads the cost journal the interceptor writes on every tool call. Groups
 * by tool name (default) or by prompt-file/workflow (if the journal entries
 * carry a `workflow` field — currently only session-level totals). Returns
 * top-N by total tokens spent + a summary.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { JOURNAL_FILES } from '../../constants';

const InputSchema = z.object({
    /** How far back to read. Default: whole file. */
    sinceIso: z.string().optional().describe('Only include cost entries with ts >= this ISO timestamp.'),
    /** How many top spenders to return. */
    topN: z.number().int().min(1).max(50).optional().default(10),
    /** Grouping. Default per-tool. */
    groupBy: z.enum(['tool', 'result']).optional().default('tool'),
}).strict();
type Input = z.infer<typeof InputSchema>;

const BucketSchema = z.object({
    key: z.string(),
    callCount: z.number().int(),
    totalTokens: z.number().int(),
    avgTokensPerCall: z.number(),
    totalPayloadBytes: z.number().int(),
});

const OutputSchema = z.object({
    journalPath: z.string(),
    exists: z.boolean(),
    entryCount: z.number().int(),
    windowStart: z.string().optional(),
    windowEnd: z.string().optional(),
    groupBy: z.enum(['tool', 'result']),
    buckets: z.array(BucketSchema),
    grandTotalTokens: z.number().int(),
    note: z.string().optional(),
});
type Output = z.infer<typeof OutputSchema>;

interface CostRow {
    ts: string;
    tool: string;
    tokensEst: number;
    payloadBytes: number;
    result?: string;
}

registerTool<Input, Output>({
    name: 'cs_qa_cost_report',
    description: 'Aggregate token spend from .cct-qa/cost.jsonl by tool (default) or result. Returns top-N by totalTokens plus grandTotal. Read-only — always safe to invoke.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'meta',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const journalPath = path.join(env.journalDir, JOURNAL_FILES.cost);
        if (!fs.existsSync(journalPath)) {
            return {
                journalPath, exists: false, entryCount: 0,
                groupBy: input.groupBy ?? 'tool',
                buckets: [], grandTotalTokens: 0,
                note: `No cost journal at ${journalPath}. Run at least one tool via the interceptor first.`,
            };
        }
        const raw = fs.readFileSync(journalPath, 'utf-8').split('\n').filter(Boolean);
        const since = input.sinceIso ? Date.parse(input.sinceIso) : 0;
        const rows: CostRow[] = [];
        for (const line of raw) {
            try {
                const entry = JSON.parse(line) as CostRow;
                if (since && Date.parse(entry.ts) < since) continue;
                rows.push(entry);
            } catch { /* skip malformed */ }
        }
        if (rows.length === 0) {
            return {
                journalPath, exists: true, entryCount: 0,
                groupBy: input.groupBy ?? 'tool',
                buckets: [], grandTotalTokens: 0,
                note: input.sinceIso ? `No entries at or after ${input.sinceIso}.` : 'Journal exists but is empty.',
            };
        }

        const groupBy = input.groupBy ?? 'tool';
        const map = new Map<string, { calls: number; tokens: number; bytes: number }>();
        for (const r of rows) {
            const key = groupBy === 'tool' ? r.tool : (r.result || 'unknown');
            const cur = map.get(key) || { calls: 0, tokens: 0, bytes: 0 };
            cur.calls += 1;
            cur.tokens += r.tokensEst || 0;
            cur.bytes += r.payloadBytes || 0;
            map.set(key, cur);
        }
        const buckets = Array.from(map.entries())
            .map(([key, v]) => ({
                key,
                callCount: v.calls,
                totalTokens: v.tokens,
                avgTokensPerCall: Math.round(v.tokens / v.calls),
                totalPayloadBytes: v.bytes,
            }))
            .sort((a, b) => b.totalTokens - a.totalTokens)
            .slice(0, input.topN ?? 10);

        const grandTotalTokens = rows.reduce((sum, r) => sum + (r.tokensEst || 0), 0);
        const windowStart = rows[0].ts;
        const windowEnd = rows[rows.length - 1].ts;

        return {
            journalPath, exists: true, entryCount: rows.length,
            windowStart, windowEnd,
            groupBy, buckets, grandTotalTokens,
        };
    },
});
