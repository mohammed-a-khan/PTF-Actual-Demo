import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { mutateRunState, readRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { generateReport } from '../audit/ReportGenerator';

const InputSchema = z.object({
    runId: z.string().min(4),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    finalPhase: z.string(),
    reportPath: z.string(),
    summary: z.object({
        durationSec: z.number(),
        primitiveCount: z.number().int(),
        errorCount: z.number().int(),
        verifierRejections: z.number().int(),
        healingIterations: z.number().int(),
        filesWritten: z.number().int(),
        adoWrites: z.number().int(),
        costCreditsEstimate: z.number(),
    }),
    nextActions: z.array(z.string()),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_finalize_run',
    description: 'Generate the final report for a run. Reads the audit trail, produces a Markdown summary at ~/.cs-qa/runs/{runId}/report.md, transitions phase to completed. Call when the workflow is done (green tests, all TCs created, or user-decided stop).',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    maxOutputBytes: 3072,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const report = await generateReport(input.runId, ctx.csQaPaths);

        const reportRel = 'report.md';
        const reportAbs = path.join(runDir(input.runId, ctx.csQaPaths), reportRel);
        fs.writeFileSync(reportAbs, report.markdown, 'utf-8');

        const stateBefore = await readRunState(input.runId, ctx.csQaPaths);
        const finalPhase: 'completed' | 'cancelled' | 'failed' =
            stateBefore.phase === 'cancelled' ? 'cancelled'
            : stateBefore.phase === 'failed' ? 'failed'
            : 'completed';

        await mutateRunState(input.runId, (s) => {
            if (s.phase !== 'cancelled' && s.phase !== 'failed') s.phase = 'completed';
            s.artifacts.push({
                kind: 'report',
                relPath: reportRel,
                createdIso: new Date().toISOString(),
                sizeBytes: fs.statSync(reportAbs).size,
                tags: ['final-report'],
            });
        }, ctx.csQaPaths);

        const nextActions = buildNextActions(finalPhase, report);

        return {
            runId: input.runId,
            finalPhase,
            reportPath: reportAbs,
            summary: {
                durationSec: Number((report.durationMs / 1000).toFixed(1)),
                primitiveCount: report.primitiveCount,
                errorCount: report.errorCount,
                verifierRejections: report.verifierRejections,
                healingIterations: report.healingIterations,
                filesWritten: report.filesWritten.length,
                adoWrites: report.adoWrites,
                costCreditsEstimate: Number(report.costTotalCreditsEstimate.toFixed(2)),
            },
            nextActions,
        };
    },
});

function buildNextActions(
    phase: 'completed' | 'cancelled' | 'failed',
    report: { adoWrites: number; verifierRejections: number; errorCount: number; healingIterations: number; sourceKind?: string },
): string[] {
    const out: string[] = [];
    if (phase === 'cancelled') {
        out.push('Run was cancelled. Review report for what was completed before cancellation.');
        return out;
    }
    if (phase === 'failed') {
        out.push('Run failed. Review report for the failure reason and consider a new run with corrections.');
        return out;
    }
    if (report.adoWrites === 0 && report.errorCount === 0) {
        out.push('Consider calling cs_qa_write_ado_tcs({runId, planId, suiteId}) to persist the generated scenarios as ADO test cases.');
    }
    if (report.verifierRejections > 0) {
        out.push(`Semantic verifier caught ${report.verifierRejections} rejections during the run — check report for details.`);
    }
    if (report.healingIterations > 5) {
        out.push(`Run required ${report.healingIterations} healing iterations — consider adding these fixes to the learned-heals store for reuse.`);
    }
    if (out.length === 0) {
        out.push('Clean completion — review report at the returned path.');
    }
    return out;
}
