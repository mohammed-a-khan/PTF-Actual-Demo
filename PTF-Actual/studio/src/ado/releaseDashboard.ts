/**
 * The release dashboard (Azure DevOps menu): one release — the work items carrying its tag, within the chosen area
 * paths and iterations — with its features and stories, testing tasks, test cases (the stories' Tested By links and the
 * chosen test plan), how many are automated, what ran in the release window, each application's deployments with the
 * smoke stage of its pipeline, bugs by their Environment field, and the linked pull requests.
 *
 * Teams name things differently, so every rule is a setting (.cs-studio/release-dashboard.json): the release tag
 * pattern, the tags that mark a test case automated or manual, the bug's environment field, the titles of testing
 * tasks, the smoke stage, the deployment pipelines and the environments.
 *
 * `assembleDashboard` is pure (raw Azure DevOps data in, the page's data out); `collectDashboard` makes the calls.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { AdoClient } from './client';
import { Pipelines, type StageSummary, type PublishedTestRun } from './pipelines';
import { TestPlans } from './testPlans';
import { wiqlString } from './workItems';

// ---------------------------------------------------------------- settings
export interface DashSettings {
    /** Tags listed in the Release selector: a regular expression (case-insensitive). */
    releaseTagPattern: string;
    /** A test case tag (any of these, case-insensitive, whole tag) that marks it automated / manual. */
    automatedTags: string[];
    manualTags: string[];
    /** The Bug's environment field (reference name); empty: the first field whose name ends with "Environment". */
    bugEnvironmentField: string;
    /** Task titles that make a testing task (regular expression). */
    testingTaskPattern: string;
    /** A pipeline stage (or the job publishing test results) that is the smoke stage (regular expression). */
    smokePattern: string;
    /** Deployment pipelines (their names, regular expression); empty: every pipeline with an environment stage. */
    deployPipelinePattern: string;
    /** Environments, in order (matched in stage names as whole words). */
    environments: string[];
}
export const DEFAULT_SETTINGS: DashSettings = {
    releaseTagPattern: 'release',
    automatedTags: ['automated', 'automation'],
    manualTags: ['manual', 'not automated', 'not-automated', 'manual only', 'manual-only'],
    bugEnvironmentField: '',
    testingTaskPattern: '\\b(sit|uat|regression|smoke|e2e)\\b|testing|test execution',
    smokePattern: 'smoke|sanity',
    deployPipelinePattern: 'deploy|release|\\bcd\\b',
    environments: ['DEV', 'SIT', 'UAT', 'PROD'],
};
export const SETTINGS_FILE = '.cs-studio/release-dashboard.json';

const isRegex = (s: string) => { try { new RegExp(s, 'i'); return true; } catch { return false; } };
/** What each setting is called on the screen (Rules drawer). */
const SETTING_LABEL: Record<keyof DashSettings, string> = { releaseTagPattern: 'Release tags', automatedTags: 'Tags that mark a test case automated', manualTags: 'Tags that mark a test case manual',
    bugEnvironmentField: 'Bug environment field', testingTaskPattern: 'Testing tasks', smokePattern: 'Smoke stage', deployPipelinePattern: 'Deployment pipelines', environments: 'Environments' };
export function validSettings(x: unknown): DashSettings {
    try { return checkSettings(x); } catch (e) {
        const m = /^(\w+): (.*)$/s.exec((e as Error).message);
        throw new Error(m && m[1] in SETTING_LABEL ? `${SETTING_LABEL[m[1] as keyof DashSettings]}: ${m[2]}` : (e as Error).message);
    }
}
function checkSettings(x: unknown): DashSettings {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const str = (k: keyof DashSettings, max = 300) => { const v = o[k]; if (v === undefined) return DEFAULT_SETTINGS[k] as string; if (typeof v !== 'string' || v.length > max) throw new Error(`${k}: text, at most ${max} characters.`); return v.trim(); };
    const re = (k: keyof DashSettings) => { const v = str(k); if (v && !isRegex(v)) throw new Error(`${k}: not a valid pattern (${v}).`); return v; };
    const list = (k: keyof DashSettings) => { const v = o[k]; if (v === undefined) return DEFAULT_SETTINGS[k] as string[]; if (!Array.isArray(v) || v.length > 40 || !v.every((s) => typeof s === 'string' && s.trim() && s.length <= 80)) throw new Error(`${k}: a list of up to 40 names.`); return (v as string[]).map((s) => s.trim()); };
    const field = str('bugEnvironmentField', 120);
    if (field && !/^[\w.]+$/.test(field)) throw new Error('bugEnvironmentField: a field reference name (e.g. Custom.Environment).');
    const envs = list('environments');
    if (!envs.length) throw new Error('environments: at least one.');
    return { releaseTagPattern: re('releaseTagPattern'), automatedTags: list('automatedTags'), manualTags: list('manualTags'), bugEnvironmentField: field,
        testingTaskPattern: re('testingTaskPattern'), smokePattern: re('smokePattern'), deployPipelinePattern: re('deployPipelinePattern'), environments: envs };
}
export function readSettings(repoRoot: string): DashSettings {
    try { return validSettings(JSON.parse(fs.readFileSync(path.join(repoRoot, SETTINGS_FILE), 'utf8'))); } catch { return { ...DEFAULT_SETTINGS }; }
}
export function writeSettings(repoRoot: string, s: DashSettings): void {
    const f = path.join(repoRoot, SETTINGS_FILE);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(s, null, 2) + '\n');
}

// ---------------------------------------------------------------- the page's data
export type Category = 'new' | 'active' | 'qa' | 'done' | 'removed';
export interface Dashboard {
    release: string;
    window: { from: string; to: string };
    scope: { features: number; stories: number; points: number; bugs: number; testingTasks: number; testCases: number; applications: number };
    kpis: {
        storiesDone: number; storiesQa: number; storiesDev: number; storiesTotal: number; pointsDone: number; pointsTotal: number;
        pointsPassed: number; pointsFailed: number; pointsBlocked: number; pointsNotRun: number; pointsTotalPlan: number;
        automated: number; testCases: number; smokePassed: number; smokeTotal: number; bugsOpen: number; bugsOpenByEnv: Record<string, number>;
        storiesWithoutTests: number;
    };
    features: Array<{ id: number; title: string; url: string; done: number; qa: number; dev: number; points: number; testCases: number; passed: number; automated: number; openBugs: number }>;
    burndown: { total: number; days: Array<{ date: string; remaining: number | null }>; ideal: Array<number> } | null;
    workTable: Array<{ type: string; new: number; active: number; qa: number; blocked: number; done: number; total: number }>;
    testingTasks: Array<{ kind: string; done: number; total: number }>;
    suites: Array<{ id: number; name: string; passed: number; failed: number; blocked: number; notRun: number }>;
    automation: { byField: number; byTagOnly: number; byScenarioOnly: number; manual: number; mismatched: Array<{ id: number; title: string; url: string }> };
    execution: { days: Array<{ date: string; smoke: number; automated: number; manual: number }>; kinds: Array<{ kind: 'smoke' | 'automated' | 'manual'; runs: number; results: number; passed: number }> };
    stories: Array<{ id: number; title: string; url: string; state: string; category: Category; tests: number; result: 'passed' | 'failed' | 'notrun' | 'none'; failed: number }>;
    deployments: {
        environments: string[];
        apps: Array<{ pipelineId: number; name: string; cells: Record<string, { build: string; runId: number; url: string; when: string; state: 'ok' | 'bad' | 'wait' | 'running' | 'deployed'; smoke: { passed: number; total: number } | null } | null> }>;
        runs: Array<{ pipeline: string; build: string; runId: number; url: string; when: string; environments: string[]; stages: Array<{ name: string; state: 'ok' | 'bad' | 'wait' | 'skip' | 'running' }>; smoke: { passed: number; total: number; state: 'ok' | 'bad' } | null }>;
    };
    bugs: { field: string | null; byEnv: Array<{ env: string; open: number; resolved: number }>; openBySeverity: Record<'critical' | 'high' | 'medium' | 'low', number>; open: Array<{ id: number; title: string; url: string; env: string; severity: string; state: string }> };
    prs: Array<{ id: number; title: string; repository: string; status: string; url: string; created?: string; votes: { approved: number; waiting: number; rejected: number } }>;
    watch: Array<{ level: 'high' | 'medium' | 'low'; text: string }>;
    notes: string[];
}

export interface RawItem { id: number; fields: Record<string, unknown>; relations?: Array<{ rel: string; url: string; attributes?: Record<string, unknown> }> }
export interface DashInput {
    release: string;
    items: RawItem[];
    /** The state category of a type's state (Proposed, InProgress, Resolved, Completed, Removed). */
    stateCategory: (type: string, state: string) => string | undefined;
    testCases: RawItem[];
    /** Test case ids a framework scenario in the repository is linked to (@TestCaseId). */
    scenarioLinked: Set<number>;
    plan: { suites: Array<{ id: number; name: string; parent: number | null }>; points: Array<{ suite: number; testCase: number; outcome: string }> } | null;
    testRuns: Array<{ completed?: string; automated: boolean; name: string; stage?: string; total: number; passed: number }>;
    deploys: Array<{ pipeline: { id: number; name: string }; run: { id: number; number: string; url: string; finished?: string; started?: string; queued?: string; status: string; result?: string }; stages: StageSummary[]; tests: PublishedTestRun[] }>;
    prs: Dashboard['prs'];
    window: { from: Date; to: Date };
    webBase: string;
    notes: string[];
}

const F = (w: RawItem, k: string) => w.fields[k];
const s = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const tagsOf = (w: RawItem) => s(F(w, 'System.Tags')).split(';').map((t) => t.trim()).filter(Boolean);
const typeOf = (w: RawItem) => s(F(w, 'System.WorkItemType'));
const STORY = /^(user story|product backlog item|requirement|story)$/i;
const pointsOf = (w: RawItem) => Number(F(w, 'Microsoft.VSTS.Scheduling.StoryPoints') ?? F(w, 'Microsoft.VSTS.Scheduling.Effort') ?? F(w, 'Microsoft.VSTS.Scheduling.Size') ?? 0) || 0;
const day = (d: Date) => d.toISOString().slice(0, 10);
const relId = (url: string) => Number(/\/workItems\/(\d+)$/i.exec(url)?.[1] ?? NaN);

export function categoryOf(input: Pick<DashInput, 'stateCategory'>, w: RawItem): Category {
    const type = typeOf(w), state = s(F(w, 'System.State'));
    const c = (input.stateCategory(type, state) ?? '').toLowerCase();
    if (c === 'removed' || /^removed$/i.test(state)) return 'removed';
    if (c === 'completed' || /^(closed|done)$/i.test(state)) return 'done';
    if (c === 'resolved' || /\b(qa|test|testing|resolved|ready for (qa|test))\b/i.test(state)) return 'qa';
    if (c === 'inprogress' || /^(active|committed|in progress|doing)$/i.test(state)) return 'active';
    return 'new';
}
const blocked = (w: RawItem) => s(F(w, 'Microsoft.VSTS.CMMI.Blocked')).toLowerCase() === 'yes' || tagsOf(w).some((t) => /^blocked$/i.test(t));

/** Whether a test case is automated: its Automation status, or an automated tag, or a linked scenario; a manual tag wins over the field. */
export function automationOf(tc: RawItem, linked: boolean, st: Pick<DashSettings, 'automatedTags' | 'manualTags'>): 'field' | 'tag' | 'scenario' | 'manual' {
    const tags = tagsOf(tc).map((t) => t.toLowerCase());
    const has = (list: string[]) => list.some((x) => tags.includes(x.toLowerCase()));
    if (has(st.manualTags) && !linked) return 'manual';
    if (/^automated$/i.test(s(F(tc, 'Microsoft.VSTS.TCM.AutomationStatus')))) return 'field';
    if (has(st.automatedTags)) return 'tag';
    if (linked) return 'scenario';
    return 'manual';
}

const word = (env: string) => new RegExp(`(^|[^a-z0-9])${env.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');
const severityOf = (v: string): 'critical' | 'high' | 'medium' | 'low' => (/^1|critical/i.test(v) ? 'critical' : /^2|high/i.test(v) ? 'high' : /^4|low/i.test(v) ? 'low' : 'medium');

export function assembleDashboard(input: DashInput, st: DashSettings): Dashboard {
    const url = (id: number) => `${input.webBase}/_workitems/edit/${id}`;

    const cat = (w: RawItem) => categoryOf(input, w);
    const live = input.items.filter((w) => cat(w) !== 'removed');
    const stories = live.filter((w) => STORY.test(typeOf(w)));
    const bugs = live.filter((w) => /^bug$/i.test(typeOf(w)));
    const tasks = live.filter((w) => /^task$/i.test(typeOf(w)));
    const features = live.filter((w) => /^(feature|epic)$/i.test(typeOf(w)) && /^feature$/i.test(typeOf(w)));
    const testingRe = new RegExp(st.testingTaskPattern || '$^', 'i');
    const testingTasks = tasks.filter((t) => testingRe.test(s(F(t, 'System.Title'))));

    // Test cases of each story (Tested By), their automation, their latest outcome in the plan.
    const tcById = new Map(input.testCases.map((t) => [t.id, t]));
    const testsOf = (w: RawItem) => (w.relations ?? []).filter((r) => /TestedBy-Forward$/i.test(r.rel)).map((r) => relId(r.url)).filter((id) => tcById.has(id));
    const planCases = new Set((input.plan?.points ?? []).map((p) => p.testCase));
    const allCases = new Set([...input.testCases.map((t) => t.id), ...planCases].filter((id) => tcById.has(id)));
    const auto = { field: 0, tag: 0, scenario: 0, manual: 0 };
    const mismatched: Dashboard['automation']['mismatched'] = [];
    const automatedSet = new Set<number>();
    for (const id of allCases) {
        const tc = tcById.get(id)!;
        const a = automationOf(tc, input.scenarioLinked.has(id), st);
        auto[a]++;
        if (a !== 'manual') automatedSet.add(id);
        if (a === 'tag' || a === 'scenario') mismatched.push({ id, title: s(F(tc, 'System.Title')), url: url(id) });
    }
    // Latest outcome per test case (worst across its points: failed > blocked > not run > passed).
    const rank: Record<string, number> = { failed: 3, blocked: 2, notrun: 1, passed: 0 };
    const outcomeOf = (o: string) => (/fail/i.test(o) ? 'failed' : /block/i.test(o) ? 'blocked' : /pass/i.test(o) ? 'passed' : 'notrun');
    const caseOutcome = new Map<number, string>();
    for (const p of input.plan?.points ?? []) { const o = outcomeOf(p.outcome); const cur = caseOutcome.get(p.testCase); if (!cur || rank[o] > rank[cur]) caseOutcome.set(p.testCase, o); }

    // Stories
    const storyRows: Dashboard['stories'] = stories.map((w) => {
        const t = testsOf(w);
        const outs = t.map((id) => caseOutcome.get(id) ?? 'notrun');
        const failed = outs.filter((o) => o === 'failed').length;
        const result: Dashboard['stories'][number]['result'] = !t.length ? 'none' : failed ? 'failed' : outs.every((o) => o === 'passed') ? 'passed' : 'notrun';
        return { id: w.id, title: s(F(w, 'System.Title')), url: url(w.id), state: s(F(w, 'System.State')), category: cat(w), tests: t.length, result, failed };
    }).sort((a, b) => ({ failed: 0, none: 1, notrun: 2, passed: 3 }[a.result] - { failed: 0, none: 1, notrun: 2, passed: 3 }[b.result]) || a.id - b.id);

    // Features: their child stories in the release.
    const parentOf = (w: RawItem) => (w.relations ?? []).filter((r) => /Hierarchy-Reverse$/i.test(r.rel)).map((r) => relId(r.url))[0];
    const featureRows: Dashboard['features'] = features.map((f) => {
        const kids = stories.filter((w) => parentOf(w) === f.id);
        const cases = [...new Set(kids.flatMap(testsOf))];
        const kidBugs = bugs.filter((b) => parentOf(b) === f.id || kids.some((k) => parentOf(b) === k.id || (k.relations ?? []).some((r) => /Related$/i.test(r.rel) && relId(r.url) === b.id)));
        return { id: f.id, title: s(F(f, 'System.Title')), url: url(f.id), done: kids.filter((k) => cat(k) === 'done').length, qa: kids.filter((k) => cat(k) === 'qa').length,
            dev: kids.filter((k) => cat(k) === 'new' || cat(k) === 'active').length, points: kids.reduce((n, k) => n + pointsOf(k), 0), testCases: cases.length,
            passed: cases.filter((id) => caseOutcome.get(id) === 'passed').length, automated: cases.filter((id) => automatedSet.has(id)).length, openBugs: kidBugs.filter((b) => cat(b) !== 'done').length };
    }).filter((f) => f.done + f.qa + f.dev > 0);

    // Work items by state.
    const row = (type: string, list: RawItem[]) => ({ type, new: list.filter((w) => cat(w) === 'new').length, active: list.filter((w) => cat(w) === 'active' && !blocked(w)).length,
        qa: list.filter((w) => cat(w) === 'qa' && !blocked(w)).length, blocked: list.filter((w) => blocked(w) && cat(w) !== 'done').length, done: list.filter((w) => cat(w) === 'done').length, total: list.length });
    const workTable = [row('Stories', stories), row('Bugs', bugs), row('Tasks', tasks)].filter((r) => r.total > 0);

    // Testing tasks by kind (SIT testing, UAT testing…): the matched words.
    const kinds = new Map<string, { done: number; total: number }>();
    for (const t of testingTasks) {
        const title = s(F(t, 'System.Title'));
        const k = (/\bsit\b/i.test(title) ? 'SIT testing' : /\buat\b/i.test(title) ? 'UAT testing' : /regression/i.test(title) ? 'Regression' : /smoke/i.test(title) ? 'Smoke' : 'Other testing');
        const e = kinds.get(k) ?? { done: 0, total: 0 }; e.total++; if (cat(t) === 'done') e.done++; kinds.set(k, e);
    }

    // Test plan suites (points by outcome).
    const suites: Dashboard['suites'] = (input.plan?.suites ?? []).map((su) => {
        const pts = (input.plan?.points ?? []).filter((p) => p.suite === su.id).map((p) => outcomeOf(p.outcome));
        return { id: su.id, name: su.name, passed: pts.filter((o) => o === 'passed').length, failed: pts.filter((o) => o === 'failed').length, blocked: pts.filter((o) => o === 'blocked').length, notRun: pts.filter((o) => o === 'notrun').length };
    }).filter((x) => x.passed + x.failed + x.blocked + x.notRun > 0);
    const allPts = (input.plan?.points ?? []).map((p) => outcomeOf(p.outcome));

    // Test execution in the window, by kind.
    const smokeRe = new RegExp(st.smokePattern || '$^', 'i');
    const kindOf = (r: DashInput['testRuns'][number]): 'smoke' | 'automated' | 'manual' => (smokeRe.test(`${r.stage ?? ''} ${r.name}`) ? 'smoke' : r.automated ? 'automated' : 'manual');
    const days: Dashboard['execution']['days'] = [];
    for (let d = new Date(day(input.window.from)); d <= input.window.to; d = new Date(d.getTime() + 86_400_000)) days.push({ date: day(d), smoke: 0, automated: 0, manual: 0 });
    const kindTotals = { smoke: { runs: 0, results: 0, passed: 0 }, automated: { runs: 0, results: 0, passed: 0 }, manual: { runs: 0, results: 0, passed: 0 } };
    for (const r of input.testRuns) {
        const k = kindOf(r);
        kindTotals[k].runs++; kindTotals[k].results += r.total; kindTotals[k].passed += r.passed;
        const dd = r.completed ? days.find((x) => x.date === r.completed!.slice(0, 10)) : undefined;
        if (dd) dd[k] += r.total;
    }

    // Deployments: per pipeline (application) and environment, the newest run that reached that environment.
    const envs = st.environments;
    const envOf = (name: string) => envs.find((e) => word(e).test(name));
    const stateOf = (x: StageSummary): 'ok' | 'bad' | 'wait' | 'skip' | 'running' => (x.waiting ? 'wait' : x.state !== 'completed' ? (x.state === 'pending' ? 'skip' : 'running') : /succeeded/i.test(x.result ?? '') ? 'ok' : /skipped|canceled/i.test(x.result ?? '') ? 'skip' : 'bad');
    const apps = new Map<number, Dashboard['deployments']['apps'][number]>();
    const runRows: Dashboard['deployments']['runs'] = [];
    for (const d of input.deploys) {
        const when = d.run.finished ?? d.run.started ?? d.run.queued ?? '';
        const app = apps.get(d.pipeline.id) ?? { pipelineId: d.pipeline.id, name: d.pipeline.name, cells: Object.fromEntries(envs.map((e) => [e, null])) };
        apps.set(d.pipeline.id, app);
        const reached: string[] = [];
        let runSmoke: { passed: number; total: number; state: 'ok' | 'bad' } | null = null;
        for (const e of envs) {
            const own = d.stages.filter((x) => envOf(`${x.name} ${x.identifier ?? ''}`) === e);
            if (!own.length || own.every((x) => stateOf(x) === 'skip' && !x.waiting)) continue;
            reached.push(e);
            const smokeStages = own.filter((x) => smokeRe.test(`${x.name} ${x.identifier ?? ''}`));
            const tests = d.tests.filter((t) => envOf(`${t.stage ?? ''} ${t.job ?? ''} ${t.name}`) === e && (smokeRe.test(`${t.stage ?? ''} ${t.job ?? ''} ${t.name}`) || smokeStages.some((x) => (x.identifier ?? x.name) === t.stage)));
            const smoke = tests.length ? { passed: tests.reduce((n, t) => n + t.passed, 0), total: tests.reduce((n, t) => n + t.total, 0) } : null;
            const states = own.map(stateOf);
            const smokeState = smokeStages.length ? stateOf(smokeStages[smokeStages.length - 1]) : null;
            const state = states.includes('wait') ? 'wait' : states.includes('running') ? 'running' : (smokeState === 'bad' || (smoke && smoke.passed < smoke.total) || states.includes('bad')) ? 'bad' : (smokeState === 'ok' || smoke) ? 'ok' : 'deployed';
            if (smoke && (!runSmoke || smoke.passed < smoke.total)) runSmoke = { ...smoke, state: smoke.passed < smoke.total ? 'bad' : 'ok' };
            if (!app.cells[e]) app.cells[e] = { build: d.run.number, runId: d.run.id, url: d.run.url, when, state, smoke };
        }
        if (reached.length && runRows.length < 20) runRows.push({ pipeline: d.pipeline.name, build: d.run.number, runId: d.run.id, url: d.run.url, when, environments: reached,
            stages: d.stages.map((x) => ({ name: x.name, state: stateOf(x) })), smoke: runSmoke });
    }
    const appRows = [...apps.values()].filter((a) => Object.values(a.cells).some(Boolean));

    // Bugs by their environment field.
    const envField = st.bugEnvironmentField || (bugs.length ? Object.keys(bugs.flatMap((b) => Object.keys(b.fields)).reduce((o, k) => ({ ...o, [k]: 1 }), {} as Record<string, number>)).find((k) => /environment$/i.test(k) && !/^System\./.test(k)) ?? null : null);
    const envValue = (b: RawItem) => (envField ? s(F(b, envField)).trim() : '') || 'Not set';
    const bugEnvNames = [...new Set([...envs.filter((e) => bugs.some((b) => envValue(b).toUpperCase() === e.toUpperCase())), ...bugs.map(envValue)])];
    const byEnv = bugEnvNames.map((e) => { const l = bugs.filter((b) => envValue(b).toUpperCase() === e.toUpperCase()); return { env: e, open: l.filter((b) => cat(b) !== 'done').length, resolved: l.filter((b) => cat(b) === 'done').length }; });
    const openBugs = bugs.filter((b) => cat(b) !== 'done');
    const openBySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const b of openBugs) openBySeverity[severityOf(s(F(b, 'Microsoft.VSTS.Common.Severity')))]++;

    // Burndown from closed dates (points left each day of the window).
    const total = stories.reduce((n, w) => n + pointsOf(w), 0);
    const closedAt = (w: RawItem) => { const v = s(F(w, 'Microsoft.VSTS.Common.ClosedDate')) || (cat(w) === 'done' ? s(F(w, 'System.ChangedDate')) : ''); return v ? Date.parse(v) : NaN; };
    const today = Date.now();
    const burnDays = days.map((d) => ({ date: d.date, remaining: Date.parse(d.date) > today ? null : total - stories.filter((w) => closedAt(w) <= Date.parse(d.date) + 86_399_999).reduce((n, w) => n + pointsOf(w), 0) }));
    const ideal = days.map((_, i) => Math.round(total * (1 - i / Math.max(1, days.length - 1))));

    const storiesDone = stories.filter((w) => cat(w) === 'done').length;
    const pointsDone = stories.filter((w) => cat(w) === 'done').reduce((n, w) => n + pointsOf(w), 0);
    const smokeCells = appRows.flatMap((a) => Object.values(a.cells)).filter((c): c is NonNullable<typeof c> => !!c && !!c.smoke);
    const watch: Dashboard['watch'] = [];
    for (const a of appRows) for (const e of envs) { const c = a.cells[e]; if (c?.state === 'bad') watch.push({ level: 'high', text: `${a.name}: ${e} ${c.smoke ? `smoke ${c.smoke.passed} of ${c.smoke.total} passed` : 'deployment failed'} (build ${c.build})` }); }
    for (const b of openBugs.filter((x) => /prod/i.test(envValue(x)))) watch.push({ level: 'high', text: `Bug #${b.id} open in ${envValue(b)}: ${s(F(b, 'System.Title'))}` });
    const inDev = stories.filter((w) => cat(w) === 'new' || cat(w) === 'active').length;
    if (inDev) watch.push({ level: 'medium', text: `${inDev} ${inDev === 1 ? 'story' : 'stories'} still in development` });
    const noTests = storyRows.filter((r) => r.result === 'none').length;
    if (noTests) watch.push({ level: 'medium', text: `${noTests} ${noTests === 1 ? 'story has' : 'stories have'} no test cases` });
    for (const a of appRows) for (const e of envs) { const c = a.cells[e]; if (c?.state === 'wait') watch.push({ level: 'low', text: `${a.name}: ${e} waits for approval (build ${c.build})` }); }
    const notRun = allPts.filter((o) => o === 'notrun').length;
    if (notRun) watch.push({ level: 'low', text: `${notRun} test points not run yet` });

    return {
        release: input.release,
        window: { from: day(input.window.from), to: day(input.window.to) },
        scope: { features: featureRows.length, stories: stories.length, points: total, bugs: bugs.length, testingTasks: testingTasks.length, testCases: allCases.size, applications: appRows.length },
        kpis: {
            storiesDone, storiesQa: stories.filter((w) => cat(w) === 'qa').length, storiesDev: inDev, storiesTotal: stories.length, pointsDone, pointsTotal: total,
            pointsPassed: allPts.filter((o) => o === 'passed').length, pointsFailed: allPts.filter((o) => o === 'failed').length, pointsBlocked: allPts.filter((o) => o === 'blocked').length, pointsNotRun: notRun, pointsTotalPlan: allPts.length,
            automated: automatedSet.size, testCases: allCases.size, smokePassed: smokeCells.filter((c) => c.state === 'ok').length, smokeTotal: smokeCells.length,
            bugsOpen: openBugs.length, bugsOpenByEnv: Object.fromEntries(byEnv.filter((b) => b.open).map((b) => [b.env, b.open])), storiesWithoutTests: noTests,
        },
        features: featureRows,
        burndown: total ? { total, days: burnDays, ideal } : null,
        workTable,
        testingTasks: [...kinds.entries()].map(([kind, v]) => ({ kind, ...v })),
        suites,
        automation: { byField: auto.field, byTagOnly: auto.tag, byScenarioOnly: auto.scenario, manual: auto.manual, mismatched: mismatched.slice(0, 200) },
        execution: { days, kinds: (['smoke', 'automated', 'manual'] as const).map((k) => ({ kind: k, ...kindTotals[k] })) },
        stories: storyRows,
        deployments: { environments: envs, apps: appRows, runs: runRows },
        bugs: { field: envField, byEnv, openBySeverity, open: openBugs.map((b) => ({ id: b.id, title: s(F(b, 'System.Title')), url: url(b.id), env: envValue(b), severity: s(F(b, 'Microsoft.VSTS.Common.Severity')), state: s(F(b, 'System.State')) })).slice(0, 50) },
        prs: input.prs,
        watch: watch.slice(0, 12),
        notes: input.notes,
    };

}

// ---------------------------------------------------------------- collecting from Azure DevOps
export interface DashQuery { release: string; areas: string[]; iterations: string[]; plan?: number; person?: string }

const chunks = <T>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

async function itemsWithRelations(ado: AdoClient, ids: number[]): Promise<RawItem[]> {
    const out: RawItem[] = [];
    for (const c of chunks([...new Set(ids)], 200)) {
        const r = await ado.get<{ value: RawItem[] }>(`wit/workitems?ids=${c.join(',')}&$expand=relations&errorPolicy=omit`);
        out.push(...(r.value ?? []).filter(Boolean));
    }
    return out;
}

/** The choices of the filter bar: release tags, area paths, iterations (with dates), test plans. */
export async function dashboardOptions(ado: AdoClient, st: DashSettings): Promise<{ releases: string[]; areas: string[]; iterations: Array<{ path: string; start?: string; finish?: string }>; plans: Array<{ id: number; name: string }>; notes: string[] }> {
    const notes: string[] = [];
    const re = new RegExp(st.releaseTagPattern || '.', 'i');
    let releases: string[] = [];
    try {
        const r = await ado.get<{ value: Array<{ name: string }> }>('wit/tags?api-version=7.1-preview.1');
        releases = (r.value ?? []).map((t) => t.name).filter((n) => re.test(n));
    } catch {
        // Older servers: the tags of recent work items that match.
        try {
            const q = await ado.post<{ workItems: Array<{ id: number }> }>('wit/wiql?$top=1000', { query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Tags] <> '' AND [System.ChangedDate] >= @today - 365 ORDER BY [System.ChangedDate] DESC` });
            const set = new Set<string>();
            for (const c of chunks(q.workItems.map((w) => w.id), 200)) {
                const r = await ado.post<{ value: RawItem[] }>('wit/workitemsbatch', { ids: c, fields: ['System.Tags'], errorPolicy: 'omit' });
                for (const w of r.value ?? []) for (const t of tagsOf(w)) if (re.test(t)) set.add(t);
            }
            releases = [...set];
        } catch (e) { notes.push(`Release tags could not be listed: ${(e as Error).message}`); }
    }
    // Newest first when the tag holds a date (Release 12.12.2026, R-2026-12-12…), else by name.
    const dateOf = (t: string) => { const m = /(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/.exec(t) ?? /(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})/.exec(t); if (!m) return 0; return m[1].length === 4 ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : Date.UTC(+m[3], +m[1] - 1, +m[2]); };
    releases.sort((a, b) => dateOf(b) - dateOf(a) || a.localeCompare(b));
    const walk = (n: { path?: string; name: string; children?: unknown[]; attributes?: { startDate?: string; finishDate?: string } }, parent: string, out: Array<{ path: string; start?: string; finish?: string }>) => {
        const p = parent ? `${parent}\\${n.name}` : n.name;
        out.push({ path: p, ...(n.attributes?.startDate ? { start: n.attributes.startDate } : {}), ...(n.attributes?.finishDate ? { finish: n.attributes.finishDate } : {}) });
        for (const c of (n.children ?? []) as typeof n[]) walk(c, p, out);
    };
    const areas: Array<{ path: string }> = [], iterations: Array<{ path: string; start?: string; finish?: string }> = [];
    try { walk(await ado.get('wit/classificationnodes/Areas?$depth=6'), '', areas); } catch (e) { notes.push(`Area paths: ${(e as Error).message}`); }
    try { walk(await ado.get('wit/classificationnodes/Iterations?$depth=6'), '', iterations); } catch (e) { notes.push(`Iterations: ${(e as Error).message}`); }
    let plans: Array<{ id: number; name: string }> = [];
    try { plans = (await new TestPlans(ado).plans()).map((p) => ({ id: p.id, name: p.name })); } catch (e) { notes.push(`Test plans: ${(e as Error).message}`); }
    return { releases: releases.slice(0, 200), areas: areas.map((a) => a.path), iterations: iterations.slice(1).reverse(), plans, notes };
}

export async function collectDashboard(ado: AdoClient, q: DashQuery, st: DashSettings, o: { webBase: string; scenarioLinked: Set<number>; now?: Date; iterationDates?: Array<{ path: string; start?: string; finish?: string }> }): Promise<Dashboard> {
    const notes: string[] = [];
    const now = o.now ?? new Date();
    const where = [`[System.TeamProject] = @project`, `[System.Tags] CONTAINS ${wiqlString(q.release)}`];
    if (q.areas.length) where.push(`(${q.areas.map((a) => `[System.AreaPath] UNDER ${wiqlString(a)}`).join(' OR ')})`);
    if (q.iterations.length) where.push(`(${q.iterations.map((i) => `[System.IterationPath] UNDER ${wiqlString(i)}`).join(' OR ')})`);
    if (q.person) where.push(`[System.AssignedTo] = ${/^@me$/i.test(q.person) ? '@Me' : wiqlString(q.person)}`);
    const res = await ado.post<{ workItems: Array<{ id: number }> }>('wit/wiql?$top=5000', { query: `SELECT [System.Id] FROM WorkItems WHERE ${where.join(' AND ')}` });
    const tagged = await itemsWithRelations(ado, res.workItems.map((w) => w.id));
    // Child tasks of the release's stories and bugs (tasks rarely carry the tag), and the stories' features.
    const childIds = tagged.flatMap((w) => (w.relations ?? []).filter((r) => /Hierarchy-Forward$/i.test(r.rel)).map((r) => relId(r.url)));
    const parentIds = tagged.filter((w) => STORY.test(typeOf(w))).flatMap((w) => (w.relations ?? []).filter((r) => /Hierarchy-Reverse$/i.test(r.rel)).map((r) => relId(r.url)));
    const have = new Set(tagged.map((w) => w.id));
    const extra = (await itemsWithRelations(ado, [...childIds, ...parentIds].filter((id) => Number.isFinite(id) && !have.has(id))))
        .filter((w) => /^task$/i.test(typeOf(w)) || /^feature$/i.test(typeOf(w)));
    const items = [...tagged, ...extra];
    // State categories of the types present.
    const cats = new Map<string, string>();
    for (const type of [...new Set(items.map(typeOf))]) {
        try {
            const r = await ado.get<{ value: Array<{ name: string; category: string }> }>(`wit/workitemtypes/${encodeURIComponent(type)}/states`);
            for (const x of r.value ?? []) cats.set(`${type}|${x.name}`.toLowerCase(), x.category);
        } catch { /* by name */ }
    }
    // Test cases: the stories' Tested By links and the plan's points.
    const tp = new TestPlans(ado);
    let plan: DashInput['plan'] = null;
    if (q.plan) {
        try {
            const suites = await tp.suites(q.plan);
            const points: NonNullable<DashInput['plan']>['points'] = [];
            for (const su of suites) { try { for (const p of await tp.points(q.plan, su.id)) points.push({ suite: su.id, testCase: p.testCase, outcome: p.outcome }); } catch { /* an empty or query suite */ } }
            plan = { suites: suites.map((x) => ({ id: x.id, name: x.name, parent: x.parent })), points };
        } catch (e) { notes.push(`Test plan ${q.plan}: ${(e as Error).message}`); }
    } else notes.push('No test plan chosen: test case outcomes come from a test plan.');
    const tcIds = [...new Set([...items.flatMap((w) => (w.relations ?? []).filter((r) => /TestedBy-Forward$/i.test(r.rel)).map((r) => relId(r.url))), ...(plan?.points ?? []).map((p) => p.testCase)])].filter(Number.isFinite);
    const testCases: RawItem[] = [];
    for (const c of chunks(tcIds, 200)) {
        try {
            const r = await ado.post<{ value: RawItem[] }>('wit/workitemsbatch', { ids: c, fields: ['System.Id', 'System.Title', 'System.Tags', 'System.WorkItemType', 'Microsoft.VSTS.TCM.AutomationStatus'], errorPolicy: 'omit' });
            testCases.push(...(r.value ?? []).filter((w) => w && /test case/i.test(typeOf(w))));
        } catch (e) { notes.push(`Test cases: ${(e as Error).message}`); break; }
    }
    // The release window: the chosen iterations' dates, else the last 30 days.
    const dates = (o.iterationDates ?? []).filter((i) => q.iterations.some((p) => i.path === p || i.path.startsWith(`${p}\\`)));
    const starts = dates.map((d) => Date.parse(d.start ?? '')).filter(Number.isFinite);
    const ends = dates.map((d) => Date.parse(d.finish ?? '')).filter(Number.isFinite);
    const from = new Date(starts.length ? Math.min(...starts) : now.getTime() - 30 * 86_400_000);
    const to = new Date(Math.min(now.getTime() + 0, ends.length ? Math.max(...ends, now.getTime()) : now.getTime()));
    // Test runs in the window (the API takes at most 7 days per call).
    const testRuns: DashInput['testRuns'] = [];
    try {
        for (let a = from.getTime(); a < to.getTime(); a += 7 * 86_400_000) {
            const b = Math.min(a + 7 * 86_400_000 - 1000, to.getTime());
            // At most 100 a page: follow the continuation token (up to 20 pages a week).
            let token: string | undefined;
            for (let page = 0; page < 20; page++) {
                const r = await ado.page<{ value: Array<Record<string, any>> }>(`test/runs?minLastUpdatedDate=${new Date(a).toISOString()}&maxLastUpdatedDate=${new Date(b).toISOString()}&$top=100&includeRunDetails=true${token ? `&continuationToken=${encodeURIComponent(token)}` : ''}`, 'Test Management (Read)');
                for (const t of r.data.value ?? []) testRuns.push({ completed: t.completedDate, automated: t.isAutomated === true, name: String(t.name ?? ''), stage: t.pipelineReference?.stageReference?.stageName, total: Number(t.totalTests ?? 0), passed: Number(t.passedTests ?? 0) });
                token = r.next;
                if (!token) break;
            }
        }
    } catch (e) { notes.push(`Test runs: ${(e as Error).message}`); }
    // Deployment pipelines: their recent runs, stages and published test results (the smoke stage).
    const pipes = new Pipelines(ado);
    const deploys: DashInput['deploys'] = [];
    try {
        const re = st.deployPipelinePattern ? new RegExp(st.deployPipelinePattern, 'i') : null;
        const defs = (await pipes.definitions({ top: 500 })).items.filter((d) => !re || re.test(`${d.folder} ${d.name}`)).slice(0, 15);
        for (const d of defs) {
            const runs = (await pipes.runs({ pipelineId: d.id, top: 8 })).items.filter((r) => Date.parse(r.queued ?? r.started ?? '') >= from.getTime() - 30 * 86_400_000);
            for (const r of runs) {
                let stages: StageSummary[] = [], tests: PublishedTestRun[] = [];
                try { stages = Pipelines.stages(await pipes.rawTimeline(r.id)); } catch { /* no timeline */ }
                if (!stages.some((x) => st.environments.some((e) => word(e).test(`${x.name} ${x.identifier ?? ''}`)))) continue;
                try { tests = await pipes.publishedTestRuns(r.id); } catch { /* no test results */ }
                deploys.push({ pipeline: { id: d.id, name: d.name }, run: { id: r.id, number: r.number, url: r.url, finished: r.finished, started: r.started, queued: r.queued, status: r.status, result: r.result }, stages, tests });
            }
        }
    } catch (e) { notes.push(`Pipelines: ${(e as Error).message}`); }
    // Pull requests linked to the release's work items.
    const prs: Dashboard['prs'] = [];
    const prLinks = [...new Set(items.flatMap((w) => (w.relations ?? []).filter((r) => /ArtifactLink/i.test(r.rel) && /PullRequestId/i.test(r.url)).map((r) => decodeURIComponent(r.url))))].slice(0, 25);
    for (const l of prLinks) {
        const m = /PullRequestId\/([^/]+)\/([^/]+)\/(\d+)$/i.exec(l);
        if (!m) continue;
        try {
            const p = await ado.get<Record<string, any>>(`git/repositories/${m[2]}/pullrequests/${m[3]}`, 'project', 'Code (Read)');
            const votes = (p.reviewers ?? []) as Array<{ vote: number }>;
            prs.push({ id: Number(p.pullRequestId), title: String(p.title ?? ''), repository: String(p.repository?.name ?? ''), status: String(p.status ?? ''), created: p.creationDate,
                url: `${o.webBase}/_git/${encodeURIComponent(String(p.repository?.name ?? ''))}/pullrequest/${p.pullRequestId}`,
                votes: { approved: votes.filter((v) => v.vote >= 5).length, waiting: votes.filter((v) => v.vote === 0 || v.vote === -5).length, rejected: votes.filter((v) => v.vote === -10).length } });
        } catch { /* another project's repository, or no access */ }
    }
    return assembleDashboard({ release: q.release, items, stateCategory: (t, s2) => cats.get(`${t}|${s2}`.toLowerCase()), testCases, scenarioLinked: o.scenarioLinked, plan, testRuns, deploys, prs, window: { from, to }, webBase: o.webBase, notes }, st);
}

/** What Copilot gets to write the release summary: the page's numbers, no more. */
export function summaryFacts(d: Dashboard): Record<string, unknown> {
    return {
        release: d.release, window: d.window, scope: d.scope, kpis: d.kpis,
        features: d.features.map((f) => ({ title: f.title, done: f.done, withQa: f.qa, inDevelopment: f.dev, testCases: f.testCases, passed: f.passed, automated: f.automated, openBugs: f.openBugs })),
        testPlanSuites: d.suites, automation: { ...d.automation, mismatched: d.automation.mismatched.length },
        execution: d.execution.kinds,
        deployments: d.deployments.apps.map((a) => ({ application: a.name, environments: Object.fromEntries(Object.entries(a.cells).filter(([, c]) => c).map(([e, c]) => [e, { build: c!.build, state: c!.state, smoke: c!.smoke }])) })),
        bugs: { byEnvironment: d.bugs.byEnv, openBySeverity: d.bugs.openBySeverity, open: d.bugs.open.slice(0, 10).map((b) => ({ id: b.id, title: b.title, environment: b.env, severity: b.severity, state: b.state })) },
        storiesWithoutTests: d.stories.filter((s2) => s2.result === 'none').map((s2) => ({ id: s2.id, title: s2.title })).slice(0, 10),
        storiesFailing: d.stories.filter((s2) => s2.result === 'failed').map((s2) => ({ id: s2.id, title: s2.title, failed: s2.failed })).slice(0, 10),
        pullRequests: d.prs.map((p) => ({ id: p.id, title: p.title, status: p.status, votes: p.votes })),
    };
}
export const SUMMARY_INSTRUCTIONS = `You write the release summary at the top of a team's release dashboard. You get the dashboard's data as JSON.
Write two short paragraphs of plain English (no headings, no lists, no markdown), at most 120 words in all:
1. Where the release stands: stories done / with QA / in development, test cases passed, failed and not run, automation coverage.
2. What needs attention: failed smoke stages (with the application and environment), open bugs (say their environment), stories without tests, deployments waiting.
Use only numbers that are in the data; never invent or estimate. Do not say whether the release should go ahead or not (no go / no-go, no recommendation). Name builds by their number when you mention a deployment.`;

/** The summary written from the numbers when Copilot is not available. */
export function rulesSummary(d: Dashboard): string {
    const k = d.kpis;
    const n = (x: number, one: string, many = `${one}s`) => `${x} ${x === 1 ? one : many}`;
    const p1 = [`${d.release}: ${k.storiesDone} of ${n(k.storiesTotal, 'story', 'stories')} done, ${k.storiesQa} with QA and ${k.storiesDev} in development (${k.pointsDone} of ${k.pointsTotal} points).`];
    if (k.pointsTotalPlan) p1.push(`Test points: ${k.pointsPassed} passed, ${k.pointsFailed} failed, ${k.pointsBlocked} blocked and ${k.pointsNotRun} not run, of ${k.pointsTotalPlan}.`);
    if (k.testCases) p1.push(`${k.automated} of ${n(k.testCases, 'test case')} are automated.`);
    const p2: string[] = [];
    for (const a of d.deployments.apps) for (const e of d.deployments.environments) { const c = a.cells[e]; if (c?.state === 'bad') p2.push(`${a.name} build ${c.build} in ${e}: ${c.smoke ? `smoke ${c.smoke.passed} of ${c.smoke.total} passed` : 'deployment failed'}.`); }
    const open = d.bugs.byEnv.filter((b) => b.open).map((b) => (b.env === 'Not set' ? `${b.open} with no environment set` : `${b.open} in ${b.env}`));
    if (open.length) p2.push(`Open bugs: ${open.join(', ')}.`);
    if (k.storiesWithoutTests) p2.push(`${n(k.storiesWithoutTests, 'story has', 'stories have')} no test cases.`);
    const waiting = d.deployments.apps.flatMap((a) => d.deployments.environments.filter((e) => a.cells[e]?.state === 'wait').map((e) => `${a.name} ${e}`));
    if (waiting.length) p2.push(`Waiting for approval: ${waiting.join(', ')}.`);
    return [p1.join(' '), p2.join(' ') || 'Nothing else needs attention.'].join('\n\n');
}
