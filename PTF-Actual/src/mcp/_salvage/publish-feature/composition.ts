/**
 * publish_feature composition — pure functions extracted from v2's CSAdoMode.
 *
 * Origin: src/mcp/v2/modes/CSAdoMode.ts (lines 415-720 of the pre-deletion file).
 * Extracted 2026-08-07 as part of Phase 0 nuclear-delete of v2.
 *
 * These functions are the salvage-worthy heart of the v1.47.0 `publish_feature`
 * operation:
 *   - composeTestCase          — Gherkin scenario -> ADO test case shape
 *   - pairActionsWithExpected  — Given/When/Then -> ADO step pairs
 *   - diffTestCase             — current ADO TC vs. composed -> change list
 *   - interpolate              — {var} substitution in step text
 *   - extractScenarioId        — parse @TC:NNN from scenario tags
 *   - deriveModuleLabel        — extract module tag
 *   - deriveAreaPath           — build ADO area path from tags
 *   - derivePriority           — @P1/@P2/@P3 -> ADO priority
 *   - isDataPrepStep           — recognize data-prep Given steps
 *   - decodeCputestRole        — no-op hook (kept for backwards compat)
 *   - findRootSuiteId          — locate a plan's root suite
 *   - defaultSqlEnvFiles       — env-file lookup paths
 *   - dedupe / capitalize      — small helpers used above
 *
 * Deliberately EXCLUDED (mode-wrapper concerns, not composition):
 *   - EMPTY_SUBMISSION_SCHEMA  (v2 mode contract; killed in v3)
 *   - buildStartContext        (v2 mode-context; killed in v3)
 *
 * Imports the two salvaged adapter types (AdoAdapter surface + Gherkin parser
 * types). Does NOT import any v2 mode-wrapper types. Will be wired into the v3
 * `cs_qa_publish_feature_to_ado` tool during Phase 2 Cluster B.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { AdoTestSuite, AdoTestStep, AdoTestCase } from '../adapters/CSAdoAdapter';
import type { GherkinFeature, GherkinScenario, ResolvedNamedQuery } from '../adapters/CSGherkin';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ComposedTestCase {
    title: string;
    description: string;
    preconditions: string;
    steps: AdoTestStep[];
    priority?: number;
    areaPath?: string;
    iterationPath?: string;
    tags?: string[];
    automationName?: string;
    automationStorage?: string;
    automationType?: string;
    automationId?: string;
}

export interface ComposeCtx {
    projectRoot: string;
    env: string;
    planId: number;
    /** When absent, created test cases are NOT linked to any parent user story. */
    parentUserStoryId?: number;
    /** Optional defaults pulled from cs-playwright-mcp.config.json ado.defaults. */
    defaults?: {
        areaPath?: string;
        iterationPath?: string;
        environment?: string;
        appUrl?: string;
    };
    /** Absolute path to the feature file — used for automationStorage field. */
    featurePath?: string;
    /** All loaded named queries — enables SQL inference from step-def scan. */
    allQueries?: Map<string, ResolvedNamedQuery>;
}

// ---------------------------------------------------------------------------
// Composition
// ---------------------------------------------------------------------------

export function composeTestCase(
    feature: GherkinFeature,
    scenario: GherkinScenario,
    row: Record<string, unknown> | undefined,
    namedQueries: ResolvedNamedQuery[],
    ctx: ComposeCtx,
): ComposedTestCase {
    const rawTitle = scenario.name || 'Untitled scenario';
    const title = interpolate(rawTitle, row);

    const tags = dedupe([...(feature.tags || []), ...(scenario.tags || [])]);
    const priority = derivePriority(scenario.tags || []);
    const areaPath = deriveAreaPath(feature.tags || []) || ctx.defaults?.areaPath;

    // Per-step SQL analysis: for each Gherkin step, trace through @CSBDDStepDef
    // + helper method calls to find the ACTUAL queries this scenario uses.
    // Empty when no step-def files exist or no queries are loaded.
    const stepQueries: Map<number, ResolvedNamedQuery[]> = (ctx.featurePath && ctx.allQueries)
        ? extractSqlUsedByScenario(scenario, ctx.featurePath, ctx.projectRoot, ctx.allQueries)
        : new Map();
    // Union of all queries touched by any step in this scenario.
    const perScenarioQueryUnion = new Map<string, ResolvedNamedQuery>();
    for (const qs of stepQueries.values()) for (const q of qs) perScenarioQueryUnion.set(q.name, q);
    // Explicit @Query:name overrides (empty for Gateway features that don't use them).
    for (const q of namedQueries) perScenarioQueryUnion.set(q.name, q);
    const scenarioQueries: ResolvedNamedQuery[] = Array.from(perScenarioQueryUnion.values())
        .sort((a, b) => a.name.localeCompare(b.name));

    const description = buildRichDescription({ feature, scenario, row, namedQueries: scenarioQueries, tags, priority, ctx });
    const preconditionsText = buildPreconditionsText({ feature, scenario, row, namedQueries: scenarioQueries, ctx });

    const steps: AdoTestStep[] = pairActionsWithExpected(scenario, row, stepQueries);

    const composed: ComposedTestCase = {
        title,
        description,
        preconditions: preconditionsText,
        steps,
        priority,
        areaPath,
        iterationPath: ctx.defaults?.iterationPath,
        tags,
    };

    // Automation fields — populated whenever we have a feature file path.
    if (ctx.featurePath) {
        const basename = ctx.featurePath.split(/[\\/]/).pop() || '';
        composed.automationStorage = basename;
        composed.automationName = title;
        composed.automationType = 'Playwright';
    }
    const scenarioId = extractScenarioId(scenario);
    if (scenarioId) {
        composed.automationId = scenarioId;
    } else if (scenario.tags && scenario.tags.length > 0) {
        // Fallback: use the first scenario tag (stripped of @) as automation id
        // so re-publishing has a stable machine-readable identifier per scenario.
        composed.automationId = scenario.tags[0].replace(/^@/, '');
    }

    return composed;
}

// ---------------------------------------------------------------------------
// Rich description + preconditions builders — the "as a real human would write"
// upgrade. Both emit HTML for ADO's rich-text Description + SystemInfo fields.
// ---------------------------------------------------------------------------

function buildRichDescription(args: {
    feature: GherkinFeature;
    scenario: GherkinScenario;
    row: Record<string, unknown> | undefined;
    namedQueries: ResolvedNamedQuery[];
    tags: string[];
    priority: number;
    ctx: ComposeCtx;
}): string {
    const { feature, scenario, row, ctx } = args;
    const module = deriveModuleLabel(feature.tags || []) || inferModuleFromTags(feature.tags || []) || '';
    const coverageKinds = deriveCoverageKinds(scenario.tags || []);
    const roleFromData = row && (String(row['role'] || row['userRole'] || row['user_role'] || '')) || '';
    const roleFromUser = row && decodeCputestRole(String(row['userName'] || row['user'] || '')) || '';
    const role = roleFromData || roleFromUser || '';
    const environment = ctx.defaults?.environment || ctx.env || '';
    const appUrl = ctx.defaults?.appUrl || '';
    const scenarioIntent = deriveScenarioIntent(scenario.name || '', coverageKinds);
    const featureDescClean = collapseWhitespace(feature.description || '');

    const parts: string[] = [];

    parts.push('<h2>Test Objective</h2>');
    parts.push(`<p>${escapeHtml(scenarioIntent)}</p>`);

    parts.push('<h2>Feature Context</h2>');
    parts.push('<p>');
    parts.push(`<b>Feature:</b> ${escapeHtml(feature.name || '(unnamed)')}<br/>`);
    if (module) parts.push(`<b>Module:</b> ${escapeHtml(module)}<br/>`);
    if (coverageKinds.length > 0) parts.push(`<b>Test Type:</b> ${escapeHtml(coverageKinds.join(', '))}<br/>`);
    parts.push(`<b>Priority:</b> P${args.priority}`);
    parts.push('</p>');
    if (featureDescClean) parts.push(`<p>${escapeHtml(featureDescClean)}</p>`);

    parts.push('<h2>Preconditions</h2>');
    parts.push('<ul>');
    if (environment) parts.push(`<li><b>Environment:</b> ${escapeHtml(environment)}</li>`);
    if (appUrl) parts.push(`<li><b>Application URL:</b> ${escapeHtml(appUrl)}</li>`);
    if (role) parts.push(`<li><b>Required Role:</b> ${escapeHtml(role)}</li>`);
    if (row && row['userName']) parts.push(`<li><b>Test User:</b> ${escapeHtml(String(row['userName']))}</li>`);
    const dataSource = scenario.examples?.json?.source;
    const dataFilter = scenario.examples?.json?.filter;
    if (dataSource) parts.push(`<li><b>Test Data Source:</b> <code>${escapeHtml(dataSource)}</code></li>`);
    if (dataFilter) parts.push(`<li><b>Data Filter:</b> <code>${escapeHtml(dataFilter)}</code></li>`);
    const scenarioIdTag = extractScenarioId(scenario);
    if (scenarioIdTag) parts.push(`<li><b>Legacy Test Case ID:</b> ${escapeHtml(scenarioIdTag)}</li>`);
    if (parts[parts.length - 1] === '<ul>') {
        parts.pop(); // remove empty <ul>
    } else {
        parts.push('</ul>');
    }

    // Data Prerequisites — extracted from "resolve"/"flip"/"seed" steps.
    // High-value section for testers: tells them what MUST exist in the env
    // before this scenario can run + whether UI fallback kicks in.
    const dataPrereqs = extractDataPrerequisites(feature, scenario);
    if (dataPrereqs.length > 0) {
        parts.push('<h3>Data Prerequisites</h3>');
        parts.push('<ul>');
        for (const p of dataPrereqs) parts.push(`<li>${p}</li>`);
        parts.push('</ul>');
    }

    // Background steps (from Feature-level Background)
    if (feature.background?.steps && feature.background.steps.length > 0) {
        parts.push('<h3>Background Setup</h3>');
        parts.push('<ol>');
        for (const s of feature.background.steps) {
            parts.push(`<li>${escapeHtml(`${s.keyword} ${s.text}`)}</li>`);
        }
        parts.push('</ol>');
    }

    // SQL queries — full SQL text so the QA/dev can copy them. Discovered by
    // (a) explicit @Query:<name> scenario tags, and (b) scanning the feature's
    // step-def + helper files for query-name string literals cross-referenced
    // against the loaded named-query catalog.
    if (args.namedQueries.length > 0) {
        parts.push('<h3>SQL Queries Used by This Scenario</h3>');
        parts.push('<p>These are the named database queries the step-definitions and helpers invoke while executing this scenario. Names are declared in the framework\'s <code>*-db-queries.env</code> files.</p>');
        for (const q of args.namedQueries) {
            parts.push(`<p><b>${escapeHtml(q.name)}</b>${q.purpose ? ' — ' + escapeHtml(q.purpose) : ''}</p>`);
            parts.push(`<pre>${escapeHtml(q.sql.trim())}</pre>`);
        }
    }

    // Coverage tags — visible list
    if (args.tags.length > 0) {
        parts.push('<h3>Coverage Tags</h3>');
        parts.push(`<p>${args.tags.map(t => `<code>${escapeHtml(t)}</code>`).join(' ')}</p>`);
    }

    // Automation reference — where this test lives in source
    if (ctx.featurePath) {
        parts.push('<h3>Automation Reference</h3>');
        parts.push(`<p><b>Feature file:</b> <code>${escapeHtml(ctx.featurePath)}</code><br/>`);
        parts.push(`<b>Scenario:</b> <code>${escapeHtml(scenario.name || '')}</code></p>`);
    }

    return parts.join('\n');
}

function buildPreconditionsText(args: {
    feature: GherkinFeature;
    scenario: GherkinScenario;
    row: Record<string, unknown> | undefined;
    namedQueries: ResolvedNamedQuery[];
    ctx: ComposeCtx;
}): string {
    const { feature, scenario, row, ctx } = args;
    const environment = ctx.defaults?.environment || ctx.env || '';
    const appUrl = ctx.defaults?.appUrl || '';
    const roleFromData = row && (String(row['role'] || row['userRole'] || row['user_role'] || '')) || '';
    const roleFromUser = row && decodeCputestRole(String(row['userName'] || row['user'] || '')) || '';
    const role = roleFromData || roleFromUser || '';

    const parts: string[] = [];
    parts.push('<p><b>Environment &amp; Access</b></p>');
    parts.push('<ul>');
    if (environment) parts.push(`<li>Environment: <code>${escapeHtml(environment)}</code></li>`);
    if (appUrl) parts.push(`<li>Application URL: <code>${escapeHtml(appUrl)}</code></li>`);
    if (role) parts.push(`<li>Required user role: <b>${escapeHtml(role)}</b></li>`);
    if (row && row['userName']) parts.push(`<li>Test user account: <code>${escapeHtml(String(row['userName']))}</code></li>`);
    parts.push('</ul>');

    const dataSource = scenario.examples?.json?.source;
    const dataFilter = scenario.examples?.json?.filter;
    if (dataSource || dataFilter) {
        parts.push('<p><b>Test Data</b></p>');
        parts.push('<ul>');
        if (dataSource) parts.push(`<li>Source file: <code>${escapeHtml(dataSource)}</code></li>`);
        if (dataFilter) parts.push(`<li>Filter: <code>${escapeHtml(dataFilter)}</code></li>`);
        parts.push('</ul>');
    }

    // Data prerequisites — same source as description, mirrored here so the
    // Preconditions field (SystemInfo) is standalone-readable in ADO.
    const dataPrereqs = extractDataPrerequisites(feature, scenario);
    if (dataPrereqs.length > 0) {
        parts.push('<p><b>Data Prerequisites</b></p>');
        parts.push('<ul>');
        for (const p of dataPrereqs) parts.push(`<li>${p}</li>`);
        parts.push('</ul>');
    }

    if (feature.background?.steps && feature.background.steps.length > 0) {
        parts.push('<p><b>Background steps executed before every scenario</b></p>');
        parts.push('<ol>');
        for (const s of feature.background.steps) {
            parts.push(`<li>${escapeHtml(`${s.keyword} ${s.text}`)}</li>`);
        }
        parts.push('</ol>');
    }

    if (isDataPrepStep(scenario.steps[0]?.text ?? '')) {
        parts.push('<p><b>Scenario-specific data prep</b></p>');
        parts.push(`<pre>${escapeHtml(scenario.steps[0].text)}</pre>`);
    }

    if (args.namedQueries.length > 0) {
        parts.push('<p><b>SQL Queries used by this scenario</b> (from step-def + helper scan)</p>');
        for (const q of args.namedQueries) {
            parts.push(`<p><b>${escapeHtml(q.name)}</b>${q.purpose ? ' — ' + escapeHtml(q.purpose) : ''}</p>`);
            parts.push(`<pre>${escapeHtml(q.sql.trim())}</pre>`);
        }
    }

    return parts.join('\n');
}

/** Turn scenario tags into human-readable test-type labels. */
function deriveCoverageKinds(scenarioTags: string[]): string[] {
    const kinds: string[] = [];
    const seen = new Set<string>();
    const push = (k: string) => { if (!seen.has(k)) { seen.add(k); kinds.push(k); } };
    for (const t of scenarioTags) {
        const l = t.toLowerCase().replace(/^@/, '');
        if (l === 'role-gate' || l === 'role_gate') push('Role-based visibility');
        else if (l === 'crud') push('CRUD happy path');
        else if (l === 'db' || l === 'database') push('DB persistence verification');
        else if (l === 'negative') push('Negative / validation matrix');
        else if (l === 'on-change' || l === 'onchange') push('On-change client-side behaviour');
        else if (l === 'send-notice') push('Notification / mailto composition');
        else if (l === 'sort') push('Sort ordering');
        else if (l === 'navigation') push('Cross-page navigation');
        else if (l === 'inactive-lookup') push('Inactive lookup display');
        else if (l === 'smoke') push('Smoke');
        else if (l === 'regression') push('Regression');
        else if (l === 'happy-path') push('Happy path');
    }
    return kinds;
}

/** Best-effort scenario intent from name and coverage kinds. */
function deriveScenarioIntent(scenarioName: string, kinds: string[]): string {
    const cleaned = scenarioName.replace(/^[A-Z0-9_]+\s*-\s*/, '').trim();
    if (kinds.length > 0) {
        return `${cleaned}. Covers: ${kinds.join(', ')}.`;
    }
    return cleaned || 'End-to-end validation of the referenced flow.';
}

/** Extract module label from feature tags like @module:deal-series or @deal-series. */
function inferModuleFromTags(featureTags: string[]): string | undefined {
    for (const t of featureTags) {
        const l = t.replace(/^@/, '');
        if (l === 'gateway' || l === 'clo' || l === 'ptf') continue; // too generic
        if (l.length > 0 && !/^[A-Z]/.test(l)) return l;
    }
    return undefined;
}

function escapeHtml(s: string): string {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function collapseWhitespace(s: string): string {
    return s.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

export function extractScenarioId(scenario: GherkinScenario): string | undefined {
    for (const tag of scenario.tags || []) {
        const m = /^@TC:(\d+)$/i.exec(tag);
        if (m) return m[1];
    }
    return undefined;
}

export function deriveModuleLabel(featureTags: string[]): string {
    for (const t of featureTags) {
        const m = /^@module:(.+)$/i.exec(t);
        if (m) return m[1].trim();
    }
    return '';
}

export function deriveAreaPath(featureTags: string[]): string | undefined {
    for (const t of featureTags) {
        const m = /^@area:(.+)$/i.exec(t);
        if (m) return m[1].trim();
    }
    return undefined;
}

export function derivePriority(scenarioTags: string[]): number {
    for (const t of scenarioTags) {
        const m = /^@P([1-3])$/i.exec(t);
        if (m) return parseInt(m[1], 10);
    }
    return 2;
}

export function capitalize(s: string): string {
    if (!s) return s;
    return s.charAt(0).toUpperCase() + s.slice(1);
}

export function isDataPrepStep(text: string): boolean {
    if (!text) return false;
    const t = text.toLowerCase();
    return (
        t.startsWith('given ') && (
            t.includes('data-prep') ||
            t.includes('test data') ||
            t.includes('seed the ') ||
            t.includes('insert into ')
        )
    );
}

/**
 * Optional role decoder — no-op by default. Consumers with a test-user
 * naming convention can override this via config in a future revision.
 * Kept as a hook so existing composition callers don't break.
 */
export function decodeCputestRole(_userName: string): string | undefined {
    return undefined;
}

export function pairActionsWithExpected(
    scenario: GherkinScenario,
    row: Record<string, unknown> | undefined,
    stepQueries?: Map<number, ResolvedNamedQuery[]>,
): AdoTestStep[] {
    const steps: AdoTestStep[] = [];
    // Track the previous KEYWORD so `And` following `Then` is also an assertion,
    // not an action (Cucumber semantic: `And` inherits the previous keyword).
    let lastNonAndKw: 'given' | 'when' | 'then' | null = null;
    let pendingAction: string | null = null;
    let pendingIdx: number = -1;

    const scenarioSteps = scenario.steps || [];
    for (let i = 0; i < scenarioSteps.length; i++) {
        const s = scenarioSteps[i];
        const rawKw = (s.keyword || '').trim().toLowerCase();
        const text = interpolate(s.text || '', row);
        // Resolve semantic keyword for And/But
        let sem: 'given' | 'when' | 'then';
        if (rawKw === 'and' || rawKw === 'but') {
            sem = lastNonAndKw ?? 'when';
        } else if (rawKw === 'given') sem = 'given';
        else if (rawKw === 'when') sem = 'when';
        else if (rawKw === 'then') sem = 'then';
        else sem = 'when';
        if (rawKw !== 'and' && rawKw !== 'but') lastNonAndKw = sem;

        const displayText = `${capitalize(rawKw)} ${text}`.trim();

        if (sem === 'then') {
            if (pendingAction !== null) {
                const expWithSql = withSqlSuffix(text, pendingIdx, stepQueries);
                steps.push({ action: pendingAction, expectedResult: expWithSql });
                pendingAction = null;
                pendingIdx = -1;
            } else {
                const expWithSql = withSqlSuffix(text, i, stepQueries);
                steps.push({ action: 'Also verify', expectedResult: expWithSql });
            }
        } else {
            if (pendingAction !== null) {
                const inferred = inferExpectedResult(pendingAction);
                const expWithSql = withSqlSuffix(inferred, pendingIdx, stepQueries);
                steps.push({ action: pendingAction, expectedResult: expWithSql });
            }
            pendingAction = displayText;
            pendingIdx = i;
        }
    }
    if (pendingAction !== null) {
        const inferred = inferExpectedResult(pendingAction);
        const expWithSql = withSqlSuffix(inferred, pendingIdx, stepQueries);
        steps.push({ action: pendingAction, expectedResult: expWithSql });
    }
    return steps;
}

/**
 * Append a `Uses SQL: DB_QUERY_X, DB_QUERY_Y` hint to the expected result when
 * the step's step-def method (or any method it calls) touches those queries.
 * The full SQL text still appears in the description's SQL Queries section —
 * this inline hint just tells the tester WHICH queries are exercised HERE.
 */
function withSqlSuffix(base: string, stepIdx: number, stepQueries?: Map<number, ResolvedNamedQuery[]>): string {
    if (!stepQueries || stepIdx < 0) return base;
    const qs = stepQueries.get(stepIdx);
    if (!qs || qs.length === 0) return base;
    const names = qs.map(q => q.name).sort().join(', ');
    return `${base}\n\nSQL used by this step: ${names}`;
}

/**
 * Verb-based inference of a meaningful expected result when a `When`/`And`/`Given`
 * action isn't followed by an explicit `Then`. Never returns empty — a bare
 * fallback is better than a blank row in ADO.
 */
export function inferExpectedResult(actionText: string): string {
    const t = actionText.toLowerCase();

    // Auth / session
    if (/\blog(in|ged in)\b|\bsign in\b|\bauthenticate/.test(t)) return 'Authentication succeeds; the user lands on the target home/dashboard page and their identity is visible in the header.';
    if (/\blog(out|ged out)\b|\bsign out\b/.test(t)) return 'User session ends; the browser is redirected to the login page and the Login button is visible.';

    // Data resolution — critical for readability. Extract the criteria from
    // "resolve a X with/that/for Y" so the tester sees WHAT record must exist.
    const resolveMatch = /\bresolve\s+(?:a|an|the|fresh)?\s*([^.]+?)(?:\s+for\s+([^.]+))?$/i.exec(t);
    if (/\bresolve\b/.test(t) && resolveMatch) {
        const criteria = resolveMatch[1].replace(/\s+/g, ' ').trim();
        return `A record matching "${criteria}" is located in the current environment. If none exists, the step definition MUST create one via the real UI flow (Setup → Approval / seed script). Its identifier is stored in the scenario context for use by subsequent steps. No stubs or in-memory fallbacks are permitted.`;
    }
    // DB mutation setup
    if (/\bflip\b/.test(t) && /\bin db\b|\bdatabase\b/.test(t)) return 'The specified lookup/config row is toggled in the database via a direct SQL UPDATE (committed transaction). The change is visible to the application on the next page load.';
    if (/\brestore\b/.test(t) && /\bin db\b|\bdatabase\b/.test(t)) return 'The previously-mutated database row is reverted to its original state. The environment is left in the same shape as before the scenario ran.';
    if (/\bseed\b|\binsert\s+into\b/.test(t)) return 'The required rows are inserted into the database via committed SQL. Downstream queries see the new records.';
    // State capture
    if (/\bremember\b/.test(t)) return 'The current value/count is captured into the scenario context for later comparison assertions.';
    if (/\bcapture\b/.test(t)) return 'The current UI/DOM state is captured into the scenario context for later assertions.';

    // Navigation
    if (/\bnavigate to\b|\bopen\s+(the\s+)?(.*?)\s+(module|tab|page)\b/.test(t) || /\bgo to\b/.test(t)) return 'The target page/tab/module loads without error; its header and primary controls are visible.';
    if (/\bback to\b|\breturn to\b/.test(t)) return 'Browser navigates back to the referenced landing view; the previous page state is restored.';

    // CRUD click actions
    if (/\bclick\s+(add|new)\b/.test(t)) return 'A new empty row/form appears at the bottom of the grid, ready for input. The Save button becomes enabled.';
    if (/\bclick\s+save\b|\bsubmit\b/.test(t)) return 'The save request succeeds; a success toast is displayed and the record is persisted (verifiable via a follow-up DB read).';
    if (/\bclick\s+delete\b/.test(t) && /\bdismiss\b/.test(t)) return 'A confirmation dialog appears. Dismissing preserves the row — no DB write occurs.';
    if (/\bclick\s+delete\b/.test(t) && /\baccept\b/.test(t)) return 'A confirmation dialog appears. Accepting removes the row from the grid AND from the database.';
    if (/\bclick\s+delete\b|\bremove\b/.test(t)) return 'A confirmation dialog is shown; upon confirmation the row is removed from the grid and from the database.';
    if (/\bclick\s+cancel\b|\bdismiss\b/.test(t)) return 'The action is dismissed; the previous state is restored with no side effects.';
    if (/\bclick\s+back\b/.test(t)) return 'The user is navigated to the previous view.';
    if (/\bclick\b/.test(t)) return 'The button/link is triggered; the UI reflects the resulting state change.';

    // Data entry
    if (/\bfill\b|\benter\b|\btype\b/.test(t)) return 'The value is accepted into the target field(s) and is visible in the DOM (a subsequent read via the same locator returns it).';
    if (/\bselect\b|\bchoose\b|\bpick\b/.test(t)) return 'The selection is applied and reflected in the corresponding form control.';
    if (/\bcheck\s+.*\bcomplete\b/.test(t)) return 'The status toggle enters the checked state; downstream form validation is triggered.';
    if (/\bcheck\b|\btoggle on\b/.test(t)) return 'The checkbox/toggle enters the checked state.';
    if (/\buncheck\b|\btoggle off\b|\bclear\b/.test(t)) return 'The checkbox/toggle enters the unchecked state.';
    if (/\bset\s+closed\b/.test(t)) return 'The Closed toggle is enabled; the on-change client script auto-fills the Closed Date with today.';
    if (/\bset\b/.test(t)) return 'The value is applied to the target control and any dependent client-side scripts are triggered.';

    // Send / notify
    if (/\bsend\b/.test(t) && /\bmailto\b/.test(t)) return 'The mailto: URL is opened; the composed subject/body/to fields match the deficiency template.';

    // Waits / timing
    if (/\bwait\b|\bfor\b/.test(t) && /\bseconds?|\bms\b|\btimeout\b/.test(t)) return 'The specified wait elapses without a page or network error.';

    // Fallback
    return 'The step completes without error and the application reaches the state expected by the following step.';
}

/**
 * Scan scenario steps (plus background) for data-setup patterns and return
 * a list of human-readable prerequisite lines. Used by the Preconditions
 * builder so the tester knows what DB state / UI fixtures must exist.
 */
export function extractDataPrerequisites(
    feature: GherkinFeature,
    scenario: GherkinScenario,
): string[] {
    const items: string[] = [];
    const allSteps = [...(feature.background?.steps || []), ...(scenario.steps || [])];
    for (const s of allSteps) {
        const text = (s.text || '').trim();
        const low = text.toLowerCase();
        // "I resolve a X with/that/for Y"
        const m = /^i\s+resolve\s+(?:a|an|the|fresh)?\s*(.+?)(?:$)/i.exec(text);
        if (m) {
            items.push(`Required record: <b>${escapeHtml(m[1].trim())}</b>. If missing, the step definition falls back to the real UI creation flow (Setup → Approval / seed script). Never stubbed.`);
            continue;
        }
        // "I flip X to Y in DB"
        if (/\bflip\b/.test(low) && /\bin db\b/.test(low)) {
            items.push(`DB mutation setup: <code>${escapeHtml(text)}</code>. Executed via committed SQL UPDATE. A companion &quot;restore&quot; step must follow at end of scenario.`);
            continue;
        }
        // "I seed X" / "I insert X"
        if (/\bseed\b|\binsert\s+into\b/i.test(text)) {
            items.push(`Test data seed: <code>${escapeHtml(text)}</code>. Runs via committed SQL INSERT before UI actions begin.`);
            continue;
        }
    }
    return items;
}

export function interpolate(text: string, row: Record<string, unknown> | undefined): string {
    if (!row) return text;
    // Both placeholder syntaxes: {key} (framework params) and <key> (Gherkin
    // Scenario Outline convention). Missing keys are left as-is so the reader
    // can see which columns weren't in the resolved data row.
    return text
        .replace(/\{([^{}]+)\}/g, (_, k) => {
            const v = row[k];
            return v === undefined || v === null ? `{${k}}` : String(v);
        })
        .replace(/<([^<>\s]+)>/g, (_, k) => {
            const v = row[k];
            return v === undefined || v === null ? `<${k}>` : String(v);
        });
}

export function dedupe(arr: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const s of arr) {
        if (!seen.has(s)) {
            seen.add(s);
            out.push(s);
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Diff & suite helpers
// ---------------------------------------------------------------------------

export function diffTestCase(current: AdoTestCase, composed: ComposedTestCase): string[] {
    const changes: string[] = [];
    if ((current.title || '') !== composed.title) changes.push('title');
    if ((current.description || '') !== composed.description) changes.push('description');
    if (((current as { preconditions?: string }).preconditions || '') !== composed.preconditions) changes.push('preconditions');
    const cs = JSON.stringify(current.steps || []);
    const ns = JSON.stringify(composed.steps || []);
    if (cs !== ns) changes.push('steps');
    if ((current.priority ?? 2) !== (composed.priority ?? 2)) changes.push('priority');
    if ((current.areaPath || '') !== (composed.areaPath || '')) changes.push('areaPath');
    if (((current as { iterationPath?: string }).iterationPath || '') !== (composed.iterationPath || '')) changes.push('iterationPath');
    const ct = (current.tags || []).slice().sort().join(',');
    const nt = (composed.tags || []).slice().sort().join(',');
    if (ct !== nt) changes.push('tags');
    if ((current.automationName || '') !== (composed.automationName || '')) changes.push('automationName');
    if ((current.automationStorage || '') !== (composed.automationStorage || '')) changes.push('automationStorage');
    if ((current.automationType || '') !== (composed.automationType || '')) changes.push('automationType');
    if ((current.automationId || '') !== (composed.automationId || '')) changes.push('automationId');
    return changes;
}

export function defaultSqlEnvFiles(projectRoot: string): string[] {
    const results: string[] = [];
    // Original conventional paths (kept for backward compat).
    const legacy = [
        `${projectRoot}/config/global.env`,
        `${projectRoot}/test/config/common/queries.env`,
        `${projectRoot}/test/config/queries.env`,
    ];
    for (const p of legacy) if (fs.existsSync(p)) results.push(p);
    // Broader scan: any .env file under config/ whose name suggests DB queries.
    // Gateway's actual convention is `config/gateway/common/gateway-<module>-db-queries.env`.
    const configDir = path.join(projectRoot, 'config');
    if (fs.existsSync(configDir)) {
        walkDirsShallow(configDir, 5, (fp) => {
            const bn = path.basename(fp).toLowerCase();
            if (fp.endsWith('.env') && (bn.includes('queries') || bn.includes('query') || bn.includes('db-queries'))) {
                if (!results.includes(fp)) results.push(fp);
            }
        });
    }
    return results;
}

function walkDirsShallow(dir: string, maxDepth: number, visit: (fp: string) => void): void {
    if (maxDepth < 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const fp = path.join(dir, e.name);
        if (e.isDirectory()) walkDirsShallow(fp, maxDepth - 1, visit);
        else visit(fp);
    }
}

/**
 * Per-scenario call-graph analyser.
 *
 * For each Gherkin step, finds the @CSBDDStepDef pattern that matches, walks
 * the step-def method body + all methods it (transitively) calls, and returns
 * the union of named-query literals encountered along the way.
 *
 * Result: `Map<stepIndex, ResolvedNamedQuery[]>` — one entry per scenario step
 * that uses at least one query. Steps without queries are absent from the map.
 * Callers then render the queries inline with the step (in the expected-result
 * column) AND aggregate the unique set into a scenario-level SQL section for
 * the description.
 */
export function extractSqlUsedByScenario(
    scenario: GherkinScenario,
    featureAbsPath: string,
    projectRoot: string,
    allQueries: Map<string, ResolvedNamedQuery>,
): Map<number, ResolvedNamedQuery[]> {
    const result = new Map<number, ResolvedNamedQuery[]>();
    if (allQueries.size === 0) return result;
    const codeIndex = buildCodeIndexForFeature(featureAbsPath, projectRoot);
    if (codeIndex.stepDefs.length === 0) return result;

    const knownShortNames = new Map<string, string>();
    for (const fullKey of allQueries.keys()) {
        knownShortNames.set(fullKey.replace(/^DB_QUERY_/, ''), fullKey);
    }

    scenario.steps.forEach((step, stepIdx) => {
        // Try each step-def until one matches. Case-insensitive on the whole
        // pattern text minus the placeholder positions.
        const stepText = step.text || '';
        const matched = codeIndex.stepDefs.find((sd) => sd.patternRegex.test(stepText));
        if (!matched) return;

        // BFS: from the step-def method, walk callees to collect all query literals.
        const collectedQueryKeys = new Set<string>();
        const visitedMethods = new Set<string>();
        const queue: string[] = [matched.methodKey];
        while (queue.length > 0) {
            const methodKey = queue.shift()!;
            if (visitedMethods.has(methodKey)) continue;
            visitedMethods.add(methodKey);
            const method = codeIndex.methodsByKey.get(methodKey);
            if (!method) continue;
            for (const lit of method.stringLiterals) {
                if (allQueries.has(lit)) collectedQueryKeys.add(lit);
                else if (knownShortNames.has(lit)) collectedQueryKeys.add(knownShortNames.get(lit)!);
            }
            for (const callee of method.callees) {
                // Resolve callee to a method key: try direct name, then class.method.
                const candidateKeys = codeIndex.candidateKeysForCall(callee);
                for (const k of candidateKeys) if (!visitedMethods.has(k)) queue.push(k);
            }
        }

        if (collectedQueryKeys.size > 0) {
            const queries = Array.from(collectedQueryKeys)
                .sort()
                .map(k => allQueries.get(k)!)
                .filter(Boolean);
            result.set(stepIdx, queries);
        }
    });

    return result;
}

/**
 * Legacy per-feature extractor — kept for backward compatibility. Prefer
 * extractSqlUsedByScenario for per-scenario granularity.
 * @deprecated Use extractSqlUsedByScenario.
 */
export function extractSqlUsedByFeature(
    featureAbsPath: string,
    projectRoot: string,
    allQueries: Map<string, ResolvedNamedQuery>,
): ResolvedNamedQuery[] {
    const rel = path.relative(projectRoot, featureAbsPath);
    if (!rel || rel.startsWith('..')) return [];
    const parts = rel.split(/[\\/]/);
    const featureIdx = parts.indexOf('features');
    if (featureIdx < 0) return [];
    const testRoot = parts.slice(0, featureIdx).join(path.sep); // e.g. "test/gateway"
    const subDir = parts.slice(featureIdx + 1, -1).join(path.sep); // e.g. "dealSeries"
    const baseName = path.basename(featureAbsPath, '.feature'); // e.g. "deal_series_deficiency"

    // Use the MOST SPECIFIC token — the last long-enough segment of the
    // feature filename. For `deal_series_deficiency` that's `deficiency`.
    // Falls back to the full basename if tokenization yields nothing usable.
    const tokens = baseName.split(/[_-]/).filter(t => t.length >= 4).map(t => t.toLowerCase());
    const specificToken = tokens.length > 0 ? tokens[tokens.length - 1] : baseName.toLowerCase();

    const scanRoots = [
        path.join(projectRoot, testRoot, 'steps', subDir),
        path.join(projectRoot, testRoot, 'helpers', subDir),
        path.join(projectRoot, testRoot, 'pages', subDir),
    ];

    const knownShortNames = new Map<string, string>(); // strippedKey → fullKey
    for (const fullKey of allQueries.keys()) {
        const short = fullKey.replace(/^DB_QUERY_/, '');
        knownShortNames.set(short, fullKey);
    }
    const stringLiteralRe = /['"`]([A-Z][A-Z0-9_]{4,})['"`]/g;

    const foundKeys = new Set<string>();
    // Two-phase scan: phase 1 (primary) matches only files containing the most
    // specific feature token — the step-def file + its module helpers/pages.
    // Phase 2 follows relative imports from phase-1 files to catch cross-module
    // helpers (e.g. a shared DB helper imported by multiple step-defs).
    const visitedFiles = new Set<string>();

    function scanFile(fp: string): void {
        if (visitedFiles.has(fp)) return;
        visitedFiles.add(fp);
        let content: string;
        try { content = fs.readFileSync(fp, 'utf-8'); } catch { return; }
        let m: RegExpExecArray | null;
        stringLiteralRe.lastIndex = 0;
        while ((m = stringLiteralRe.exec(content)) !== null) {
            const literal = m[1];
            if (allQueries.has(literal)) foundKeys.add(literal);
            else if (knownShortNames.has(literal)) foundKeys.add(knownShortNames.get(literal)!);
        }
        // Follow relative imports one level — catches e.g. step-def → helper → DB helper.
        const importRe = /from\s+['"]([./][^'"]+)['"]/g;
        let im: RegExpExecArray | null;
        while ((im = importRe.exec(content)) !== null) {
            const relImp = im[1];
            const resolved = resolveTsImport(path.dirname(fp), relImp);
            if (resolved && fs.existsSync(resolved) && !visitedFiles.has(resolved)) {
                scanFile(resolved);
            }
        }
    }

    for (const root of scanRoots) {
        if (!fs.existsSync(root)) continue;
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
            if (!e.isFile() || !e.name.endsWith('.ts')) continue;
            const lower = e.name.toLowerCase();
            // Primary filter: only files whose name contains the MOST specific
            // feature token — narrows to the actual feature-related sources.
            if (!lower.includes(specificToken)) continue;
            scanFile(path.join(root, e.name));
        }
    }

    return Array.from(foundKeys).sort().map(k => allQueries.get(k)!).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Code index for step-def → helper call-graph analysis
// ---------------------------------------------------------------------------

interface IndexedMethod {
    className: string;
    methodName: string;
    /** Full method body text, brace-balanced from `{` to matching `}`. */
    body: string;
    /** UPPERCASE_SNAKE_CASE string literals appearing in the body. */
    stringLiterals: string[];
    /** Method calls made from this body (this.helper.method OR SomeClass.method OR name.method). */
    callees: Array<{ receiver: string; methodName: string }>;
    filePath: string;
}

interface CodeIndex {
    stepDefs: Array<{ pattern: string; patternRegex: RegExp; methodKey: string }>;
    methodsByKey: Map<string, IndexedMethod>;
    // For call resolution: methodName → list of methodKeys that could match.
    keysByMethodName: Map<string, string[]>;
    candidateKeysForCall(callee: { receiver: string; methodName: string }): string[];
}

function methodKeyFor(className: string, methodName: string, filePath: string): string {
    return `${filePath}::${className}::${methodName}`;
}

/**
 * Walk feature-related .ts sources and build an index of every top-level class
 * method. Also pre-parses @CSBDDStepDef decorators into regex-matchable form.
 */
function buildCodeIndexForFeature(featureAbsPath: string, projectRoot: string): CodeIndex {
    const rel = path.relative(projectRoot, featureAbsPath);
    const parts = rel.split(/[\\/]/);
    const featureIdx = parts.indexOf('features');
    const testRoot = featureIdx >= 0 ? parts.slice(0, featureIdx).join(path.sep) : 'test';
    const subDir = featureIdx >= 0 ? parts.slice(featureIdx + 1, -1).join(path.sep) : '';
    const scanRoots = [
        path.join(projectRoot, testRoot, 'steps', subDir),
        path.join(projectRoot, testRoot, 'helpers', subDir),
        path.join(projectRoot, testRoot, 'pages', subDir),
    ];
    // Also scan sibling helpers/pages directories one level up (shared helpers).
    const parentHelpers = path.join(projectRoot, testRoot, 'helpers');
    const parentPages = path.join(projectRoot, testRoot, 'pages');
    if (fs.existsSync(parentHelpers)) scanRoots.push(parentHelpers);
    if (fs.existsSync(parentPages)) scanRoots.push(parentPages);

    const stepDefs: CodeIndex['stepDefs'] = [];
    const methodsByKey = new Map<string, IndexedMethod>();
    const keysByMethodName = new Map<string, string[]>();

    for (const root of scanRoots) {
        if (!fs.existsSync(root)) continue;
        walkTsFilesShallow(root, 3, (fp) => {
            let content: string;
            try { content = fs.readFileSync(fp, 'utf-8'); } catch { return; }
            const parsed = parseClassMethods(content);
            for (const m of parsed.methods) {
                const key = methodKeyFor(m.className, m.methodName, fp);
                const indexed: IndexedMethod = {
                    className: m.className,
                    methodName: m.methodName,
                    body: m.body,
                    filePath: fp,
                    stringLiterals: extractUpperSnakeLiterals(m.body),
                    callees: extractCallees(m.body),
                };
                methodsByKey.set(key, indexed);
                const bucket = keysByMethodName.get(m.methodName) || [];
                bucket.push(key);
                keysByMethodName.set(m.methodName, bucket);

                if (m.stepDefPattern !== null) {
                    stepDefs.push({
                        pattern: m.stepDefPattern,
                        patternRegex: stepDefPatternToRegex(m.stepDefPattern),
                        methodKey: key,
                    });
                }
            }
        });
    }

    return {
        stepDefs,
        methodsByKey,
        keysByMethodName,
        candidateKeysForCall(callee) {
            return keysByMethodName.get(callee.methodName) || [];
        },
    };
}

function walkTsFilesShallow(root: string, maxDepth: number, visit: (fp: string) => void): void {
    if (maxDepth < 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const fp = path.join(root, e.name);
        if (e.isDirectory()) walkTsFilesShallow(fp, maxDepth - 1, visit);
        else if (e.isFile() && e.name.endsWith('.ts')) visit(fp);
    }
}

interface ParsedMethod {
    className: string;
    methodName: string;
    body: string;
    stepDefPattern: string | null;
}

/**
 * Extract class methods with a brace-balanced scanner. For each method, capture
 * any preceding @CSBDDStepDef('...') decorator. Small enough to keep here vs.
 * pulling in the TS compiler API.
 */
function parseClassMethods(source: string): { methods: ParsedMethod[] } {
    const methods: ParsedMethod[] = [];
    // Find all class declarations first.
    const classRe = /class\s+(\w+)[^{]*\{/g;
    let cm: RegExpExecArray | null;
    while ((cm = classRe.exec(source)) !== null) {
        const className = cm[1];
        const classStart = cm.index + cm[0].length; // position after `{`
        const classEnd = matchingBrace(source, classStart - 1);
        if (classEnd < 0) continue;
        const classBody = source.substring(classStart, classEnd);
        collectMethodsInBody(className, classBody, methods);
    }
    return { methods };
}

function collectMethodsInBody(className: string, body: string, out: ParsedMethod[]): void {
    // Find method declarations. Handles: `name(...) { }`, `async name(...) { }`,
    // `public/private/protected [static] [async] name(...) { }`, `get X()` `set X(v)`.
    // Decorators are captured (group 1) so the @CSBDDStepDef lookup uses the
    // decorators bound to the CURRENT method, not the previous one.
    const methodRe = /((?:@[\w.]+\s*\([^)]*\)\s*)*)(?:public|private|protected)?\s*(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?(\w+)\s*\([^)]*\)(?:\s*:[^{;]+)?\s*\{/g;
    let mm: RegExpExecArray | null;
    while ((mm = methodRe.exec(body)) !== null) {
        const decoratorsText = mm[1] || '';
        const methodName = mm[2];
        // Filter out obvious non-methods (control-flow keywords, constructor is ok).
        if (['if', 'for', 'while', 'switch', 'catch', 'do', 'return'].includes(methodName)) continue;
        const openBrace = mm.index + mm[0].length - 1;
        const closeBrace = matchingBrace(body, openBrace);
        if (closeBrace < 0) continue;
        const bodyText = body.substring(openBrace + 1, closeBrace);

        // Find @CSBDDStepDef from the decorators actually attached to this method.
        const decoRe = /@CSBDDStepDef\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
        let lastPattern: string | null = null;
        let dm: RegExpExecArray | null;
        while ((dm = decoRe.exec(decoratorsText)) !== null) lastPattern = dm[1];

        out.push({ className, methodName, body: bodyText, stepDefPattern: lastPattern });
        // Advance past this method's closing brace so nested-lambda `{` inside
        // doesn't confuse the top-level regex.
        methodRe.lastIndex = closeBrace + 1;
    }
}

function matchingBrace(s: string, openIdx: number): number {
    let depth = 0;
    let inStr: string | null = null;
    let escape = false;
    for (let i = openIdx; i < s.length; i++) {
        const c = s[i];
        if (escape) { escape = false; continue; }
        if (inStr) {
            if (c === '\\') { escape = true; continue; }
            if (c === inStr) inStr = null;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
        // Skip line + block comments
        if (c === '/' && s[i + 1] === '/') { const nl = s.indexOf('\n', i); i = nl < 0 ? s.length : nl; continue; }
        if (c === '/' && s[i + 1] === '*') { const end = s.indexOf('*/', i + 2); i = end < 0 ? s.length : end + 1; continue; }
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) return i; }
    }
    return -1;
}

function extractUpperSnakeLiterals(body: string): string[] {
    const out = new Set<string>();
    const re = /['"`]([A-Z][A-Z0-9_]{4,})['"`]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) out.add(m[1]);
    return Array.from(out);
}

function extractCallees(body: string): Array<{ receiver: string; methodName: string }> {
    // Match: receiver.methodName( — including `this.x.y.methodName` chains,
    // static `Foo.bar`, and imports `foo.bar` — but skip common noise like
    // `console.log`, `await x.then`.
    const out: Array<{ receiver: string; methodName: string }> = [];
    const seen = new Set<string>();
    const re = /(?:^|[^\w.])([\w$.]+)\.(\w+)\s*\(/g;
    const noiseReceivers = new Set(['console', 'JSON', 'Math', 'Object', 'Array', 'String', 'Number', 'Promise', 'Buffer', 'process']);
    const noiseMethods = new Set(['then', 'catch', 'finally', 'toString', 'valueOf', 'log', 'warn', 'error', 'info', 'debug']);
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) {
        const receiver = m[1];
        const methodName = m[2];
        const rootRecv = receiver.split('.')[0];
        if (noiseReceivers.has(rootRecv)) continue;
        if (noiseMethods.has(methodName)) continue;
        const key = `${receiver}.${methodName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ receiver, methodName });
    }
    return out;
}

function stepDefPatternToRegex(pattern: string): RegExp {
    // Convert Cucumber-style placeholders to regex fragments.
    // {int} → \d+, {float} → \d+(?:\.\d+)?, {string} → "..." OR '...', {word} → \w+
    // Also handle Gherkin outline <name> placeholders as generic greedy matches.
    let re = pattern
        .replace(/[-/\\^$+?.()|[\]]/g, '\\$&') // escape regex specials except {} <>
        .replace(/\{int\}/g, '\\d+')
        .replace(/\{float\}/g, '\\d+(?:\\.\\d+)?')
        .replace(/\{string\}/g, '"[^"]*"|\'[^\']*\'')
        .replace(/\{word\}/g, '\\w+')
        .replace(/\{[a-zA-Z0-9_]+\}/g, '.+?')
        .replace(/<[^<>\s]+>/g, '.+?');
    return new RegExp(`^${re}$`, 'i');
}

function resolveTsImport(fromDir: string, relImp: string): string | null {
    // Try common suffixes: .ts, /index.ts, .js (compiled outputs shouldn't be
    // scanned but if there's no .ts, gracefully skip).
    const candidates = [
        `${relImp}.ts`,
        `${relImp}.tsx`,
        path.join(relImp, 'index.ts'),
    ];
    for (const c of candidates) {
        const abs = path.resolve(fromDir, c);
        if (fs.existsSync(abs)) return abs;
    }
    return null;
}

export function findRootSuiteId(suites: AdoTestSuite[], override: number | undefined): number | undefined {
    if (override) return override;
    // ADO test plans always have exactly one root suite whose name equals the plan.
    const root = suites.find((s) => (s as unknown as { parentSuite?: { id?: number } }).parentSuite === undefined
        || (s as unknown as { parentSuite?: { id?: number } }).parentSuite?.id === undefined);
    return root?.id;
}
