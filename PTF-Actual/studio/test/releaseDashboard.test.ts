import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assembleDashboard, automationOf, DEFAULT_SETTINGS, readSettings, rulesSummary, summaryFacts, validSettings, writeSettings, type DashInput, type RawItem } from '../src/ado/releaseDashboard';

const WEB = 'https://dev.azure.com/org/Shop';
const rel = (kind: string, id: number) => ({ rel: kind, url: `https://dev.azure.com/org/_apis/wit/workItems/${id}` });
const wi = (id: number, type: string, state: string, extra: Record<string, unknown> = {}, relations: RawItem['relations'] = []): RawItem =>
    ({ id, fields: { 'System.WorkItemType': type, 'System.State': state, 'System.Title': `${type} ${id}`, 'System.Tags': 'Release 12.12.2026', ...extra }, relations });
const categories: Record<string, string> = { new: 'Proposed', active: 'InProgress', resolved: 'Resolved', closed: 'Completed', removed: 'Removed', 'ready for qa': 'Resolved' };

function fixture(over: Partial<DashInput> = {}): DashInput {
    const items: RawItem[] = [
        wi(1, 'Feature', 'Active', {}, [rel('System.LinkTypes.Hierarchy-Forward', 10), rel('System.LinkTypes.Hierarchy-Forward', 11), rel('System.LinkTypes.Hierarchy-Forward', 12)]),
        wi(10, 'User Story', 'Closed', { 'Microsoft.VSTS.Scheduling.StoryPoints': 5, 'Microsoft.VSTS.Common.ClosedDate': '2026-11-20T10:00:00Z' }, [rel('System.LinkTypes.Hierarchy-Reverse', 1), rel('Microsoft.VSTS.Common.TestedBy-Forward', 100), rel('Microsoft.VSTS.Common.TestedBy-Forward', 101)]),
        wi(11, 'User Story', 'Ready for QA', { 'Microsoft.VSTS.Scheduling.StoryPoints': 3 }, [rel('System.LinkTypes.Hierarchy-Reverse', 1), rel('Microsoft.VSTS.Common.TestedBy-Forward', 102)]),
        wi(12, 'User Story', 'Active', { 'Microsoft.VSTS.Scheduling.StoryPoints': 2, 'System.Tags': 'Release 12.12.2026; Blocked' }, [rel('System.LinkTypes.Hierarchy-Reverse', 1)]),
        wi(13, 'User Story', 'Removed', { 'Microsoft.VSTS.Scheduling.StoryPoints': 8 }),
        wi(20, 'Bug', 'Active', { 'Custom.Environment': 'PROD', 'Microsoft.VSTS.Common.Severity': '2 - High' }, [rel('System.LinkTypes.Hierarchy-Reverse', 1)]),
        wi(21, 'Bug', 'Closed', { 'Custom.Environment': 'SIT', 'Microsoft.VSTS.Common.Severity': '3 - Medium' }),
        wi(22, 'Bug', 'New', {}),
        wi(30, 'Task', 'Closed', { 'System.Title': 'SIT testing for checkout' }),
        wi(31, 'Task', 'Active', { 'System.Title': 'UAT testing support' }),
        wi(32, 'Task', 'Active', { 'System.Title': 'Build the API' }),
    ];
    return {
        release: 'Release 12.12.2026', items,
        stateCategory: (_t, s) => categories[s.toLowerCase()],
        testCases: [
            { id: 100, fields: { 'System.Title': 'Pay by card', 'System.Tags': '', 'Microsoft.VSTS.TCM.AutomationStatus': 'Automated' } },
            { id: 101, fields: { 'System.Title': 'Refund', 'System.Tags': 'Automated', 'Microsoft.VSTS.TCM.AutomationStatus': 'Not Automated' } },
            { id: 102, fields: { 'System.Title': 'Address', 'System.Tags': 'Manual', 'Microsoft.VSTS.TCM.AutomationStatus': 'Automated' } },
            { id: 103, fields: { 'System.Title': 'Search', 'System.Tags': '', 'Microsoft.VSTS.TCM.AutomationStatus': 'Not Automated' } },
        ],
        scenarioLinked: new Set([103]),
        plan: { suites: [{ id: 7, name: 'Checkout', parent: null }], points: [
            { suite: 7, testCase: 100, outcome: 'Passed' }, { suite: 7, testCase: 101, outcome: 'Failed' }, { suite: 7, testCase: 102, outcome: 'Unspecified' }, { suite: 7, testCase: 103, outcome: 'Passed' },
        ] },
        testRuns: [
            { completed: '2026-11-20T08:00:00Z', automated: true, name: 'Nightly', total: 10, passed: 9 },
            { completed: '2026-11-21T08:00:00Z', automated: true, name: 'Results', stage: 'Smoke_SIT', total: 4, passed: 4 },
            { completed: '2026-11-21T09:00:00Z', automated: false, name: 'Manual pass', total: 3, passed: 2 },
        ],
        deploys: [
            { pipeline: { id: 5, name: 'payments-deploy' }, run: { id: 900, number: '5.2.0', url: 'u900', finished: '2026-11-22T10:00:00Z', status: 'completed', result: 'failed' },
                stages: [
                    { id: 'a', identifier: 'Deploy_DEV', name: 'Deploy DEV', state: 'completed', result: 'succeeded', order: 1, attempt: 1, retried: false },
                    { id: 'b', identifier: 'Smoke_DEV', name: 'Smoke DEV', state: 'completed', result: 'failed', order: 2, attempt: 1, retried: false },
                    { id: 'c', identifier: 'Deploy_SIT', name: 'Deploy SIT', state: 'pending', order: 3, attempt: 1, retried: false },
                ] as DashInput['deploys'][number]['stages'],
                tests: [{ id: 1, name: 'Smoke tests', state: 'Completed', total: 10, passed: 8, failed: 2, notExecuted: 0, url: '', stage: 'Smoke_DEV' }] as DashInput['deploys'][number]['tests'] },
            { pipeline: { id: 5, name: 'payments-deploy' }, run: { id: 899, number: '5.1.9', url: 'u899', finished: '2026-11-21T10:00:00Z', status: 'completed', result: 'succeeded' },
                stages: [
                    { id: 'a', identifier: 'Deploy_DEV', name: 'Deploy DEV', state: 'completed', result: 'succeeded', order: 1, attempt: 1, retried: false },
                    { id: 'c', identifier: 'Deploy_SIT', name: 'Deploy SIT', state: 'completed', result: 'succeeded', order: 2, attempt: 1, retried: false },
                    { id: 'd', identifier: 'Smoke_SIT', name: 'Smoke SIT', state: 'completed', result: 'succeeded', order: 3, attempt: 1, retried: false },
                    { id: 'e', identifier: 'Deploy_UAT', name: 'Deploy UAT', state: 'inProgress', order: 4, attempt: 1, retried: false, waiting: true },
                ] as DashInput['deploys'][number]['stages'],
                tests: [{ id: 2, name: 'Smoke tests', state: 'Completed', total: 10, passed: 10, failed: 0, notExecuted: 0, url: '', stage: 'Smoke_SIT' }] as DashInput['deploys'][number]['tests'] },
        ],
        prs: [],
        window: { from: new Date('2026-11-18T00:00:00Z'), to: new Date('2026-11-24T00:00:00Z') },
        webBase: WEB, notes: [],
        ...over,
    };
}

test('automation: the field, or an automated tag, or a linked scenario; a manual tag wins over the field', () => {
    const st = DEFAULT_SETTINGS;
    const tc = (tags: string, status: string): RawItem => ({ id: 1, fields: { 'System.Tags': tags, 'Microsoft.VSTS.TCM.AutomationStatus': status } });
    assert.equal(automationOf(tc('', 'Automated'), false, st), 'field');
    assert.equal(automationOf(tc('automation; smoke', 'Not Automated'), false, st), 'tag');
    assert.equal(automationOf(tc('', 'Not Automated'), true, st), 'scenario');
    assert.equal(automationOf(tc('Manual', 'Automated'), false, st), 'manual');
    assert.equal(automationOf(tc('Not Automated', ''), false, st), 'manual');
    assert.equal(automationOf(tc('automated-ish', ''), false, st), 'manual', 'whole tags only');
});

test('release dashboard: stories, features, test cases, deployments with build numbers and smoke, bugs by their Environment field', () => {
    const d = assembleDashboard(fixture(), DEFAULT_SETTINGS);
    // Removed story left out; categories from the state categories.
    assert.equal(d.kpis.storiesTotal, 3);
    assert.deepEqual([d.kpis.storiesDone, d.kpis.storiesQa, d.kpis.storiesDev], [1, 1, 1]);
    assert.deepEqual([d.kpis.pointsDone, d.kpis.pointsTotal], [5, 10]);
    // Features roll up their child stories.
    assert.equal(d.features.length, 1);
    assert.deepEqual({ done: d.features[0].done, qa: d.features[0].qa, dev: d.features[0].dev, testCases: d.features[0].testCases, passed: d.features[0].passed, automated: d.features[0].automated, openBugs: d.features[0].openBugs },
        { done: 1, qa: 1, dev: 1, testCases: 3, passed: 1, automated: 2, openBugs: 1 });
    // Blocked counted apart; Removed not counted.
    const stories = d.workTable.find((r) => r.type === 'Stories')!;
    assert.deepEqual([stories.active, stories.blocked, stories.total], [0, 1, 3]);
    // Testing tasks by title.
    assert.deepEqual(d.testingTasks, [{ kind: 'SIT testing', done: 1, total: 1 }, { kind: 'UAT testing', done: 0, total: 1 }]);
    // Automation: field 1 (100), tag 1 (101), manual tag beats field (102), scenario (103).
    assert.deepEqual([d.automation.byField, d.automation.byTagOnly, d.automation.byScenarioOnly, d.automation.manual], [1, 1, 1, 1]);
    assert.deepEqual(d.automation.mismatched.map((m) => m.id).sort(), [101, 103]);
    assert.equal(d.automation.mismatched[0].url.startsWith(`${WEB}/_workitems/edit/`), true);
    assert.deepEqual([d.kpis.automated, d.kpis.testCases], [3, 4]);
    // Plan outcomes.
    assert.deepEqual([d.kpis.pointsPassed, d.kpis.pointsFailed, d.kpis.pointsNotRun, d.kpis.pointsTotalPlan], [2, 1, 1, 4]);
    assert.deepEqual(d.suites, [{ id: 7, name: 'Checkout', passed: 2, failed: 1, blocked: 0, notRun: 1 }]);
    // Stories and their tests: failing first, then without tests.
    assert.deepEqual(d.stories.map((s) => [s.id, s.result]), [[10, 'failed'], [12, 'none'], [11, 'notrun']]);
    assert.equal(d.kpis.storiesWithoutTests, 1);
    // Execution by kind: the smoke stage's results, automated, manual.
    const kinds = Object.fromEntries(d.execution.kinds.map((x) => [x.kind, x]));
    assert.deepEqual([kinds.smoke.results, kinds.automated.results, kinds.manual.results], [4, 10, 3]);
    assert.equal(d.execution.days.length, 7);
    assert.equal(d.execution.days.find((x) => x.date === '2026-11-21')!.smoke, 4);
    // Deployments: newest run per environment, with its build number; the newest DEV failed its smoke stage; SIT from the run before; UAT waits.
    const app = d.deployments.apps[0];
    assert.equal(app.name, 'payments-deploy');
    assert.deepEqual({ build: app.cells.DEV!.build, state: app.cells.DEV!.state, smoke: app.cells.DEV!.smoke }, { build: '5.2.0', state: 'bad', smoke: { passed: 8, total: 10 } });
    assert.deepEqual({ build: app.cells.SIT!.build, state: app.cells.SIT!.state, smoke: app.cells.SIT!.smoke }, { build: '5.1.9', state: 'ok', smoke: { passed: 10, total: 10 } });
    assert.equal(app.cells.UAT!.state, 'wait');
    assert.equal(app.cells.PROD, null);
    assert.deepEqual(d.deployments.runs.map((r) => [r.build, r.environments, r.smoke?.state]), [['5.2.0', ['DEV'], 'bad'], ['5.1.9', ['DEV', 'SIT', 'UAT'], 'ok']]);
    assert.deepEqual([d.kpis.smokePassed, d.kpis.smokeTotal], [1, 2]);
    // Bugs by the environment field found automatically; no field → Not set.
    assert.equal(d.bugs.field, 'Custom.Environment');
    assert.deepEqual(d.bugs.byEnv, [{ env: 'SIT', open: 0, resolved: 1 }, { env: 'PROD', open: 1, resolved: 0 }, { env: 'Not set', open: 1, resolved: 0 }]);
    assert.deepEqual(d.bugs.openBySeverity, { critical: 0, high: 1, medium: 1, low: 0 });
    assert.deepEqual(d.kpis.bugsOpenByEnv, { PROD: 1, 'Not set': 1 });
    // Burndown: 10 points, 5 closed on 20 Nov.
    assert.equal(d.burndown!.days.find((x) => x.date === '2026-11-19')!.remaining, 10);
    assert.equal(d.burndown!.days.find((x) => x.date === '2026-11-20')!.remaining, 5);
    assert.equal(d.burndown!.ideal[0], 10);
    assert.equal(d.burndown!.ideal[d.burndown!.ideal.length - 1], 0);
    // Watch list: high first items are the failed smoke and the PROD bug; no go / no-go anywhere.
    assert.ok(d.watch.some((w) => w.level === 'high' && /payments-deploy: DEV smoke 8 of 10 passed \(build 5\.2\.0\)/.test(w.text)));
    assert.ok(d.watch.some((w) => w.level === 'high' && /Bug #20 open in PROD/.test(w.text)));
    assert.ok(d.watch.some((w) => w.level === 'low' && /UAT waits for approval \(build 5\.1\.9\)/.test(w.text)));
    const text = rulesSummary(d);
    assert.match(text, /1 of 3 stories done, 1 with QA and 1 in development \(5 of 10 points\)/);
    assert.match(text, /payments-deploy build 5\.2\.0 in DEV: smoke 8 of 10 passed/);
    assert.doesNotMatch(`${text} ${JSON.stringify(d.watch)}`, /no-go|go\/no|recommend/i);
    // What Copilot gets: the numbers, not links.
    const facts = JSON.stringify(summaryFacts(d));
    assert.doesNotMatch(facts, /dev\.azure\.com/);
});

test('release dashboard: the bug environment field and environments are settings; nothing deployed, no plan', () => {
    const st = { ...DEFAULT_SETTINGS, bugEnvironmentField: 'Custom.FoundIn', environments: ['QA', 'PROD'] };
    const items = fixture().items.map((w) => (w.id === 20 ? { ...w, fields: { ...w.fields, 'Custom.FoundIn': 'QA' } } : w));
    const d = assembleDashboard(fixture({ items, plan: null, deploys: [] }), st);
    assert.equal(d.bugs.field, 'Custom.FoundIn');
    assert.deepEqual(d.bugs.byEnv.map((b) => b.env), ['QA', 'Not set']);
    assert.equal(d.deployments.apps.length, 0);
    assert.deepEqual(d.deployments.environments, ['QA', 'PROD']);
    assert.equal(d.kpis.pointsTotalPlan, 0);
    assert.deepEqual(d.suites, []);
});

test('release dashboard settings: validated, saved in the repository, defaults when missing or broken', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdash-'));
    try {
        assert.deepEqual(readSettings(dir), DEFAULT_SETTINGS);
        const st = validSettings({ releaseTagPattern: '^R\\d+', environments: ['DEV', 'PROD'], bugEnvironmentField: 'Custom.Environment' });
        writeSettings(dir, st);
        assert.deepEqual(readSettings(dir), st);
        assert.throws(() => validSettings({ releaseTagPattern: '(' }), /^Error: Release tags: not a valid pattern/);
        assert.throws(() => validSettings({ environments: [] }), /^Error: Environments: at least one/);
        assert.throws(() => validSettings({ bugEnvironmentField: 'x; drop' }), /reference name/);
        assert.throws(() => validSettings({ automatedTags: 'automated' }), /list/);
        fs.writeFileSync(path.join(dir, '.cs-studio', 'release-dashboard.json'), '{ broken');
        assert.deepEqual(readSettings(dir), DEFAULT_SETTINGS);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
