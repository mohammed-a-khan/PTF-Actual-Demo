import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { assertPhaseAllows, mutateRunState, readRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import { getAdoAdapter } from '../../v3/adapters/factory';
import { v4Error } from '../runtime/typed-errors';
import type { Design, DesignScenario } from '../design/design-schema';
import type { RequirementsDoc } from '../ingestors/types';

const InputSchema = z.object({
    runId: z.string().min(4),
    planId: z.number().int().positive(),
    suiteId: z.number().int().positive(),
    /** Skip scenario IDs (useful when a partial rerun ships only newly-green scenarios). */
    onlyScenarioIds: z.array(z.string()).optional(),
    /** Skip the confirm elicitation. False by default — governance requires confirmation. */
    skipConfirm: z.boolean().optional(),
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    runId: z.string(),
    phase: z.string(),
    planId: z.number(),
    suiteId: z.number(),
    tcsCreated: z.array(z.object({
        scenarioId: z.string(),
        testCaseId: z.number(),
        title: z.string(),
    })),
    linkedToWorkItemId: z.number().optional(),
    skipped: z.array(z.object({
        scenarioId: z.string(),
        reason: z.string(),
    })).default([]),
    next: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerPrimitive<Input, Output>({
    name: 'cs_qa_write_ado_tcs',
    description: 'Create ADO test cases from the accepted scenarios and link them to the parent work item + suite. Requires user confirmation (elicitation) before writing unless skipConfirm=true and the ambient governance allows.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'deterministic',
    requiresPhase: ['ran', 'generated', 'healing', 'writing_ado_tcs'],
    maxOutputBytes: 4096,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const state = await readRunState(input.runId, ctx.csQaPaths);
        assertPhaseAllows(state, ['ran', 'generated', 'healing', 'writing_ado_tcs'], 'cs_qa_write_ado_tcs');

        // Load design + requirements
        const designArt = state.artifacts.find((a) => a.tags.includes('design'));
        if (!designArt) throw v4Error('run-state-corrupt', 'No design artifact — apply_design must have run.', 'runId');
        const reqArt = state.artifacts.find((a) => a.tags.includes('requirements'));
        if (!reqArt) throw v4Error('run-state-corrupt', 'No requirements artifact', 'runId');

        const design = JSON.parse(fs.readFileSync(path.join(runDir(input.runId, ctx.csQaPaths), designArt.relPath), 'utf-8')) as Design;
        const reqs = JSON.parse(fs.readFileSync(path.join(runDir(input.runId, ctx.csQaPaths), reqArt.relPath), 'utf-8')) as RequirementsDoc[];
        const parentWi = state.sourceKind === 'ado-work-item' ? Number(state.sourceRef.id) : undefined;

        // Filter scenarios
        const scenarios = input.onlyScenarioIds
            ? design.scenarios.filter((s) => input.onlyScenarioIds!.includes(s.id))
            : design.scenarios;
        if (scenarios.length === 0) {
            throw v4Error('input-value', 'No scenarios to write (empty design or all filtered out)', 'onlyScenarioIds');
        }

        // Governance-gated preview + confirm
        if (!input.skipConfirm) {
            const summary = [
                `Create ${scenarios.length} ADO test cases in plan #${input.planId} / suite #${input.suiteId}${parentWi ? `, linked to work item #${parentWi}` : ''}?`,
                '',
                'First 3 titles:',
                ...scenarios.slice(0, 3).map((s, i) => `  ${i + 1}. ${s.title}`),
                scenarios.length > 3 ? `  … and ${scenarios.length - 3} more` : '',
            ].filter(Boolean).join('\n');
            await ctx.governance.checkAdoWrite(
                {
                    endpoint: `/testplan/plans/${input.planId}/suites/${input.suiteId}/TestCase`,
                    method: 'POST',
                    body: { count: scenarios.length, planId: input.planId, suiteId: input.suiteId, parentWi },
                    humanSummary: summary,
                },
                undefined,
            );
        }

        await mutateRunState(input.runId, (s) => { s.phase = 'writing_ado_tcs'; }, ctx.csQaPaths);

        const ado = getAdoAdapter();
        const created: Array<{ scenarioId: string; testCaseId: number; title: string }> = [];
        const skipped: Array<{ scenarioId: string; reason: string }> = [];

        for (const scen of scenarios) {
            try {
                const tc = await ado.createTestCase({
                    title: scen.title,
                    description: scenarioDescription(scen, reqs),
                    steps: scenarioSteps(scen),
                    tags: [scen.category.replace('@', ''), `story-${design.sourceId}`, `scenario-${scen.id}`],
                    linkedUserStoryIds: parentWi ? [parentWi] : undefined,
                });
                await ado.addTestCaseToSuite({ planId: input.planId, suiteId: input.suiteId, testCaseId: tc.id });
                created.push({ scenarioId: scen.id, testCaseId: tc.id, title: tc.title });
                await ctx.audit.append(input.runId, {
                    ts: new Date().toISOString(),
                    runId: input.runId,
                    kind: 'ado.write',
                    nodeId: `cs_qa_write_ado_tcs#${ctx.invocationId}`,
                    input: { scenarioId: scen.id, planId: input.planId, suiteId: input.suiteId },
                    output: { testCaseId: tc.id, linkedToWi: parentWi },
                });
            } catch (e) {
                skipped.push({ scenarioId: scen.id, reason: (e as Error).message });
            }
        }

        await mutateRunState(input.runId, (s) => {
            if (skipped.length === 0) s.phase = 'completed';
            for (const c of created) {
                s.artifacts.push({
                    kind: 'test-result',
                    relPath: `ado-tc/${c.testCaseId}.json`,
                    createdIso: new Date().toISOString(),
                    sizeBytes: 0,
                    tags: ['ado-tc', c.scenarioId],
                });
            }
        }, ctx.csQaPaths);

        return {
            runId: input.runId,
            phase: skipped.length === 0 ? 'completed' : 'writing_ado_tcs',
            planId: input.planId,
            suiteId: input.suiteId,
            tcsCreated: created,
            linkedToWorkItemId: parentWi,
            skipped,
            next: skipped.length === 0
                ? 'All test cases created. Call cs_qa_finalize_run to generate the report.'
                : `${created.length} succeeded, ${skipped.length} failed. Retry with onlyScenarioIds=[${skipped.map((s) => JSON.stringify(s.scenarioId)).join(',')}] after diagnosing the ADO errors.`,
        };
    },
});

function scenarioDescription(scen: DesignScenario, reqs: RequirementsDoc[]): string {
    const primary = reqs[0];
    const acRefs = scen.acNumbers.map((n) => {
        const ac = primary?.acceptanceCriteria.find((a) => a.number === n);
        return ac ? `AC ${n}: ${ac.text.slice(0, 200)}` : `AC ${n}`;
    }).join('<br>');
    return `<h3>Scenario</h3><p>${escapeHtml(scen.title)}</p>` +
        `<h3>Reasoning</h3><p>${escapeHtml(scen.reasoning)}</p>` +
        (acRefs ? `<h3>Acceptance criteria covered</h3><p>${acRefs}</p>` : '');
}

function scenarioSteps(scen: DesignScenario): Array<{ action: string; expectedResult: string }> {
    const steps: Array<{ action: string; expectedResult: string }> = [];
    for (const step of scen.steps) {
        steps.push({
            action: `${step.kind.toUpperCase()} — ${step.text}`,
            expectedResult: step.kind === 'then' ? step.text : '',
        });
    }
    for (const a of scen.assertions) {
        steps.push({
            action: `Verify ${a.element}`,
            expectedResult: `${a.mode}${a.expected !== undefined ? `: ${String(a.expected)}` : ''} — ${a.reasoning}`,
        });
    }
    return steps;
}

function escapeHtml(s: string): string {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
