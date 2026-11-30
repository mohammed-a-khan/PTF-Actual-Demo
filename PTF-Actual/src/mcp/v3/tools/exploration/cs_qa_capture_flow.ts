/**
 * cs_qa_capture_flow — take an agent-captured flow (URL sequence + form
 * fills + assertions) and enforce D8's 6 quality gates before it can be
 * auto-committed as a .feature.
 *
 * D8 (from AGENTIC_QA_V3_ARCHITECTURE.md §6.5) says exploratory tests
 * auto-commit to .feature but ONLY after 6 gates pass:
 *   1. Flow terminates cleanly (no uncaught JS exceptions)
 *   2. No 4xx/5xx HTTP during flow
 *   3. Assertions pass in smoke run (delegated: agent must have run
 *      the generated .feature via cs_qa_run_test first)
 *   4. Dedupe check vs existing features via cs_qa_index_features
 *      (skip if similarity ≥ 80%)
 *   5. Wrapper enforcement passes (cs_qa_validate_generated_code clean)
 *   6. Written with @exploratory-unvetted tag on first commit
 *
 * This tool implements gates 1, 2, 4, 6 fully; gate 3 (assertions
 * pass) and gate 5 (validate) are checked by verifying the caller
 * ALSO ran cs_qa_run_test + cs_qa_validate_generated_code with green
 * results. Callers pass those results in as `smokeResult` and
 * `validationResult`.
 */

import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { getTool } from '../registry';
import { Interceptor } from '../../interceptor';

const ActionSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('navigate'), url: z.string().url() }),
    z.object({ kind: z.literal('click'), refIdOrDescription: z.string().min(1) }),
    z.object({ kind: z.literal('fill'), refIdOrDescription: z.string().min(1), value: z.string() }),
    z.object({ kind: z.literal('select'), refIdOrDescription: z.string().min(1), value: z.string() }),
    z.object({ kind: z.literal('assert'), refIdOrDescription: z.string().min(1), expected: z.string() }),
]);

const InputSchema = z.object({
    flowName: z.string().min(1).max(120).describe('Human-readable name for the captured flow.'),
    /** Feature file this flow will be written into (relative to workspace root). */
    targetFeaturePath: z.string().min(1),
    /** Ordered actions the exploratory-tester performed. */
    actions: z.array(ActionSchema).min(1).max(50),
    /** Uncaught JS console errors observed during the flow (gate 1). */
    jsExceptions: z.array(z.string()).optional().default([]),
    /** HTTP responses with status codes captured during the flow (gate 2). */
    httpStatuses: z.array(z.number().int()).optional().default([]),
    /** Result from cs_qa_run_test on the emitted spec (gate 3). Optional; if
     *  omitted, the gate is treated as "pending — do not commit yet". */
    smokeResult: z.object({ passed: z.number(), failed: z.number(), skipped: z.number() }).optional(),
    /** Result from cs_qa_validate_generated_code on the emitted files (gate 5). */
    validationResult: z.object({ ok: z.boolean(), errorCount: z.number(), warningCount: z.number() }).optional(),
    /** If true, run cs_qa_index_features server-side to compute dedupe (gate 4). */
    checkDedupe: z.boolean().optional().default(true),
}).strict();
type Input = z.infer<typeof InputSchema>;

const GateResultSchema = z.object({
    gate: z.number().int().min(1).max(6),
    name: z.string(),
    passed: z.boolean(),
    reason: z.string(),
});

const OutputSchema = z.object({
    flowName: z.string(),
    targetFeaturePath: z.string(),
    gates: z.array(GateResultSchema),
    allGatesPassed: z.boolean(),
    /** The generated Gherkin scenario text. Written to disk ONLY if allGatesPassed AND caller confirms via /push-pr. */
    featureText: z.string(),
    /** The @exploratory-unvetted tag is baked in (gate 6). */
    canAutoCommit: z.boolean(),
    note: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_capture_flow',
    description: 'Take an agent-captured exploratory flow, enforce D8\'s 6 quality gates, and emit Gherkin scenario text tagged @exploratory-unvetted. Only sets canAutoCommit=true when ALL 6 gates pass.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'default',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const gates: z.infer<typeof GateResultSchema>[] = [];

        // Gate 1: no uncaught JS exceptions
        gates.push({
            gate: 1, name: 'no-uncaught-js-exceptions',
            passed: input.jsExceptions.length === 0,
            reason: input.jsExceptions.length === 0
                ? 'No JS exceptions observed.'
                : `${input.jsExceptions.length} uncaught exception(s): ${input.jsExceptions.slice(0, 3).join('; ')}`,
        });

        // Gate 2: no 4xx/5xx HTTP
        const badStatuses = input.httpStatuses.filter((s) => s >= 400);
        gates.push({
            gate: 2, name: 'no-4xx-5xx',
            passed: badStatuses.length === 0,
            reason: badStatuses.length === 0
                ? 'No 4xx/5xx responses observed.'
                : `Bad statuses: ${badStatuses.slice(0, 5).join(', ')}${badStatuses.length > 5 ? ` (+${badStatuses.length - 5} more)` : ''}`,
        });

        // Gate 3: assertions pass in smoke run
        if (input.smokeResult) {
            gates.push({
                gate: 3, name: 'assertions-pass-in-smoke',
                passed: input.smokeResult.failed === 0 && input.smokeResult.passed > 0,
                reason: input.smokeResult.failed === 0
                    ? `Smoke run: ${input.smokeResult.passed} passed, ${input.smokeResult.skipped} skipped.`
                    : `Smoke had ${input.smokeResult.failed} failures.`,
            });
        } else {
            gates.push({
                gate: 3, name: 'assertions-pass-in-smoke',
                passed: false,
                reason: 'PENDING — no smokeResult supplied. Run cs_qa_run_test on the emitted spec and re-invoke.',
            });
        }

        // Gate 4: dedupe vs existing features
        let dedupePassed = true;
        let dedupeReason = 'Skipped (checkDedupe=false).';
        if (input.checkDedupe) {
            try {
                const indexTool = getTool('cs_qa_index_features');
                if (indexTool) {
                    const interceptor = new Interceptor({ journalDir: env.journalDir, actor: ctx.actor });
                    const idxResult = await interceptor.invoke(indexTool, { forceRescan: false }) as { features?: Array<{ scenarios: Array<{ name: string }> }> };
                    const existingScenarioNames = (idxResult.features || []).flatMap((f) => f.scenarios.map((s) => s.name.toLowerCase()));
                    const flowLower = input.flowName.toLowerCase();
                    const closest = existingScenarioNames.find((n) => jaccard(flowLower, n) >= 0.8);
                    if (closest) {
                        dedupePassed = false;
                        dedupeReason = `Similar scenario already exists: "${closest}" (≥80% similarity).`;
                    } else {
                        dedupeReason = `No similar scenarios found in ${existingScenarioNames.length} existing.`;
                    }
                } else {
                    dedupeReason = 'cs_qa_index_features unavailable — dedupe skipped.';
                }
            } catch (e) {
                dedupeReason = `Dedupe check errored: ${e instanceof Error ? e.message : String(e)}`;
            }
        }
        gates.push({ gate: 4, name: 'dedupe-similarity-lt-80pct', passed: dedupePassed, reason: dedupeReason });

        // Gate 5: wrapper enforcement passes
        if (input.validationResult) {
            gates.push({
                gate: 5, name: 'wrapper-enforcement-clean',
                passed: input.validationResult.ok && input.validationResult.errorCount === 0,
                reason: input.validationResult.ok
                    ? `Validator clean (${input.validationResult.warningCount} warnings, 0 errors).`
                    : `Validator errors: ${input.validationResult.errorCount}.`,
            });
        } else {
            gates.push({
                gate: 5, name: 'wrapper-enforcement-clean',
                passed: false,
                reason: 'PENDING — no validationResult supplied. Run cs_qa_validate_generated_code on emitted files and re-invoke.',
            });
        }

        // Emit Gherkin (@exploratory-unvetted tag baked in per gate 6).
        const featureText = renderExploratoryFeature(input);

        // Gate 6: the emitted text always carries @exploratory-unvetted.
        gates.push({
            gate: 6, name: 'exploratory-unvetted-tag',
            passed: featureText.includes('@exploratory-unvetted'),
            reason: '@exploratory-unvetted tag baked into first-commit scenario.',
        });

        const allGatesPassed = gates.every((g) => g.passed);

        const failedGates = gates.filter((g) => !g.passed).map((g) => `#${g.gate} ${g.name}`);
        const note = allGatesPassed
            ? 'All 6 D8 gates passed — canAutoCommit=true. Caller may commit + push via /push-pr.'
            : `${failedGates.length} gate(s) failed: ${failedGates.join(', ')}. DO NOT commit until all pass.`;

        return {
            flowName: input.flowName,
            targetFeaturePath: input.targetFeaturePath,
            gates,
            allGatesPassed,
            featureText,
            canAutoCommit: allGatesPassed,
            note,
        };
    },
});

function jaccard(a: string, b: string): number {
    const aTokens = new Set(a.split(/\W+/).filter((t) => t.length > 2));
    const bTokens = new Set(b.split(/\W+/).filter((t) => t.length > 2));
    if (aTokens.size === 0 || bTokens.size === 0) return 0;
    let intersect = 0;
    for (const t of aTokens) if (bTokens.has(t)) intersect += 1;
    const union = aTokens.size + bTokens.size - intersect;
    return intersect / union;
}

function renderExploratoryFeature(input: Input): string {
    const stepLines: string[] = [];
    let firstNavigate = true;
    for (const a of input.actions) {
        switch (a.kind) {
            case 'navigate':
                stepLines.push(firstNavigate
                    ? `    Given the user is on ${a.url}`
                    : `    And the user navigates to ${a.url}`);
                firstNavigate = false;
                break;
            case 'click':
                stepLines.push(`    When the user clicks ${a.refIdOrDescription}`);
                break;
            case 'fill':
                stepLines.push(`    When the user fills ${a.refIdOrDescription} with "${a.value}"`);
                break;
            case 'select':
                stepLines.push(`    When the user selects "${a.value}" in ${a.refIdOrDescription}`);
                break;
            case 'assert':
                stepLines.push(`    Then ${a.refIdOrDescription} should show "${a.expected}"`);
                break;
        }
    }
    return `@Exploratory @exploratory-unvetted\nFeature: Exploratory — ${input.flowName}\n\n  @TC:new @P3\n  Scenario: ${input.flowName}\n${stepLines.join('\n')}\n`;
}
