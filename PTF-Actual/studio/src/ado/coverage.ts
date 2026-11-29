/**
 * Requirements coverage: each requirement (user story, backlog item…) → the test cases that test it →
 * the scenarios that automate them → their latest result. Read-only; nothing is written to Azure DevOps.
 *
 * Verified against a real organization (REST 7.1):
 *  - Requirement types: GET wit/workitemtypecategories/Microsoft.RequirementCategory (workItemTypes[].name).
 *  - A requirement's test cases: its relations of type Microsoft.VSTS.Common.TestedBy-Forward
 *    (GET wit/workitems?ids=…&$expand=relations; $expand cannot be combined with fields). Requirement-based
 *    suites create these links too.
 *  - The latest Test Plans outcome of each test case, in every plan and configuration:
 *    POST test/points { pointsFilter: { testcaseIds } } → points[].outcome / testPlan.id / suite.id.
 *    (Needs "Test Management (Read)"; without it the view still shows the local results.)
 *  - A scenario automates a test case with @TestCaseId:<id> (automatedScenarios).
 */
import { AdoClient } from './client';
import { outcomeOf } from './testPlans';
import { summary, WorkItemSummary, LIST_FIELDS } from './workItems';

export type Verdict = 'passed' | 'failed' | 'blocked' | 'not-run';
export type CoverageStatus = 'no-tests' | 'not-run' | 'failing' | 'partial' | 'passing';

export interface ScenarioRef { file: string; line: number; name: string }
export interface LocalResult { status: 'passed' | 'failed' | 'skipped'; at: string; run: string; error?: string }
export interface LocalScenario { file?: string; line?: number; name: string; latest?: LocalResult }
export interface AdoOutcome { outcome: string; plans: number[]; points: number }

export interface CoverageScenario extends ScenarioRef { latest?: LocalResult }
export interface CoverageTestCase {
    id: number; title: string; url: string; state?: string; automationStatus?: string;
    scenarios: CoverageScenario[];
    /** The latest Test Plans outcome (manual or published runs). */
    ado?: AdoOutcome;
    verdict: Verdict;
    /** Where the verdict comes from: a local run of its scenario, or Azure DevOps Test Plans. */
    source?: 'local' | 'ado';
}
export interface CoverageRequirement extends Pick<WorkItemSummary, 'id' | 'title' | 'type' | 'state' | 'url' | 'assignedTo' | 'iteration' | 'area'> {
    testCases: CoverageTestCase[];
    status: CoverageStatus;
    /** Test cases with no scenario in the repository (tested by hand only). */
    manual: number;
}
export interface CoverageSummary {
    requirements: number; covered: number; testCases: number; automated: number;
    byStatus: Record<CoverageStatus, number>;
    /** Percentages, rounded (null when there is nothing to count). */
    coverage: number | null; automation: number | null; passing: number | null;
}

const pct = (n: number, of: number) => (of ? Math.round((n / of) * 100) : null);
const RANK: Record<Verdict, number> = { failed: 3, blocked: 2, passed: 1, 'not-run': 0 };

/** The outcome of a test case over all its points: failed beats blocked beats passed beats not run. */
export function adoVerdict(outcome: string | undefined): Verdict {
    const o = outcomeOf(outcome);
    return o === 'passed' ? 'passed' : o === 'failed' ? 'failed' : o === 'blocked' ? 'blocked' : 'not-run';
}
export function mergeOutcomes(points: Array<{ outcome?: string; plan?: number }>): AdoOutcome | undefined {
    if (!points.length) return undefined;
    let best: Verdict = 'not-run', raw = 'not run';
    for (const p of points) { const v = adoVerdict(p.outcome); if (RANK[v] > RANK[best]) { best = v; raw = outcomeOf(p.outcome); } }
    return { outcome: raw, plans: [...new Set(points.map((p) => p.plan).filter((x): x is number => typeof x === 'number'))].sort((a, b) => a - b), points: points.length };
}

/** The latest local result of a scenario: same file and line, else same file and name (outline rows share one). */
export function findLocal(sc: ScenarioRef, local: LocalScenario[]): LocalResult | undefined {
    const same = local.filter((l) => l.file === sc.file && l.latest);
    const hit = same.filter((l) => l.line === sc.line);
    const pool = hit.length ? hit : same.filter((l) => l.name.replace(/_Iteration-\d+$/, '').trim() === sc.name);
    if (!pool.length) return undefined;
    // Several rows (an outline's examples): the newest run; within it, failed wins.
    const newest = pool.reduce((a, b) => (Date.parse(b.latest!.at) > Date.parse(a.latest!.at) ? b : a));
    const run = pool.filter((l) => l.latest!.run === newest.latest!.run);
    return (run.find((l) => l.latest!.status === 'failed') ?? newest).latest;
}

/**
 * The verdict of a test case: its scenarios' latest local results when it has run here (all passed → passed,
 * any failed → failed), else its Test Plans outcome. Skipped results count as not run.
 */
export function testCaseVerdict(scenarios: CoverageScenario[], ado?: AdoOutcome): { verdict: Verdict; source?: 'local' | 'ado' } {
    const ran = scenarios.filter((s) => s.latest && s.latest.status !== 'skipped');
    if (ran.length) {
        if (ran.some((s) => s.latest!.status === 'failed')) return { verdict: 'failed', source: 'local' };
        // Some scenarios ran and passed, others never ran: not every part is proved.
        if (ran.length === scenarios.length) return { verdict: 'passed', source: 'local' };
    }
    if (ado && adoVerdict(ado.outcome) !== 'not-run') return { verdict: adoVerdict(ado.outcome), source: 'ado' };
    return ran.length ? { verdict: 'not-run', source: 'local' } : { verdict: 'not-run' };
}

export function requirementStatus(tcs: Array<Pick<CoverageTestCase, 'verdict'>>): CoverageStatus {
    if (!tcs.length) return 'no-tests';
    if (tcs.some((t) => t.verdict === 'failed' || t.verdict === 'blocked')) return 'failing';
    const passed = tcs.filter((t) => t.verdict === 'passed').length;
    return passed === tcs.length ? 'passing' : passed ? 'partial' : 'not-run';
}

export interface CoverageInput {
    requirements: Array<Pick<WorkItemSummary, 'id' | 'title' | 'type' | 'state' | 'url' | 'assignedTo' | 'iteration' | 'area'> & { tests: number[] }>;
    testCases: Map<number, { title: string; url: string; state?: string; automationStatus?: string }>;
    scenarios: Map<number, ScenarioRef[]>;
    local: LocalScenario[];
    outcomes: Map<number, AdoOutcome>;
}

export function buildCoverage(input: CoverageInput): { requirements: CoverageRequirement[]; summary: CoverageSummary } {
    const tcCache = new Map<number, CoverageTestCase>();
    const tcOf = (id: number): CoverageTestCase => {
        const hit = tcCache.get(id);
        if (hit) return hit;
        const w = input.testCases.get(id);
        const scenarios = (input.scenarios.get(id) ?? []).map((s) => ({ ...s, ...(findLocal(s, input.local) ? { latest: findLocal(s, input.local) } : {}) }));
        const ado = input.outcomes.get(id);
        const tc: CoverageTestCase = {
            id, title: w?.title ?? `Test case ${id}`, url: w?.url ?? '', ...(w?.state ? { state: w.state } : {}),
            ...(w?.automationStatus ? { automationStatus: w.automationStatus } : {}),
            scenarios, ...(ado ? { ado } : {}), ...testCaseVerdict(scenarios, ado),
        };
        tcCache.set(id, tc);
        return tc;
    };
    const requirements = input.requirements.map((r) => {
        const { tests, ...rest } = r;
        const testCases = [...new Set(tests)].map(tcOf);
        return { ...rest, testCases, status: requirementStatus(testCases), manual: testCases.filter((t) => !t.scenarios.length).length };
    });
    const byStatus: Record<CoverageStatus, number> = { 'no-tests': 0, 'not-run': 0, failing: 0, partial: 0, passing: 0 };
    for (const r of requirements) byStatus[r.status]++;
    const all = [...tcCache.values()];
    const covered = requirements.filter((r) => r.testCases.length).length;
    return {
        requirements,
        summary: {
            requirements: requirements.length, covered, testCases: all.length, automated: all.filter((t) => t.scenarios.length).length, byStatus,
            coverage: pct(covered, requirements.length), automation: pct(all.filter((t) => t.scenarios.length).length, all.length),
            passing: pct(byStatus.passing, requirements.length),
        },
    };
}

export const TESTED_BY = 'Microsoft.VSTS.Common.TestedBy-Forward';
export const DEFAULT_REQUIREMENT_TYPES = ['User Story', 'Product Backlog Item', 'Requirement'];

/** The Azure DevOps reads behind the view. */
export class CoverageReader {
    constructor(private readonly ado: AdoClient) {}
    private get webBase(): string { return `${this.ado.orgUrl}/${encodeURIComponent(this.ado.projectName)}`; }

    /** The process's requirement types (User Story in Agile, Product Backlog Item in Scrum, Requirement in CMMI). */
    async requirementTypes(known: string[]): Promise<string[]> {
        try {
            const r = await this.ado.get<{ workItemTypes?: Array<{ name: string }> }>('wit/workitemtypecategories/Microsoft.RequirementCategory');
            const names = (r.workItemTypes ?? []).map((t) => t.name).filter(Boolean);
            if (names.length) return names;
        } catch { /* older servers: guess from the types the project has */ }
        const guess = DEFAULT_REQUIREMENT_TYPES.filter((t) => known.includes(t));
        return guess.length ? guess : DEFAULT_REQUIREMENT_TYPES;
    }

    /** The test cases each requirement is tested by. */
    async links(ids: number[]): Promise<Map<number, number[]>> {
        const out = new Map<number, number[]>();
        for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const r = await this.ado.get<{ value: Array<{ id: number; relations?: Array<{ rel: string; url: string }> } | null> }>(`wit/workitems?ids=${chunk.join(',')}&$expand=relations&errorPolicy=omit`);
            for (const w of r.value) {
                if (!w) continue;
                out.set(w.id, (w.relations ?? []).filter((x) => x.rel === TESTED_BY).map((x) => Number(/workItems\/(\d+)$/i.exec(x.url)?.[1])).filter((n) => n > 0));
            }
        }
        return out;
    }

    async testCases(ids: number[]): Promise<Map<number, WorkItemSummary>> {
        const out = new Map<number, WorkItemSummary>();
        for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const r = await this.ado.get<{ value: Array<{ id: number; fields: Record<string, unknown> } | null> }>(`wit/workitems?ids=${chunk.join(',')}&fields=${LIST_FIELDS.join(',')}&errorPolicy=omit`);
            for (const w of r.value) if (w) out.set(w.id, summary(w, this.webBase));
        }
        return out;
    }

    /** The latest Test Plans outcome of each test case (all plans and configurations). */
    async outcomes(ids: number[]): Promise<Map<number, AdoOutcome>> {
        const pts = new Map<number, Array<{ outcome?: string; plan?: number }>>();
        for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const r = await this.ado.post<{ points?: Array<{ outcome?: string; testCase?: { id?: string | number }; testPlan?: { id?: string | number } }> }>('test/points', { pointsFilter: { testcaseIds: chunk } }, 'project', 'Test Management (Read)');
            for (const p of r.points ?? []) {
                const id = Number(p.testCase?.id);
                if (!(id > 0)) continue;
                if (!pts.has(id)) pts.set(id, []);
                pts.get(id)!.push({ outcome: p.outcome, plan: Number(p.testPlan?.id) || undefined });
            }
        }
        const out = new Map<number, AdoOutcome>();
        for (const [id, list] of pts) { const m = mergeOutcomes(list); if (m) out.set(id, m); }
        return out;
    }
}
