import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { createRunState, generateRunId, mutateRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import { RequirementsSourceSchema, type RequirementsSource } from '../ingestors/types';
import { ingest } from '../ingestors/registry';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { v4Error } from '../runtime/typed-errors';

const InputSchema = z.object({
    source: RequirementsSourceSchema,
    projectName: z.string().min(1).regex(/^[a-zA-Z0-9_.-]{1,64}$/, 'projectName must be short slug (letters/digits/_/./-)'),
    url: z.string().url().optional(),
    credentialsRef: z.string().optional(),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    phase: z.string(),
    sourceKind: z.string(),
    requirementsSummary: z.object({
        docCount: z.number().int().nonnegative(),
        acCount: z.number().int().nonnegative(),
        commentCount: z.number().int().nonnegative(),
        relationCount: z.number().int().nonnegative(),
        title: z.string().optional(),
    }),
    memoryHits: z.object({
        knownProject: z.boolean(),
        knownAppCount: z.number().int().nonnegative(),
        learnedHealCount: z.number().int().nonnegative(),
    }),
    artifactRelPath: z.string(),
    next: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_start_run',
    description: 'Start a new QA workflow run. Ingests the source (ADO work item, doc file, test plan, inline text) into a normalized requirements document, initializes the run at ~/.cs-qa/runs/{runId}/, and returns a compact summary. Call this FIRST for any workflow intent.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    maxOutputBytes: 2048,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const runId = generateRunId();
        await createRunState({
            runId,
            projectSlug: input.projectName,
            workflow: 'requirements',
            sourceKind: input.source.kind,
            sourceRef: sourceToRef(input.source),
        });

        // Overwrite ctx.runId so subsequent state mutations target the new run
        (ctx as { runId: string }).runId = runId;

        await mutateRunState(runId, (s) => { s.phase = 'ingesting'; }, ctx.csQaPaths);

        let docs;
        try {
            docs = await ingest(input.source, { workspaceRoot: process.cwd() });
        } catch (e) {
            await mutateRunState(runId, (s) => {
                s.phase = 'failed';
                s.failureReason = `Ingest failed: ${(e as Error).message}`;
            }, ctx.csQaPaths);
            throw e;
        }

        // Persist requirements as artifact
        const artifactRel = 'artifacts/requirements.json';
        const artifactAbs = path.join(runDir(runId, ctx.csQaPaths), artifactRel);
        fs.mkdirSync(path.dirname(artifactAbs), { recursive: true });
        fs.writeFileSync(artifactAbs, JSON.stringify(docs, null, 2), 'utf-8');

        // Look up project memory
        const projMem = await ctx.memory.readProject(input.projectName);
        const learnedHeals = await ctx.memory.readLearnedHeals();

        const totalAc = docs.reduce((s, d) => s + d.acceptanceCriteria.length, 0);
        const totalComments = docs.reduce((s, d) => s + d.comments.length, 0);
        const totalRelations = docs.reduce((s, d) => s + d.relations.length, 0);
        const primaryTitle = docs[0]?.title;

        await mutateRunState(runId, (s) => {
            s.phase = 'ingested';
            s.artifacts.push({
                kind: 'design',
                relPath: artifactRel,
                createdIso: new Date().toISOString(),
                sizeBytes: fs.statSync(artifactAbs).size,
                tags: ['requirements'],
            });
            s.resumeHint = 'Call cs_qa_prep_design to assemble design context.';
        }, ctx.csQaPaths);

        await ctx.audit.append(runId, {
            ts: new Date().toISOString(),
            runId,
            kind: 'file.write',
            nodeId: `cs_qa_start_run#${ctx.invocationId}`,
            output: { path: artifactRel, docCount: docs.length, acCount: totalAc },
        });

        return {
            runId,
            phase: 'ingested',
            sourceKind: input.source.kind,
            requirementsSummary: {
                docCount: docs.length,
                acCount: totalAc,
                commentCount: totalComments,
                relationCount: totalRelations,
                title: primaryTitle,
            },
            memoryHits: {
                knownProject: Boolean(projMem),
                knownAppCount: projMem?.apps.length ?? 0,
                learnedHealCount: learnedHeals.length,
            },
            artifactRelPath: artifactRel,
            next: 'Call cs_qa_prep_design({runId}) to assemble design context. The full requirements document is at the artifact path — read it via cs_qa_get_run_status if you need details.',
        };
    },
});

function sourceToRef(source: RequirementsSource): Record<string, unknown> {
    return { ...source };
}
