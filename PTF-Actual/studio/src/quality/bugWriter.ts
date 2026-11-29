/**
 * Bug writer: a cause of failure (a failure group) as an Azure DevOps bug a person would have written.
 *
 *  - Facts (gathered by the server): the group (signature, how often, since when, its scenarios), the latest run it
 *    failed in with that run's evidence (each step as it ran, the failed step and its error, screenshots, video,
 *    trace, logs), the environment and its address, the scenarios' test cases and stories, the commit.
 *  - Draft (ruleBugDraft): a title, a summary, preconditions, the steps as a tester follows them (the scenario's
 *    steps as executed, worded by the test case writer's rules) with the failing one marked, expected vs actual, the
 *    evidence to attach, the links, system information, severity and priority.
 *  - Wording (bugPrompt / applyBugWording): Copilot may write the title, the summary and a likely cause from the
 *    facts; its answer is checked (no secrets, no code dumps, the steps keep their count) and kept apart from the
 *    facts ("Analysis (Copilot)").
 *  - Rendered (bugHtml / systemInfoHtml) when filed: the person edits the structured draft, not HTML.
 */
import { actionText, expectedText, isCheck } from '../ado/testCaseWriter';
import type { PageAtFailure } from './pageAtFailure';

export interface BugEvidenceFile { kind: string; file: string; name: string; size: number }
export interface BugFacts {
    tag: string; signature: string; category: string; sample: string;
    failures: number; runs: number; firstSeen: string; lastSeen: string;
    scenarios: Array<{ name: string; feature: string; file?: string; line?: number; testCases: number[]; stories: number[] }>;
    latest?: {
        run: string; at: string; scenario: string;
        steps: Array<{ text: string; status: string; error?: string }>;
        failedStep?: { name: string; error?: string };
        files: BugEvidenceFile[];
    };
    env: { name: string; baseUrl?: string };
    system: Record<string, string>;
    /** What the failing step really does (its definition, the page methods it calls, the elements they use, its SQL). */
    code?: { step: string; definition?: string; code?: string; elements?: Array<{ name: string; description: string }>; sql?: Array<{ key: string; query: string }> };
    /** The page when the step failed (from the scenario's trace): address, title, messages shown, visible text. */
    page?: Pick<PageAtFailure, 'url' | 'title' | 'messages' | 'text'>;
    /** An open bug for this cause already (its signature tag): the new failure is added to it. */
    existing?: { id: number; title: string; state: string; url: string };
}
export interface BugStep { text: string; failed?: boolean }
export interface BugDraft {
    title: string; summary: string;
    severity: '1 - Critical' | '2 - High' | '3 - Medium' | '4 - Low'; priority: 1 | 2 | 3 | 4;
    preconditions: string[]; steps: BugStep[]; expected: string; actual: string;
    /** Evidence to attach (files of the latest failing run), ticked by default when small enough. */
    attach: Array<BugEvidenceFile & { pick: boolean }>;
    links: { testCases: number[]; stories: number[] };
    tags: string[];
    /** Copilot's view of the likely cause: shown apart from the facts. */
    analysis?: string;
    /** Why Copilot chose this severity (when it did). */
    severityReason?: string;
    wording: 'rules' | 'copilot';
    notes: string[];
}

/** The largest file attached by default (Azure DevOps takes more, but a bug should open quickly). */
export const SEVERITIES: BugDraft['severity'][] = ['1 - Critical', '2 - High', '3 - Medium', '4 - Low'];
export const ATTACH_DEFAULT_MAX = 25 * 1024 * 1024;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const firstLine = (s: string) => (s.split('\n').find((l) => l.trim()) ?? '').trim();
/** An error as people read it: the framework's prefixes, ANSI codes and stack frames left out. */
export function readableError(e: string): string {
    const lines = e.replace(/\u001b\[[0-9;]*m/g, '').split('\n').filter((l) => !/^\s+at\s|node_modules|^\s*Call log:|^\s*-\s+(waiting|locator resolved)/.test(l));
    // A strict-mode violation lists every element it matched: the first two are enough.
    const listed = lines.filter((l) => /^\s*\d+\)\s/.test(l));
    const kept = listed.length > 2 ? [...lines.filter((l) => !/^\s*\d+\)\s/.test(l)), ...listed.slice(0, 2).map((l) => l.trim().slice(0, 200)), `… and ${listed.length - 2} more`] : lines;
    return kept.filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim() && a[i + 1]?.trim())).join('\n').replace(/^(Error|AssertionError|TimeoutError):\s*/i, '').replace(/^locator\.\w+: Error: /, '').trim().slice(0, 1500);
}

export function ruleBugDraft(f: BugFacts): BugDraft {
    const notes: string[] = [];
    const sc = f.scenarios[0];
    const steps: BugStep[] = [];
    let failedAt = -1;
    if (f.latest?.steps.length) {
        for (const s of f.latest.steps) {
            if (s.status === 'skipped' || s.status === 'pending' || s.status === 'not run') continue;
            const text = isCheck(s.text) || /^Then\b/.test(s.text) ? `Check: ${expectedText(s.text.replace(/^(Then|And|But)\s+/, ''))}` : actionText(s.text.replace(/^(Given|When|And|But|\*)\s+/, ''));
            const failed = s.status === 'failed';
            steps.push({ text, ...(failed ? { failed: true } : {}) });
            if (failed) { failedAt = steps.length - 1; break; }
        }
    }
    if (!steps.length) { steps.push({ text: `Run the scenario "${sc?.name ?? 'the scenario'}"`, failed: true }); failedAt = 0; notes.push('The run\'s steps were not found: the steps are the scenario\'s name only.'); }
    const failedText = f.latest?.failedStep?.name ?? (failedAt >= 0 ? f.latest?.steps.find((s) => s.status === 'failed')?.text : undefined);
    const error = readableError(f.latest?.failedStep?.error ?? f.sample);
    const expected = failedText ? (isCheck(failedText) || /^Then\b/.test(failedText) ? expectedText(failedText.replace(/^(Then|And|But)\s+/, '')) : `"${actionText(failedText.replace(/^(Given|When|And|But|\*)\s+/, ''))}" completes.`) : 'The scenario passes.';
    const bare = failedText?.replace(/^(Given|When|Then|And|But|\*)\s+/, '');
    const checkFailed = !!failedText && (isCheck(failedText) || /^Then\b/.test(failedText));
    const product = f.category === 'product-bug' || f.category === 'assertion';
    // Data-driven runs are named "<scenario>_Iteration-N" / "(Example N)": the title names the scenario.
    const name = (sc?.name ?? 'A scenario').replace(/_Iteration-\d+$|\s*\(Example \d+\)$/i, '');
    const what = !bare ? 'fails' : checkFailed ? `: "${expectedText(bare).slice(0, 90)}" is not true` : `: "${actionText(bare).slice(0, 90)}" fails`;
    const title = `[${f.env.name}] ${name}${what.startsWith(':') ? what : ` ${what}`}${f.scenarios.length > 1 ? ` (${f.scenarios.length} scenarios)` : ''}`.slice(0, 250);
    const summary = `${f.scenarios.length === 1 ? `The scenario "${name}"` : `${f.scenarios.length} scenarios`} ${f.failures === 1 ? 'failed once' : `failed ${f.failures} times in ${f.runs} run${f.runs === 1 ? '' : 's'}`} (first ${f.firstSeen.slice(0, 10)}, last ${f.lastSeen.slice(0, 10)}) in ${f.env.name}: ${firstLine(error).slice(0, 300)}`;
    const preconditions = [`Environment: ${f.env.name}${f.env.baseUrl ? ` (${f.env.baseUrl})` : ''}`];
    if (f.scenarios.length > 1) preconditions.push(`Also fails in: ${f.scenarios.slice(1, 8).map((s) => s.name).join('; ')}${f.scenarios.length > 8 ? ' …' : ''}`);
    const files = f.latest?.files ?? [];
    const attach = files.filter((x) => ['screenshot', 'video', 'trace', 'log', 'har', 'console'].includes(x.kind) || /\.(png|jpe?g|webm|mp4|zip|log|txt|har)$/i.test(x.file))
        .map((x) => ({ ...x, pick: x.size <= ATTACH_DEFAULT_MAX && (x.kind !== 'trace' || x.size <= 50 * 1024 * 1024) }));
    if (!attach.length) notes.push('No screenshot, video, trace or log was found for the latest failure.');
    return {
        title, summary,
        severity: product ? '2 - High' : '3 - Medium', priority: product ? 2 : 3,
        preconditions, steps, expected,
        actual: `${error || 'See the error in the attachments.'}${f.page?.messages.length ? `\nThe page showed: ${f.page.messages.slice(0, 3).map((m) => `"${m.slice(0, 200)}"`).join('; ')}` : ''}`,
        attach,
        links: { testCases: [...new Set(f.scenarios.flatMap((s) => s.testCases))], stories: [...new Set(f.scenarios.flatMap((s) => s.stories))] },
        tags: ['automation', f.tag],
        wording: 'rules', notes,
    };
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The Repro Steps field. */
export function bugHtml(d: BugDraft, f: Pick<BugFacts, 'signature' | 'latest' | 'scenarios'>): string {
    const loc = f.scenarios[0]?.file ? `${f.scenarios[0].file}${f.scenarios[0].line ? `:${f.scenarios[0].line}` : ''}` : f.scenarios[0]?.feature;
    return [
        `<p>${esc(d.summary)}</p>`,
        d.preconditions.length ? `<h3>Preconditions</h3><ul>${d.preconditions.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '',
        `<h3>Steps to reproduce</h3><ol>${d.steps.map((s) => `<li>${s.failed ? `<b>${esc(s.text)}</b> ← <span style="color:#c62828">fails here</span>` : esc(s.text)}</li>`).join('')}</ol>`,
        `<h3>Expected</h3><p>${esc(d.expected)}</p>`,
        `<h3>Actual</h3><pre>${esc(d.actual)}</pre>`,
        d.analysis ? `<h3>Analysis (Copilot, check it)</h3><p>${esc(d.analysis).replace(/\n/g, '<br>')}</p>${d.severityReason ? `<p><i>Severity ${esc(d.severity)}: ${esc(d.severityReason)}</i></p>` : ''}` : '',
        d.attach.some((a) => a.pick) ? `<h3>Evidence</h3><ul>${d.attach.filter((a) => a.pick).map((a) => `<li>${esc(a.kind)}: ${esc(a.name)}</li>`).join('')}</ul>` : '',
        `<p><small>Found by an automated test: ${esc(loc ?? '')}${f.latest ? ` · run ${esc(f.latest.run)} (${esc(f.latest.at)})` : ''} · failure signature ${esc(f.signature.slice(0, 200))}</small></p>`,
    ].filter(Boolean).join('\n');
}

/** The System Info field: where and with what it failed. */
export function systemInfoHtml(f: Pick<BugFacts, 'env' | 'system' | 'failures' | 'runs' | 'firstSeen' | 'lastSeen'>): string {
    const rows: Array<[string, string]> = [['Environment', f.env.name], ...(f.env.baseUrl ? [['Address', f.env.baseUrl] as [string, string]] : []), ...Object.entries(f.system), ['Failures', `${f.failures} in ${f.runs} run${f.runs === 1 ? '' : 's'} (first ${f.firstSeen}, last ${f.lastSeen})`]];
    return `<table>${rows.map(([k, v]) => `<tr><td><b>${esc(k)}</b></td><td>${esc(v)}</td></tr>`).join('')}</table>`;
}

/** A comment on the open bug for the same cause: seen again, with the new run's details. */
export function seenAgainHtml(d: BugDraft, f: Pick<BugFacts, 'latest' | 'env' | 'failures' | 'runs' | 'scenarios'>): string {
    return [`<p><b>Seen again</b> in ${esc(f.env.name)}${f.latest ? `, run ${esc(f.latest.run)} (${esc(f.latest.at)})` : ''}: ${f.failures} failure${f.failures === 1 ? '' : 's'} in ${f.runs} run${f.runs === 1 ? '' : 's'} so far.</p>`,
        f.scenarios.length ? `<p>Scenarios: ${f.scenarios.slice(0, 10).map((s) => esc(s.name)).join('; ')}</p>` : '',
        `<pre>${esc(d.actual.slice(0, 2000))}</pre>`,
        d.attach.some((a) => a.pick) ? `<p>New evidence attached: ${d.attach.filter((a) => a.pick).map((a) => esc(a.name)).join(', ')}</p>` : ''].filter(Boolean).join('\n');
}

export const BUG_INSTRUCTIONS = `You write Azure DevOps bug reports from automated test failures, for developers and testers.
You get the facts: the failing scenario's steps as they ran, the step that failed and its error, how often and since when it fails, the environment, and a draft.
Decide first what the evidence shows, then write. The bug must not claim more than the evidence does.
Write:
- title: short and specific, starting with the environment in brackets. When the evidence shows a product defect, say what is broken in the product's terms (e.g. "[dev] Saving an employee shows a server error"). When it points to the test, its data or the environment, say what the test could not do and why, never that the product is broken (e.g. "[dev] Menu check fails although the menu shows Admin: the test reads no menu items", "[dev] Login check fails: sign-in rejected with "Invalid credentials""). Never "test failed" alone.
- summary: two or three sentences: what the user cannot do, where, since when / how often.
- likelyCause: your best explanation from the evidence (the error, the step, the history): product defect, test problem, environment or data, and why. Say how sure you are. Do not invent facts.
- steps: the reproduction steps a person follows, in plain words, the same number as the draft's, the failing one last. Keep the draft's step if you cannot improve it.
- expected: what should have happened at the failing step, in one plain sentence a tester checks (e.g. "The main menu shows Admin, PIM, Leave, …" or "The Leave page opens"), from the step and its code.
- severity: one of "1 - Critical" (a core flow is blocked for everyone, data loss, security), "2 - High" (a main feature does not work, no easy way round), "3 - Medium" (a feature partly works or has a way round), "4 - Low" (cosmetic, wording, a test or environment problem). severityReason: one sentence why.
You also get failingStepCode: what the failing step really does (its step definition, the page methods it calls, the page elements with their descriptions, the SQL it runs). Use it to say in the product's words what was being done and checked (e.g. "the Dashboard header" rather than "the user is logged in"), and to judge the cause: a locator that matched several elements or an element that is not there points to a test or page change; a value that differs points to the product or the data; a time-out on a page load points to the environment. Read how the code gathers what it checks: a method that returns an empty list, false or a default when anything goes wrong makes the check fail on the first expected item, which then says nothing about that item. Never copy code, selectors or SQL into the bug.
You may also get pageAtFailure: the page as it was when the step failed (its address, title, the messages it showed, its visible text). It is the strongest evidence; weigh it before the error text. If the page shows what the check says is missing (the menu text lists the item, the header is there), the product works and the test is wrong. If the page shows an error or a message (e.g. "Invalid credentials", "Required", a server error), name it in the summary and the likely cause: on a sign-in it usually means the test's credentials or data are wrong for that environment. If the address is not the page the step expected, say where the test was instead. Quote a message from the page only as it is shown.
Never include secrets, passwords or tokens, code, stack traces or locators.
Answer with JSON only: {"title": "...", "summary": "...", "expected": "...", "likelyCause": "...", "severity": "...", "severityReason": "...", "steps": ["...", "..."]}`;

export function bugPrompt(f: BugFacts, d: BugDraft): string {
    return JSON.stringify({
        environment: f.env.name, category: f.category, failures: f.failures, runs: f.runs, firstSeen: f.firstSeen, lastSeen: f.lastSeen,
        scenarios: f.scenarios.map((s) => s.name).slice(0, 10),
        stepsAsRun: f.latest?.steps.map((s) => `${s.status.toUpperCase()}: ${s.text}`).slice(0, 60) ?? [],
        failedStep: f.latest?.failedStep?.name, error: d.actual.slice(0, 2000),
        ...(f.code ? { failingStepCode: { step: f.code.step, ...(f.code.code ? { code: f.code.code.slice(0, 2500) } : {}), ...(f.code.elements?.length ? { elements: f.code.elements } : {}), ...(f.code.sql?.length ? { sql: f.code.sql.map((q) => ({ key: q.key, query: q.query.slice(0, 600) })) } : {}) } } : {}),
        ...(f.page ? { pageAtFailure: { ...(f.page.url ? { address: f.page.url } : {}), ...(f.page.title ? { title: f.page.title } : {}), messages: f.page.messages, visibleText: f.page.text.slice(0, 3000) } } : {}),
        draft: { title: d.title, summary: d.summary, steps: d.steps.map((s) => s.text), expected: d.expected },
    }, null, 1);
}

/** Copilot's title, summary, likely cause and steps, when they keep to the rules; else the draft with a note why. */
export function applyBugWording(d: BugDraft, answer: unknown, secrets: string[] = []): BugDraft {
    const a = answer as { title?: unknown; summary?: unknown; likelyCause?: unknown; expected?: unknown; steps?: unknown; severity?: unknown; severityReason?: unknown } | undefined;
    const bad = (why: string): BugDraft => ({ ...d, notes: [...d.notes, `Copilot's wording was not used: ${why}`] });
    if (!a || typeof a.title !== 'string' || !a.title.trim() || typeof a.summary !== 'string') return bad('no title or summary in its answer.');
    const all = [a.title, a.summary, a.expected, a.likelyCause, a.severityReason, ...(Array.isArray(a.steps) ? a.steps : [])].map((x) => String(x ?? '')).join('\n');
    for (const v of secrets) if (v && v.length >= 4 && all.includes(v)) return bad('it wrote a secret value.');
    if (/\n\s+at\s+\S+\s+\(|\bawait\s+\w|getBy\w+\(|locator\(/.test(all)) return bad('it wrote code or a stack trace.');
    let steps = d.steps;
    const given = Array.isArray(a.steps) ? (a.steps as unknown[]) : null;
    if (given && given.length === d.steps.length && given.every((x) => typeof x === 'string' && x.trim())) steps = d.steps.map((s, i) => ({ ...s, text: String(given[i]).trim().slice(0, 1000) }));
    // "2 - High", "2", "High": the same severity.
    const sevText = typeof a.severity === 'string' || typeof a.severity === 'number' ? String(a.severity).trim().toLowerCase() : '';
    const sev = sevText ? SEVERITIES.find((x) => x.toLowerCase() === sevText || x.slice(0, 1) === sevText.slice(0, 1) && /^[1-4](\b|$)/.test(sevText) || x.slice(4).toLowerCase() === sevText) : undefined;
    const sevPart = sev ? { severity: sev, priority: Number(sev.slice(0, 1)) as BugDraft['priority'], ...(typeof a.severityReason === 'string' && a.severityReason.trim() ? { severityReason: a.severityReason.trim().slice(0, 500) } : {}) } : {};
    return { ...d, ...sevPart, ...(typeof a.expected === 'string' && a.expected.trim() ? { expected: a.expected.trim().slice(0, 1000) } : {}), title: a.title.trim().slice(0, 250), summary: a.summary.trim().slice(0, 3000), ...(typeof a.likelyCause === 'string' && a.likelyCause.trim() ? { analysis: a.likelyCause.trim().slice(0, 3000) } : {}), steps, wording: 'copilot' };
}
