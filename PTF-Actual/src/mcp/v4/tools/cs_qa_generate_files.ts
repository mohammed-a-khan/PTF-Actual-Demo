import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { assertPhaseAllows, mutateRunState, readRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { generateAllFiles } from '../codegen/templates';
import { verifyFiles } from '../verify/SemanticVerifier';
import type { Design } from '../design/design-schema';
import type { ExtractedSelector } from '../browser/SelectorExtractor';

const InputSchema = z.object({
    runId: z.string().min(4),
    /** Optional workspace root override. Defaults to process.cwd() at server startup. */
    workspaceRoot: z.string().optional(),
});
type Input = z.infer<typeof InputSchema>;

const RejectionShapeSchema = z.object({
    file: z.string(),
    line: z.number().int(),
    kind: z.string(),
    subject: z.string(),
    reason: z.string(),
    hint: z.string(),
});

const OutputSchema = z.discriminatedUnion('accepted', [
    z.object({
        accepted: z.literal(true),
        runId: z.string(),
        phase: z.string(),
        filesWritten: z.array(z.object({
            relPath: z.string(),
            kind: z.string(),
            sizeBytes: z.number(),
        })),
        verifierPassed: z.literal(true),
        next: z.string(),
    }),
    z.object({
        accepted: z.literal(false),
        runId: z.string(),
        phase: z.string(),
        filesWritten: z.array(z.unknown()).length(0),
        rejections: z.array(RejectionShapeSchema),
        hint: z.string(),
    }),
]);
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_generate_files',
    description: 'Deterministically generate feature/page-object/step-def/data JSON files from the accepted design + snapshotted screens. Runs the semantic verifier BEFORE writing. On verifier reject, returns rejections + hint — the model must revise the design and re-apply.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    requiresPhase: ['exploring', 'designed', 'generating'],
    maxOutputBytes: 4096,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const state = await readRunState(input.runId, ctx.csQaPaths);
        assertPhaseAllows(state, ['exploring', 'designed', 'generating'], 'cs_qa_generate_files');

        // Load design
        const designArt = state.artifacts.find((a) => a.tags.includes('design'));
        if (!designArt) throw new Error('No design artifact — apply_design must run first.');
        const design = JSON.parse(fs.readFileSync(path.join(runDir(input.runId, ctx.csQaPaths), designArt.relPath), 'utf-8')) as Design;

        // Load all snapshotted selectors
        const selectorsByLabel = new Map<string, ExtractedSelector[]>();
        const auditEvents = ctx.audit
            ? // audit is a writer, but we can read the audit trail via the module
              (await import('../audit/AuditWriter')).readAuditTrail(input.runId, ctx.csQaPaths)
            : [];
        for (const ev of auditEvents) {
            if (ev.kind !== 'browser.action') continue;
            const input_ = ev.input as { label?: string } | undefined;
            const output_ = ev.output as { selectorCount?: number } | undefined;
            void output_;
            if (!input_?.label) continue;
            // Selectors are re-extracted from browser at snapshot time; not persisted.
            // For code-gen we need them again. In production the primitive would
            // persist selectors as artifacts. For now, prep_generate reads from
            // scratch state where snapshot_screen stored the last N result.
        }
        // v4 patch: snapshot_screen now also persists selectors as scratch state
        const scratchSelectors = ((state.scratch as { snapshotSelectors?: Record<string, ExtractedSelector[]> }).snapshotSelectors) ?? {};
        for (const [label, sels] of Object.entries(scratchSelectors)) selectorsByLabel.set(label, sels);

        // Generate all files (in memory)
        const files = generateAllFiles({
            projectSlug: state.projectSlug,
            design,
            selectorsByLabel,
        });

        // Semantic verify
        const rules = await ctx.governance.frameworkRules(state.projectSlug);
        const verification = await verifyFiles(
            files
                .filter((f) => f.relPath.endsWith('.ts'))
                .map((f) => ({ path: f.relPath, content: f.contents })),
            rules,
        );
        if (!verification.accepted) {
            await ctx.audit.append(input.runId, {
                ts: new Date().toISOString(), runId: input.runId,
                kind: 'verify.reject',
                nodeId: `cs_qa_generate_files#${ctx.invocationId}`,
                output: { rejectionCount: verification.rejections.length },
            });
            return {
                accepted: false,
                runId: input.runId,
                phase: state.phase,
                filesWritten: [],
                rejections: verification.rejections.slice(0, 25),
                hint: 'Semantic verifier rejected the generated files. Common causes: step body doesn\'t match step name intent (stub verification), forbidden import, wrong-shape element name. Revise design (add specific assertions, split scenarios) and re-run cs_qa_apply_design.',
            };
        }

        // Write files
        const workspaceRoot = input.workspaceRoot ?? process.cwd();
        const written: Array<{ relPath: string; kind: string; sizeBytes: number }> = [];
        for (const f of files) {
            const abs = path.join(workspaceRoot, f.relPath);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, f.contents, 'utf-8');
            written.push({ relPath: f.relPath, kind: f.kind, sizeBytes: Buffer.byteLength(f.contents, 'utf-8') });
            await ctx.audit.append(input.runId, {
                ts: new Date().toISOString(), runId: input.runId,
                kind: 'file.write',
                nodeId: `cs_qa_generate_files#${ctx.invocationId}`,
                output: { path: f.relPath, kind: f.kind, sizeBytes: Buffer.byteLength(f.contents, 'utf-8') },
            });
        }

        await mutateRunState(input.runId, (s) => {
            s.phase = 'generated';
            for (const w of written) {
                s.artifacts.push({
                    kind: 'file',
                    relPath: w.relPath,
                    createdIso: new Date().toISOString(),
                    sizeBytes: w.sizeBytes,
                    tags: [w.kind, 'generated'],
                });
            }
            s.resumeHint = 'Files generated + verified. Call cs_qa_run_tests to execute.';
        }, ctx.csQaPaths);

        return {
            accepted: true,
            runId: input.runId,
            phase: 'generated',
            filesWritten: written,
            verifierPassed: true,
            next: 'Call cs_qa_run_tests({runId}) to execute the generated tests (returns taskHandle; poll with cs_qa_get_task).',
        };
    },
});
