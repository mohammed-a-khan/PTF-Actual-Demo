/**
 * Rules: when something happens in Azure DevOps or in the test runs, do something — with the team's approval.
 *
 *   When                                          Then (one or more, in order)
 *   a work item moves into a state (Ready for QA)  run tests · start a mission (an agent) · comment · notify
 *   an application's pipeline deployed to an env
 *   a pull request is opened in a repository
 *   a scenario keeps failing (N runs in a row)
 *
 * Rules are kept in the repository (.cs-studio/rules.json) and shared like code. They are checked by the Studio that
 * runs them (every few minutes while one is on; a "keeps failing" rule also after each run). The first check of a rule
 * only records what is already there, so turning a rule on never fires for old work.
 *
 * Each firing is an event in the activity (kept beside the repository's git data, not committed). A rule that asks
 * first puts the event in the inbox; approved, its actions run. Posting to Azure DevOps always asks; tests against a
 * protected environment ask even when the rule does not. At most `maxPerDay` events a rule a day; more are recorded
 * as skipped.
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';

export type RuleEvent =
    | { on: 'work-item-state'; state: string; types?: string[]; tag?: string; areaPath?: string }
    | { on: 'deployed'; pipeline: string; environment: string }
    | { on: 'pull-request'; repository?: string; target?: string }
    | { on: 'keeps-failing'; runs: number; project?: string };
export type RuleAction =
    | { do: 'run-tests'; project: string; env: string; tags?: string }
    | { do: 'mission'; agent: string; inputs?: Record<string, string> }
    | { do: 'comment'; text: string }
    | { do: 'notify'; text?: string }
    | { do: 'ui-check'; project: string; env: string };
export interface Rule {
    id: string; name: string; enabled: boolean;
    when: RuleEvent; then: RuleAction[];
    /** ask: each event waits in the inbox for approval; auto: its actions run at once (never for comments). */
    approval: 'ask' | 'auto';
    maxPerDay: number;
    /** The framework project whose Azure DevOps settings are used (empty: the first). */
    project?: string;
    updatedAt?: string; updatedBy?: string;
}
export const RULES_FILE = '.cs-studio/rules.json';

/** What happened: the values actions use ({workItem}, {build}, {env}…). */
export interface Happening { key: string; title: string; url?: string; vars: Record<string, string> }
export type EventStatus = 'waiting' | 'running' | 'done' | 'failed' | 'rejected' | 'skipped';
export interface ActionResult { do: RuleAction['do']; status: 'done' | 'failed' | 'waiting'; detail: string; ref?: { kind: 'run' | 'mission' | 'ui-check'; id: string; project?: string } }
export interface RuleFiring {
    id: string; rule: string; ruleName: string; at: string; title: string; url?: string; vars: Record<string, string>;
    status: EventStatus; note?: string; actions: ActionResult[]; decidedBy?: string; decidedAt?: string;
}

// ---------------------------------------------------------------- what each part says, in words
export const EVENT_TEXT: Record<RuleEvent['on'], string> = {
    'work-item-state': 'A work item moves into a state',
    deployed: 'An application is deployed to an environment',
    'pull-request': 'A pull request is opened',
    'keeps-failing': 'A scenario keeps failing',
};
export const ACTION_TEXT: Record<RuleAction['do'], string> = { 'run-tests': 'Run tests', mission: 'Start a mission', comment: 'Comment in Azure DevOps', notify: 'Notify the team', 'ui-check': 'Check the UI for changes' };
/** The values each event fills (for the screen's hints and checks). */
export const EVENT_VARS: Record<RuleEvent['on'], string[]> = {
    'work-item-state': ['workItem', 'title', 'type', 'state', 'assignedTo', 'url'],
    deployed: ['pipeline', 'build', 'env', 'runId', 'url'],
    'pull-request': ['repository', 'pr', 'title', 'author', 'target', 'url'],
    'keeps-failing': ['scenario', 'feature', 'runs', 'project', 'env', 'lastRun'],
};
export function describeEvent(e: RuleEvent): string {
    switch (e.on) {
        case 'work-item-state': return `${e.types?.length ? e.types.join(' or ') : 'A work item'} moves to "${e.state}"${e.tag ? ` (tag ${e.tag})` : ''}${e.areaPath ? ` under ${e.areaPath}` : ''}`;
        case 'deployed': return `"${e.pipeline}" deploys to ${e.environment}`;
        case 'pull-request': return `A pull request is opened${e.repository ? ` in ${e.repository}` : ''}${e.target ? ` into ${e.target}` : ''}`;
        case 'keeps-failing': return `A scenario${e.project ? ` of ${e.project}` : ''} fails ${e.runs} runs in a row`;
    }
}
export function describeAction(a: RuleAction): string {
    switch (a.do) {
        case 'run-tests': return `Run ${a.tags || 'all tests'} of ${a.project} on ${a.env}`;
        case 'mission': return `Start the mission "${a.agent}"`;
        case 'comment': return 'Comment on the work item or pull request';
        case 'notify': return 'Notify the team';
        case 'ui-check': return `Check the UI of ${a.project} on ${a.env} for changes`;
    }
}

// ---------------------------------------------------------------- reading, checking, saving
const ID = /^[a-z0-9][a-z0-9-]{1,39}$/;
const text = (v: unknown, label: string, max: number, required = true): string => {
    if (v === undefined || v === null || v === '') { if (required) throw new Error(`${label}: required.`); return ''; }
    if (typeof v !== 'string') throw new Error(`${label}: text.`);
    const t = v.trim();
    if (required && !t) throw new Error(`${label}: required.`);
    if (t.length > max) throw new Error(`${label}: at most ${max} characters.`);
    return t;
};
const isRegex = (s: string) => { try { new RegExp(s, 'i'); return true; } catch { return false; } };

export function validRule(x: unknown, known: { agents?: string[] } = {}): Rule {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, any>;
    const id = text(o.id, 'Id', 40);
    if (!ID.test(id)) throw new Error('Id: lower-case letters, digits and -, 2 to 40 characters.');
    const name = text(o.name, 'Name', 120);
    const w = (o.when ?? {}) as Record<string, any>;
    let when: RuleEvent;
    switch (w.on) {
        case 'work-item-state': {
            const types = Array.isArray(w.types) ? w.types.map((t: unknown, i: number) => text(t, `Work item type ${i + 1}`, 60)).filter(Boolean) : [];
            when = { on: 'work-item-state', state: text(w.state, 'State', 60), ...(types.length ? { types } : {}), ...(w.tag ? { tag: text(w.tag, 'Tag', 100) } : {}), ...(w.areaPath ? { areaPath: text(w.areaPath, 'Area path', 300) } : {}) };
            break;
        }
        case 'deployed': {
            const pipeline = text(w.pipeline, 'Pipeline', 200);
            if (!isRegex(pipeline)) throw new Error(`Pipeline: not a valid pattern (${pipeline}).`);
            when = { on: 'deployed', pipeline, environment: text(w.environment, 'Environment', 40) };
            break;
        }
        case 'pull-request':
            when = { on: 'pull-request', ...(w.repository ? { repository: text(w.repository, 'Repository', 200) } : {}), ...(w.target ? { target: text(w.target, 'Target branch', 200).replace(/^refs\/heads\//, '') } : {}) };
            break;
        case 'keeps-failing': {
            const runs = Number(w.runs);
            if (!Number.isInteger(runs) || runs < 2 || runs > 30) throw new Error('Runs in a row: a whole number from 2 to 30.');
            when = { on: 'keeps-failing', runs, ...(w.project ? { project: text(w.project, 'Project', 100) } : {}) };
            break;
        }
        default: throw new Error('When: choose what happens.');
    }
    if (!Array.isArray(o.then) || !o.then.length) throw new Error('Then: at least one action.');
    if (o.then.length > 5) throw new Error('Then: at most 5 actions.');
    const then: RuleAction[] = o.then.map((a: Record<string, any>, i: number) => {
        const n = `Action ${i + 1}`;
        switch (a?.do) {
            case 'run-tests': return { do: 'run-tests', project: text(a.project, `${n}: project`, 100), env: text(a.env, `${n}: environment`, 60), ...(a.tags ? { tags: text(a.tags, `${n}: tags`, 300) } : {}) };
            case 'mission': {
                const agent = text(a.agent, `${n}: mission`, 60);
                if (known.agents && !known.agents.includes(agent)) throw new Error(`${n}: no mission "${agent}".`);
                const inputs = a.inputs && typeof a.inputs === 'object' ? Object.fromEntries(Object.entries(a.inputs as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [text(k, `${n}: input name`, 40), text(v, `${n}: input ${k}`, 2000)])) : {};
                return { do: 'mission', agent, ...(Object.keys(inputs).length ? { inputs } : {}) };
            }
            case 'comment': return { do: 'comment', text: text(a.text, `${n}: comment`, 4000) };
            case 'notify': return { do: 'notify', ...(a.text ? { text: text(a.text, `${n}: message`, 2000) } : {}) };
            case 'ui-check': return { do: 'ui-check', project: text(a.project, `${n}: project`, 100), env: text(a.env, `${n}: environment`, 60) };
            default: throw new Error(`${n}: choose what to do.`);
        }
    });
    if (then.some((a) => a.do === 'comment') && when.on === 'keeps-failing') throw new Error('A comment goes on the work item or pull request of the event: a failing scenario has none.');
    if (then.some((a) => a.do === 'comment') && when.on === 'deployed') throw new Error('A comment goes on the work item or pull request of the event: a deployment has none.');
    const approval = o.approval === 'auto' ? 'auto' : 'ask';
    if (approval === 'auto' && then.some((a) => a.do === 'comment')) throw new Error('Posting to Azure DevOps always asks first: set this rule to ask, or remove the comment.');
    const maxPerDay = o.maxPerDay === undefined ? 5 : Number(o.maxPerDay);
    if (!Number.isInteger(maxPerDay) || maxPerDay < 1 || maxPerDay > 50) throw new Error('At most a day: a whole number from 1 to 50.');
    // Every {value} an action uses must be one the event gives.
    const vars = new Set(EVENT_VARS[when.on]);
    for (const a of then) for (const v of Object.values(a).flatMap((x) => (typeof x === 'string' ? [x] : x && typeof x === 'object' ? Object.values(x as Record<string, string>) : []))) {
        for (const m of String(v).matchAll(/\{(\w+)\}/g)) if (!vars.has(m[1])) throw new Error(`{${m[1]}} is not a value of "${EVENT_TEXT[when.on]}". It gives: ${[...vars].map((x) => `{${x}}`).join(', ')}.`);
    }
    return { id, name, enabled: o.enabled !== false, when, then, approval, maxPerDay, ...(o.project ? { project: text(o.project, 'Project', 100) } : {}), ...(o.updatedAt ? { updatedAt: String(o.updatedAt) } : {}), ...(o.updatedBy ? { updatedBy: String(o.updatedBy).slice(0, 120) } : {}) };
}

export function readRules(repoRoot: string, known: { agents?: string[] } = {}): { rules: Rule[]; problems: string[]; raw: string } {
    const f = path.join(repoRoot, RULES_FILE);
    let raw = '';
    try { raw = fs.readFileSync(f, 'utf8'); } catch { return { rules: [], problems: [], raw: '' }; }
    let data: { rules?: unknown[] };
    try { data = JSON.parse(raw); } catch (e) { return { rules: [], problems: [`${RULES_FILE} is not valid JSON: ${(e as Error).message}`], raw }; }
    const rules: Rule[] = [], problems: string[] = [];
    for (const [i, r] of (Array.isArray(data.rules) ? data.rules : []).entries()) {
        try { rules.push(validRule(r, known)); } catch (e) { problems.push(`Rule ${i + 1}${(r as { name?: string })?.name ? ` (${(r as { name: string }).name})` : ''}: ${(e as Error).message}`); }
    }
    return { rules, problems, raw };
}
export function writeRules(repoRoot: string, rules: Rule[]): void {
    const ids = new Set<string>();
    for (const r of rules) { if (ids.has(r.id)) throw new Error(`Two rules have the id "${r.id}".`); ids.add(r.id); }
    const f = path.join(repoRoot, RULES_FILE);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ rules }, null, 2) + '\n');
}

/** {name} filled from the event's values; unknown names stay as written. */
export function fill(template: string, vars: Record<string, string>): string {
    return template.replace(/\{(\w+)\}/g, (all, k: string) => (vars[k] !== undefined ? vars[k] : all));
}

// ---------------------------------------------------------------- the engine
export interface RulePollers {
    /** Work items now in the state (with the filters); recent ones. */
    workItemsInState: (e: Extract<RuleEvent, { on: 'work-item-state' }>, project?: string) => Promise<Happening[]>;
    /** Runs of matching pipelines that deployed to the environment (succeeded stage); `known` run ids are not looked at again. */
    deployments: (e: Extract<RuleEvent, { on: 'deployed' }>, project: string | undefined, known: Set<string>) => Promise<Happening[]>;
    /** Active pull requests. */
    pullRequests: (e: Extract<RuleEvent, { on: 'pull-request' }>, project?: string) => Promise<Happening[]>;
    /** Scenarios failing in the latest runs (and for how many in a row). */
    failing: (e: Extract<RuleEvent, { on: 'keeps-failing' }>) => Happening[];
}
export class ProtectedEnvironment extends Error {}
export interface RuleActions {
    runTests: (a: { project: string; env: string; tags?: string }, why: string, approved: boolean) => Promise<{ id: string }>;
    mission: (agent: string, inputs: Record<string, string>, why: string) => Promise<{ id: string; title: string }>;
    comment: (vars: Record<string, string>, text: string, project?: string) => Promise<string>;
    notify: (title: string, text: string) => Promise<string>;
    uiCheck: (a: { project: string; env: string }, why: string) => Promise<{ id: string; project: string; summary: string }>;
}

interface State { seen: Record<string, Record<string, string>>; firings: RuleFiring[] }
const KEEP = 300;
const today = (d: Date) => d.toISOString().slice(0, 10);

export class RulesEngine {
    private st: State;
    private busy = false;
    private listeners: Array<() => void> = [];
    constructor(private readonly o: { repoRoot: string; stateFile: string; pollers: RulePollers; actions: RuleActions; agents: () => string[]; log: (action: string, text: string, detail?: Record<string, string | number | boolean | null>) => void; now?: () => Date }) {
        try { this.st = JSON.parse(fs.readFileSync(o.stateFile, 'utf8')); } catch { this.st = { seen: {}, firings: [] }; }
        this.st.seen ??= {}; this.st.firings ??= [];
    }
    private now() { return this.o.now ? this.o.now() : new Date(); }
    private save() { try { fs.mkdirSync(path.dirname(this.o.stateFile), { recursive: true }); fs.writeFileSync(this.o.stateFile, JSON.stringify(this.st)); } catch { /* next time */ } this.listeners.forEach((f) => { try { f(); } catch { /* */ } }); }
    onChange(f: () => void) { this.listeners.push(f); }
    rules() { return readRules(this.o.repoRoot, { agents: this.o.agents() }); }
    firings(): RuleFiring[] { return this.st.firings; }
    waiting(): RuleFiring[] { return this.st.firings.filter((f) => f.status === 'waiting'); }
    /** Any rule that is on and checks Azure DevOps (for the timer). */
    hasPolled(kinds: Array<RuleEvent['on']> = ['work-item-state', 'deployed', 'pull-request']) { return this.rules().rules.some((r) => r.enabled && kinds.includes(r.when.on)); }

    /** What a rule matches now, without firing or recording anything ("Try it"). */
    async preview(r: Rule): Promise<Happening[]> { return this.matches(r, new Set()); }

    private async matches(r: Rule, known: Set<string>): Promise<Happening[]> {
        const p = this.o.pollers;
        switch (r.when.on) {
            case 'work-item-state': return p.workItemsInState(r.when, r.project);
            case 'deployed': return p.deployments(r.when, r.project, known);
            case 'pull-request': return p.pullRequests(r.when, r.project);
            case 'keeps-failing': return p.failing(r.when);
        }
    }

    /** Check the rules (all, or of some kinds); fire for what is new since the last check. */
    async check(kinds?: Array<RuleEvent['on']>): Promise<RuleFiring[]> {
        if (this.busy) return [];
        this.busy = true;
        const fired: RuleFiring[] = [];
        try {
            for (const r of this.rules().rules) {
                if (!r.enabled || (kinds && !kinds.includes(r.when.on))) continue;
                const key = `${r.id}:${JSON.stringify(r.when)}`;
                const first = !this.st.seen[key];
                const known = this.st.seen[key] ?? {};
                let found: Happening[];
                try { found = await this.matches(r, new Set(Object.keys(known))); }
                catch (e) { this.o.log('rule.check', `The rule "${r.name}" could not check: ${(e as Error).message}`); continue; }
                // Deployments are listed once (a run already seen is not asked again): keep the ones seen before.
                const next: Record<string, string> = r.when.on === 'deployed' ? { ...known } : {};
                for (const h of found) next[h.key] = '1';
                if (r.when.on === 'deployed') { const keys = Object.keys(next); for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete next[k]; }
                this.st.seen[key] = next;
                if (first) continue;
                for (const h of found.filter((x) => !known[x.key])) fired.push(await this.fire(r, h));
            }
        } finally { this.busy = false; this.save(); }
        return fired;
    }

    private async fire(r: Rule, h: Happening): Promise<RuleFiring> {
        const at = this.now();
        const f: RuleFiring = { id: `${r.id}-${randomBytes(4).toString('hex')}`, rule: r.id, ruleName: r.name, at: at.toISOString(), title: h.title, ...(h.url ? { url: h.url } : {}), vars: h.vars, status: 'waiting', actions: [] };
        const todays = this.st.firings.filter((x) => x.rule === r.id && x.at.slice(0, 10) === today(at) && x.status !== 'skipped').length;
        this.st.firings.unshift(f);
        this.st.firings.length = Math.min(this.st.firings.length, KEEP);
        if (todays >= r.maxPerDay) {
            f.status = 'skipped'; f.note = `More than ${r.maxPerDay} today (the rule's limit).`;
            this.o.log('rule.skipped', `${r.name}: ${h.title} (limit of ${r.maxPerDay} a day)`, { rule: r.id });
            return f;
        }
        this.o.log('rule.fired', `${r.name}: ${h.title}`, { rule: r.id, event: f.id });
        if (r.approval === 'ask') { f.note = 'Waiting for approval in the inbox.'; return f; }
        await this.run(r, f, false);
        return f;
    }

    private async run(r: Rule, f: RuleFiring, approved: boolean): Promise<void> {
        f.status = 'running'; f.note = undefined; f.actions = [];
        const why = `Rule "${r.name}": ${f.title}`;
        for (const a of r.then) {
            try {
                switch (a.do) {
                    case 'run-tests': {
                        const req = { project: fill(a.project, f.vars), env: fill(a.env, f.vars), ...(a.tags ? { tags: fill(a.tags, f.vars) } : {}) };
                        const run = await this.o.actions.runTests(req, why, approved);
                        f.actions.push({ do: a.do, status: 'done', detail: `Started tests${req.tags ? ` ${req.tags}` : ''} of ${req.project} on ${req.env}`, ref: { kind: 'run', id: run.id } });
                        break;
                    }
                    case 'mission': {
                        const inputs = Object.fromEntries(Object.entries(a.inputs ?? {}).map(([k, v]) => [k, fill(v, f.vars)]));
                        const m = await this.o.actions.mission(a.agent, inputs, why);
                        f.actions.push({ do: a.do, status: 'done', detail: `Started the mission "${m.title}"`, ref: { kind: 'mission', id: m.id } });
                        break;
                    }
                    case 'comment':
                        f.actions.push({ do: a.do, status: 'done', detail: await this.o.actions.comment(f.vars, fill(a.text, f.vars), r.project) });
                        break;
                    case 'notify':
                        f.actions.push({ do: a.do, status: 'done', detail: await this.o.actions.notify(`${r.name}: ${f.title}`, a.text ? fill(a.text, f.vars) : f.title) });
                        break;
                    case 'ui-check': {
                        const c = await this.o.actions.uiCheck({ project: fill(a.project, f.vars), env: fill(a.env, f.vars) }, why);
                        f.actions.push({ do: a.do, status: 'done', detail: c.summary, ref: { kind: 'ui-check', id: c.id, project: c.project } });
                        break;
                    }
                }
            } catch (e) {
                if (e instanceof ProtectedEnvironment && !approved) {
                    // Tests against a protected environment are never started unasked: the event waits for approval.
                    f.actions.push({ do: a.do, status: 'waiting', detail: e.message });
                    f.status = 'waiting'; f.note = `${e.message}: waiting for approval in the inbox.`;
                    this.save();
                    return;
                }
                f.actions.push({ do: a.do, status: 'failed', detail: (e as Error).message });
                f.status = 'failed';
                this.o.log('rule.failed', `${r.name}: ${describeAction(a)} failed: ${(e as Error).message}`, { rule: r.id, event: f.id });
                this.save();
                return;
            }
        }
        f.status = 'done';
        this.save();
    }

    /** Approve (run its actions) or reject an event that waits. */
    async decide(id: string, approve: boolean, by: string): Promise<RuleFiring> {
        const f = this.st.firings.find((x) => x.id === id);
        if (!f) throw new Error('No such event.');
        if (f.status !== 'waiting') throw new Error(`This event is ${f.status}, not waiting.`);
        f.decidedBy = by; f.decidedAt = this.now().toISOString();
        if (!approve) { f.status = 'rejected'; f.note = `Rejected by ${by}.`; this.o.log('rule.rejected', `${by} rejected ${f.ruleName}: ${f.title}`, { event: id }); this.save(); return f; }
        const r = this.rules().rules.find((x) => x.id === f.rule);
        if (!r) { f.status = 'failed'; f.note = 'The rule no longer exists.'; this.save(); return f; }
        this.o.log('rule.approved', `${by} approved ${f.ruleName}: ${f.title}`, { event: id });
        await this.run(r, f, true);
        return f;
    }
}
