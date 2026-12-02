/**
 * A BDD UI scenario as browser users: the scenario is run once by the framework (exactly as the team runs it, with
 * its page objects, step code, configuration and data) with a Playwright trace; the trace's browser actions — with the
 * selectors the framework itself resolved — become a browser path, grouped by the BDD steps of the run's report:
 * each Given / When / Then is one transaction of the load test.
 *
 * What the step code read or checked in its own code (text compared in TypeScript, values computed) is not in the
 * browser's actions: the path replays the actions of that run, with the values typed then. Values that match the
 * project's secrets are kept as {env:NAME}; a value typed into a password field that matches no secret is replaced by
 * {env:LOAD_PASSWORD} and said, so no password is written into the repository.
 */
import { readZipEntry } from '../core/zip';
import type { BrowserPathDef, RecordedAction } from './browserPath';
import type { MadePath } from './browserFromRecording';

/** One browser call of the trace (wall-clock time in ms). */
export interface TraceCall { t: number; cls: string; method: string; params: Record<string, unknown>; failed: boolean }

/** The browser calls of a Playwright trace (trace.zip), in order, with their wall-clock times. */
export function traceCalls(zip: Buffer): TraceCall[] {
    const raw = readZipEntry(zip, 'trace.trace', 200 * 1024 * 1024);
    if (!raw) throw new Error('Not a Playwright trace (no trace.trace in it).');
    let wall = 0, mono = 0;
    const before = new Map<string, TraceCall>();
    const order: TraceCall[] = [];
    for (const line of raw.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        let e: Record<string, unknown>;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === 'context-options') { wall = Number(e.wallTime) || 0; mono = Number(e.monotonicTime) || 0; }
        else if (e.type === 'before') {
            const c: TraceCall = { t: wall + (Number(e.startTime) - mono), cls: String(e.class ?? ''), method: String(e.method ?? ''), params: (e.params ?? {}) as Record<string, unknown>, failed: false };
            before.set(String(e.callId), c); order.push(c);
        } else if (e.type === 'after' && e.error) { const c = before.get(String(e.callId)); if (c) c.failed = true; }
    }
    return order;
}

/** A step of the run's report: its name and when its first logged action happened (wall-clock ms; null: none). */
export interface StepTime { name: string; start: number | null; durationMs: number }

/** The steps of one scenario of a report-data.json. */
export function reportSteps(scenario: { startTime?: string; steps?: Array<{ name?: string; keyword?: string; duration?: number; actions?: Array<{ timestamp?: string }> }> }): StepTime[] {
    return (scenario.steps ?? []).map((s) => {
        const ts = (s.actions ?? []).map((a) => Date.parse(a.timestamp ?? '')).filter((x) => Number.isFinite(x));
        return { name: `${s.keyword ? `${s.keyword.trim()} ` : ''}${s.name ?? ''}`.trim(), start: ts.length ? Math.min(...ts) : null, durationMs: Number(s.duration) || 0 };
    });
}

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const PASSWORDISH = /pass(word)?|pwd|secret|pin\b/i;

/** One trace call as path actions ([] : not an action to replay, e.g. a read; string: left out, why). */
function actionOf(c: TraceCall): RecordedAction[] | string {
    const p = c.params; const sel = str(p.selector);
    if (c.cls === 'Frame') switch (c.method) {
        case 'goto': return [{ type: 'navigate', url: str(p.url), description: `Open ${str(p.url)}` }];
        case 'click': case 'tap': return [{ type: 'click', selector: sel }];
        case 'dblclick': return [{ type: 'double_click', selector: sel }];
        case 'fill': return [{ type: 'fill', selector: sel, value: str(p.value) }];
        case 'type': return [{ type: 'fill', selector: sel, value: str(p.text) }];
        case 'press': return [{ type: 'press', selector: sel, key: str(p.key) }];
        case 'check': return [{ type: 'check', selector: sel }];
        case 'uncheck': return [{ type: 'uncheck', selector: sel }];
        case 'hover': return [{ type: 'hover', selector: sel }];
        case 'selectOption': {
            const o = (Array.isArray(p.options) ? p.options[0] : undefined) as Record<string, unknown> | undefined;
            const v = str(o?.valueOrLabel ?? o?.value ?? o?.label ?? (Array.isArray(p.values) ? p.values[0] : ''));
            return v ? [{ type: 'select', selector: sel, value: v }] : 'a choice in a list that the trace does not name';
        }
        case 'setInputFiles': return 'a file upload';
        case 'waitForSelector': {
            // The step code waited for an element: the users wait too (their timing includes it, as the test's did).
            const hidden = p.state === 'hidden' || p.state === 'detached';
            return [{ type: 'wait_for', selector: sel, value: hidden ? 'hidden' : 'visible', waitTime: Math.min(Number(p.timeout) || 30_000, 60_000) }];
        }
        case 'expect': {
            const expr = str(p.expression); const not = p.isNot === true;
            const text = str((Array.isArray(p.expectedText) ? (p.expectedText[0] as Record<string, unknown> | undefined)?.string : undefined));
            if (expr === 'to.be.visible' || expr === 'to.be.hidden') return [{ type: 'assertion', selector: sel, assertionType: 'visible', expectedValue: String((expr === 'to.be.visible') !== not) }];
            if ((expr === 'to.have.text' || expr === 'to.contain.text') && text && !not) return [{ type: 'assertion', selector: sel, assertionType: 'text', expectedValue: text, comparisonType: expr === 'to.have.text' ? 'equals' : 'contains' }];
            return [];
        }
        default: return []; // reads (textContent, count, evaluate…): the step code's own business
    }
    if (c.cls === 'Page') switch (c.method) {
        case 'keyboardPress': return [{ type: 'press', key: str(p.key) }];
        case 'keyboardType': case 'keyboardInsertText': return 'typing without a field';
        case 'reload': return [{ type: 'evaluate', script: 'location.reload()' }];
        case 'goBack': return [{ type: 'evaluate', script: 'history.back()' }];
        default: return [];
    }
    return [];
}

/**
 * The browser path of a traced scenario run: the first page opened is the start page; each BDD step with browser
 * actions becomes one step of the path (a transaction named after it). `secrets`: name → value of the project's
 * secrets (values typed that match one are kept as {env:NAME}).
 */
export function browserPathFromTrace(name: string, calls: TraceCall[], steps: StepTime[], o: { secrets?: Record<string, string>; browser?: BrowserPathDef['browser']; /** BDD steps 0..signInUntil sign in, once per user (e.g. a gateway login); the rest repeat. */ signInUntil?: number | null } = {}): MadePath {
    const skipped: string[] = [];
    const ok = calls.filter((c) => !c.failed);
    const first = ok.find((c) => c.cls === 'Frame' && c.method === 'goto');
    if (!first) throw new Error('The scenario opened no page: it is not a UI scenario (or it failed before opening one).');
    const startUrl = str(first.params.url);
    if (ok.filter((c) => c.cls === 'BrowserContext' && c.method === 'newPage').length > 1) skipped.push('The scenario opens more than one tab: its actions are replayed in one tab.');
    // Each step's time window: from its first logged action to the next step's (a step without logged actions takes
    // the window after the previous one, by its duration).
    const SLACK = 15;
    let prevEnd = ok[0]?.t ?? 0;
    const windows = steps.map((s) => { const from = (s.start ?? prevEnd) - SLACK; prevEnd = Math.max(prevEnd, (s.start ?? prevEnd) + s.durationMs); return { name: s.name, from }; });
    const stepOf = (t: number) => { let k = -1; for (let i = 0; i < windows.length; i++) if (t >= windows[i].from) k = i; return k; };
    const secretByValue = new Map(Object.entries(o.secrets ?? {}).filter(([, v]) => v && v.length >= 4).map(([k, v]) => [v, k]));
    const groups = new Map<number, RecordedAction[]>();
    const list: MadePath['steps'] = [];
    let passwordAsked = false;
    let signInGuess: number | undefined;
    for (const c of ok) {
        if (c === first) continue;
        const r = actionOf(c);
        const k = stepOf(c.t);
        if (typeof r === 'string') { skipped.push(`${windows[k]?.name ?? 'Before the first step'}: ${r} is not replayed under load.`); continue; }
        for (const a of r) {
            if (a.type === 'fill' && a.value && PASSWORDISH.test(a.selector ?? '') && k >= 0 && signInGuess === undefined) signInGuess = k;
            if (a.type === 'fill' && a.value) {
                const secret = secretByValue.get(a.value);
                if (secret) a.value = `{env:${secret}}`;
                else if (PASSWORDISH.test(a.selector ?? '')) { a.value = '{env:LOAD_PASSWORD}'; passwordAsked = true; }
            }
            const g = groups.get(k) ?? []; g.push(a); groups.set(k, g);
        }
    }
    if (passwordAsked) skipped.push('A password typed in the run is not written into the path: add a Studio secret LOAD_PASSWORD (Secrets) for the users to type.');
    const actions: RecordedAction[] = [];
    const signIn: RecordedAction[] = [];
    const until = o.signInUntil ?? null;
    for (const [k, g] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
        const label = windows[k]?.name ?? 'Before the first step';
        (until !== null && k <= until ? signIn : actions).push({ type: 'step', description: label, thenActions: g });
        list.push({ index: k, text: `${label} (${g.length} browser action${g.length === 1 ? '' : 's'})` });
    }
    if (until !== null && !actions.length) skipped.push('Every step is part of the sign-in: each user signs in and then only reloads the page it ends on. Choose an earlier last sign-in step.');
    steps.forEach((s, i) => { if (!groups.has(i)) list.push({ index: i, text: `${s.name} (no browser action: not timed under load)`, skipped: true }); });
    list.sort((a, b) => a.index - b.index);
    return { path: { format: 'cs-studio-browser-path/1', name, startUrl, signIn, actions, browser: o.browser ?? 'chromium' }, skipped, steps: list, ...(signInGuess !== undefined ? { signInGuess } : {}) };
}
