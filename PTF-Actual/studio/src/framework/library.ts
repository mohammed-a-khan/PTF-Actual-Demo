/**
 * The step and page-object library, cleaned up: what is never used, what is there twice, and the changes that
 * remove or merge it — each one shown before it is made.
 *
 * Steps (the project's own step definitions; the framework's built-in ones are only compared with):
 *  - unused: no feature step runs it (any project's features, as each project loads its steps); a definition that
 *    feature steps match but another definition runs is "shadowed" by it;
 *  - the same wording twice: patterns equal once their values ({string}, {int}…) and spacing are set aside — only
 *    one of them ever runs;
 *  - the same as a framework step: the project's step can go, its feature steps run the framework's;
 *  - alike: wordings a few words apart with the same values and the same code — mergeable: the feature steps of one
 *    take the other's wording (each keeps its own values) and its definition goes. Alike wordings whose code differs
 *    are shown, not merged.
 *
 * Page objects (@CSPage classes):
 *  - unused page objects: no step or page refers to them (their class, or their id in @Page('id'));
 *  - unused elements: no code reads them (.element), no feature names them;
 *  - two elements of one page with the same locator: mergeable (the code reading one reads the other);
 *  - the same page id twice, the same locator on several pages: shown.
 *
 * Fixes are plans of file edits (whole new texts) checked again when applied; nothing here writes files.
 */
import type * as TS from 'typescript';
import type { StepDef } from '../lang/steps';
import { matches } from '../lang/steps';
import { paramsOf, renamedStepText, stepUsages, runningDef } from '../lang/stepRefactor';
import { featureSteps } from '../lang/steps';
import { parsePageObjects, type ExistingPage } from './code';
import { selectorOf } from '../explore/uiChanges';

type Ts = typeof TS;
export interface SourceFile { path: string; text: string }

// ---------------------------------------------------------------- step definitions in the code
export interface StepMethod { pattern: string; file: string; line: number; method: string; params: string[]; body: string; start: number; end: number }
const STEP_DECORATORS = /^(CSBDDStepDef|Given|When|Then|And|But|Step|defineStep)$/;
/** Each step-definition method of a file: its pattern, name, parameters, body, and the text range it takes (decorators and comments above it included). */
export function stepMethods(ts: Ts, text: string, file: string): StepMethod[] {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const out: StepMethod[] = [];
    const visit = (n: TS.Node) => {
        if (ts.isMethodDeclaration(n) && n.body) {
            const decos = ts.canHaveDecorators(n) ? ts.getDecorators(n) ?? [] : [];
            for (const d of decos) {
                const c = d.expression;
                if (!ts.isCallExpression(c) || !ts.isIdentifier(c.expression) || !STEP_DECORATORS.test(c.expression.text)) continue;
                const a = c.arguments[0];
                if (!a || !(ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) continue;
                // From the start of the line of the first comment / decorator to the end of the method's line.
                const fullStart = n.getFullStart();
                const lead = text.slice(fullStart, n.getStart(sf));
                const firstContent = fullStart + lead.search(/\S|$/);
                const start = text.lastIndexOf('\n', firstContent - 1) + 1;
                const nl = text.indexOf('\n', n.getEnd());
                const end = nl < 0 ? text.length : nl + 1;
                out.push({ pattern: a.text, file, line: sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1, method: n.name.getText(sf),
                    params: n.parameters.map((p) => p.name.getText(sf)), body: n.body.getText(sf), start, end });
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
}

/** A body with comments, spacing and its parameter names set aside: two of them alike do the same. */
export function bodyKey(m: Pick<StepMethod, 'body' | 'params'>): string {
    let b = m.body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    m.params.forEach((p, i) => { b = b.replace(new RegExp(`\\b${p.replace(/[^\w$]/g, '')}\\b`, 'g'), `__p${i}`); });
    return b.replace(/\s+/g, '').replace(/;}/g, '}');
}

/** A pattern with its values and spacing set aside (the same wording, whatever the parameter types). */
export const wordingKey = (pattern: string) => pattern.toLowerCase().replace(/\{(string|int|float|word)\}/g, '{}').replace(/\s+/g, ' ').trim();
const words = (pattern: string) => wordingKey(pattern).split(' ');
/** Words different between two wordings (edit distance over words). */
export function wordDistance(a: string, b: string): number {
    const x = words(a), y = words(b);
    const d = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)]);
    for (let j = 1; j <= y.length; j++) d[0][j] = j;
    for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    return d[x.length][y.length];
}
/** The words of two wordings that are not common to both (aligned; removed from a, added in b). */
export function differingWords(a: string, b: string): { removed: string[]; added: string[] } {
    const x = words(a), y = words(b);
    const L = Array.from({ length: x.length + 1 }, () => Array(y.length + 1).fill(0));
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const removed: string[] = [], added: string[] = [];
    let i = 0, j = 0;
    while (i < x.length && j < y.length) {
        if (x[i] === y[j]) { i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) removed.push(x[i++]); else added.push(y[j++]);
    }
    return { removed: [...removed, ...x.slice(i)], added: [...added, ...y.slice(j)] };
}
/** Words that do not change what a step does. */
const FILLER = new Set(['the', 'a', 'an', 'on', 'in', 'at', 'to', 'into', 'onto', 'for', 'with', 'of', 'by', 'from', 'i', 'my', 'user', 'should', 'will', 'can', 'and', 'then', 'is', 'are', 'be', 'that', 'this', 'it', 'just', 'now']);
/** Words that mean the same in steps. */
const SYNONYMS = [['click', 'press', 'tap', 'hit'], ['enter', 'type', 'fill', 'input', 'put'], ['go', 'navigate', 'open', 'visit'], ['see', 'view'], ['page', 'screen'], ['button', 'btn'], ['field', 'box', 'textbox'], ['choose', 'select', 'pick'], ['tick', 'check'], ['wait', 'pause'], ['contain', 'contains', 'include', 'includes'], ['displayed', 'shown', 'visible'], ['search', 'look', 'find']];
const synonyms = (p: string, q: string) => SYNONYMS.some((g) => g.includes(p) && g.includes(q));
/** Wordings for the same step: the same values, and only filler words or one synonym between them. */
export function alike(a: string, b: string): boolean {
    if (paramsOf(a).join() !== paramsOf(b).join() || wordingKey(a) === wordingKey(b)) return false;
    const d = differingWords(a, b);
    const meaningful = { removed: d.removed.filter((w) => !FILLER.has(w)), added: d.added.filter((w) => !FILLER.has(w)) };
    if (!meaningful.removed.length && !meaningful.added.length) return true;
    return meaningful.removed.length === 1 && meaningful.added.length === 1 && synonyms(meaningful.removed[0], meaningful.added[0]);
}

// ---------------------------------------------------------------- findings
export type FindingKind = 'unused-step' | 'same-wording' | 'same-as-framework' | 'alike-steps' | 'unused-page' | 'unused-element' | 'same-locator' | 'same-page-id' | 'shared-locator';
export interface Finding {
    id: string; kind: FindingKind; title: string; detail: string;
    /** Where: the definitions / page objects involved. */
    where: Array<{ file: string; line?: number; label: string }>;
    /** Feature steps it changes (a merge) or would break (shown). */
    usages?: Array<{ path: string; line: number; text: string }>;
    fix?: Fix;
}
export type Fix =
    | { kind: 'remove-step'; file: string; pattern: string; line: number }
    | { kind: 'merge-step'; remove: { file: string; pattern: string; line: number }; keep: { file: string; pattern: string; line: number; builtIn?: boolean } }
    | { kind: 'remove-element'; file: string; className: string; prop: string }
    | { kind: 'merge-element'; file: string; className: string; pageId: string; remove: string; keep: string }
    | { kind: 'remove-page'; file: string; className: string };
export const FIX_TEXT: Record<Fix['kind'], string> = { 'remove-step': 'Remove the step definition', 'merge-step': 'Merge into the other step', 'remove-element': 'Remove the element', 'merge-element': 'Merge into the other element', 'remove-page': 'Remove the page object' };

export interface LibraryInput {
    /** Every definition a feature's project loads (its own and the framework's). */
    defsFor: (feature: string) => StepDef[];
    /** The definitions that are the team's (not the framework's), with their file text. */
    defs: StepDef[];
    builtIns: StepDef[];
    features: SourceFile[];
    /** The team's TypeScript (step definitions and page objects). */
    code: SourceFile[];
}
export interface Library { findings: Finding[]; totals: { steps: number; pages: number; elements: number; unusedSteps: number; duplicateSteps: number; unusedPages: number; unusedElements: number; duplicateElements: number; fixable: number } }

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A file without its import declarations (an import alone is not a use). */
const withoutImports = (text: string) => text.replace(/^\s*import\s[\s\S]*?from\s*['"][^'"]+['"];?/gm, '').replace(/^\s*import\s*['"][^'"]+['"];?/gm, '');

export function analyseLibrary(ts: Ts, input: LibraryInput): Library {
    const findings: Finding[] = [];
    const methods = input.code.flatMap((f) => (/(CSBDDStepDef|@Given|@When|@Then)\s*\(/.test(f.text) ? stepMethods(ts, f.text, f.path) : []));
    const methodOf = (d: Pick<StepDef, 'file' | 'line' | 'pattern'>) => methods.find((m) => m.file === d.file && m.pattern === d.pattern && Math.abs(m.line - d.line) <= 3);
    const usagesOf = new Map<StepDef, ReturnType<typeof stepUsages>>();
    const mine = input.defs.filter((d) => !d.builtIn);
    // One pass over the feature steps: the definition each one runs (as stepUsages decides it, for all definitions at once).
    const byKey = new Map(mine.map((d) => [`${d.file}:${d.line}:${d.pattern}`, d]));
    for (const d of mine) usagesOf.set(d, []);
    for (const f of input.features) {
        const defs = input.defsFor(f.path);
        for (const s of featureSteps(f.text)) {
            const seen = new Set<StepDef>();
            for (const v of s.variants) {
                const r = runningDef(v, defs);
                const d = r && byKey.get(`${r.file}:${r.line}:${r.pattern}`);
                if (d && !seen.has(d)) { seen.add(d); usagesOf.get(d)!.push({ path: f.path, line: s.line, column: s.column, text: s.text, keyword: s.keyword }); }
            }
        }
    }
    const key = (d: Pick<StepDef, 'file' | 'line'>) => `${d.file}:${d.line}`;
    const handled = new Set<string>();

    // The same wording twice (among the team's steps), and the same as a framework step.
    const byWording = new Map<string, StepDef[]>();
    for (const d of mine) byWording.set(wordingKey(d.pattern), [...(byWording.get(wordingKey(d.pattern)) ?? []), d]);
    for (const list of byWording.values()) {
        if (list.length < 2) continue;
        const [keep, ...rest] = [...list].sort((a, b) => (usagesOf.get(b)?.length ?? 0) - (usagesOf.get(a)?.length ?? 0));
        for (const d of rest) {
            const same = methodOf(d) && methodOf(keep) && bodyKey(methodOf(d)!) === bodyKey(methodOf(keep)!) && paramsOf(d.pattern).join() === paramsOf(keep.pattern).join();
            handled.add(key(d));
            findings.push({ id: `same-wording:${key(d)}`, kind: 'same-wording', title: `"${d.pattern}" is defined twice`,
                detail: `${keep.file}:${keep.line} has the same wording${keep.pattern !== d.pattern ? ` ("${keep.pattern}")` : ''}; only one of them runs a step.${same ? ' They do the same.' : ' Their code differs: check which one is right before removing the other.'}`,
                where: [{ file: d.file, line: d.line, label: d.pattern }, { file: keep.file, line: keep.line, label: keep.pattern }],
                usages: (usagesOf.get(d) ?? []).map((u) => ({ path: u.path, line: u.line, text: u.text })),
                ...(same || !(usagesOf.get(d)?.length) ? { fix: (usagesOf.get(d)?.length ? { kind: 'merge-step', remove: { file: d.file, pattern: d.pattern, line: d.line }, keep: { file: keep.file, pattern: keep.pattern, line: keep.line } } : { kind: 'remove-step', file: d.file, pattern: d.pattern, line: d.line }) as Fix } : {}) });
        }
    }
    for (const d of mine) {
        if (handled.has(key(d))) continue;
        const fw = input.builtIns.find((b) => wordingKey(b.pattern) === wordingKey(d.pattern) && paramsOf(b.pattern).join() === paramsOf(d.pattern).join());
        if (!fw) continue;
        handled.add(key(d));
        const us = usagesOf.get(d) ?? [];
        // Merge only when the framework's step matches every feature step once reworded.
        const ok = us.every((u) => { const t = renamedStepText(d.pattern, fw.pattern, u.text); return t !== null && matches(fw, t); });
        findings.push({ id: `same-as-framework:${key(d)}`, kind: 'same-as-framework', title: `"${d.pattern}" repeats a framework step`,
            detail: `The framework has "${fw.pattern}". Its feature steps can run the framework's step, and this definition can go.${ok ? '' : ' Some of its feature steps would not match the framework\'s step: change them by hand.'}`,
            where: [{ file: d.file, line: d.line, label: d.pattern }, { file: fw.file, line: fw.line, label: `framework: ${fw.pattern}` }],
            usages: us.map((u) => ({ path: u.path, line: u.line, text: u.text })),
            ...(ok ? { fix: { kind: 'merge-step', remove: { file: d.file, pattern: d.pattern, line: d.line }, keep: { file: fw.file, pattern: fw.pattern, line: fw.line, builtIn: true } } as Fix } : {}) });
    }

    // Unused: no feature step runs it (shadowed when one matches but another runs).
    for (const d of mine) {
        if (handled.has(key(d)) || d.notLoaded) continue;
        if ((usagesOf.get(d) ?? []).length) continue;
        let shadow: StepDef | undefined;
        for (const f of input.features) {
            const defs = input.defsFor(f.path);
            for (const s of featureSteps(f.text)) for (const v of s.variants) if (matches(d, v)) { const r = runningDef(v, defs); if (r && key(r) !== key(d)) shadow = r; }
            if (shadow) break;
        }
        handled.add(key(d));
        findings.push({ id: `unused-step:${key(d)}`, kind: 'unused-step', title: `"${d.pattern}" is not used`,
            detail: shadow ? `Feature steps match it, but "${shadow.pattern}" (${shadow.file}:${shadow.line}) runs them: this one never runs.` : 'No feature step runs it.',
            where: [{ file: d.file, line: d.line, label: d.pattern }], fix: { kind: 'remove-step', file: d.file, pattern: d.pattern, line: d.line } });
    }

    // Alike wordings (a few words apart, the same values).
    for (let i = 0; i < mine.length; i++) for (let j = i + 1; j < mine.length; j++) {
        const a = mine[i], b = mine[j];
        if (handled.has(key(a)) || handled.has(key(b)) || !alike(a.pattern, b.pattern)) continue;
        const [keep, drop] = (usagesOf.get(a)?.length ?? 0) >= (usagesOf.get(b)?.length ?? 0) ? [a, b] : [b, a];
        const ma = methodOf(keep), mb = methodOf(drop);
        const same = !!ma && !!mb && bodyKey(ma) === bodyKey(mb);
        const us = usagesOf.get(drop) ?? [];
        const ok = same && us.every((u) => { const t = renamedStepText(drop.pattern, keep.pattern, u.text); return t !== null && matches(keep, t); });
        handled.add(key(drop));
        findings.push({ id: `alike-steps:${key(drop)}`, kind: 'alike-steps', title: `"${drop.pattern}" and "${keep.pattern}" are alike`,
            detail: same ? `The same code with ${wordDistance(drop.pattern, keep.pattern)} word(s) of difference: one step is enough. ${us.length} feature step(s) take the other wording.` : 'The wordings are close, but the code differs: if they mean the same, make one of them do both.',
            where: [{ file: drop.file, line: drop.line, label: drop.pattern }, { file: keep.file, line: keep.line, label: keep.pattern }],
            usages: us.map((u) => ({ path: u.path, line: u.line, text: u.text })),
            ...(ok ? { fix: { kind: 'merge-step', remove: { file: drop.file, pattern: drop.pattern, line: drop.line }, keep: { file: keep.file, pattern: keep.pattern, line: keep.line } } as Fix } : {}) });
    }

    // ---- page objects
    const pages: ExistingPage[] = input.code.flatMap((f) => (f.text.includes('@CSPage(') ? parsePageObjects(ts, f.text, f.path) : []));
    const byId = new Map<string, ExistingPage[]>();
    for (const p of pages) byId.set(p.id, [...(byId.get(p.id) ?? []), p]);
    for (const [id, list] of byId) if (list.length > 1) findings.push({ id: `same-page-id:${id}`, kind: 'same-page-id', title: `Page id "${id}" is used by ${list.length} page objects`, detail: '@Page(\'' + id + '\') gets one of them: give each its own id.', where: list.map((p) => ({ file: p.file, label: p.className })) });
    const featureText = input.features.map((f) => f.text).join('\n');
    const others = (p: ExistingPage) => input.code.filter((f) => f.path !== p.file || false);
    for (const p of pages) {
        const refRe = new RegExp(`\\b${esc(p.className)}\\b|['"\`]${esc(p.id)}['"\`]`);
        const own = input.code.find((f) => f.path === p.file)?.text ?? '';
        // Other classes of its own file count too (a page that embeds it).
        const ownOthers = own.replace(new RegExp(`class\\s+${esc(p.className)}\\b`), '').replace(new RegExp(`@CSPage\\(\\s*['"\`]${esc(p.id)}['"\`]\\s*\\)`), '');
        const referers = others(p).filter((f) => f.path !== p.file && refRe.test(withoutImports(f.text)));
        const usedInOwnFile = refRe.test(ownOthers);
        if (!referers.length && !usedInOwnFile && !refRe.test(featureText)) {
            findings.push({ id: `unused-page:${p.className}`, kind: 'unused-page', title: `Page object ${p.className} is not used`, detail: `No step or page refers to ${p.className} or to its id "${p.id}".`, where: [{ file: p.file, label: `${p.className} (${p.id})` }],
                fix: { kind: 'remove-page', file: p.file, className: p.className } });
            continue;
        }
        // Its elements: read as .element in its own file or in the files that refer to it; or named in a feature.
        const readers = [own, ...referers.map((f) => f.text)].join('\n');
        for (const e of p.elements) {
            const declared = new RegExp(`\\b(public|private|protected|readonly)?\\s*${esc(e.prop)}\\s*!?:`, 'g');
            const reads = (readers.replace(declared, '').match(new RegExp(`\\.${esc(e.prop)}\\b|\\[['"\`]${esc(e.prop)}['"\`]\\]`, 'g')) ?? []).length;
            if (reads || new RegExp(`['"\`]${esc(e.prop)}['"\`]`).test(featureText)) continue;
            findings.push({ id: `unused-element:${p.className}.${e.prop}`, kind: 'unused-element', title: `${p.className}.${e.prop} is not used`, detail: `No step or page reads ${e.prop}${e.description ? ` (${e.description})` : ''}.`,
                where: [{ file: p.file, label: `${p.className}.${e.prop}` }], fix: { kind: 'remove-element', file: p.file, className: p.className, prop: e.prop } });
        }
        // Two elements with the same locator.
        const seen = new Map<string, string>();
        for (const e of p.elements) {
            const s = selectorOf(e);
            if (!s) continue;
            const k = s.replace(/\s+/g, ' ');
            const first = seen.get(k);
            if (!first) { seen.set(k, e.prop); continue; }
            if (findings.some((f) => f.id === `unused-element:${p.className}.${e.prop}`)) continue;
            findings.push({ id: `same-locator:${p.className}.${e.prop}`, kind: 'same-locator', title: `${p.className}.${e.prop} and .${first} find the same element`, detail: `Both have ${k}. The code reading ${e.prop} can read ${first}, and ${e.prop} can go.`,
                where: [{ file: p.file, label: `${p.className}.${e.prop}` }, { file: p.file, label: `${p.className}.${first}` }],
                fix: { kind: 'merge-element', file: p.file, className: p.className, pageId: p.id, remove: e.prop, keep: first } });
        }
    }
    // The same locator on several pages (a shared component).
    const where = new Map<string, Array<{ page: ExistingPage; prop: string }>>();
    for (const p of pages) for (const e of p.elements) { const s = selectorOf(e); if (s && s.length > 3 && !/^(h[1-6]|p|span|div|a|button|input|form|table|tr|td|li)$/i.test(s)) where.set(s, [...(where.get(s) ?? []), { page: p, prop: e.prop }]); }
    for (const [s, list] of where) {
        const ps = new Set(list.map((x) => x.page.className));
        if (ps.size < 3) continue;
        findings.push({ id: `shared-locator:${s}`, kind: 'shared-locator', title: `${ps.size} page objects locate ${s}`, detail: 'The same element on several pages (a menu, a header): one component page they all use keeps it in one place.', where: list.map((x) => ({ file: x.page.file, label: `${x.page.className}.${x.prop}` })) });
    }

    const n = (k: FindingKind) => findings.filter((f) => f.kind === k).length;
    return { findings, totals: { steps: mine.length, pages: pages.length, elements: pages.reduce((s, p) => s + p.elements.length, 0), unusedSteps: n('unused-step'), duplicateSteps: n('same-wording') + n('same-as-framework') + n('alike-steps'), unusedPages: n('unused-page'), unusedElements: n('unused-element'), duplicateElements: n('same-locator'), fixable: findings.filter((f) => f.fix).length } };
}

// ---------------------------------------------------------------- fixes as file edits
export interface FileEdit { path: string; before: string; after: string | null }
/** Remove [start, end) (whole lines); a blank line left next to another blank line (or at the end of a block) goes too. */
function cut(text: string, start: number, end: number): string {
    const head = text.slice(0, start), tail = text.slice(end);
    const blankBefore = /(^|\n)[ \t]*\n$/.test(head) || head === '';
    if (blankBefore && /^[ \t]*\n/.test(tail)) return head + tail.replace(/^[ \t]*\n/, '');
    if (blankBefore && /^[ \t]*\}/.test(tail)) return head.replace(/\n[ \t]*\n$/, '\n') + tail;
    return head + tail;
}
function removeClassMember(ts: Ts, text: string, file: string, className: string, prop: string): string | null {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const st of sf.statements) {
        if (!ts.isClassDeclaration(st) || st.name?.text !== className) continue;
        for (const m of st.members) {
            if (!ts.isPropertyDeclaration(m) || m.name.getText(sf) !== prop) continue;
            const lead = text.slice(m.getFullStart(), m.getStart(sf));
            const firstContent = m.getFullStart() + lead.search(/\S|$/);
            const start = text.lastIndexOf('\n', firstContent - 1) + 1;
            const nl = text.indexOf('\n', m.getEnd());
            return cut(text, start, nl < 0 ? text.length : nl + 1);
        }
    }
    return null;
}
function removeClass(ts: Ts, text: string, file: string, className: string): string | null {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const st = sf.statements.find((s) => ts.isClassDeclaration(s) && s.name?.text === className);
    if (!st) return null;
    const lead = text.slice(st.getFullStart(), st.getStart(sf));
    const firstContent = st.getFullStart() + lead.search(/\S|$/);
    const start = text.lastIndexOf('\n', firstContent - 1) + 1;
    const nl = text.indexOf('\n', st.getEnd());
    return cut(text, start, nl < 0 ? text.length : nl + 1);
}

/**
 * The edits of the chosen fixes, made on the files' current texts (read through `read`), in order; a fix that no
 * longer fits (the code changed) is reported, not guessed.
 */
export function planFixes(ts: Ts, fixes: Fix[], read: (path: string) => string | null, features: SourceFile[], defsFor: (feature: string) => StepDef[], code: SourceFile[] = []): { edits: FileEdit[]; problems: string[]; features: string[] } {
    const texts = new Map<string, string | null>();
    const orig = new Map<string, string | null>();
    const get = (p: string) => { if (!texts.has(p)) { const t = read(p); texts.set(p, t); orig.set(p, t); } return texts.get(p) ?? null; };
    const problems: string[] = [];
    const touchedFeatures = new Set<string>();
    const removeStep = (file: string, pattern: string, line: number): boolean => {
        const t = get(file);
        if (t === null) { problems.push(`${file} is not there.`); return false; }
        const m = stepMethods(ts, t, file).find((x) => x.pattern === pattern && Math.abs(x.line - line) <= 50) ?? stepMethods(ts, t, file).find((x) => x.pattern === pattern);
        if (!m) { problems.push(`"${pattern}" is no longer in ${file}.`); return false; }
        texts.set(file, cut(t, m.start, m.end));
        return true;
    };
    for (const f of fixes) {
        switch (f.kind) {
            case 'remove-step': removeStep(f.file, f.pattern, f.line); break;
            case 'merge-step': {
                // The feature steps the removed definition runs take the kept wording, each keeping its values.
                const target = { file: f.remove.file, line: f.remove.line, pattern: f.remove.pattern };
                const us = stepUsages(target, features, defsFor);
                const byFile = new Map<string, typeof us>();
                for (const u of us) byFile.set(u.path, [...(byFile.get(u.path) ?? []), u]);
                let ok = true;
                for (const [p, list] of byFile) {
                    const t = get(p);
                    if (t === null) { problems.push(`${p} is not there.`); ok = false; continue; }
                    const lines = t.split('\n');
                    for (const u of list) {
                        const ln = lines[u.line - 1] ?? '';
                        const idx = ln.indexOf(u.text);
                        const now = renamedStepText(f.remove.pattern, f.keep.pattern, u.text);
                        if (idx < 0 || now === null) { problems.push(`${p}:${u.line} is not written as "${f.remove.pattern}": change it by hand.`); ok = false; continue; }
                        lines[u.line - 1] = ln.slice(0, idx) + now + ln.slice(idx + u.text.length);
                    }
                    texts.set(p, lines.join('\n'));
                    touchedFeatures.add(p);
                }
                if (ok) removeStep(f.remove.file, f.remove.pattern, f.remove.line);
                break;
            }
            case 'remove-element': {
                const t = get(f.file);
                const after = t === null ? null : removeClassMember(ts, t, f.file, f.className, f.prop);
                if (after === null) problems.push(`${f.className}.${f.prop} is no longer in ${f.file}.`); else texts.set(f.file, after);
                break;
            }
            case 'remove-page': {
                const t = get(f.file);
                const after = t === null ? null : removeClass(ts, t, f.file, f.className);
                if (after === null) { problems.push(`${f.className} is no longer in ${f.file}.`); break; }
                // A file left with no class: deleted.
                const sf = ts.createSourceFile(f.file, after, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
                texts.set(f.file, sf.statements.some((s) => !ts.isImportDeclaration(s)) ? after : null);
                // Imports of it in other files go (the import, or its name in the list).
                for (const c of code) {
                    if (c.path === f.file || !new RegExp(`\\b${esc(f.className)}\\b`).test(c.text)) continue;
                    const cur = get(c.path);
                    if (cur !== null) texts.set(c.path, removeImportName(cur, f.className));
                }
                break;
            }
            case 'merge-element': {
                // Reads of the removed element become reads of the kept one: in its own class (this.x) and through
                // the @Page('id') fields of the step files (this.field.x).
                const own = get(f.file);
                if (own === null) { problems.push(`${f.file} is not there.`); break; }
                let t = removeClassMember(ts, own, f.file, f.className, f.remove);
                if (t === null) { problems.push(`${f.className}.${f.remove} is no longer in ${f.file}.`); break; }
                t = t.replace(new RegExp(`\\bthis\\.${esc(f.remove)}\\b`, 'g'), `this.${f.keep}`);
                texts.set(f.file, renameElementReads(t, f.pageId, f.className, f.remove, f.keep));
                const refRe = new RegExp(`\\b${esc(f.className)}\\b|['"\`]${esc(f.pageId)}['"\`]`);
                for (const c of code) {
                    if (c.path === f.file || !refRe.test(c.text)) continue;
                    const cur = get(c.path);
                    if (cur === null) continue;
                    const next = renameElementReads(cur, f.pageId, f.className, f.remove, f.keep);
                    if (next !== cur) texts.set(c.path, next);
                    // A read left that is not through a known field: said, not guessed.
                    const left = (next.match(new RegExp(`\\.${esc(f.remove)}\\b`, 'g')) ?? []).length;
                    if (left) problems.push(`${c.path} still reads .${f.remove} ${left} time(s) in a way the Studio cannot tie to ${f.className}: check it.`);
                }
                break;
            }
        }
    }
    const edits: FileEdit[] = [];
    for (const [p, after] of texts) { const before = orig.get(p) ?? ''; if (after !== before) edits.push({ path: p, before, after }); }
    return { edits, problems, features: [...touchedFeatures] };
}

/** A name taken out of the import lists of a file (the whole import when it was the only name). */
export function removeImportName(text: string, name: string): string {
    return text.replace(/^([ \t]*import\s*(?:type\s+)?\{)([^}]*)(\}\s*from\s*['"][^'"]+['"];?[ \t]*\n?)/gm, (all, head: string, list: string, tail: string) => {
        const names = list.split(',').map((x) => x.trim()).filter(Boolean);
        const keep = names.filter((x) => x.replace(/^type\s+/, '').split(/\s+as\s+/)[0] !== name);
        if (keep.length === names.length) return all;
        return keep.length ? `${head} ${keep.join(', ')} ${tail}` : '';
    });
}

/** Reads of a page's element through the @Page('id') fields of other files, renamed (merge-element). */
export function renameElementReads(text: string, pageId: string, className: string, from: string, to: string): string {
    const fields = [...text.matchAll(new RegExp(`@Page\\(\\s*['"\`]${esc(pageId)}['"\`]\\s*\\)\\s*(?:public|private|protected|readonly|\\s)*([A-Za-z_$][\\w$]*)`, 'g'))].map((m) => m[1]);
    const typed = [...text.matchAll(new RegExp(`([A-Za-z_$][\\w$]*)\\s*!?:\\s*${esc(className)}\\b`, 'g'))].map((m) => m[1]);
    let out = text;
    for (const f of new Set([...fields, ...typed])) out = out.replace(new RegExp(`\\b${esc(f)}\\.${esc(from)}\\b`, 'g'), `${f}.${to}`);
    return out;
}
