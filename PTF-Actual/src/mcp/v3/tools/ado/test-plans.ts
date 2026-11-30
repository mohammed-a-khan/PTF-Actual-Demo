/**
 * ADO Test Plans + Suites + Cases module — 11 tools.
 *
 * Includes the port of v2's `publish_feature` composition workflow (the top
 * salvage item) — now callable as a single deterministic tool with the
 * forced null-submit contract KILLED.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerToolIf } from '../registry';
import { getAdoAdapter } from '../../adapters/factory';
import {
    parseFeatureFile,
    resolveScenarioData,
    loadAllNamedQueries,
    resolveScenarioQueries,
} from '../../../_salvage/adapters/CSGherkin';
import {
    composeTestCase,
    diffTestCase,
    extractScenarioId,
    findRootSuiteId,
    defaultSqlEnvFiles,
} from '../../../_salvage/publish-feature/composition';
import { loadEnv } from '../../config/env';
import { typedError } from '../../types/typed-errors';import { adoDomainEnabled } from './domain-gate';

const ENABLED = adoDomainEnabled('test-plans');


const TestPlanLite = z.object({
    id: z.number(),
    name: z.string(),
    areaPath: z.string().optional(),
    iterationPath: z.string().optional(),
    rootSuiteId: z.number().optional(),
});

const TestSuiteLite = z.object({
    id: z.number(),
    name: z.string(),
    planId: z.number().optional(),
});

const AdoTestStepSchema = z.object({
    action: z.string(),
    expectedResult: z.string(),
});

const TestCaseLite = z.object({
    id: z.number(),
    title: z.string(),
    state: z.string(),
    priority: z.number().optional(),
    steps: z.array(AdoTestStepSchema),
    description: z.string().optional(),
    tags: z.array(z.string()).optional(),
    automationName: z.string().optional(),
    automationStorage: z.string().optional(),
    automationType: z.string().optional(),
    automationId: z.string().optional(),
});

// ---------------------------------------------------------------------------
// 1. cs_qa_ado_testplan_create
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testplan_create',
    description: 'Create a new ADO Test Plan. Returns the plan with rootSuiteId populated for subsequent suite creation.',
    inputSchema: z.object({
        name: z.string().min(1).max(255),
        areaPath: z.string().optional(),
        iterationPath: z.string().optional(),
    }).strict(),
    outputSchema: z.object({ plan: TestPlanLite }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const plan = await ado.createTestPlan(input);
        return { plan };
    },
});

// ---------------------------------------------------------------------------
// 2. cs_qa_ado_testplan_list
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testplan_list',
    description: 'List every Test Plan in the project. Cheap enough for "find plan by name" flows.',
    inputSchema: z.object({
        nameContains: z.string().optional().describe('Optional case-insensitive substring filter on plan name.'),
        topN: z.number().int().min(1).max(200).optional().default(50),
    }).strict(),
    outputSchema: z.object({
        plans: z.array(TestPlanLite),
        total: z.number(),
        truncated: z.boolean(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const all = await ado.listTestPlans();
        const filtered = input.nameContains
            ? all.filter((p) => p.name.toLowerCase().includes(input.nameContains!.toLowerCase()))
            : all;
        const topN = input.topN ?? 50;
        return { plans: filtered.slice(0, topN), total: filtered.length, truncated: filtered.length > topN };
    },
});

// ---------------------------------------------------------------------------
// 3. cs_qa_ado_testplan_get
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testplan_get',
    description: 'Fetch a Test Plan by id. Returns null on 404.',
    inputSchema: z.object({ planId: z.number().int().positive() }).strict(),
    outputSchema: z.object({ plan: TestPlanLite.nullable() }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const plan = await ado.getTestPlan(input.planId);
        return { plan };
    },
});

// ---------------------------------------------------------------------------
// 4. cs_qa_ado_testsuite_create
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testsuite_create',
    description: 'Create a static test suite under an existing plan. If parentSuiteId omitted, uses the plan root.',
    inputSchema: z.object({
        planId: z.number().int().positive(),
        name: z.string().min(1).max(255),
        parentSuiteId: z.number().int().positive().optional(),
    }).strict(),
    outputSchema: z.object({ suite: TestSuiteLite }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const suite = await ado.createTestSuite(input);
        return { suite: { ...suite, planId: input.planId } };
    },
});

// ---------------------------------------------------------------------------
// 5. cs_qa_ado_testsuite_list
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testsuite_list',
    description: 'List every suite under a plan (flat). Includes the root suite.',
    inputSchema: z.object({
        planId: z.number().int().positive(),
        nameContains: z.string().optional(),
    }).strict(),
    outputSchema: z.object({
        suites: z.array(TestSuiteLite),
        total: z.number(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const all = await ado.listTestSuites(input.planId);
        const filtered = input.nameContains
            ? all.filter((s) => s.name.toLowerCase().includes(input.nameContains!.toLowerCase()))
            : all;
        return {
            suites: filtered.map((s) => ({ id: s.id, name: s.name, planId: input.planId })),
            total: filtered.length,
        };
    },
});

// ---------------------------------------------------------------------------
// 6. cs_qa_ado_testcase_create (SINGLE)
// ---------------------------------------------------------------------------

const TestCaseCreateInput = z.object({
    title: z.string().min(1).max(255),
    areaPath: z.string().optional(),
    iterationPath: z.string().optional(),
    priority: z.number().int().min(1).max(4).optional(),
    steps: z.array(AdoTestStepSchema).min(1),
    description: z.string().optional(),
    preconditions: z.string().optional(),
    tags: z.array(z.string()).optional(),
    automationName: z.string().optional(),
    automationStorage: z.string().optional(),
    automationType: z.string().optional(),
    automationId: z.string().optional(),
    linkedUserStoryIds: z.array(z.number().int().positive()).optional(),
    /** If provided, add the created TC to this suite immediately. */
    addToSuite: z.object({ planId: z.number(), suiteId: z.number() }).optional(),
});

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testcase_create',
    description: 'Create an ADO Test Case with title, preconditions, typed steps, tags, area/iteration/priority, automation fields, and optional parent-story links. Attaches to addToSuite if given.',
    inputSchema: TestCaseCreateInput.strict(),
    outputSchema: z.object({ testCase: TestCaseLite }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const tc = await ado.createTestCase(input);
        if (input.addToSuite) {
            await ado.addTestCaseToSuite({
                planId: input.addToSuite.planId,
                suiteId: input.addToSuite.suiteId,
                testCaseId: tc.id,
            });
        }
        return { testCase: tc };
    },
});

// ---------------------------------------------------------------------------
// 7. cs_qa_ado_testcase_get_in_suite
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testcase_get_in_suite',
    description: 'List test cases in a suite (workItemId + title only). Follow up with cs_qa_ado_workitem_get for step detail.',
    inputSchema: z.object({
        planId: z.number().int().positive(),
        suiteId: z.number().int().positive(),
    }).strict(),
    outputSchema: z.object({
        cases: z.array(z.object({ workItemId: z.number(), title: z.string() })),
        total: z.number(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const rows = await ado.listTestCasesInSuite(input.planId, input.suiteId);
        return { cases: rows.map((r) => ({ workItemId: r.workItemId, title: r.title })), total: rows.length };
    },
});

// ---------------------------------------------------------------------------
// 8. cs_qa_ado_testcase_update_steps
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testcase_update_steps',
    description: 'Replace the ordered step list on an existing test case. ADO regenerates the TCM.Steps XML from scratch — partial updates unsupported at the REST level.',
    inputSchema: z.object({
        testCaseId: z.number().int().positive(),
        steps: z.array(AdoTestStepSchema).min(1),
    }).strict(),
    outputSchema: z.object({ ok: z.literal(true), testCaseId: z.number(), stepCount: z.number() }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        await ado.setTestCaseSteps(input.testCaseId, input.steps);
        return { ok: true as const, testCaseId: input.testCaseId, stepCount: input.steps.length };
    },
});

// ---------------------------------------------------------------------------
// 9. cs_qa_ado_testcase_bulk_create
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_testcase_bulk_create',
    description: 'Create N test cases sequentially, all attached to the same suite. Returns per-case outcome. Bounded to 50 per call.',
    inputSchema: z.object({
        planId: z.number().int().positive(),
        suiteId: z.number().int().positive(),
        cases: z.array(TestCaseCreateInput.omit({ addToSuite: true })).min(1).max(50),
    }).strict(),
    outputSchema: z.object({
        created: z.array(z.object({ index: z.number(), testCaseId: z.number(), title: z.string() })),
        failed: z.array(z.object({ index: z.number(), title: z.string(), error: z.string() })),
        totalRequested: z.number(),
    }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const created: { index: number; testCaseId: number; title: string }[] = [];
        const failed: { index: number; title: string; error: string }[] = [];
        for (let i = 0; i < input.cases.length; i++) {
            const c = input.cases[i];
            try {
                const tc = await ado.createTestCase(c);
                await ado.addTestCaseToSuite({ planId: input.planId, suiteId: input.suiteId, testCaseId: tc.id });
                created.push({ index: i, testCaseId: tc.id, title: c.title });
            } catch (e) {
                failed.push({ index: i, title: c.title, error: e instanceof Error ? e.message : String(e) });
            }
        }
        return { created, failed, totalRequested: input.cases.length };
    },
});

// ---------------------------------------------------------------------------
// 10. cs_qa_detect_tc_drift
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_detect_tc_drift',
    description: 'Compare an ADO test case against the composed shape from a .feature scenario. Emits per-field drift; applies nothing. Feed into cs_qa_ado_testcase_update_steps after HITL confirm.',
    inputSchema: z.object({
        testCaseId: z.number().int().positive(),
        featurePath: z.string().min(1).describe('Workspace-relative path to the .feature file.'),
        scenarioTag: z.string().min(1).describe('The @TC:NNN tag identifying the specific scenario (or the scenario name if tags don\'t match).'),
        env: z.string().optional().describe('Environment token substituted into {env} in each scenario\'s Examples source path. Falls back to ado.defaults.environment from the config file, then to \'dev\'. NOTE: no .default() here on purpose — a zod default would always win over the config value.'),
        parentUserStoryId: z.number().int().positive().optional().default(0),
    }).strict(),
    outputSchema: z.object({
        testCaseId: z.number(),
        driftFields: z.array(z.string()),
        hasDrift: z.boolean(),
        note: z.string().optional(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const envConfig = loadEnv();
        const absPath = path.isAbsolute(input.featurePath)
            ? input.featurePath
            : path.join(envConfig.workspaceRoot, input.featurePath);
        if (!fs.existsSync(absPath)) {
            throw typedError('file-not-found', `Feature not found: ${absPath}`, 'featurePath');
        }
        const feature = parseFeatureFile(absPath);
        const scenario = feature.scenarios.find((s) => s.tags?.some((t) => t.toLowerCase() === input.scenarioTag.toLowerCase()) || s.name === input.scenarioTag);
        if (!scenario) {
            throw typedError('input-value', `No scenario matching '${input.scenarioTag}' in ${input.featurePath}`, 'scenarioTag');
        }
        const scenarioIdCheck = extractScenarioId(scenario);
        if (!scenarioIdCheck || Number(scenarioIdCheck) !== input.testCaseId) {
            // proceed anyway but note the mismatch
        }
        const allNamed = loadAllNamedQueries(defaultSqlEnvFiles(envConfig.workspaceRoot));
        const namedQueries = resolveScenarioQueries(scenario, allNamed);
        const env = input.env ?? envConfig.adoDefaults?.environment ?? 'dev';
        const rows = resolveScenarioData(scenario, env, envConfig.workspaceRoot);
        const row = rows?.rows[0];
        const composed = composeTestCase(feature, scenario, row, namedQueries, {
            projectRoot: envConfig.workspaceRoot,
            env,
            planId: 0,
            parentUserStoryId: input.parentUserStoryId,
        });
        const current = await ado.getTestCaseFull(input.testCaseId);
        if (!current) throw typedError('ado-not-found', `Test case ${input.testCaseId} not found`, 'testCaseId');
        const drift = diffTestCase(current, composed);
        return { testCaseId: input.testCaseId, driftFields: drift, hasDrift: drift.length > 0 };
    },
});

// ---------------------------------------------------------------------------
// 11. cs_qa_publish_feature_to_ado (v2's top salvage — null-submit KILLED)
// ---------------------------------------------------------------------------

interface PublishOneFeatureInput {
    featureAbsPath: string;
    planId: number;
    /** Optional. When absent, created test cases are NOT linked to any parent story. */
    parentUserStoryId?: number;
    env: string;
    suiteName?: string;
    parentSuiteId?: number;
    dryRun: boolean;
}

interface PublishOneFeatureResult {
    planId: number;
    suiteName: string;
    suiteId: number | null;
    created: { scenario: string; testCaseId: number }[];
    updated: { scenario: string; testCaseId: number; driftFields: string[] }[];
    unchanged: { scenario: string; testCaseId: number }[];
    skipped: { scenario: string; reason: string }[];
    orphaned: { testCaseId: number; title: string; note: string }[];
    warnings: string[];
    dryRun: boolean;
}

/**
 * Core publish-one-feature loop. Extracted from the single-file tool so the
 * bulk tool can invoke it per feature without reloading env/queries/adapter
 * per iteration. `ado`, `envConfig`, and `namedQueries` are hoisted to the
 * caller so N features share one code index / one DB env scan.
 */
async function publishOneFeature(
    input: PublishOneFeatureInput,
    ado: ReturnType<typeof getAdoAdapter>,
    envConfig: ReturnType<typeof loadEnv>,
    namedQueries: ReturnType<typeof loadAllNamedQueries>,
): Promise<PublishOneFeatureResult> {
    const absPath = input.featureAbsPath;
    if (!fs.existsSync(absPath)) throw typedError('file-not-found', `Feature not found: ${absPath}`, 'featurePath');

    const feature = parseFeatureFile(absPath);
    const suiteName = input.suiteName || feature.name || path.basename(absPath, '.feature');
    const warnings: string[] = [];
    const created: { scenario: string; testCaseId: number }[] = [];
    const updated: { scenario: string; testCaseId: number; driftFields: string[] }[] = [];
    const unchanged: { scenario: string; testCaseId: number }[] = [];
    const skipped: { scenario: string; reason: string }[] = [];
    const orphaned: { testCaseId: number; title: string; note: string }[] = [];

    // Suite discovery — always read-only lookup, even in dry-run so idempotency
    // preview is accurate. Suite creation only happens on real publish.
    let suiteId: number | null = null;
    const suites = await ado.listTestSuites(input.planId);
    const existingSuite = suites.find((s) => s.name === suiteName);
    if (existingSuite) {
        suiteId = existingSuite.id;
    } else if (!input.dryRun) {
        const rootSuiteId = findRootSuiteId(suites, input.parentSuiteId);
        const newSuite = await ado.createTestSuite({ planId: input.planId, name: suiteName, parentSuiteId: rootSuiteId });
        suiteId = newSuite.id;
    }
    // Dry-run + suite doesn't exist yet → suiteId stays null → everything reported as "would create".

    // Existing members of the suite (for orphan detection + title-based idempotency match).
    const existingMembers = suiteId !== null
        ? await ado.listTestCasesInSuite(input.planId, suiteId)
        : [];
    const seenTcIds = new Set<number>();

    // Idempotency lookup: title → testCaseId. Fallback used when the
    // scenario has no @TC:<id> tag — matches by exact scenario name (== composed title).
    const existingByTitle = new Map<string, number>();
    for (const m of existingMembers) {
        existingByTitle.set(m.title, m.workItemId);
    }

    for (const scenario of feature.scenarios) {
            const scenarioName = scenario.name || 'Untitled scenario';
            const scenarioIdStr = extractScenarioId(scenario);
            const tcIdFromTag = scenarioIdStr ? parseInt(scenarioIdStr, 10) : undefined;

            let row: Record<string, unknown> | undefined;
            try {
                const rows = resolveScenarioData(scenario, input.env, envConfig.workspaceRoot);
                row = rows?.rows[0];
                // resolveScenarioData returns rows:[] for a missing/unmatched source
                // rather than throwing, so an unresolvable data file used to sail
                // through and publish steps with raw <placeholder> text still in them.
                // Surface it — the test case is not executable in that state.
                if (rows && !row) {
                    warnings.push(
                        `Scenario '${scenarioName}': no data row resolved from '${rows.sourcePath}'` +
                        `${rows.filter ? ` (filter: ${rows.filter})` : ''} for env '${input.env}'. ` +
                        `Placeholders will be published unresolved.`,
                    );
                }
            } catch (e) {
                skipped.push({ scenario: scenarioName, reason: `Data resolution failed: ${e instanceof Error ? e.message : String(e)}` });
                continue;
            }

            const sQueries = resolveScenarioQueries(scenario, namedQueries);
            const composed = composeTestCase(feature, scenario, row, sQueries, {
                projectRoot: envConfig.workspaceRoot,
                env: input.env,
                planId: input.planId,
                parentUserStoryId: input.parentUserStoryId,
                defaults: {
                    areaPath: envConfig.adoDefaults?.areaPath,
                    iterationPath: envConfig.adoDefaults?.iterationPath,
                    environment: envConfig.adoDefaults?.environment,
                    appUrl: (envConfig.adoDefaults as { appUrl?: string } | undefined)?.appUrl,
                },
                featurePath: absPath,
                allQueries: namedQueries,
            });

            // Two-tier match: @TC:<id> tag wins, else exact-title fallback.
            const tcIdFromTitle = existingByTitle.get(composed.title);
            const tcIdIfKnown = tcIdFromTag ?? tcIdFromTitle;

            if (input.dryRun) {
                // Report what would happen without making calls.
                if (tcIdIfKnown) {
                    // Must mark as seen here too — orphan detection below subtracts
                    // seenTcIds from the suite's existing members. Skipping this in
                    // dry-run left the set empty, so every matched case was reported
                    // as BOTH updated and orphaned ("no matching scenario in feature").
                    seenTcIds.add(tcIdIfKnown);
                    const source = tcIdFromTag ? '@TC tag' : 'title match';
                    updated.push({ scenario: scenarioName, testCaseId: tcIdIfKnown, driftFields: [`(dry-run — matched via ${source}; full diff needs live ADO fetch)`] });
                } else {
                    created.push({ scenario: scenarioName, testCaseId: -1 });
                }
                continue;
            }

            if (tcIdIfKnown) {
                seenTcIds.add(tcIdIfKnown);
                const existing = await ado.getTestCaseFull(tcIdIfKnown);
                if (!existing) {
                    warnings.push(`Scenario '${scenarioName}' matched TC ${tcIdIfKnown} but that TC no longer exists — creating fresh.`);
                    const tc = await ado.createTestCase({
                        ...composed,
                        linkedUserStoryIds: input.parentUserStoryId ? [input.parentUserStoryId] : undefined,
                    });
                    await ado.addTestCaseToSuite({ planId: input.planId, suiteId: suiteId!, testCaseId: tc.id });
                    created.push({ scenario: scenarioName, testCaseId: tc.id });
                    continue;
                }
                const drift = diffTestCase(existing, composed);

                // Attempt to add the parent-story link on update. Idempotent-safe:
                // if the link already exists, ADO returns 400 with message
                // 'Relation ... already exists' — we swallow that specific error.
                // Any other failure is surfaced as a warning (non-fatal).
                let linkAdded = false;
                if (input.parentUserStoryId) {
                    try {
                        await ado.linkWorkItems(tcIdIfKnown, input.parentUserStoryId, 'Microsoft.VSTS.Common.TestedBy-Reverse');
                        linkAdded = true;
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        if (/already exists/i.test(msg)) {
                            // Silent no-op — link was already there.
                        } else {
                            warnings.push(`Failed to link TC ${tcIdIfKnown} to user story ${input.parentUserStoryId}: ${msg}`);
                        }
                    }
                }
                if (linkAdded && !drift.includes('parentUserStoryLink')) drift.push('parentUserStoryLink');

                if (drift.length === 0) {
                    unchanged.push({ scenario: scenarioName, testCaseId: tcIdIfKnown });
                    continue;
                }
                // Apply patch.
                await ado.updateTestCase(tcIdIfKnown, {
                    title: composed.title,
                    description: composed.description,
                    preconditions: composed.preconditions,
                    areaPath: composed.areaPath,
                    iterationPath: composed.iterationPath,
                    priority: composed.priority,
                    tags: composed.tags,
                    automationName: composed.automationName,
                    automationStorage: composed.automationStorage,
                    automationType: composed.automationType,
                    automationId: composed.automationId,
                });
                if (drift.includes('steps')) await ado.setTestCaseSteps(tcIdIfKnown, composed.steps);
                updated.push({ scenario: scenarioName, testCaseId: tcIdIfKnown, driftFields: drift });
            } else {
                // Brand new TC — no @TC tag and no title match in this suite.
                const tc = await ado.createTestCase({
                    ...composed,
                    linkedUserStoryIds: input.parentUserStoryId ? [input.parentUserStoryId] : undefined,
                });
                await ado.addTestCaseToSuite({ planId: input.planId, suiteId: suiteId!, testCaseId: tc.id });
                seenTcIds.add(tc.id);
                existingByTitle.set(composed.title, tc.id); // avoid re-create if same title appears again in same feature
                created.push({ scenario: scenarioName, testCaseId: tc.id });
            }
        }

    // Orphan detection (in suite but not represented in feature).
    for (const member of existingMembers) {
        if (!seenTcIds.has(member.workItemId)) {
            orphaned.push({ testCaseId: member.workItemId, title: member.title, note: 'In suite but no matching scenario in feature.' });
        }
    }

    return {
        planId: input.planId,
        suiteName,
        suiteId,
        created,
        updated,
        unchanged,
        skipped,
        orphaned,
        warnings,
        dryRun: input.dryRun,
    };
}

// ---------------------------------------------------------------------------
// 11. cs_qa_publish_feature_to_ado (single-file wrapper around publishOneFeature)
// ---------------------------------------------------------------------------

const PublishOneFeatureOutputSchema = z.object({
    planId: z.number(),
    suiteName: z.string(),
    suiteId: z.number().nullable(),
    created: z.array(z.object({ scenario: z.string(), testCaseId: z.number() })),
    updated: z.array(z.object({ scenario: z.string(), testCaseId: z.number(), driftFields: z.array(z.string()) })),
    unchanged: z.array(z.object({ scenario: z.string(), testCaseId: z.number() })),
    skipped: z.array(z.object({ scenario: z.string(), reason: z.string() })),
    orphaned: z.array(z.object({ testCaseId: z.number(), title: z.string(), note: z.string() })),
    warnings: z.array(z.string()),
    dryRun: z.boolean(),
});

registerToolIf(ENABLED, {
    name: 'cs_qa_publish_feature_to_ado',
    description: 'Publish a .feature as ADO test cases in a suite under a plan. Idempotent (matches by @TC: tag or scenario title). Use cs_qa_publish_features_bulk for many features.',
    inputSchema: z.object({
        featurePath: z.string().min(1),
        planId: z.number().int().positive(),
        parentUserStoryId: z.number().int().positive().optional().describe('Optional. Falls back to ado.defaults.workItemId from the config file. When neither is set, test cases are created without any parent-story link.'),
        env: z.string().optional().describe('Environment token substituted into {env} in each scenario\'s Examples source path. Falls back to ado.defaults.environment from the config file, then to \'dev\'. NOTE: no .default() here on purpose — a zod default would always win over the config value.'),
        suiteName: z.string().optional(),
        parentSuiteId: z.number().int().positive().optional(),
        dryRun: z.boolean().optional().default(false),
    }).strict(),
    outputSchema: PublishOneFeatureOutputSchema,
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const envConfig = loadEnv();
        const absPath = path.isAbsolute(input.featurePath)
            ? input.featurePath
            : path.join(envConfig.workspaceRoot, input.featurePath);
        const namedQueries = loadAllNamedQueries(defaultSqlEnvFiles(envConfig.workspaceRoot));
        return publishOneFeature({
            featureAbsPath: absPath,
            planId: input.planId,
            parentUserStoryId: input.parentUserStoryId ?? envConfig.adoDefaults?.workItemId,
            env: input.env ?? envConfig.adoDefaults?.environment ?? 'dev',
            suiteName: input.suiteName,
            parentSuiteId: input.parentSuiteId,
            dryRun: input.dryRun ?? false,
        }, ado, envConfig, namedQueries);
    },
});

// ---------------------------------------------------------------------------
// 12. cs_qa_publish_features_bulk — publish many .feature files under an
//     optional shared parent suite. Every feature reuses one adapter, one env
//     scan, and one named-query catalog for efficiency.
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_publish_features_bulk',
    description: 'Bulk-publish .feature files to ADO via featureDir or featurePaths. Nests under optional parentSuiteName. Idempotent per feature; continue-on-error; dryRun previews.',
    inputSchema: z.object({
        featureDir: z.string().optional().describe('Directory to scan recursively for *.feature files.'),
        featurePaths: z.array(z.string().min(1)).optional().describe('Explicit list of feature file paths. Wins over featureDir when both are given.'),
        planId: z.number().int().positive(),
        parentUserStoryId: z.number().int().positive().optional().describe('Optional. Falls back to ado.defaults.workItemId from the config file. When neither is set, test cases are created without any parent-story link.'),
        parentSuiteName: z.string().optional().describe('Optional parent suite created (if absent) under the plan root; every feature suite nests under it. Omit for flat layout directly under plan root.'),
        parentSuiteId: z.number().int().positive().optional().describe('Explicit parent suite id — wins over parentSuiteName when both are given.'),
        env: z.string().optional().describe('Environment token substituted into {env} in each scenario\'s Examples source path. Falls back to ado.defaults.environment from the config file, then to \'dev\'. NOTE: no .default() here on purpose — a zod default would always win over the config value.'),
        continueOnError: z.boolean().optional().default(true),
        dryRun: z.boolean().optional().default(false),
        maxFeatures: z.number().int().min(1).max(500).optional().default(200).describe('Safety cap. Aborts if the discovered feature count exceeds this — protects against wrong-dir mistakes.'),
    }).strict().refine(v => v.featureDir || v.featurePaths, {
        message: 'One of featureDir or featurePaths must be provided.',
    }),
    outputSchema: z.object({
        planId: z.number(),
        parentSuiteName: z.string().nullable(),
        parentSuiteId: z.number().nullable(),
        totalFeatures: z.number(),
        featuresProcessed: z.number(),
        featuresFailed: z.number(),
        totalCreated: z.number(),
        totalUpdated: z.number(),
        totalUnchanged: z.number(),
        totalSkipped: z.number(),
        totalOrphaned: z.number(),
        perFeature: z.array(z.object({
            featurePath: z.string(),
            suiteName: z.string(),
            suiteId: z.number().nullable(),
            created: z.number(),
            updated: z.number(),
            unchanged: z.number(),
            skipped: z.number(),
            orphaned: z.number(),
            warnings: z.number(),
            error: z.string().optional(),
        })),
        dryRun: z.boolean(),
    }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input, ctx) => {
        const ado = getAdoAdapter();
        const envConfig = loadEnv();
        const namedQueries = loadAllNamedQueries(defaultSqlEnvFiles(envConfig.workspaceRoot));

        // Resolve feature list.
        let features: string[] = [];
        if (input.featurePaths && input.featurePaths.length > 0) {
            features = input.featurePaths.map(p =>
                path.isAbsolute(p) ? p : path.join(envConfig.workspaceRoot, p),
            );
        } else if (input.featureDir) {
            const rootDir = path.isAbsolute(input.featureDir) ? input.featureDir : path.join(envConfig.workspaceRoot, input.featureDir);
            if (!fs.existsSync(rootDir)) throw typedError('file-not-found', `featureDir not found: ${rootDir}`, 'featureDir');
            features = collectFeatureFilesRecursive(rootDir).sort();
        }
        if (features.length === 0) {
            throw typedError('input-value', 'No .feature files found from provided featurePaths / featureDir.', 'featurePaths');
        }
        if (features.length > (input.maxFeatures ?? 200)) {
            throw typedError('input-cap-exceeded', `Discovered ${features.length} features which exceeds maxFeatures=${input.maxFeatures ?? 200}. Refine featureDir or raise maxFeatures deliberately.`, 'featureDir');
        }

        // Resolve parentSuiteId — either explicit, or create-if-missing by name, or none.
        let parentSuiteId: number | null = input.parentSuiteId ?? null;
        let parentSuiteName: string | null = input.parentSuiteName ?? null;
        if (parentSuiteId === null && parentSuiteName) {
            const suites = await ado.listTestSuites(input.planId);
            const existing = suites.find(s => s.name === parentSuiteName);
            if (existing) {
                parentSuiteId = existing.id;
            } else if (!input.dryRun) {
                const rootSuiteId = findRootSuiteId(suites, undefined);
                const newParent = await ado.createTestSuite({ planId: input.planId, name: parentSuiteName, parentSuiteId: rootSuiteId });
                parentSuiteId = newParent.id;
            }
        }

        const perFeature: Array<{
            featurePath: string;
            suiteName: string;
            suiteId: number | null;
            created: number;
            updated: number;
            unchanged: number;
            skipped: number;
            orphaned: number;
            warnings: number;
            error?: string;
        }> = [];
        let totalCreated = 0, totalUpdated = 0, totalUnchanged = 0, totalSkipped = 0, totalOrphaned = 0;
        let featuresProcessed = 0, featuresFailed = 0;

        const resolvedParentStory = input.parentUserStoryId ?? envConfig.adoDefaults?.workItemId;
        for (const featureAbsPath of features) {
            try {
                ctx.writeJournal('audit', { kind: 'bulk-publish-feature-start', featurePath: featureAbsPath });
                const r = await publishOneFeature({
                    featureAbsPath,
                    planId: input.planId,
                    parentUserStoryId: resolvedParentStory,
                    env: input.env ?? envConfig.adoDefaults?.environment ?? 'dev',
                    parentSuiteId: parentSuiteId ?? undefined,
                    dryRun: input.dryRun ?? false,
                }, ado, envConfig, namedQueries);
                perFeature.push({
                    featurePath: featureAbsPath,
                    suiteName: r.suiteName,
                    suiteId: r.suiteId,
                    created: r.created.length,
                    updated: r.updated.length,
                    unchanged: r.unchanged.length,
                    skipped: r.skipped.length,
                    orphaned: r.orphaned.length,
                    warnings: r.warnings.length,
                });
                totalCreated += r.created.length;
                totalUpdated += r.updated.length;
                totalUnchanged += r.unchanged.length;
                totalSkipped += r.skipped.length;
                totalOrphaned += r.orphaned.length;
                featuresProcessed += 1;
            } catch (err) {
                featuresFailed += 1;
                const msg = err instanceof Error ? err.message : String(err);
                perFeature.push({
                    featurePath: featureAbsPath,
                    suiteName: '(failed)',
                    suiteId: null,
                    created: 0, updated: 0, unchanged: 0, skipped: 0, orphaned: 0, warnings: 0,
                    error: msg,
                });
                ctx.writeJournal('audit', { kind: 'bulk-publish-feature-error', featurePath: featureAbsPath, error: msg });
                if (!(input.continueOnError ?? true)) throw err;
            }
        }

        return {
            planId: input.planId,
            parentSuiteName,
            parentSuiteId,
            totalFeatures: features.length,
            featuresProcessed,
            featuresFailed,
            totalCreated,
            totalUpdated,
            totalUnchanged,
            totalSkipped,
            totalOrphaned,
            perFeature,
            dryRun: input.dryRun ?? false,
        };
    },
});

function collectFeatureFilesRecursive(rootDir: string): string[] {
    const out: string[] = [];
    walk(rootDir);
    return out;
    function walk(dir: string): void {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            if (e.name.startsWith('.') || e.name === 'node_modules') continue;
            const fp = path.join(dir, e.name);
            if (e.isDirectory()) walk(fp);
            else if (e.isFile() && e.name.endsWith('.feature')) out.push(fp);
        }
    }
}
