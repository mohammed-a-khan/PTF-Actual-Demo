/**
 * Gherkin feature-file parser + data-row + SQL-query resolvers, purpose-built
 * for the CTS Gateway conventions:
 *
 *   Feature-level tags decode into ADO Area Path.
 *   Scenario-level tags carry the test-case id ({at}TS_..., {at}AP-G..., {at}DS_SETUP_F...)
 *     PLUS behavioural facets (negative, positive, multi-user, db-mutation, ...).
 *   Inline comments before/inside scenarios ("# Approach: ...", "# Rule: ...")
 *     become part of the ADO test case's description.
 *   Examples come in TWO shapes:
 *     - classic table:  Examples:\n  | col | col |\n  | val | val |
 *     - Gateway JSON:   Examples: {"type":"json","source":"...","path":"$","filter":"..."}
 *   The JSON form is resolved against test/gateway/data/{env}/... via
 *   {@link resolveScenarioData}.
 *
 * The parser is line-based (no lookahead beyond a small state machine) because
 * Gateway features are strictly conventional — no macro'd Cucumber preprocessor,
 * no scenarios split across include files. If a feature deviates enough to
 * break this parser, we prefer to reject with a specific error rather than
 * silently produce a wrong ADO test case.
 *
 * Zero third-party deps. Every dependency is a Node built-in.
 *
 * @module mcp/v2/adapters/CSGherkin
 */

import * as fs from 'fs';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One step (Given/When/Then/And/But). `keyword` is the raw word as written. */
export interface GherkinStep {
    keyword: 'Given' | 'When' | 'Then' | 'And' | 'But';
    text: string;
    /** Line number (1-indexed) — kept for error reporting only. */
    line: number;
}

/** The `Examples:` block on a Scenario Outline. Exactly one shape populated. */
export interface GherkinExamples {
    /** Classic Cucumber Examples table. */
    table?: { columns: string[]; rows: string[][] };
    /**
     * Gateway's JSON-source form. `filter` is a Gateway DSL like
     * "scenarioId=TS_91208_4 AND runFlag=Yes".
     */
    json?: { type: string; source: string; path: string; filter?: string };
}

export interface GherkinScenario {
    /** Scenario keyword — Gateway uses Scenario Outline almost universally. */
    kind: 'Scenario' | 'Scenario Outline';
    name: string;
    tags: string[];
    /** Comments that appear IMMEDIATELY before this scenario (# lines). */
    leadingComments: string[];
    steps: GherkinStep[];
    examples?: GherkinExamples;
    /**
     * Line number of the `Scenario:` / `Scenario Outline:` line — kept for error
     * reporting only.
     */
    line: number;
}

export interface GherkinBackground {
    steps: GherkinStep[];
}

export interface GherkinFeature {
    name: string;
    /** Non-tag lines between `Feature:` and the first `Background`/`Scenario`. */
    description: string;
    tags: string[];
    background?: GherkinBackground;
    scenarios: GherkinScenario[];
    /**
     * Absolute path the feature was read from. Set by {@link parseFeatureFile};
     * empty when parsing from a string.
     */
    sourcePath?: string;
}

export class GherkinParseError extends Error {
    constructor(msg: string, readonly line: number) {
        super(`Gherkin parse error at line ${line}: ${msg}`);
    }
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/**
 * Parse a feature-file's TEXT. Returns a fully-typed {@link GherkinFeature}.
 * Throws {@link GherkinParseError} on malformed input (unclosed Examples block,
 * step outside a scenario, unknown keyword at start of a line, etc.).
 */
export function parseFeature(content: string): GherkinFeature {
    const lines = content.split(/\r?\n/);
    let i = 0;

    // Buffered state that "belongs to the next thing seen": tags always precede
    // the Feature/Scenario they annotate; comments accumulate line-by-line and
    // are attached to the next Scenario as leadingComments.
    let pendingTags: string[] = [];
    let pendingComments: string[] = [];
    let inFeatureDescription = false;

    const feature: GherkinFeature = {
        name: '',
        description: '',
        tags: [],
        scenarios: [],
    };
    let descLines: string[] = [];
    let currentScenario: GherkinScenario | null = null;

    const consumeTagsLine = (raw: string): void => {
        // A tag line is one or more @tag tokens separated by whitespace.
        // Anything after a `#` on the same line is a comment.
        const cleaned = raw.split('#')[0].trim();
        for (const tok of cleaned.split(/\s+/)) {
            if (tok.startsWith('@')) pendingTags.push(tok);
        }
    };

    while (i < lines.length) {
        const raw = lines[i];
        const lineNo = i + 1;
        const trimmed = raw.trim();

        // Blank line inside feature description ends description accumulation.
        if (trimmed === '') {
            if (inFeatureDescription && !currentScenario) {
                // preserve one blank between description paragraphs
                descLines.push('');
            }
            i++;
            continue;
        }

        // ------------------------------------------------------------------
        // Tag lines: pure "@foo @bar" lines. Buffer for the next Feature/Scenario.
        // ------------------------------------------------------------------
        if (trimmed.startsWith('@')) {
            consumeTagsLine(trimmed);
            i++;
            continue;
        }

        // ------------------------------------------------------------------
        // Comment lines that start with #. Buffered for the next scenario.
        // ------------------------------------------------------------------
        if (trimmed.startsWith('#')) {
            pendingComments.push(trimmed.replace(/^#\s?/, ''));
            i++;
            continue;
        }

        // ------------------------------------------------------------------
        // Feature: header.
        // ------------------------------------------------------------------
        if (/^Feature:/i.test(trimmed)) {
            if (feature.name) {
                throw new GherkinParseError('multiple Feature: headers in one file', lineNo);
            }
            feature.name = trimmed.replace(/^Feature:\s*/i, '').trim();
            feature.tags = pendingTags;
            pendingTags = [];
            pendingComments = [];
            inFeatureDescription = true;
            descLines = [];
            i++;
            continue;
        }

        // ------------------------------------------------------------------
        // Background block. One per feature. Steps belong to it until a
        // Scenario / Scenario Outline is reached.
        // ------------------------------------------------------------------
        if (/^Background:/i.test(trimmed)) {
            if (inFeatureDescription) {
                feature.description = descLines.join('\n').trim();
                inFeatureDescription = false;
            }
            feature.background = { steps: [] };
            currentScenario = null;
            pendingTags = [];
            pendingComments = [];
            i++;
            continue;
        }

        // ------------------------------------------------------------------
        // Scenario / Scenario Outline. Push the previous one first if any.
        // ------------------------------------------------------------------
        if (/^Scenario(\s+Outline)?:/i.test(trimmed)) {
            if (inFeatureDescription) {
                feature.description = descLines.join('\n').trim();
                inFeatureDescription = false;
            }
            const isOutline = /^Scenario\s+Outline:/i.test(trimmed);
            const name = trimmed.replace(/^Scenario(\s+Outline)?:\s*/i, '').trim();
            currentScenario = {
                kind: isOutline ? 'Scenario Outline' : 'Scenario',
                name,
                tags: pendingTags,
                leadingComments: pendingComments,
                steps: [],
                line: lineNo,
            };
            feature.scenarios.push(currentScenario);
            pendingTags = [];
            pendingComments = [];
            i++;
            continue;
        }

        // ------------------------------------------------------------------
        // Examples: — either JSON single-line or classic table (multi-line).
        // ------------------------------------------------------------------
        if (/^Examples:/i.test(trimmed)) {
            if (!currentScenario) {
                throw new GherkinParseError('Examples: block outside of any scenario', lineNo);
            }
            const after = trimmed.replace(/^Examples:\s*/i, '').trim();
            if (after.startsWith('{')) {
                // JSON-source form. Support multi-line JSON up to the matching `}`.
                // countBraces MUST run on the ACCUMULATED text (not per-line) so
                // string state (open " continuing to next line) is preserved.
                // Per-line counting mis-toggled string state when a filter value
                // wrapped across lines, causing false 'unclosed' errors.
                let jsonText = after;
                let j = i;
                const MAX_JSON_LINES = 20; // safety valve — a single JSON block shouldn't span more
                while (countBraces(jsonText) > 0 && ++j < lines.length && (j - i) <= MAX_JSON_LINES) {
                    jsonText += '\n' + lines[j];
                }
                if (countBraces(jsonText) !== 0) {
                    throw new GherkinParseError('unclosed JSON Examples block', lineNo);
                }
                try {
                    // JSON.parse rejects raw newlines/tabs inside string literals
                    // as 'control characters'. Users write multi-line filter values
                    // for readability — collapse those raw whitespace chars to a
                    // single space so the parse succeeds. Only touches whitespace
                    // that appears INSIDE a "..." literal.
                    const parsed = JSON.parse(normalizeControlCharsInJsonStrings(jsonText));
                    currentScenario.examples = { json: parsed };
                } catch (e) {
                    throw new GherkinParseError(
                        `JSON Examples block did not parse: ${(e as Error).message}`,
                        lineNo,
                    );
                }
                i = j + 1;
                continue;
            }
            // Classic table form. Collect leading "| a | b |" rows.
            const table: { columns: string[]; rows: string[][] } = { columns: [], rows: [] };
            let j = i + 1;
            while (j < lines.length) {
                const l = lines[j].trim();
                if (l === '') { j++; continue; }
                if (!l.startsWith('|')) break;
                const cells = splitTableRow(l);
                if (table.columns.length === 0) table.columns = cells;
                else table.rows.push(cells);
                j++;
            }
            currentScenario.examples = { table };
            i = j;
            continue;
        }

        // ------------------------------------------------------------------
        // Step. Given / When / Then / And / But.
        // ------------------------------------------------------------------
        const stepMatch = /^(Given|When|Then|And|But)\s+(.*)$/.exec(trimmed);
        if (stepMatch) {
            const step: GherkinStep = {
                keyword: stepMatch[1] as GherkinStep['keyword'],
                text: stepMatch[2].trim(),
                line: lineNo,
            };
            if (currentScenario) {
                currentScenario.steps.push(step);
            } else if (feature.background) {
                feature.background.steps.push(step);
            } else {
                throw new GherkinParseError(
                    'step outside of Background or Scenario',
                    lineNo,
                );
            }
            i++;
            continue;
        }

        // ------------------------------------------------------------------
        // Anything else during feature description is prose. After that it's
        // an error — a real Gateway feature never has stray content.
        // ------------------------------------------------------------------
        if (inFeatureDescription) {
            descLines.push(trimmed);
            i++;
            continue;
        }
        throw new GherkinParseError(`unexpected content: ${trimmed.slice(0, 60)}`, lineNo);
    }

    if (inFeatureDescription) {
        feature.description = descLines.join('\n').trim();
    }
    if (!feature.name) {
        throw new GherkinParseError('no Feature: header found', 1);
    }
    return feature;
}

/** Read + parse a feature file. Stamps `sourcePath` on the returned object. */
export function parseFeatureFile(featurePath: string): GherkinFeature {
    if (!fs.existsSync(featurePath)) {
        throw new Error(`feature file not found: ${featurePath}`);
    }
    const content = fs.readFileSync(featurePath, 'utf-8');
    const parsed = parseFeature(content);
    parsed.sourcePath = path.resolve(featurePath);
    return parsed;
}

/**
 * Collapse raw control characters (\n, \r, \t) that appear INSIDE JSON string
 * literals into a single space each. JSON forbids them there; users write
 * multi-line filter values for readability, so a wrap-fixup is the right call.
 * Chars OUTSIDE string literals (formatting whitespace between JSON tokens)
 * are preserved as-is.
 */
function normalizeControlCharsInJsonStrings(s: string): string {
    let out = '';
    let inStr: string | null = null;
    let esc = false;
    for (const c of s) {
        if (esc) { out += c; esc = false; continue; }
        if (inStr) {
            if (c === '\\') { out += c; esc = true; continue; }
            if (c === inStr) { out += c; inStr = null; continue; }
            if (c === '\n' || c === '\r' || c === '\t') { out += ' '; continue; }
            out += c;
            continue;
        }
        if (c === '"') { inStr = c; out += c; continue; }
        out += c;
    }
    return out;
}

function countBraces(s: string): number {
    let d = 0;
    let inStr: string | null = null;
    let esc = false;
    for (const c of s) {
        if (inStr) {
            if (esc) { esc = false; continue; }
            if (c === '\\') { esc = true; continue; }
            if (c === inStr) inStr = null;
            continue;
        }
        if (c === '"' || c === "'") { inStr = c; continue; }
        if (c === '{') d++;
        else if (c === '}') d--;
    }
    return d;
}

function splitTableRow(line: string): string[] {
    // Trim leading/trailing | then split on |, trimming each cell.
    const inner = line.replace(/^\|/, '').replace(/\|$/, '');
    return inner.split('|').map((c) => c.trim());
}

// ---------------------------------------------------------------------------
// Data-row resolver — reads test/gateway/data/{env}/.../*_scenarios.json and
// picks the row(s) matching a scenario's Examples: json filter.
// ---------------------------------------------------------------------------

/** Result of resolving a scenario's data — 0..N rows depending on filter. */
export interface ResolvedDataRows {
    /** Path the rows were read from (env-substituted). */
    sourcePath: string;
    /** JSONPath-style path within the file that returned the row array. */
    jsonPath: string;
    /** Filter DSL string ("colX=Y AND colZ=W"), or undefined if none. */
    filter?: string;
    /** Rows that satisfied the filter. Empty array if none matched. */
    rows: Record<string, unknown>[];
}

/**
 * Resolve a scenario's `Examples: {json:...}` block against the on-disk
 * JSON data file for the given environment. `env` substitutes for `{env}`
 * placeholders in the source path.
 *
 * When the filter references columns like `runFlag=Yes AND scenarioId=TS_...`,
 * we AND-match every clause against each row (exact string equality after
 * .trim()). Case-sensitive on both sides — matches Gateway's own filter
 * semantics.
 */
export function resolveScenarioData(
    scenario: GherkinScenario,
    env: string,
    projectRoot: string,
): ResolvedDataRows | null {
    const ex = scenario.examples?.json;
    if (!ex || typeof ex.source !== 'string') return null;
    const resolvedSource = ex.source.replace(/\{env\}/g, env);
    const abs = path.isAbsolute(resolvedSource)
        ? resolvedSource
        : path.join(projectRoot, resolvedSource);
    if (!fs.existsSync(abs)) {
        return { sourcePath: abs, jsonPath: ex.path ?? '$', filter: ex.filter, rows: [] };
    }
    const content = JSON.parse(fs.readFileSync(abs, 'utf-8'));
    // Only "$" (root) is used in practice; if we ever see nested paths we'd
    // extend this. Fail loud so a subtle drift is caught at parse time.
    if (ex.path && ex.path !== '$') {
        throw new Error(
            `resolveScenarioData: only path='$' is supported today, got '${ex.path}'`,
        );
    }
    const all: Record<string, unknown>[] = Array.isArray(content) ? content : [content];
    const rows = ex.filter ? filterRows(all, ex.filter) : all;
    return { sourcePath: abs, jsonPath: ex.path ?? '$', filter: ex.filter, rows };
}

function filterRows(
    rows: Record<string, unknown>[],
    filter: string,
): Record<string, unknown>[] {
    // AND-chained "colX=valY" clauses. Case-sensitive string equality.
    const clauses = filter.split(/\s+AND\s+/i).map((c) => c.trim()).filter(Boolean);
    const parsedClauses = clauses.map((c) => {
        const eq = c.indexOf('=');
        if (eq < 0) return null;
        return { col: c.slice(0, eq).trim(), val: c.slice(eq + 1).trim() };
    }).filter((x): x is { col: string; val: string } => x !== null);
    return rows.filter((row) => parsedClauses.every((cl) => String(row[cl.col] ?? '').trim() === cl.val));
}

// ---------------------------------------------------------------------------
// SQL-query resolver — loads Gateway's named-query env files and looks up
// full SQL for named references.
// ---------------------------------------------------------------------------

/** One resolved named query. */
export interface ResolvedNamedQuery {
    name: string;
    sql: string;
    /**
     * The comment block IMMEDIATELY preceding this query in its env file
     * (lines starting with '#' up to the first non-comment line above the
     * definition). Empty when there is no comment.
     */
    purpose: string;
    /** Source env file the query was found in (absolute path). */
    sourcePath: string;
}

/**
 * Load a Gateway named-query env file into a name → resolved-query map.
 * Handles the file's conventions: `#` comment lines that describe the query
 * are attached to whichever `KEY=SQL` line follows them.
 */
export function loadNamedQueries(envFilePath: string): Map<string, ResolvedNamedQuery> {
    const out = new Map<string, ResolvedNamedQuery>();
    if (!fs.existsSync(envFilePath)) return out;
    const abs = path.resolve(envFilePath);
    const raw = fs.readFileSync(envFilePath, 'utf-8').split(/\r?\n/);
    let commentBuf: string[] = [];
    for (const line of raw) {
        const t = line.trim();
        if (t === '') { commentBuf = []; continue; }
        if (t.startsWith('#')) {
            commentBuf.push(t.replace(/^#\s?/, ''));
            continue;
        }
        const eq = line.indexOf('=');
        if (eq < 0) { commentBuf = []; continue; }
        const key = line.slice(0, eq).trim();
        const sql = line.slice(eq + 1).trim();
        if (!key) { commentBuf = []; continue; }
        out.set(key, {
            name: key,
            sql,
            purpose: commentBuf.join(' ').trim(),
            sourcePath: abs,
        });
        commentBuf = [];
    }
    return out;
}

/**
 * Combined loader for several env files. Later files' entries with the same
 * key overwrite earlier ones (order matters — the caller passes files in
 * increasing priority, which matches how the framework's config resolution
 * layers env files).
 */
export function loadAllNamedQueries(envFilePaths: string[]): Map<string, ResolvedNamedQuery> {
    const out = new Map<string, ResolvedNamedQuery>();
    for (const p of envFilePaths) {
        for (const [k, v] of loadNamedQueries(p)) out.set(k, v);
    }
    return out;
}

/**
 * Extract every DB_QUERY_* name referenced ANYWHERE in the given text (step,
 * comment, feature body). Deduped, order-preserving.
 */
export function extractQueryReferences(text: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const re = /\bDB_QUERY_[A-Z0-9_]+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        if (!seen.has(m[0])) {
            seen.add(m[0]);
            out.push(m[0]);
        }
    }
    return out;
}

/**
 * Resolve all named-query references in the joined text of a scenario
 * (its leading comments + step texts). Returns the queries in the order
 * they appear. Unknown references are silently skipped — the caller is
 * responsible for surfacing them in the report if desired.
 */
export function resolveScenarioQueries(
    scenario: GherkinScenario,
    queries: Map<string, ResolvedNamedQuery>,
): ResolvedNamedQuery[] {
    const text = [
        ...scenario.leadingComments,
        ...scenario.steps.map((s) => s.text),
    ].join('\n');
    const names = extractQueryReferences(text);
    const out: ResolvedNamedQuery[] = [];
    for (const n of names) {
        const q = queries.get(n);
        if (q) out.push(q);
    }
    return out;
}
