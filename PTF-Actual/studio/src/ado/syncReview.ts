/**
 * Two-way sync between scenarios and their Azure DevOps test cases.
 *
 * Not a text-similarity check: the test case is written in a tester's words and is meant to read differently
 * from the Gherkin. It is a three-way comparison instead. When the Studio writes a test case it keeps a
 * baseline: what it wrote (title, steps, parameters), the test case's revision after the write, and a
 * fingerprint of the scenario it came from. Later:
 *   - the scenario's fingerprint differs from the baseline's → the code changed (update the test case);
 *   - the test case's revision is newer and its content differs from the baseline → it was edited in Azure
 *     DevOps (bring the change into the scenario, or put the scenario's version back);
 *   - both → a conflict, decided per test case;
 *   - no baseline (written by hand or by another tool) → shown side by side, nothing assumed.
 * A revision change with the same content (e.g. a state or assignee change) is not a change.
 */
import { createHash } from 'crypto';
import type { TestStep } from './workItems';
import type { StepDef } from '../lang/steps';

export interface SyncBaseline {
    title: string;
    steps: Array<{ action: string; expected: string }>;
    parameters?: { names: string[]; rows: number; hash: string };
    /** The scenario's fingerprint when the test case was written (or last synced). */
    scenario: string;
}
export type SyncState = 'in-sync' | 'code-changed' | 'ado-changed' | 'both-changed' | 'no-baseline' | 'missing';
export interface StepChange { op: 'same' | 'changed' | 'added' | 'removed'; before?: { action: string; expected: string }; after?: { action: string; expected: string } }

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 16);

/** The lines of a scenario (header to the line before the next scenario, tag line, Rule or the end). */
export function scenarioBlock(featureText: string, line: number): { start: number; end: number; lines: string[] } | null {
    const lines = featureText.split(/\r?\n/);
    if (!/^\s*(Scenario Outline|Scenario Template|Scenario|Example)\s*:/.test(lines[line - 1] ?? '')) return null;
    let end = line; // exclusive, 0-based index of the first line after the block
    let doc: string | null = null;
    for (let i = line; i < lines.length; i++) {
        const t = lines[i].trim();
        if (doc) { if (t.startsWith(doc)) doc = null; end = i + 1; continue; }
        if (t.startsWith('"""') || t.startsWith('```')) { doc = t.slice(0, 3); end = i + 1; continue; }
        if (/^(Scenario|Scenario Outline|Scenario Template|Example|Rule|Background|Feature)\s*:/.test(t) || t.startsWith('@')) break;
        end = i + 1;
    }
    // Trailing blank lines and comments belong to what follows.
    while (end > line && /^\s*(#.*)?$/.test(lines[end - 1])) end--;
    return { start: line - 1, end, lines: lines.slice(line - 1, end) };
}

/** What the scenario says (name, its Background's steps, its steps, tables and examples), comments and spacing left out. */
export function scenarioFingerprint(featureText: string, line: number): string {
    const b = scenarioBlock(featureText, line);
    if (!b) return '';
    const lines = featureText.split(/\r?\n/);
    const bg = lines.findIndex((l, i) => i < line - 1 && /^\s*Background\s*:/.test(l));
    const bgLines: string[] = [];
    if (bg >= 0) for (let i = bg + 1; i < lines.length && !/^\s*(Scenario|Scenario Outline|Scenario Template|Example|Rule)\s*:|^\s*@/.test(lines[i]); i++) bgLines.push(lines[i]);
    const keep = (ls: string[]) => ls.map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map(norm);
    return hash([...keep(bgLines), '--', ...keep(b.lines)].join('\n'));
}

export function parametersKey(p?: { names: string[]; rows: Array<Record<string, string>> }): SyncBaseline['parameters'] | undefined {
    if (!p?.names.length) return undefined;
    return { names: p.names, rows: p.rows.length, hash: hash(JSON.stringify(p.rows.map((r) => p.names.map((n) => norm(String(r[n] ?? '')))))) };
}

export function baselineOf(d: { title: string; steps: Array<{ action: string; expected: string }>; parameters?: { names: string[]; rows: Array<Record<string, string>> } }, scenario: string): SyncBaseline {
    const params = parametersKey(d.parameters);
    return { title: d.title, steps: d.steps.map((s) => ({ action: s.action, expected: s.expected })), ...(params ? { parameters: params } : {}), scenario };
}

const sameStep = (a: { action: string; expected: string }, b: { action: string; expected: string }) => norm(a.action) === norm(b.action) && norm(a.expected) === norm(b.expected);

/** Step-by-step changes from one list to another (longest common sequence; a removed + added pair at the same place is a change). */
export function stepChanges(before: Array<{ action: string; expected: string }>, after: Array<{ action: string; expected: string }>): StepChange[] {
    const n = before.length, m = after.length;
    const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = sameStep(before[i], after[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const raw: StepChange[] = [];
    let i = 0, j = 0;
    while (i < n || j < m) {
        if (i < n && j < m && sameStep(before[i], after[j])) { raw.push({ op: 'same', before: before[i], after: after[j] }); i++; j++; }
        else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { raw.push({ op: 'added', after: after[j] }); j++; }
        else { raw.push({ op: 'removed', before: before[i] }); i++; }
    }
    // Within each run of removed and added steps, the first removed pairs with the first added (a changed step), and so on.
    const out: StepChange[] = [];
    for (let k = 0; k < raw.length;) {
        if (raw[k].op === 'same') { out.push(raw[k++]); continue; }
        const run: StepChange[] = [];
        while (k < raw.length && raw[k].op !== 'same') run.push(raw[k++]);
        const rem = run.filter((x) => x.op === 'removed'), add = run.filter((x) => x.op === 'added');
        for (let q = 0; q < Math.max(rem.length, add.length); q++) {
            if (rem[q] && add[q]) out.push({ op: 'changed', before: rem[q].before, after: add[q].after });
            else out.push(rem[q] ?? add[q]);
        }
    }
    return out;
}

/** What a test case says now, as the baseline would hold it. */
export function adoContent(tc: { title: string; steps: TestStep[]; parameters?: { names: string[]; rows: Array<Record<string, string>> } }): { title: string; steps: Array<{ action: string; expected: string }>; parameters?: SyncBaseline['parameters'] } {
    const params = parametersKey(tc.parameters);
    return { title: tc.title, steps: tc.steps.map((s) => ({ action: s.action, expected: s.expected })), ...(params ? { parameters: params } : {}) };
}

/** Whether the test case's content differs from the baseline (title, steps, parameters). */
export function contentDiffers(base: Pick<SyncBaseline, 'title' | 'steps' | 'parameters'>, now: Pick<SyncBaseline, 'title' | 'steps' | 'parameters'>): string[] {
    const what: string[] = [];
    if (norm(base.title) !== norm(now.title)) what.push('title');
    if (base.steps.length !== now.steps.length || base.steps.some((s, i) => !sameStep(s, now.steps[i]))) what.push('steps');
    if ((base.parameters?.hash ?? '') !== (now.parameters?.hash ?? '') || (base.parameters?.names ?? []).join() !== (now.parameters?.names ?? []).join()) what.push('parameters');
    return what;
}

export function classify(o: { base?: SyncBaseline; baseRev?: number; scenarioNow: string; ado?: { rev: number; content: Pick<SyncBaseline, 'title' | 'steps' | 'parameters'> } | null }): { state: SyncState; adoChanged: string[]; codeChanged: boolean } {
    if (!o.ado) return { state: 'missing', adoChanged: [], codeChanged: false };
    if (!o.base) return { state: 'no-baseline', adoChanged: [], codeChanged: false };
    const codeChanged = o.base.scenario !== o.scenarioNow;
    const adoChanged = (o.baseRev === undefined || o.ado.rev > o.baseRev) ? contentDiffers(o.base, o.ado.content) : [];
    const state: SyncState = codeChanged && adoChanged.length ? 'both-changed' : codeChanged ? 'code-changed' : adoChanged.length ? 'ado-changed' : 'in-sync';
    return { state, adoChanged, codeChanged };
}

// ------------------------------------------------------------------------------------------------ ADO → code

export const PULL_INSTRUCTIONS = `You update a Gherkin scenario of a Playwright BDD test project so that it does what its Azure DevOps test case now says.
You get: the scenario as it is, the test case as it was when the scenario and the test case last matched ("before"), the test case now ("now"), the changes between them, and the project's step definitions (their patterns).
Rules:
- Change only what the test case's changes need. Keep every other line of the scenario as it is (tags are not part of what you return).
- Use the project's existing step definitions: each step you write must match one of the patterns, with real values in place of {string}, {int}, {word} etc. Prefer a pattern already used in the scenario.
- When no pattern fits a new action or check, write the step as you think it should read and list it under "newSteps" (it needs a step definition).
- Keep Scenario Outline placeholders (<name>) and the Examples as they are unless the change is about the data.
- Never write secrets, passwords or tokens; keep values the scenario takes from configuration or test data.
Answer with JSON only: {"scenario": "<the whole scenario block, starting with its Scenario: line, as Gherkin with its indentation>", "summary": "<one or two sentences: what you changed>", "newSteps": ["<step text needing a definition>", ...]}`;

export function pullPrompt(o: { scenario: string; before: Array<{ action: string; expected: string }>; now: { title: string; steps: Array<{ action: string; expected: string }> }; changes: StepChange[]; defs: StepDef[] }): string {
    const used = new Set<string>();
    const patterns = o.defs.filter((d) => !d.builtIn || /Given|When|Then/.test(d.pattern)).map((d) => d.pattern).filter((p) => !used.has(p) && used.add(p)).slice(0, 400);
    return JSON.stringify({
        scenario: o.scenario,
        testCaseBefore: o.before, testCaseNow: o.now,
        changes: o.changes.filter((c) => c.op !== 'same'),
        stepDefinitionPatterns: patterns,
    }, null, 1);
}

/** The new scenario block from the model's answer, checked: a Scenario line, steps that match definitions (or are listed as new). */
export function checkPulled(answer: unknown, o: { name: string; defs: StepDef[]; secrets?: string[]; indent: string }): { block: string[]; summary: string; unmatched: string[]; newSteps: string[] } | { error: string } {
    const a = answer as { scenario?: unknown; summary?: unknown; newSteps?: unknown } | undefined;
    if (!a || typeof a.scenario !== 'string' || !a.scenario.trim()) return { error: 'its answer had no scenario.' };
    let lines = a.scenario.replace(/\r/g, '').split('\n');
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.some((l) => /^\s*@/.test(l))) lines = lines.filter((l) => !/^\s*@/.test(l)); // tags stay as they are in the file
    if (!/^\s*(Scenario Outline|Scenario Template|Scenario|Example)\s*:/.test(lines[0] ?? '')) return { error: 'its answer does not start with a Scenario line.' };
    if (lines.some((l) => /^\s*(Feature|Background|Rule)\s*:/.test(l))) return { error: 'its answer has more than one scenario.' };
    const text = lines.join('\n');
    for (const v of o.secrets ?? []) if (v && v.length >= 4 && text.includes(v)) return { error: 'it wrote a secret value.' };
    // The indentation of the file: the model's own is replaced, keeping its relative steps.
    const own = /^(\s*)/.exec(lines[0])![1].length;
    const block = lines.map((l) => (l.trim() ? o.indent + l.slice(Math.min(own, /^(\s*)/.exec(l)![1].length)) : ''));
    const newSteps = Array.isArray(a.newSteps) ? (a.newSteps as unknown[]).map((x) => String(x).trim()).filter(Boolean).slice(0, 30) : [];
    const unmatched: string[] = [];
    const outline = /Outline|Template/.test(lines[0]);
    for (const l of lines) {
        const m = /^\s*(Given|When|Then|And|But|\*)\s+(.*)$/.exec(l);
        if (!m) continue;
        const step = m[2].trim();
        const probe = outline ? step.replace(/<[^>]+>/g, 'x') : step;
        const ok = o.defs.some((d) => { try { return d.regex.test(probe) || (outline && d.regex.test(step.replace(/<[^>]+>/g, '1'))); } catch { return false; } });
        if (!ok) unmatched.push(step);
    }
    return { block, summary: typeof a.summary === 'string' ? a.summary.trim().slice(0, 1000) : '', unmatched, newSteps };
}

/** The feature text with the scenario's block replaced. */
export function replaceBlock(featureText: string, line: number, block: string[]): string {
    const b = scenarioBlock(featureText, line);
    if (!b) throw new Error(`No scenario on line ${line}.`);
    const eol = featureText.includes('\r\n') ? '\r\n' : '\n';
    const lines = featureText.split(/\r?\n/);
    return [...lines.slice(0, b.start), ...block, ...lines.slice(b.end)].join(eol);
}
