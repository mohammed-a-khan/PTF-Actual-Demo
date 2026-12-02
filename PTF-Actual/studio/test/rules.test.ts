import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fill, ProtectedEnvironment, readRules, RulesEngine, validRule, writeRules, type Happening, type Rule, type RulePollers } from '../src/rules/rules';

const AGENTS = ['automate-story', 'fix-failing', 'code-review'];
const base = { id: 'qa-ready', name: 'Story ready for QA', enabled: true, approval: 'ask', maxPerDay: 5 };

test('rules: checked when saved, in words a person can fix', () => {
    const ok = validRule({ ...base, when: { on: 'work-item-state', state: 'Ready for QA', types: ['User Story'] }, then: [{ do: 'mission', agent: 'automate-story', inputs: { story: '{workItem}' } }, { do: 'comment', text: 'Automation started for {title}' }] }, { agents: AGENTS });
    assert.equal(ok.when.on, 'work-item-state');
    assert.throws(() => validRule({ ...base, when: { on: 'work-item-state', state: 'Ready for QA' }, then: [{ do: 'mission', agent: 'nope' }] }, { agents: AGENTS }), /no mission "nope"/);
    assert.throws(() => validRule({ ...base, when: { on: 'deployed', pipeline: 'shop', environment: 'SIT' }, then: [{ do: 'run-tests', project: 'shop', env: '{env}', tags: '@smoke and {workItem}' }] }), /\{workItem\} is not a value of "An application is deployed/);
    assert.throws(() => validRule({ ...base, approval: 'auto', when: { on: 'pull-request' }, then: [{ do: 'comment', text: 'hi' }] }), /always asks first/);
    assert.throws(() => validRule({ ...base, when: { on: 'keeps-failing', runs: 1 }, then: [{ do: 'notify' }] }), /from 2 to 30/);
    assert.throws(() => validRule({ ...base, when: { on: 'keeps-failing', runs: 3 }, then: [{ do: 'comment', text: 'x' }] }), /has none/);
    assert.throws(() => validRule({ ...base, when: { on: 'deployed', pipeline: '(', environment: 'SIT' }, then: [{ do: 'notify' }] }), /not a valid pattern/);
    assert.throws(() => validRule({ ...base, id: 'Bad Id', when: { on: 'pull-request' }, then: [{ do: 'notify' }] }), /lower-case/);
    assert.throws(() => validRule({ ...base, when: { on: 'pull-request' }, then: [] }), /at least one action/);
    assert.equal(fill('Run {tags} on {env} ({nope})', { env: 'SIT', tags: '@smoke' }), 'Run @smoke on SIT ({nope})');
});

function lab() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
    const now = { t: new Date('2026-12-02T09:00:00Z') };
    const world = { stories: [] as Happening[], deploys: [] as Happening[], prs: [] as Happening[], failing: [] as Happening[] };
    const calls: string[] = [];
    let protectedEnv = '';
    const pollers: RulePollers = {
        workItemsInState: async () => world.stories,
        deployments: async () => world.deploys,
        pullRequests: async () => world.prs,
        failing: () => world.failing,
    };
    const logs: string[] = [];
    const engine = new RulesEngine({
        repoRoot: dir, stateFile: path.join(dir, '.git', 'cs-studio', 'rules-state.json'), pollers, agents: () => AGENTS, now: () => now.t,
        log: (a, t) => logs.push(`${a}: ${t}`),
        actions: {
            runTests: async (a, _why, approved) => { if (a.env === protectedEnv && !approved) throw new ProtectedEnvironment(`${a.env} is protected`); calls.push(`run ${a.project} ${a.env} ${a.tags ?? ''}`); return { id: `run-${calls.length}` }; },
            mission: async (agent, inputs) => { calls.push(`mission ${agent} ${JSON.stringify(inputs)}`); return { id: `m-${calls.length}`, title: agent }; },
            comment: async (vars, text) => { calls.push(`comment #${vars.workItem ?? vars.pr} ${text}`); return 'Commented'; },
            notify: async (title) => { calls.push(`notify ${title}`); return 'Sent'; },
            uiCheck: async (a) => { calls.push(`ui-check ${a.project} ${a.env}`); return { id: 'c1', project: a.project, summary: 'UI check: 2 missing' }; },
        },
    });
    return { dir, now, world, calls, engine, logs, setProtected: (e: string) => { protectedEnv = e; } };
}
const story = (id: number): Happening => ({ key: String(id), title: `User Story #${id} moved to Ready for QA`, vars: { workItem: String(id), title: `Story ${id}`, type: 'User Story', state: 'Ready for QA', assignedTo: '', url: '' } });

test('rules: the first check records only; new events wait in the inbox; approve runs the actions in order, reject runs nothing', async () => {
    const l = lab();
    try {
        writeRules(l.dir, [validRule({ ...base, when: { on: 'work-item-state', state: 'Ready for QA' }, then: [{ do: 'mission', agent: 'automate-story', inputs: { story: '{workItem}', project: 'shop', env: 'sit' } }, { do: 'comment', text: 'Automation started for {title}' }] }, { agents: AGENTS })]);
        l.world.stories = [story(1)];
        assert.equal((await l.engine.check()).length, 0, 'old work does not fire');
        l.world.stories = [story(1), story(2), story(3)];
        const fired = await l.engine.check();
        assert.deepEqual(fired.map((f) => [f.vars.workItem, f.status]), [['2', 'waiting'], ['3', 'waiting']]);
        assert.equal(l.calls.length, 0, 'nothing runs before approval');
        assert.equal(l.engine.waiting().length, 2);
        assert.equal((await l.engine.check()).length, 0, 'the same items do not fire again');
        const a = await l.engine.decide(fired[0].id, true, 'mohammed');
        assert.equal(a.status, 'done');
        assert.deepEqual(l.calls, ['mission automate-story {"story":"2","project":"shop","env":"sit"}', 'comment #2 Automation started for Story 2']);
        assert.deepEqual(a.actions.map((x) => [x.do, x.status, x.ref?.kind]), [['mission', 'done', 'mission'], ['comment', 'done', undefined]]);
        const r = await l.engine.decide(fired[1].id, false, 'mohammed');
        assert.equal(r.status, 'rejected');
        assert.equal(l.calls.length, 2);
        await assert.rejects(l.engine.decide(fired[1].id, true, 'x'), /rejected, not waiting/);
        // Leaves the state and comes back: a new event.
        l.world.stories = [story(1), story(3)];
        await l.engine.check();
        l.world.stories = [story(1), story(2), story(3)];
        assert.equal((await l.engine.check()).length, 1);
        // Kept across restarts.
        const again = new RulesEngine({ repoRoot: l.dir, stateFile: path.join(l.dir, '.git', 'cs-studio', 'rules-state.json'), pollers: { workItemsInState: async () => l.world.stories, deployments: async () => [], pullRequests: async () => [], failing: () => [] }, actions: {} as never, agents: () => AGENTS, log: () => undefined });
        assert.equal(again.firings().length, 3);
        assert.equal((await again.check()).length, 0);
    } finally { fs.rmSync(l.dir, { recursive: true, force: true }); }
});

test('rules: a deployment runs smoke tests at once (auto); a protected environment still asks; the daily limit skips', async () => {
    const l = lab();
    try {
        writeRules(l.dir, [validRule({ id: 'sit-smoke', name: 'Smoke after SIT deploy', enabled: true, approval: 'auto', maxPerDay: 2, when: { on: 'deployed', pipeline: 'shop-deploy', environment: 'SIT' }, then: [{ do: 'run-tests', project: 'shop', env: '{env}', tags: '@smoke' }, { do: 'notify', text: 'Build {build} on {env}: smoke started' }, { do: 'ui-check', project: 'shop', env: '{env}' }] })]);
        const dep = (n: number, env = 'SIT'): Happening => ({ key: String(n), title: `shop-deploy 3.4.${n} deployed to ${env}`, vars: { pipeline: 'shop-deploy', build: `3.4.${n}`, env, runId: String(n), url: '' } });
        await l.engine.check();
        l.world.deploys = [dep(1)];
        const [f] = await l.engine.check();
        assert.equal(f.status, 'done');
        assert.deepEqual(l.calls, ['run shop SIT @smoke', 'notify Smoke after SIT deploy: shop-deploy 3.4.1 deployed to SIT', 'ui-check shop SIT']);
        assert.equal(f.actions[0].ref?.id, 'run-1');
        assert.deepEqual(f.actions[2].ref, { kind: 'ui-check', id: 'c1', project: 'shop' });
        // Protected: waits for approval, then runs.
        l.setProtected('SIT');
        l.world.deploys = [dep(1), dep(2)];
        const [g] = await l.engine.check();
        assert.equal(g.status, 'waiting');
        assert.match(g.note ?? '', /SIT is protected: waiting for approval/);
        assert.equal(l.calls.length, 3);
        const done = await l.engine.decide(g.id, true, 'mohammed');
        assert.equal(done.status, 'done');
        assert.equal(l.calls[3], 'run shop SIT @smoke');
        // Third today: over the limit of 2.
        l.world.deploys = [dep(1), dep(2), dep(3)];
        const [h] = await l.engine.check();
        assert.equal(h.status, 'skipped');
        assert.match(h.note ?? '', /More than 2 today/);
        // Next day: allowed again.
        l.setProtected('');
        l.now.t = new Date('2026-12-03T09:00:00Z');
        l.world.deploys = [dep(1), dep(2), dep(3), dep(4)];
        assert.equal((await l.engine.check())[0].status, 'done');
    } finally { fs.rmSync(l.dir, { recursive: true, force: true }); }
});

test('rules: a failing action stops the rest and says why; a rule turned off or of another kind is not checked; broken rules are reported', async () => {
    const l = lab();
    try {
        const rules: Rule[] = [
            validRule({ id: 'keeps-failing', name: 'Keeps failing', enabled: true, approval: 'auto', maxPerDay: 5, when: { on: 'keeps-failing', runs: 3 }, then: [{ do: 'mission', agent: 'fix-failing', inputs: { project: '{project}', env: '{env}' } }, { do: 'notify' }] }, { agents: AGENTS }),
            validRule({ id: 'prs', name: 'PRs', enabled: false, approval: 'ask', maxPerDay: 5, when: { on: 'pull-request', repository: 'shop-app' }, then: [{ do: 'mission', agent: 'code-review', inputs: { repository: '{repository}', pr: '{pr}' } }] }, { agents: AGENTS }),
        ];
        writeRules(l.dir, rules);
        await l.engine.check();
        l.world.prs = [{ key: 'shop-app/7', title: 'PR 7', vars: { repository: 'shop-app', pr: '7' } }];
        l.world.failing = [{ key: 'checkout\u0000run-9', title: 'Checkout failed 3 runs in a row', vars: { scenario: 'Checkout', feature: 'Shop', runs: '3', project: 'shop', env: 'sit', lastRun: 'run-11' } }];
        (l.engine as unknown as { o: { actions: { mission: unknown } } }).o.actions.mission = async () => { throw new Error('The Copilot runtime is not signed in'); };
        const fired = await l.engine.check(['keeps-failing']);
        assert.equal(fired.length, 1, 'the PR rule is off');
        assert.equal(fired[0].status, 'failed');
        assert.deepEqual(fired[0].actions.map((a) => [a.do, a.status, a.detail]), [['mission', 'failed', 'The Copilot runtime is not signed in']]);
        assert.ok(l.logs.some((x) => /rule\.failed: Keeps failing: Start the mission "fix-failing" failed/.test(x)));
        fs.writeFileSync(path.join(l.dir, '.cs-studio', 'rules.json'), JSON.stringify({ rules: [{ id: 'x1', name: 'Broken', when: { on: 'deployed', pipeline: 'a' }, then: [{ do: 'notify' }] }] }));
        const read = readRules(l.dir);
        assert.equal(read.rules.length, 0);
        assert.match(read.problems[0], /Rule 1 \(Broken\): Environment: required/);
        assert.throws(() => writeRules(l.dir, [rules[0], rules[0]]), /Two rules have the id/);
    } finally { fs.rmSync(l.dir, { recursive: true, force: true }); }
});
