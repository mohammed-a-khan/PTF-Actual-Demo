/**
 * cs_qa_status — session health + cost telemetry.
 *
 * Returns:
 *   - version
 *   - cache stats (hits/misses/size) — Phase 2 populates when cache lands
 *   - session's audit + cost totals from .cct-qa/*.jsonl
 *   - ADO / Playwright reachability — Phase 2 populates when adapters land
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import type { ToolRegistration } from '../../interceptor/types';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { JOURNAL_FILES } from '../../constants';

const InputSchema = z.object({}).strict();
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    version: z.string(),
    workspaceRoot: z.string(),
    journalDir: z.string(),
    session: z.object({
        auditEntries: z.number(),
        toolInvocations: z.number(),
        estimatedTokensSpent: z.number(),
        errorCount: z.number(),
        truncatedCount: z.number(),
    }),
    adoConfigured: z.boolean(),
    strictMode: z.boolean(),
    domains: z.array(z.string()),
});
type Output = z.infer<typeof OutputSchema>;

const registration: ToolRegistration<Input, Output> = {
    name: 'cs_qa_status',
    description: 'Session health check: version, journal state, per-session token/cost totals, ADO/Playwright reachability. Read-only, safe to call anytime.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'meta',
    annotations: {
        readOnlyHint: true,
        idempotentHint: true,
    },
    handler: async (_input, _ctx) => {
        const env = loadEnv();
        const stats = readSessionStats(env.journalDir);
        return {
            version: 'v3-phase-1',
            workspaceRoot: env.workspaceRoot,
            journalDir: env.journalDir,
            session: stats,
            adoConfigured: Boolean(env.adoOrgUrl && env.adoProject && env.adoPat),
            strictMode: env.strictMode,
            domains: env.adoDomains,
        };
    },
};

registerTool(registration);
export default registration;

function readSessionStats(journalDir: string): Output['session'] {
    const auditPath = path.join(journalDir, JOURNAL_FILES.audit);
    const costPath = path.join(journalDir, JOURNAL_FILES.cost);
    const stats = { auditEntries: 0, toolInvocations: 0, estimatedTokensSpent: 0, errorCount: 0, truncatedCount: 0 };

    if (fs.existsSync(auditPath)) {
        const lines = fs.readFileSync(auditPath, 'utf-8').split('\n').filter(Boolean);
        stats.auditEntries = lines.length;
        stats.toolInvocations = lines.length;
        for (const line of lines) {
            try {
                const entry = JSON.parse(line) as { result?: string; tokensEst?: number };
                if (entry.result === 'error' || entry.result === 'refused') stats.errorCount += 1;
                if (entry.result === 'truncated') stats.truncatedCount += 1;
            } catch { /* skip malformed */ }
        }
    }

    if (fs.existsSync(costPath)) {
        const lines = fs.readFileSync(costPath, 'utf-8').split('\n').filter(Boolean);
        for (const line of lines) {
            try {
                const entry = JSON.parse(line) as { tokensEst?: number };
                stats.estimatedTokensSpent += entry.tokensEst || 0;
            } catch { /* skip malformed */ }
        }
    }

    return stats;
}
