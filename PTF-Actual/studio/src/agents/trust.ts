/**
 * Trust in an agent's test work: what a person needs to know before taking a mission's changes.
 *
 *  - What the tests check: an existing scenario whose Then steps were removed or changed, a scenario or example rows
 *    removed, an assertion (expect / assert / throw) removed or changed in an existing step definition. A test made to
 *    pass by checking less hides the bug it was written to catch, so these need a person's sign-off before the work
 *    is brought in or published.
 *  - Reuse: a new step definition worded like an existing one (the same wording, or alike: only filler words or one
 *    synonym apart) — the next person will not know which to use.
 *  - The change in BDD terms: scenarios added, changed and removed; steps of those scenarios that reuse a definition
 *    and the new ones; page-object elements added and removed.
 *  - The verdict: verified (the Studio ran the tests, the standards hold, nothing checks less), needs sign-off
 *    (verified, but the tests check less), signed off, or not verified.
 *
 * Pure: the files before and after come in, the review comes out.
 */
import type * as TS from 'typescript';
import { alike, stepMethods, wordingKey } from '../framework/library';
import { parsePageObjects } from '../framework/code';

type Ts = typeof TS;
export interface ChangedFile { path: string; status: 'A' | 'M' | 'D'; before: string | null; after: string | null }

// ---------------------------------------------------------------- features
interface Scenario { name: string; line: number; outline: boolean; steps: Array<{ keyword: string; text: string; line: number }>; examples: string[] }
/** The scenarios of a feature (a Background is not one), each step's keyword resolved (And / But take the one before). */
export function scenariosOf(text: string): Scenario[] {
    const out: Scenario[] = [];
    let cur: Scenario | null = null, last = 'Given', inExamples = false, header = true;
    text.split(/\r?\n/).forEach((raw, i) => {
        const l = raw.trim();
        const sc = /^(Scenario Outline|Scenario Template|Scenario|Example)\s*:\s*(.*)$/.exec(l);
        if (sc) { cur = { name: sc[2].trim(), line: i + 1, outline: /Outline|Template/.test(sc[1]), steps: [], examples: [] }; out.push(cur); last = 'Given'; inExamples = false; return; }
        if (/^(Background|Rule|Feature)\s*:/.test(l)) { cur = null; inExamples = false; return; }
        if (!cur) return;
        if (/^(Examples|Scenarios)\s*:/.test(l)) { inExamples = true; header = true; return; }
        const st = /^(Given|When|Then|And|But|\*)\s+(.*)$/.exec(l);
        if (st) { inExamples = false; const kw = /^(And|But|\*)$/.test(st[1]) ? last : st[1]; last = kw; cur.steps.push({ keyword: kw, text: st[2].trim(), line: i + 1 }); return; }
        if (inExamples && l.startsWith('|')) { if (header) header = false; else cur.examples.push(l.replace(/\s+/g, ' ')); }
    });
    return out;
}

export interface AssertionChange { file: string; line?: number; where: string; kind: 'then-removed' | 'then-changed' | 'scenario-removed' | 'examples-removed' | 'assertion-removed' | 'assertion-changed'; before: string; after?: string }
/** The statements of a body (lines and ;-separated parts) that check something. */
const checksIn = (body: string) => body.trim().replace(/^\{|\}$/g, '').split(/;|\n/).map((l) => l.trim().replace(/^\}+\s*|\s*\{+$/g, '').trim()).filter((l) => l && ASSERT.test(l));
const ASSERT = /\bexpect\s*\(|\bassert\w*\s*[.(]|\.should\b|\bthrow\s+new\s+\w*Error\b|\.to(Be|Equal|Have|Contain|Match|StrictEqual|Throw)\w*\s*\(|\bfail\s*\(/;

/** Where the tests check less (or differently) than before. */
export function assertionChanges(ts: Ts, files: ChangedFile[]): AssertionChange[] {
    const out: AssertionChange[] = [];
    for (const f of files) {
        if (f.before === null) continue; // a new file checks nothing less
        if (/\.feature$/i.test(f.path)) {
            const before = scenariosOf(f.before), after = f.after === null ? [] : scenariosOf(f.after);
            for (const b of before) {
                const a = after.find((x) => x.name === b.name);
                if (!a) { out.push({ file: f.path, line: b.line, where: `Scenario "${b.name}"`, kind: 'scenario-removed', before: `${b.steps.length} steps, ${b.steps.filter((s) => s.keyword === 'Then').length} checks` }); continue; }
                const thenB = b.steps.filter((s) => s.keyword === 'Then'), thenA = a.steps.filter((s) => s.keyword === 'Then');
                const left = thenA.map((s) => s.text);
                for (const s of thenB) {
                    const k = left.indexOf(s.text);
                    if (k >= 0) { left.splice(k, 1); continue; }
                    // Changed: a Then step at the same place that is not one of the old ones.
                    const idx = thenB.indexOf(s);
                    const now = thenA[idx] && !thenB.some((x) => x.text === thenA[idx].text) ? thenA[idx].text : undefined;
                    out.push({ file: f.path, line: s.line, where: `Scenario "${b.name}"`, kind: now ? 'then-changed' : 'then-removed', before: `Then ${s.text}`, ...(now ? { after: `Then ${now}` } : {}) });
                }
                const gone = b.examples.filter((r) => !a.examples.includes(r));
                if (gone.length && a.examples.length < b.examples.length) out.push({ file: f.path, line: b.line, where: `Scenario Outline "${b.name}"`, kind: 'examples-removed', before: `${gone.length} example row(s) fewer: ${gone.slice(0, 3).join(' ')}` });
            }
            continue;
        }
        if (/\.ts$/.test(f.path)) {
            const mb = stepMethods(ts, f.before, f.path);
            if (!mb.length) continue;
            const ma = f.after === null ? [] : stepMethods(ts, f.after, f.path);
            for (const b of mb) {
                const a = ma.find((x) => x.pattern === b.pattern);
                const linesB = checksIn(b.body);
                if (!linesB.length) continue;
                if (!a) continue; // a removed definition: no feature step may use it (the run proves it)
                const linesA = checksIn(a.body);
                const removed = linesB.filter((l) => !linesA.includes(l));
                const added = linesA.filter((l) => !linesB.includes(l));
                removed.forEach((l, i) => out.push({ file: f.path, line: b.line, where: `Step "${b.pattern}"`, kind: added[i] ? 'assertion-changed' : 'assertion-removed', before: l, ...(added[i] ? { after: added[i] } : {}) }));
            }
        }
    }
    return out;
}

// ---------------------------------------------------------------- reuse
export interface ReuseWarning { file: string; line: number; pattern: string; like: string; likeWhere: string; same: boolean }
/** New step definitions worded like existing ones. */
export function reuseWarnings(ts: Ts, files: ChangedFile[], existing: Array<{ pattern: string; file: string; line: number }>): ReuseWarning[] {
    const out: ReuseWarning[] = [];
    for (const f of files) {
        if (f.after === null || !/\.ts$/.test(f.path)) continue;
        const before = new Set(f.before === null ? [] : stepMethods(ts, f.before, f.path).map((m) => m.pattern));
        for (const m of stepMethods(ts, f.after, f.path)) {
            if (before.has(m.pattern)) continue;
            const other = existing.find((e) => e.pattern !== m.pattern && wordingKey(e.pattern) === wordingKey(m.pattern)) ?? existing.find((e) => e.pattern !== m.pattern && alike(e.pattern, m.pattern));
            if (other) out.push({ file: f.path, line: m.line, pattern: m.pattern, like: other.pattern, likeWhere: `${other.file}:${other.line}`, same: wordingKey(other.pattern) === wordingKey(m.pattern) });
        }
    }
    return out;
}

// ---------------------------------------------------------------- the change in BDD terms
export interface BddSummary {
    scenarios: Array<{ file: string; name: string; change: 'added' | 'changed' | 'removed'; steps: number; checks: number; before?: string[]; after?: string[] }>;
    steps: { used: number; newDefinitions: string[] };
    elements: Array<{ page: string; prop: string; change: 'added' | 'removed' }>;
}
export function bddSummary(ts: Ts, files: ChangedFile[]): BddSummary {
    const scenarios: BddSummary['scenarios'] = [];
    const newDefs = new Set<string>();
    const elements: BddSummary['elements'] = [];
    let used = 0;
    for (const f of files) {
        if (/\.feature$/i.test(f.path)) {
            const b = f.before === null ? [] : scenariosOf(f.before), a = f.after === null ? [] : scenariosOf(f.after);
            const show = (s: Scenario) => s.steps.map((x) => `${x.keyword} ${x.text}`);
            for (const s of a) {
                const old = b.find((x) => x.name === s.name);
                if (!old) { scenarios.push({ file: f.path, name: s.name, change: 'added', steps: s.steps.length, checks: s.steps.filter((x) => x.keyword === 'Then').length, after: show(s) }); used += s.steps.length; }
                else if (JSON.stringify(show(old)) !== JSON.stringify(show(s)) || JSON.stringify(old.examples) !== JSON.stringify(s.examples)) { scenarios.push({ file: f.path, name: s.name, change: 'changed', steps: s.steps.length, checks: s.steps.filter((x) => x.keyword === 'Then').length, before: show(old), after: show(s) }); used += s.steps.length; }
            }
            for (const s of b) if (!a.some((x) => x.name === s.name)) scenarios.push({ file: f.path, name: s.name, change: 'removed', steps: s.steps.length, checks: s.steps.filter((x) => x.keyword === 'Then').length, before: show(s) });
        } else if (/\.ts$/.test(f.path)) {
            const before = new Set(f.before === null ? [] : stepMethods(ts, f.before, f.path).map((m) => m.pattern));
            for (const m of f.after === null ? [] : stepMethods(ts, f.after, f.path)) if (!before.has(m.pattern)) newDefs.add(m.pattern);
            if ((f.before ?? '').includes('@CSPage(') || (f.after ?? '').includes('@CSPage(')) {
                const pb = f.before === null ? [] : parsePageObjects(ts, f.before, f.path), pa = f.after === null ? [] : parsePageObjects(ts, f.after, f.path);
                for (const p of pa) { const old = pb.find((x) => x.className === p.className); for (const e of p.elements) if (!old?.elements.some((x) => x.prop === e.prop)) elements.push({ page: p.className, prop: e.prop, change: 'added' }); }
                for (const p of pb) { const now = pa.find((x) => x.className === p.className); for (const e of p.elements) if (!now?.elements.some((x) => x.prop === e.prop)) elements.push({ page: p.className, prop: e.prop, change: 'removed' }); }
            }
        }
    }
    return { scenarios, steps: { used, newDefinitions: [...newDefs] }, elements };
}

// ---------------------------------------------------------------- the verdict
export type Verdict = 'verified' | 'needs-sign-off' | 'signed-off' | 'not-verified';
export interface SignOff { by: string; at: string; key: string; note?: string }
export interface TrustReview { verdict: Verdict; why: string; assertions: AssertionChange[]; reuse: ReuseWarning[]; bdd: BddSummary; key: string; signOff?: SignOff }

/** A fingerprint of the assertion changes: a sign-off is for these, not for whatever comes later. */
export const assertionKey = (a: AssertionChange[]) => {
    let h = 0; const s = JSON.stringify(a.map((x) => [x.file, x.where, x.kind, x.before, x.after]));
    for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
    return `${a.length}-${(h >>> 0).toString(16)}`;
};

export function verdictOf(o: { ranTests: boolean; passed: boolean; unchecked?: string; assertions: AssertionChange[]; signOff?: SignOff }): { verdict: Verdict; why: string } {
    if (!o.passed) return { verdict: 'not-verified', why: 'The last verification did not pass.' };
    if (!o.ranTests) return { verdict: 'not-verified', why: 'Accepted on its report: no test run verified it.' };
    const key = assertionKey(o.assertions);
    if (o.assertions.length) {
        if (o.signOff?.key === key) return { verdict: 'signed-off', why: `The tests check less or differently in ${o.assertions.length} place(s); ${o.signOff.by} signed off on ${new Date(o.signOff.at).toLocaleString()}.` };
        return { verdict: 'needs-sign-off', why: `The tests passed, but they check less or differently in ${o.assertions.length} place(s): a person signs off before the work is taken.` };
    }
    return { verdict: 'verified', why: `The Studio ran the tests and they passed; the framework's standards hold; no test checks less than before.${o.unchecked ? ' (The other features the changes reach could not be checked.)' : ''}` };
}
