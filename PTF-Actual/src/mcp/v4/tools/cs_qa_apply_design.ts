import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { assertPhaseAllows, mutateRunState, readRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { DesignSchema } from '../design/design-schema';
import { checkCoverage } from '../design/coverage-check';
import type { RequirementsDoc } from '../ingestors/types';

const InputSchema = z.object({
    runId: z.string().min(4),
    design: DesignSchema,
    /** Free-text reasoning about the choices — logged to audit + surfaces in report. */
    reasoning: z.string().min(20).max(2000).optional(),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.discriminatedUnion('accepted', [
    z.object({
        accepted: z.literal(true),
        runId: z.string(),
        phase: z.string(),
        scenarioCount: z.number().int(),
        pageCount: z.number().int(),
        screenSpecCount: z.number().int(),
        acCoverage: z.object({
            total: z.number(),
            covered: z.number(),
        }),
        artifactRelPath: z.string(),
        next: z.string(),
    }),
    z.object({
        accepted: z.literal(false),
        runId: z.string(),
        phase: z.string(),
        rejections: z.array(z.object({
            kind: z.string(),
            detail: z.string(),
        })),
        hint: z.string(),
    }),
]);
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_apply_design',
    description: 'Validate + persist a model-produced Design object. Enforces AC-coverage (every AC has ≥1 scenario), page-reference consistency, and schema conformance. On acceptance, transitions phase to "designed" and returns the next step. On rejection, returns structured errors for the model to correct and retry.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'model-agentic-apply',
    requiresPhase: ['designing', 'ingested'],
    maxOutputBytes: 4096,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const state = await readRunState(input.runId, ctx.csQaPaths);
        assertPhaseAllows(state, ['designing', 'ingested'], 'cs_qa_apply_design');

        // Load requirements to check coverage
        const reqArtifact = state.artifacts.find((a) => a.tags.includes('requirements'));
        if (!reqArtifact) {
            throw new Error('No requirements artifact found on this run.');
        }
        const reqAbs = path.join(runDir(input.runId, ctx.csQaPaths), reqArtifact.relPath);
        const docs = JSON.parse(fs.readFileSync(reqAbs, 'utf-8')) as RequirementsDoc[];

        // Cross-check sourceId matches run
        const primaryDocId = docs[0]?.id;
        if (primaryDocId && input.design.sourceId !== primaryDocId) {
            return {
                accepted: false,
                runId: input.runId,
                phase: state.phase,
                rejections: [{
                    kind: 'source-id-mismatch',
                    detail: `Design sourceId '${input.design.sourceId}' does not match run sourceId '${primaryDocId}'`,
                }],
                hint: `Set design.sourceId to '${primaryDocId}' and re-submit.`,
            };
        }

        // Coverage + consistency
        const issues = checkCoverage(input.design, docs);
        if (issues.length > 0) {
            return {
                accepted: false,
                runId: input.runId,
                phase: state.phase,
                rejections: issues.slice(0, 20),
                hint: `Fix each rejection and re-submit the design. Coverage is a hard rule — every AC must have ≥1 scenario, and every scenario must reference declared pages.`,
            };
        }

        // Persist as artifact
        const artifactRel = 'artifacts/design.json';
        const artifactAbs = path.join(runDir(input.runId, ctx.csQaPaths), artifactRel);
        fs.mkdirSync(path.dirname(artifactAbs), { recursive: true });
        fs.writeFileSync(artifactAbs, JSON.stringify(input.design, null, 2), 'utf-8');

        await mutateRunState(input.runId, (s) => {
            s.phase = 'designed';
            s.artifacts.push({
                kind: 'design',
                relPath: artifactRel,
                createdIso: new Date().toISOString(),
                sizeBytes: fs.statSync(artifactAbs).size,
                tags: ['design'],
            });
            s.resumeHint = 'Design accepted. Call cs_qa_snapshot_screen for each screen the design declares.';
        }, ctx.csQaPaths);

        await ctx.audit.append(input.runId, {
            ts: new Date().toISOString(),
            runId: input.runId,
            kind: 'verify.accept',
            nodeId: `cs_qa_apply_design#${ctx.invocationId}`,
            output: { scenarioCount: input.design.scenarios.length, pageCount: input.design.pages.length },
            reasoning: input.reasoning ?? input.design.designReasoning,
        });

        const allAcs = new Set<number>();
        for (const d of docs) for (const ac of d.acceptanceCriteria) allAcs.add(ac.number);
        const coveredAcs = new Set<number>();
        for (const s of input.design.scenarios) for (const n of s.acNumbers) coveredAcs.add(n);

        return {
            accepted: true,
            runId: input.runId,
            phase: 'designed',
            scenarioCount: input.design.scenarios.length,
            pageCount: input.design.pages.length,
            screenSpecCount: input.design.pages.reduce((sum, p) => sum + p.screens.length, 0),
            acCoverage: {
                total: allAcs.size,
                covered: coveredAcs.size,
            },
            artifactRelPath: artifactRel,
            next: 'Call cs_qa_snapshot_screen for each screen declared in design.pages[].screens[]. Use one snapshot call per screen (with preSteps for post-save tabs).',
        };
    },
});
