/** Requirements coverage (src/ado/coverage.ts). */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildCoverage, CoverageReader, findLocal, mergeOutcomes, requirementStatus, testCaseVerdict } from '../src/ado/coverage';

const at = (m: number) => new Date(Date.UTC(2026, 10, 1, 10, m)).toISOString();

test('Test Plans outcomes merge worst first, and unknown outcomes are not run', () => {
    assert.equal(mergeOutcomes([]), undefined);
    assert.deepEqual(mergeOutcomes([{ outcome: 'Passed', plan: 9 }, { outcome: 'Failed', plan: 4 }, { outcome: 'Blocked', plan: 4 }]), { outcome: 'failed', plans: [4, 9], points: 3 });
    assert.equal(mergeOutcomes([{ outcome: 'Unspecified' }, { outcome: 'Passed' }])!.outcome, 'passed');
    assert.equal(mergeOutcomes([{ outcome: 'None' }])!.outcome, 'not run');
});

test('A scenario finds its latest local result by line, else by name, and an outline row that failed wins', () => {
    const sc = { file: 'test/p/features/a.feature', line: 10, name: 'Add an employee' };
    assert.equal(findLocal(sc, [{ file: sc.file, line: 30, name: 'Other', latest: { status: 'passed', at: at(1), run: 'r1' } }]), undefined);
    assert.equal(findLocal(sc, [{ file: sc.file, line: 10, name: 'Renamed', latest: { status: 'passed', at: at(1), run: 'r1' } }])!.status, 'passed');
    const outline = [
        { file: sc.file, name: 'Add an employee_Iteration-1', latest: { status: 'passed' as const, at: at(5), run: 'r2' } },
        { file: sc.file, name: 'Add an employee_Iteration-2', latest: { status: 'failed' as const, at: at(5), run: 'r2' } },
        { file: sc.file, name: 'Add an employee_Iteration-3', latest: { status: 'failed' as const, at: at(1), run: 'r1' } },
    ];
    assert.deepEqual(findLocal(sc, outline), { status: 'failed', at: at(5), run: 'r2' });
    // An older failure does not outweigh a newer pass.
    assert.equal(findLocal(sc, [outline[0], outline[2]])!.status, 'passed');
    // Another file with the same name is not this scenario.
    assert.equal(findLocal(sc, [{ file: 'test/p/features/b.feature', line: 10, name: sc.name, latest: { status: 'failed', at: at(1), run: 'r1' } }]), undefined);
});

test('A test case is judged by its runs here first, then by Test Plans; half-run is not passed', () => {
    const s = (status?: 'passed' | 'failed' | 'skipped') => ({ file: 'f', line: 1, name: 'n', ...(status ? { latest: { status, at: at(1), run: 'r' } } : {}) });
    const adoPass = { outcome: 'passed', plans: [1], points: 1 };
    assert.deepEqual(testCaseVerdict([s('passed'), s('passed')]), { verdict: 'passed', source: 'local' });
    assert.deepEqual(testCaseVerdict([s('passed'), s('failed')], adoPass), { verdict: 'failed', source: 'local' });
    // One scenario never ran here: Test Plans decides when it has a result.
    assert.deepEqual(testCaseVerdict([s('passed'), s()], adoPass), { verdict: 'passed', source: 'ado' });
    assert.deepEqual(testCaseVerdict([s('passed'), s()]), { verdict: 'not-run', source: 'local' });
    // Manual test case (no scenario), tested in Test Plans.
    assert.deepEqual(testCaseVerdict([], { outcome: 'failed', plans: [1], points: 1 }), { verdict: 'failed', source: 'ado' });
    assert.deepEqual(testCaseVerdict([s('skipped')]), { verdict: 'not-run' });
    assert.deepEqual(testCaseVerdict([]), { verdict: 'not-run' });
});

test('A requirement is failing, passing, partial, not run or untested', () => {
    assert.equal(requirementStatus([]), 'no-tests');
    assert.equal(requirementStatus([{ verdict: 'passed' }, { verdict: 'blocked' }]), 'failing');
    assert.equal(requirementStatus([{ verdict: 'passed' }, { verdict: 'passed' }]), 'passing');
    assert.equal(requirementStatus([{ verdict: 'passed' }, { verdict: 'not-run' }]), 'partial');
    assert.equal(requirementStatus([{ verdict: 'not-run' }]), 'not-run');
});

test('The coverage view joins requirements, test cases, scenarios and results, and counts each test case once', () => {
    const req = (id: number, tests: number[]) => ({ id, title: `Story ${id}`, type: 'User Story', state: 'Active', url: `u/${id}`, tests });
    const cov = buildCoverage({
        requirements: [req(1, [11, 12, 12]), req(2, [12]), req(3, [])],
        testCases: new Map([[11, { title: 'Log in', url: 'u/11', state: 'Design', automationStatus: 'Automated' }], [12, { title: 'Log out', url: 'u/12' }]]),
        scenarios: new Map([[11, [{ file: 'test/p/features/login.feature', line: 4, name: 'Log in' }]]]),
        local: [{ file: 'test/p/features/login.feature', line: 4, name: 'Log in', latest: { status: 'passed', at: at(2), run: 'r9' } }],
        outcomes: new Map([[12, { outcome: 'failed', plans: [417], points: 1 }]]),
    });
    const [r1, r2, r3] = cov.requirements;
    assert.deepEqual(r1.testCases.map((t) => [t.id, t.verdict, t.source]), [[11, 'passed', 'local'], [12, 'failed', 'ado']]);
    assert.equal(r1.testCases[0].scenarios[0].latest!.run, 'r9');
    assert.equal(r1.status, 'failing');
    assert.equal(r1.manual, 1);
    assert.equal(r2.status, 'failing');
    assert.equal(r3.status, 'no-tests');
    assert.deepEqual(cov.summary, {
        requirements: 3, covered: 2, testCases: 2, automated: 1,
        byStatus: { 'no-tests': 1, 'not-run': 0, failing: 2, partial: 0, passing: 0 },
        coverage: 67, automation: 50, passing: 0,
    });
    const empty = buildCoverage({ requirements: [], testCases: new Map(), scenarios: new Map(), local: [], outcomes: new Map() });
    assert.deepEqual([empty.summary.coverage, empty.summary.automation, empty.summary.passing], [null, null, null]);
});

test('The reader follows Tested By links, reads points for the test cases, and falls back on the requirement types', async () => {
    const calls: string[] = [];
    const ado = {
        orgUrl: 'https://dev.azure.com/org', projectName: 'proj',
        async get(p: string) {
            calls.push(`GET ${p}`);
            if (p.startsWith('wit/workitemtypecategories')) throw new Error('404');
            if (p.includes('$expand=relations')) return { value: [{ id: 1, relations: [
                { rel: 'Microsoft.VSTS.Common.TestedBy-Forward', url: 'https://dev.azure.com/org/_apis/wit/workItems/11' },
                { rel: 'System.LinkTypes.Hierarchy-Reverse', url: 'https://dev.azure.com/org/_apis/wit/workItems/5' },
            ] }, null] };
            return { value: [] };
        },
        async post(p: string, b: unknown) {
            calls.push(`POST ${p} ${JSON.stringify(b)}`);
            return { points: [{ outcome: 'Passed', testCase: { id: '11' }, testPlan: { id: '417' } }, { outcome: 'Failed', testCase: { id: '11' }, testPlan: { id: '500' } }] };
        },
    };
    const r = new CoverageReader(ado as never);
    assert.deepEqual(await r.requirementTypes(['Bug', 'Product Backlog Item', 'Task']), ['Product Backlog Item']);
    assert.deepEqual([...(await r.links([1, 2])).entries()], [[1, [11]]]);
    assert.deepEqual((await r.outcomes([11])).get(11), { outcome: 'failed', plans: [417, 500], points: 2 });
    assert.ok(calls.some((c) => c === 'POST test/points {"pointsFilter":{"testcaseIds":[11]}}'));
});
