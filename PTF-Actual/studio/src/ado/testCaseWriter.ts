/**
 * Test case writer: a scenario as an Azure DevOps test case a person would have written.
 *
 *  1. Facts (gatherFacts): the scenario and its Background, every data row (the framework's filter, JSON path,
 *     tables), the environment's address, and for each step the code that runs it and the SQL that code uses
 *     (configuration keys whose value is a query). Secrets never leave: sensitive columns are masked.
 *  2. Draft (ruleDraft): rules turn Gherkin into manual steps (no keywords, "I click X" → "Click X",
 *     "X should be Y" → "X is Y"), give actions without a check an observable expected result, make <names>
 *     test case parameters (@name, one row per data row), and write the description: objective, preconditions,
 *     test data and Technical details (data source, SQL per step, automation reference).
 *  3. Wording (copilotPrompt / applyWording): Copilot may rewrite the steps' wording from the facts; the answer is
 *     checked (no keywords, no code, parameters kept, no secret values) and the rules' draft stays when it fails.
 * The test case's identity is a GUID from the feature file and scenario name (stable across machines).
 */
import { createHash } from 'crypto';
import { nameGuid } from './testPlans';
import { definitionFor, StepDef } from '../lang/steps';
import { SENSITIVE_KEY } from '../framework/standards';
import { filterRows, DataRow } from '../data/rowFilter';
import type { ExistingPage } from '../framework/code';

export interface WriterStep {
    keyword: string; text: string; line: number; background: boolean;
    /** The step's own data table (its rows of cells). */
    table?: string[][];
    /** The step definition that runs it. */
    def?: { file: string; line: number };
    /** SQL the step's code uses (configuration keys whose value is a query). */
    sql: Array<{ key: string; query: string }>;
    /** What the step really does: its definition's code and the page methods it calls (secrets masked, trimmed). */
    code?: string;
    /** The page elements that code uses, with their descriptions (what a tester sees). */
    elements?: Array<{ name: string; description: string }>;
}
export interface ExamplesSource { source: string; type?: string; path?: string; filter?: string; sheet?: string }
export interface TcFacts {
    featurePath: string; featureName: string; featureTags: string[];
    scenario: { name: string; line: number; tags: string[]; outline: boolean };
    steps: WriterStep[];
    /** Data rows after the filter (sensitive columns masked), and how many the source had. */
    rows: DataRow[]; rowsTotal: number; data?: ExamplesSource & { problem?: string };
    env: { name: string; baseUrl?: string };
    automationId: string;
    /** The scenario's coverage tags (bookkeeping tags such as @TestCaseId / @RunId left out). */
    tags: string[];
}
export interface TcStep { action: string; expected: string }
export interface TcDraft {
    title: string; steps: TcStep[];
    parameters?: { names: string[]; rows: DataRow[] };
    description: string; preconditions: string; tags: string[];
    priority?: number;
    /** Who wrote the wording: the rules, or Copilot (checked). */
    wording: 'rules' | 'copilot';
    notes: string[];
}

/** @TestCaseId / @TestPlanId / @TestSuiteId, @RunId, @LinkedStory / @LinkedRequirement, @TC:n. */
export const isBookkeepingTag = (t: string) => /^@?(test(plan|suite|case)id|runid|linkedstory|linkedrequirement|tc)\s*[:=]/i.test(t.trim());

/**
 * A GUID for the scenario: nameGuid(feature path + NUL + scenario name), the AutomatedTestId the Studio's other
 * test case paths and the framework's MCP server give the same scenario (so neither makes a second test case).
 */
export function automationIdOf(featurePath: string, scenarioName: string): string {
    return nameGuid(`${featurePath.replace(/\\/g, '/').replace(/^\.\//, '')}\u0000${scenarioName.trim()}`);
}

// ------------------------------------------------------------------------------------------------ parsing

interface ParsedScenario { featureName: string; featureTags: string[]; name: string; line: number; tags: string[]; outline: boolean; steps: Array<{ keyword: string; text: string; line: number; background: boolean; table?: string[][] }>; examples?: ExamplesSource; table?: DataRow[] }

const tagsOf = (l: string) => l.trim().split(/\s+/).filter((t) => t.startsWith('@'));
const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

/** The scenario starting on this line (1-based), with its Background and Examples. */
export function parseScenario(text: string, line: number): ParsedScenario | null {
    const lines = text.split(/\r?\n/);
    const head = /^\s*(Scenario Outline|Scenario Template|Scenario|Example)\s*:\s*(.*)$/.exec(lines[line - 1] ?? '');
    if (!head) return null;
    let featureName = '', featureTags: string[] = [];
    const bg: ParsedScenario['steps'] = [];
    let inBg = false, pending: string[] = [];
    for (let i = 0; i < line - 1; i++) {
        const t = lines[i].trim();
        if (t.startsWith('@')) { pending.push(...tagsOf(t)); continue; }
        const f = /^Feature\s*:\s*(.*)$/.exec(t);
        if (f) { featureName = f[1].trim(); featureTags = pending; pending = []; continue; }
        if (/^Background\s*:/.test(t)) { inBg = true; pending = []; continue; }
        if (/^(Scenario|Scenario Outline|Scenario Template|Example|Rule)\s*:/.test(t)) { inBg = false; pending = []; continue; }
        const st = /^(Given|When|Then|And|But|\*)\s+(.*)$/.exec(t);
        if (st && inBg) bg.push({ keyword: st[1], text: st[2].trim(), line: i + 1, background: true });
        else if (inBg && t.startsWith('|') && bg.length) (bg[bg.length - 1].table ??= []).push(cells(t));
        if (t && !t.startsWith('#') && !t.startsWith('@')) { /* other lines reset nothing */ }
    }
    const tags: string[] = [];
    for (let i = line - 2; i >= 0 && /^\s*(@|#|$)/.test(lines[i]); i--) if (lines[i].trim().startsWith('@')) tags.unshift(...tagsOf(lines[i]));
    const steps: ParsedScenario['steps'] = [...bg];
    let examples: ExamplesSource | undefined; let tableLines: string[] = [];
    let inEx = false;
    for (let i = line; i < lines.length; i++) {
        const t = lines[i].trim();
        if (/^(Scenario|Scenario Outline|Scenario Template|Example|Rule|Background|Feature)\s*:/.test(t)) break;
        if (t.startsWith('@') && !inEx) break;
        const ex = /^(Examples|Scenarios)\s*:\s*(.*)$/.exec(t);
        if (ex) {
            inEx = true;
            const rest = ex[2].trim();
            if (rest.startsWith('{')) { try { const j = JSON.parse(rest) as Record<string, string>; if (typeof j.source === 'string') examples = { source: j.source, type: j.type, path: j.path, filter: j.filter, sheet: j.sheet }; } catch { /* not JSON */ } }
            continue;
        }
        if (inEx) { if (t.startsWith('|')) tableLines.push(t); continue; }
        const st = /^(Given|When|Then|And|But|\*)\s+(.*)$/.exec(t);
        if (st) steps.push({ keyword: st[1], text: st[2].trim(), line: i + 1, background: false });
        else if (t.startsWith('|') && steps.length && !steps[steps.length - 1].background) (steps[steps.length - 1].table ??= []).push(cells(t));
    }
    let table: DataRow[] | undefined;
    if (tableLines.length) { const [h, ...rest] = tableLines.map(cells); table = rest.filter((r) => r.join('') !== h.join('')).map((r) => Object.fromEntries(h.map((n, k) => [n, r[k] ?? '']))); }
    return { featureName, featureTags, name: head[2].trim(), line, tags, outline: /Outline|Template/.test(head[1]) || !!examples || !!table, steps, ...(examples ? { examples } : {}), ...(table ? { table } : {}) };
}

// ------------------------------------------------------------------------------------------------ facts

export interface FactsDeps {
    /** A repository file's text (null when it cannot be read). */
    readFile: (rel: string) => string | null;
    stepDefs: StepDef[];
    /** The environment's configuration (secrets masked). */
    config: Record<string, string>;
    /** Rows of a data source (all of them; the filter is applied here). */
    rows: (src: ExamplesSource) => Promise<DataRow[]>;
    env: string;
    /** The project's page objects (to follow a step into the page methods it calls and the elements they use). */
    pages?: ExistingPage[];
    /** Secret values (the Studio's store): never sent anywhere. */
    secrets?: string[];
}

const SQL = /^\s*(select|insert|update|delete|with|exec|execute|merge|call|begin)\b/i;
const MASK = '(from the secure test data)';

/** The body of the method whose decorator is on this line (its text up to the matching brace). */
export function methodBody(text: string, line: number): string {
    const lines = text.split(/\r?\n/);
    let start = 0; for (let i = 0; i < line - 1; i++) start += lines[i].length + 1;
    const open = text.indexOf('{', text.indexOf(')', start));
    if (open < 0) return '';
    let depth = 0;
    for (let i = open; i < text.length; i++) {
        if (text[i] === '{') depth++;
        else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i);
    }
    return text.slice(open + 1);
}

/** SQL a step's code uses: string literals that are configuration keys whose value is a query. */
export function sqlIn(code: string, config: Record<string, string>): Array<{ key: string; query: string }> {
    const out = new Map<string, string>();
    for (const m of code.matchAll(/['"`]([A-Za-z][A-Za-z0-9_.-]{2,})['"`]/g)) {
        const v = config[m[1]];
        if (v && SQL.test(v)) out.set(m[1], v.trim());
    }
    return [...out].map(([key, query]) => ({ key, query }));
}

/** The body of a class's method by its name (async or not, any modifiers). */
export function methodByName(text: string, name: string): string {
    const m = new RegExp(`(?:^|\\n)\\s*(?:public |private |protected |static |async )*${name.replace(/[$]/g, '\\$')}\\s*(?:<[^>]*>)?\\(`).exec(text);
    if (!m) return '';
    const line = text.slice(0, m.index + (text[m.index] === '\n' ? 1 : 0)).split('\n').length;
    return methodBody(text, line);
}

/** Code with secrets masked: string values next to password-like names, and known secret values. */
export function maskCode(code: string, secrets: string[] = []): string {
    let out = code.replace(/\b(?!pass\b)(\w*(?:pass(?:word|code)?|pwd|secret|token|api_?key)\w*)(\s*[:=,(]\s*)(['"`])([^'"`\n]{2,})\3/gi, (_m, k: string, sep: string, q: string) => `${k}${sep}${q}***${q}`);
    for (const v of secrets) if (v && v.length >= 4) out = out.split(v).join('***');
    return out;
}

/**
 * What a step really does: its definition's body, then (one level) the page methods it calls through its @Page
 * fields, and the elements those use with their descriptions.
 */
export function stepCode(defFileText: string, defLine: number, pages: ExistingPage[]): { code: string; elements: Array<{ name: string; description: string }> } {
    const body = methodBody(defFileText, defLine);
    // @Page('id') private field!: Class;  /  private field!: Class (a page class)
    const fields = new Map<string, ExistingPage>();
    for (const m of defFileText.matchAll(/(?:@Page\(\s*['"`]([^'"`]+)['"`]\s*\)\s*)?(?:private|public|protected)?\s*(?:readonly\s+)?(\w+)!?\s*:\s*(\w+)/g)) {
        const page = pages.find((p) => p.className === m[3] || (m[1] && p.id === m[1]));
        if (page) fields.set(m[2], page);
    }
    const parts = [body.trim()];
    const elements = new Map<string, string>();
    const addElements = (code: string, page: ExistingPage, via: RegExp) => {
        for (const e of code.matchAll(via)) {
            const el = page.elements.find((x) => x.prop === e[1]);
            if (el) elements.set(`${page.className}.${el.prop}`, el.description || el.text || el.name || el.prop);
        }
    };
    for (const [field, page] of fields) {
        const calls = [...new Set([...body.matchAll(new RegExp(`this\\.${field}\\.(\\w+)\\s*\\(`, 'g'))].map((x) => x[1]))];
        addElements(body, page, new RegExp(`this\\.${field}\\.(\\w+)\\b`, 'g'));
        for (const c of calls.slice(0, 4)) {
            const b = methodByName(page.text, c);
            if (!b) continue;
            parts.push(`// ${page.className}.${c}()\n${b.trim()}`);
            addElements(b, page, /this\.(\w+)\b/g);
        }
    }
    return { code: parts.filter(Boolean).join('\n').slice(0, 2000), elements: [...elements].map(([name, description]) => ({ name, description })).slice(0, 12) };
}

export async function gatherFacts(featurePath: string, featureText: string, line: number, d: FactsDeps): Promise<TcFacts> {
    const sc = parseScenario(featureText, line);
    if (!sc) throw new Error(`No scenario on line ${line} of ${featurePath}.`);
    const bodies = new Map<string, string>();
    const steps: WriterStep[] = sc.steps.map((s) => {
        const def = definitionFor(featureText, s.line, d.stepDefs);
        let sql: WriterStep['sql'] = [];
        let code: string | undefined, elements: WriterStep['elements'];
        if (def && !def.builtIn) {
            const k = `${def.file}:${def.line}`;
            if (!bodies.has(k)) { const t = d.readFile(def.file); bodies.set(k, t ? JSON.stringify(stepCode(t, def.line, d.pages ?? [])) : ''); }
            const sc2 = bodies.get(k) ? JSON.parse(bodies.get(k)!) as ReturnType<typeof stepCode> : null;
            if (sc2) { sql = sqlIn(sc2.code, d.config); code = maskCode(sc2.code, d.secrets); elements = sc2.elements; }
        }
        return { ...s, ...(def ? { def: { file: def.file, line: def.line } } : {}), sql, ...(code ? { code } : {}), ...(elements?.length ? { elements } : {}) };
    });
    let rows: DataRow[] = [], rowsTotal = 0, problem: string | undefined;
    if (sc.table) { rows = sc.table; rowsTotal = rows.length; }
    else if (sc.examples) {
        try { const all = await d.rows(sc.examples); rowsTotal = all.length; rows = filterRows(all, sc.examples.filter); }
        catch (e) { problem = (e as Error).message; }
    }
    // Columns that hold secrets: the value never goes into a test case (or to the model).
    rows = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, SENSITIVE_KEY.test(k) && v ? MASK : String(v ?? '')])));
    const baseUrl = d.config.BASE_URL || d.config.APP_URL || d.config.URL || undefined;
    return {
        featurePath, featureName: sc.featureName, featureTags: sc.featureTags,
        scenario: { name: sc.name, line: sc.line, tags: sc.tags, outline: sc.outline }, steps,
        rows, rowsTotal, ...(sc.examples ? { data: { ...sc.examples, ...(problem ? { problem } : {}) } } : {}),
        env: { name: d.env, ...(baseUrl ? { baseUrl } : {}) },
        automationId: automationIdOf(featurePath, sc.name),
        tags: [...new Set([...sc.featureTags, ...sc.tags])].filter((t) => !isBookkeepingTag(t)),
    };
}

// ------------------------------------------------------------------------------------------------ rules draft

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Framework placeholders in words: {config:KEY}, {env:NAME}, <generate:x>, {currentRow} … */
export function readable(text: string): string {
    return text
        .replace(/['"]?\{config:([A-Za-z0-9_.-]+)\}['"]?/g, (_m, k: string) => `the configured ${k} value`)
        .replace(/['"]?\{env:([A-Za-z0-9_.-]+)\}['"]?/g, (_m, k: string) => `the ${k} value`)
        .replace(/<generate:([\w-]+)>/g, (_m, k: string) => `a generated ${k}`)
        .replace(/<config:([A-Za-z0-9_.-]+)>/g, (_m, k: string) => `the configured ${k} value`)
        .replace(/\{(currentRow|row|data)\}/g, 'the test data row')
        // A value next to a password-like word never goes into a test case.
        .replace(/\b(password|passcode|pin|secret|token|otp)(\s*(?:is|as|=|:|of)?\s*)(["'])([^"']*)\3/gi, (_m, w: string, sep: string, q: string, v: string) => (/^@|^the configured|^\(from/.test(v) ? _m : `${w}${sep}${q}(from the secure test data)${q}`))
        .replace(/\b(in|into) the (password|passcode|pin) field\b/gi, '$1 the $2 field');
}

/** An AI "…" step (the framework's natural-language steps): its instruction. */
const unwrapAi = (t: string) => /^AI\s+["'](.*)["']$/i.exec(t.trim())?.[1] ?? t;

/** True when a step's words make it a check, whatever its keyword ("And I should see …", "Verify …"). */
export function isCheck(text: string): boolean {
    const t = unwrapAi(text).trim();
    return /^(I\s+)?should\b/i.test(t) || /\bshould\s+(not\s+)?(be|see|contain|have|show|display|equal|match|remain|exist|include|list)\b/i.test(t) || /^(verify|check that|ensure|validate|assert|confirm that|expect)\b/i.test(t) || /^I\s+(?:should\s+)?(?:remain|stay)\s+on\b/i.test(t);
}

/** A Gherkin action as a manual tester's instruction. */
export function actionText(text: string): string {
    let t = readable(unwrapAi(text)).trim().replace(/\s+/g, ' ');
    t = t.replace(/^Type (.+?) in (?:the )?(.+)$/i, 'Enter $1 in the $2');
    const rules: Array<[RegExp, string]> = [
        [/^I am (?:logged|signed) in(?: to (?:the )?(.+?))?(?: application)?(?: as (.+))?$/i, 'Log in$1$2'],
        [/^I (?:log|sign) ?in(?: to (?:the )?(.+?))?(?: (?:as|with) (.+))?$/i, 'Log in$1$2'],
        [/^I am on (?:the )?(.+?)(?: page)?$/i, 'Open the $1 page'],
        [/^I (?:navigate|go) to (?:the )?(.+)$/i, 'Go to $1'],
        [/^I open (?:the )?(.+)$/i, 'Open $1'],
        [/^I (?:click|tap|press)(?: on)? (?:the )?(.+)$/i, 'Click $1'],
        [/^I (?:enter|type|fill(?: in)?|input) (.+?) (?:in|into|as|for) (?:the )?(.+)$/i, 'Enter $1 in $2'],
        [/^I (?:enter|type|fill(?: in)?|input) (.+)$/i, 'Enter $1'],
        [/^I (?:select|choose|pick) (.+?) (?:from|in) (?:the )?(.+)$/i, 'Select $1 in $2'],
        [/^I (?:select|choose|pick) (.+)$/i, 'Select $1'],
        [/^I (?:check|tick) (?:the )?(.+)$/i, 'Tick $1'],
        [/^I (?:uncheck|untick|clear) (?:the )?(.+)$/i, 'Clear $1'],
        [/^I upload (.+)$/i, 'Upload $1'],
        [/^I wait (?:for )?(.+)$/i, 'Wait for $1'],
        [/^I (?:remember|store|save) (.+?) as (.+)$/i, 'Note $1 (as $2)'],
        [/^I (?:search|look) for (.+)$/i, 'Search for $1'],
        [/^I refresh(?: the page)?$/i, 'Refresh the page'],
        [/^I (\w+) (.+)$/i, '$1 $2'],
        [/^I (\w+)$/i, '$1'],
    ];
    for (const [re, to] of rules) {
        const m = re.exec(t);
        if (!m) continue;
        if (to.startsWith('Log in')) t = `Log in${m[1] ? ` to ${m[1]}` : ''}${m[2] ? ` as ${m[2]}` : ''}`;
        else t = t.replace(re, to);
        break;
    }
    // "Click Login button" → "Click the Login button" (a name after Click / Open / Select … reads with "the").
    t = t.replace(/^(Click|Open|Tick|Clear) (?!the |a |an |"|')(.+?\b(button|link|menu item|menu|option|tab|field|icon|checkbox|dropdown|page))$/i, '$1 the $2');
    t = t.replace(/^Enter (.+?) in (?!the )(.+? field)$/i, 'Enter $1 in the $2');
    return cap(t.replace(/\bmy\b/gi, 'the'));
}

/** A Gherkin check as what the tester should see. */
export function expectedText(text: string): string {
    let t = readable(unwrapAi(text)).trim().replace(/\s+/g, ' ');
    t = t.replace(/^I should (?:not|NOT) be (logged in|signed in)$/i, 'The user is not logged in')
        .replace(/^I should (?:remain|stay) on (?:the )?(.+?)(?: page)?$/i, (_m, x: string) => `The ${x} page is still shown`)
        .replace(/^I should be able to (.+)$/i, (_m, x: string) => `The user can ${x}`)
        .replace(/^(?:Verify|Check) (?:that )?(.+?) is (?:displayed|visible|shown)$/i, (_m, x: string) => `${cap(x)} is shown`)
        .replace(/^Wait for (.+?) to be visible$/i, (_m, x: string) => `${cap(x)} is shown`);
    t = t.replace(/^I should (?:still )?see (?:the )?(.+?)(?: (?:message|text))?$/i, (_m, x: string) => `${cap(x)} is shown`)
        .replace(/^I should not see (?:the )?(.+)$/i, (_m, x: string) => `${cap(x)} is not shown`)
        .replace(/^I should be (?:on|redirected to|taken to) (?:the )?(.+?)(?: page)?$/i, (_m, x: string) => `The ${x} page is shown`)
        .replace(/^I should be (logged in|signed in)(?: successfully)?$/i, 'The user is logged in')
        .replace(/^I should (?:still )?be (.+)$/i, (_m, x: string) => `The user is ${x}`)
        .replace(/^(.+?) should not (be|contain|have|show|display) (.+)$/i, (_m, a: string, v: string, b: string) => `${cap(a)} does not ${v === 'be' ? 'equal' : v} ${b}`)
        .replace(/^(.+?) should (?:be|equal) (.+)$/i, (_m, a: string, b: string) => `${cap(a)} is ${b}`)
        .replace(/^(.+?) should (contain|have|show|display|include|match|list) (.+)$/i, (_m, a: string, v: string, b: string) => `${cap(a)} ${v === 'have' ? 'has' : `${v}s`} ${b}`)
        .replace(/^(.+?) should (\w+)(.*)$/i, (_m, a: string, v: string, b: string) => `${cap(a)} ${v}s${b}`)
        .replace(/^(?:verify|check|ensure|validate) (?:that )?(.+)$/i, (_m, x: string) => cap(x));
    return cap(t);
}

/** What a tester sees after an action no check follows. */
export function inferredExpected(action: string): string {
    const t = action.toLowerCase();
    if (/^log in\b/.test(t)) return 'The user is logged in and the home page is shown.';
    if (/^log out\b|^sign out\b/.test(t)) return 'The user is logged out and the login page is shown.';
    if (/^(go to|open)\b/.test(t)) return 'The page opens without an error.';
    if (/^click .*\blog ?out\b|^click .*\bsign ?out\b/.test(t)) return 'The user is logged out and the login page is shown.';
    if (/^click .*\blog ?in\b|^click .*\bsign ?in\b/.test(t)) return 'The user is logged in and the home page is shown.';
    if (/^click .*\b(add|new|create)\b/.test(t)) return 'The form to add a new item opens.';
    if (/^click .*\bmenu\b/.test(t)) return 'The page for that menu item opens.';
    if (/^click .*\b(save|submit|confirm|apply|update)\b/.test(t)) return 'The change is saved and a confirmation is shown.';
    if (/^click .*\b(delete|remove)\b/.test(t)) return 'A confirmation is asked; after confirming, the item is removed.';
    if (/^click .*\b(cancel|close|back)\b/.test(t)) return 'The dialog or page closes without saving.';
    if (/^click .*\b(search|find|filter)\b/.test(t) || /^search\b/.test(t)) return 'The matching results are listed.';
    if (/^click .*\breset\b/.test(t)) return 'The filters are cleared.';
    if (/^click\b/.test(t)) return 'The application responds to the click.';
    if (/^enter\b/.test(t)) return 'The value is shown in the field.';
    if (/^select\b/.test(t)) return 'The option is selected.';
    if (/^tick\b/.test(t)) return 'The option is ticked.';
    if (/^clear\b/.test(t)) return 'The option is cleared.';
    if (/^upload\b/.test(t)) return 'The file is uploaded and listed.';
    if (/^refresh\b/.test(t)) return 'The page reloads and keeps the saved values.';
    if (/^note\b/.test(t)) return '';
    return '';
}

/** What a step's code waits for or checks, as a tester sees it ("The Dashboard heading is shown"). */
export function expectedFromCode(s: Pick<WriterStep, 'code' | 'elements'>): string {
    if (!s.code || !s.elements?.length) return '';
    const seen: string[] = [];
    for (const e of s.elements) {
        const prop = e.name.split('.').pop()!;
        const re = new RegExp(`(?:\\b${prop}\\b[^;\\n]*\\.(?:waitForVisible|waitFor|isVisible|toBeVisible|assertVisible|shouldBeVisible)|(?:toBeVisible|assertVisible|toHaveText|toContainText)\\([^)]*\\b${prop}\\b)`);
        if (re.test(s.code)) seen.push(cap(e.description.replace(/\.$/, '')));
    }
    return seen.length ? `${seen.slice(0, 3).join(', ')} ${seen.length === 1 ? 'is' : 'are'} shown.` : '';
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Steps with <name> placeholders turned into @name parameters (and quoted placeholders unquoted). */
const params = (s: string, names: Set<string>) => s.replace(/"<([A-Za-z_][\w-]*)>"|<([A-Za-z_][\w-]*)>/g, (m, a: string, b: string) => (names.has(a ?? b) ? `@${a ?? b}` : m));

export function ruleDraft(f: TcFacts): TcDraft {
    const notes: string[] = [];
    const names = new Set(f.rows.length ? Object.keys(f.rows[0]) : []);
    const usedNames = new Set<string>();
    const steps: TcStep[] = [];
    let last: 'action' | 'expected' = 'action';
    const sqlOf = (s: WriterStep) => (s.sql.length ? ` Check in the database (${s.sql.map((q) => q.key).join(', ')}).` : '');
    for (const s of f.steps) {
        const kw = s.keyword === 'Then' || isCheck(s.text) ? 'expected' : s.keyword === 'And' || s.keyword === 'But' || s.keyword === '*' ? (last === 'expected' && !/^(I\s+)?(click|enter|type|select|open|navigate|go|fill|press|log|sign|upload|search)\b/i.test(unwrapAi(s.text)) ? 'expected' : 'action') : 'action';
        // A step's data table is part of what it says: its values listed after it (a header row left out when it names columns).
        const tbl = s.table?.length ? (s.table.length > 1 && s.table[0].every((c) => /^[A-Za-z][\w ]*$/.test(c)) && s.table[0].length > 1 ? s.table.slice(1) : s.table) : [];
        const p = params(s.text.replace(/:\s*$/, '') + (tbl.length ? `: ${tbl.map((r) => r.join(' / ')).join(', ')}` : ''), names);
        for (const m of p.matchAll(/@([A-Za-z_][\w-]*)/g)) usedNames.add(m[1]);
        if (kw === 'action') { steps.push({ action: actionText(p) + (s.sql.length && !/database/i.test(p) ? ` (the test data comes from the database: ${s.sql.map((q) => q.key).join(', ')})` : ''), expected: '' }); last = 'action'; continue; }
        const exp = expectedText(p) + (s.sql.length ? sqlOf(s) : '');
        if (!steps.length) steps.push({ action: 'Check the result', expected: exp });
        else { const cur = steps[steps.length - 1]; cur.expected = cur.expected ? `${cur.expected}\n${exp}` : exp; }
        last = 'expected';
    }
    // An action with no check: what its code waits for or checks (an element's description), else a rule's guess.
    let ai = -1;
    const actionSteps = f.steps.filter((s) => { const kw = s.keyword === 'Then' || isCheck(s.text) ? 'expected' : 'action'; return kw === 'action'; });
    for (const st of steps) {
        ai++;
        if (st.expected) continue;
        const src = actionSteps[ai];
        st.expected = (src && expectedFromCode(src)) || inferredExpected(st.action);
    }
    // Parameters: the data columns the steps use, one row per data row.
    const pnames = [...names].filter((n) => usedNames.has(n));
    const parameters = f.scenario.outline && pnames.length ? { names: pnames, rows: f.rows.map((r) => Object.fromEntries(pnames.map((n) => [n, r[n] ?? '']))) } : undefined;
    if (f.scenario.outline && !f.rows.length) notes.push(f.data?.problem ? `The data rows could not be read: ${f.data.problem}` : 'No data row matches the filter: the test case has no parameter values.');
    const title = f.scenario.name.replace(/\s*<[^>]+>\s*/g, ' ').trim();
    const user = f.rows[0] ? Object.entries(f.rows[0]).find(([k]) => /^(user(name)?|login|role)$/i.test(k)) : undefined;
    const pre: string[] = [`Environment: ${esc(f.env.name)}${f.env.baseUrl ? ` (<a href="${esc(f.env.baseUrl)}">${esc(f.env.baseUrl)}</a>)` : ''}`];
    if (user) pre.push(`Log in as the ${esc(user[0])} given in the test data${f.rows.length === 1 ? ` (${esc(user[1])})` : ''}.`);
    const sqlSteps = f.steps.map((s, i) => ({ s, i })).filter((x) => x.s.sql.length);
    const description = [
        `<h3>Objective</h3><p>Verify: ${esc(title)}${f.featureName ? ` (${esc(f.featureName)})` : ''}.</p>`,
        `<h3>Preconditions</h3><ul>${pre.map((p) => `<li>${p}</li>`).join('')}</ul>`,
        parameters ? `<h3>Test data</h3><p>${f.rows.length} row${f.rows.length === 1 ? '' : 's'}${f.rowsTotal > f.rows.length ? ` of ${f.rowsTotal}` : ''} (each row is one run of this test case, see the parameters).</p>` : '',
        '<h3>Technical details</h3><ul>',
        f.data ? `<li>Test data: <code>${esc(f.data.source)}</code>${f.data.path ? ` path <code>${esc(f.data.path)}</code>` : ''}${f.data.filter ? `, filter <code>${esc(f.data.filter)}</code>` : ''}</li>` : '',
        ...sqlSteps.map(({ s }) => `<li>Step "${esc(s.keyword)} ${esc(s.text)}" uses ${s.sql.map((q) => `<code>${esc(q.key)}</code>: <pre>${esc(q.query)}</pre>`).join(' ')}</li>`),
        `<li>Automated by: <code>${esc(f.featurePath)}</code> line ${f.scenario.line}, scenario "${esc(f.scenario.name)}"</li>`,
        '</ul>',
    ].filter(Boolean).join('');
    const prio = f.tags.map((t) => /^@P([1-4])$/i.exec(t)?.[1]).find(Boolean);
    return {
        title, steps, ...(parameters ? { parameters } : {}), description,
        preconditions: `<ul>${pre.map((p) => `<li>${p}</li>`).join('')}</ul>`,
        tags: f.tags.map((t) => t.replace(/^@/, '')), ...(prio ? { priority: Number(prio) } : {}),
        wording: 'rules', notes,
    };
}

// ------------------------------------------------------------------------------------------------ Copilot

export const WRITER_INSTRUCTIONS = `You write Azure DevOps manual test cases from automated BDD scenarios, for testers who do not read code.
For each Gherkin step you get the code that runs it (its step definition and the page methods it calls) and the page elements it uses with their descriptions. Read the code to learn what the step really does and, above all, what it checks (its assertions): the expected results come from those checks, in the tester's words. The draft is only a starting point made by simple rules: improve it.
Rules:
- Each step: one short imperative sentence a person follows in the application ("Click Search", "Enter @user in User name"). No Given/When/Then/And, no "I", no code, locators, CSS, XPath, method or file names.
- Each expected result: what the tester sees, concrete and observable ("The System Users list shows only users with the role ESS"). Use the values and checks the scenario really makes; do not invent checks.
- Keep every @parameter exactly as written (e.g. @userRole); never put a real value in its place.
- Database checks: say what to verify in words ("Verify in the database that the order is Approved"); never paste SQL into a step.
- Never write a password, token or other secret.
- Merge a setup step into the next one only when it reads better; keep the order; at most twice as many steps as given.
Answer with JSON only: {"title": "...", "steps": [{"action": "...", "expected": "..."}]}`;

/** What the model gets: the facts (no secrets) and the rules' draft to improve. */
export function copilotPrompt(f: TcFacts, d: TcDraft): string {
    return JSON.stringify({
        feature: f.featureName, scenario: f.scenario.name, environment: f.env.name,
        steps: f.steps.map((s) => ({
            gherkin: `${s.keyword} ${s.text}`, ...(s.table?.length ? { table: s.table } : {}),
            ...(s.code ? { code: s.code } : {}), ...(s.elements?.length ? { elements: s.elements } : {}),
            ...(s.sql.length ? { sql: s.sql.map((q) => ({ key: q.key, query: q.query.slice(0, 400) })) } : {}),
        })),
        parameters: d.parameters?.names ?? [], exampleRow: d.parameters?.rows[0] ?? {},
        draft: { title: d.title, steps: d.steps },
    }, null, 1);
}

/** The model's wording, when it keeps to the rules; else the draft (with a note why). */
export function applyWording(d: TcDraft, answer: unknown, secrets: string[] = []): TcDraft {
    const a = answer as { title?: unknown; steps?: unknown } | undefined;
    const bad = (why: string): TcDraft => ({ ...d, notes: [...d.notes, `Copilot's wording was not used: ${why}`] });
    if (!a || !Array.isArray(a.steps) || !a.steps.length) return bad('no steps in its answer.');
    const steps = (a.steps as Array<Record<string, unknown>>).map((s) => ({ action: String(s?.action ?? '').trim(), expected: String(s?.expected ?? '').trim() }));
    if (steps.some((s) => !s.action)) return bad('a step without an action.');
    if (steps.length > Math.max(4, d.steps.length * 2)) return bad('too many steps.');
    const all = steps.map((s) => `${s.action}\n${s.expected}`).join('\n');
    if (/^\s*(Given|When|Then|And|But)\b/m.test(all)) return bad('it kept Gherkin keywords.');
    if (/\b(await|this\.|locator\(|getBy\w+\(|xpath=|css=|#[\w-]+\s*\{)|\.ts\b/.test(all)) return bad('it wrote code or locators.');
    if (/\bselect\b[\s\S]{0,200}\bfrom\b/i.test(all)) return bad('it put SQL in a step.');
    for (const n of d.parameters?.names ?? []) if (d.steps.some((s) => `${s.action}${s.expected}`.includes(`@${n}`)) && !all.includes(`@${n}`)) return bad(`it dropped the parameter @${n}.`);
    for (const v of secrets) if (v && v.length >= 4 && all.includes(v)) return bad('it wrote a secret value.');
    const title = typeof a.title === 'string' && a.title.trim() ? a.title.trim().slice(0, 250) : d.title;
    return { ...d, title, steps, wording: 'copilot' };
}

/** A hash of what a test case holds (to tell "changed since it was published" from "the same"). */
export function draftHash(d: Pick<TcDraft, 'title' | 'steps' | 'parameters' | 'description' | 'tags'>): string {
    return createHash('sha1').update(JSON.stringify([d.title, d.steps, d.parameters ?? null, d.description, [...d.tags].sort()])).digest('hex').slice(0, 16);
}
