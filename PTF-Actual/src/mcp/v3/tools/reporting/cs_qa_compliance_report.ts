/**
 * cs_qa_compliance_report — weekly compliance digest from .cct-qa/*.jsonl.
 *
 * Aggregates:
 *   - audit.jsonl        — total tool calls, error/refused/truncated rates
 *   - cost.jsonl         — tokens spent
 *   - security.jsonl     — secret-scanner warnings + prompt-injection blocks
 *   - heal-attempts.jsonl — heal loops attempted, green vs unresolved
 *   - db.jsonl           — DB queries executed (all SELECT — never mutations)
 *   - pr-review.jsonl    — PR audits emitted (Phase 6+ populated by pr-auditor)
 *
 * Output shape suitable for a Markdown weekly report the user pastes into
 * a Slack channel or an ADO Wiki page. Read-only.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { JOURNAL_FILES } from '../../constants';

const InputSchema = z.object({
    /** Only include entries with ts >= this ISO. Default: last 7 days. */
    sinceIso: z.string().optional(),
}).strict();
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    windowStart: z.string(),
    windowEnd: z.string(),
    audit: z.object({
        totalCalls: z.number(),
        okCount: z.number(),
        errorCount: z.number(),
        refusedCount: z.number(),
        truncatedCount: z.number(),
        distinctTools: z.number(),
    }),
    cost: z.object({
        totalTokensEst: z.number(),
        topSpenders: z.array(z.object({ tool: z.string(), tokens: z.number() })),
    }),
    security: z.object({
        secretScanWarnings: z.number(),
        promptInjectionsBlocked: z.number(),
    }),
    heal: z.object({
        loopsAttempted: z.number(),
        greenCount: z.number(),
        budgetExhaustedCount: z.number(),
    }),
    db: z.object({
        queriesRun: z.number(),
        distinctEnvs: z.array(z.string()),
    }),
    prReview: z.object({
        auditsRun: z.number(),
    }),
    markdown: z.string().describe('Weekly compliance report as Markdown, ready to paste to Slack / Wiki.'),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_compliance_report',
    description: 'Weekly compliance digest — aggregates audit + cost + security + heal + db + pr-review journals into a Markdown report suitable for Slack or ADO Wiki. Default window: last 7 days.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'meta',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const since = input.sinceIso ? Date.parse(input.sinceIso) : Date.now() - 7 * 24 * 60 * 60 * 1000;
        const now = Date.now();

        const audit = readJsonl(path.join(env.journalDir, JOURNAL_FILES.audit), since);
        const cost = readJsonl(path.join(env.journalDir, JOURNAL_FILES.cost), since);
        const security = readJsonl(path.join(env.journalDir, JOURNAL_FILES.security), since);
        const heal = readJsonl(path.join(env.journalDir, JOURNAL_FILES.healAttempts), since);
        const db = readJsonl(path.join(env.journalDir, JOURNAL_FILES.db), since);
        const prReview = readJsonl(path.join(env.journalDir, JOURNAL_FILES.prReview), since);

        // Audit rollup.
        const distinctTools = new Set(audit.map((e) => e.tool as string).filter(Boolean));
        const okCount = audit.filter((e) => e.result === 'ok').length;
        const errorCount = audit.filter((e) => e.result === 'error').length;
        const refusedCount = audit.filter((e) => e.result === 'refused').length;
        const truncatedCount = audit.filter((e) => e.result === 'truncated').length;

        // Cost rollup.
        const totalTokensEst = cost.reduce((sum, e) => sum + (e.tokensEst as number || 0), 0);
        const perTool = new Map<string, number>();
        for (const e of cost) {
            const t = e.tool as string;
            perTool.set(t, (perTool.get(t) || 0) + (e.tokensEst as number || 0));
        }
        const topSpenders = Array.from(perTool.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([tool, tokens]) => ({ tool, tokens }));

        // Security rollup.
        const secretScanWarnings = security.filter((e) => e.kind === 'secret-scan-warning').length;
        const promptInjectionsBlocked = security.filter((e) => e.kind === 'prompt-injection-blocked').length;

        // Heal rollup.
        const healGreen = heal.filter((e) => e.verdict === 'green').length;
        const healExhausted = heal.filter((e) => e.verdict === 'budget-exhausted').length;

        // DB rollup.
        const dbEnvs = new Set(db.map((e) => e.env as string).filter(Boolean));

        // PR review rollup — placeholder shape until pr-auditor writes to this journal.
        const prAudits = prReview.length;

        const windowStart = new Date(since).toISOString();
        const windowEnd = new Date(now).toISOString();

        const markdown = renderMarkdown({
            windowStart, windowEnd,
            totalCalls: audit.length, okCount, errorCount, refusedCount, truncatedCount, distinctTools: distinctTools.size,
            totalTokensEst, topSpenders,
            secretScanWarnings, promptInjectionsBlocked,
            loopsAttempted: heal.length, healGreen, healExhausted,
            dbQueries: db.length, dbEnvs: Array.from(dbEnvs),
            prAudits,
        });

        return {
            windowStart, windowEnd,
            audit: { totalCalls: audit.length, okCount, errorCount, refusedCount, truncatedCount, distinctTools: distinctTools.size },
            cost: { totalTokensEst, topSpenders },
            security: { secretScanWarnings, promptInjectionsBlocked },
            heal: { loopsAttempted: heal.length, greenCount: healGreen, budgetExhaustedCount: healExhausted },
            db: { queriesRun: db.length, distinctEnvs: Array.from(dbEnvs) },
            prReview: { auditsRun: prAudits },
            markdown,
        };
    },
});

function readJsonl(filePath: string, sinceMs: number): Record<string, unknown>[] {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf-8').split('\n').filter(Boolean);
    const out: Record<string, unknown>[] = [];
    for (const line of raw) {
        try {
            const entry = JSON.parse(line) as Record<string, unknown>;
            if (typeof entry.ts === 'string' && Date.parse(entry.ts) < sinceMs) continue;
            out.push(entry);
        } catch { /* skip malformed */ }
    }
    return out;
}

interface RenderIn {
    windowStart: string; windowEnd: string;
    totalCalls: number; okCount: number; errorCount: number; refusedCount: number; truncatedCount: number; distinctTools: number;
    totalTokensEst: number; topSpenders: Array<{ tool: string; tokens: number }>;
    secretScanWarnings: number; promptInjectionsBlocked: number;
    loopsAttempted: number; healGreen: number; healExhausted: number;
    dbQueries: number; dbEnvs: string[];
    prAudits: number;
}

function renderMarkdown(d: RenderIn): string {
    const lines: string[] = [];
    lines.push(`# CS QA Compliance Report`);
    lines.push('');
    lines.push(`**Window:** ${d.windowStart} → ${d.windowEnd}`);
    lines.push('');
    lines.push(`## Audit summary`);
    lines.push(`- Total tool calls: **${d.totalCalls}** (${d.distinctTools} distinct tools)`);
    lines.push(`- OK: ${d.okCount} — Errors: ${d.errorCount} — Refused: ${d.refusedCount} — Truncated: ${d.truncatedCount}`);
    lines.push('');
    lines.push(`## Cost`);
    lines.push(`- Estimated token spend: **~${d.totalTokensEst.toLocaleString()}** tokens`);
    if (d.topSpenders.length > 0) {
        lines.push(`- Top spenders:`);
        for (const s of d.topSpenders) lines.push(`  - \`${s.tool}\` — ${s.tokens.toLocaleString()} tokens`);
    }
    lines.push('');
    lines.push(`## Security`);
    lines.push(`- Secret-scan warnings: ${d.secretScanWarnings}`);
    lines.push(`- Prompt-injection blocks: ${d.promptInjectionsBlocked}`);
    lines.push('');
    lines.push(`## Healing`);
    lines.push(`- Heal loops attempted: ${d.loopsAttempted} — Green: ${d.healGreen} — Budget-exhausted: ${d.healExhausted}`);
    lines.push('');
    lines.push(`## DB (READ-ONLY policy — all queries SELECT/WITH)`);
    lines.push(`- Queries run: ${d.dbQueries}`);
    if (d.dbEnvs.length > 0) lines.push(`- Envs: ${d.dbEnvs.join(', ')}`);
    lines.push('');
    lines.push(`## PR reviews`);
    lines.push(`- Audits run: ${d.prAudits}`);
    lines.push('');
    lines.push(`_Generated by \`cs_qa_compliance_report\`. Source journals: \`.cct-qa/\`._`);
    return lines.join('\n');
}
