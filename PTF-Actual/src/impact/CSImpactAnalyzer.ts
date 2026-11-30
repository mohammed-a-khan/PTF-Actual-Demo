/**
 * CSImpactAnalyzer - Decide which tests must run for a given code change
 *
 * `git diff --name-only <base>...HEAD` gives the changed files. A scenario is selected when:
 *  - its feature file changed;
 *  - a step it uses is defined in a file the change reaches (the step file itself, or a page object,
 *    helper or anything it imports or uses by name: see CSImpactGraph);
 *  - a recorded run of it loaded a changed file (`IMPACT_COLLECT=true`, see CSImpactCollector);
 *  - its feature names a changed data file (`users.csv`, `orders.json`);
 *  - a step has no definition found (it cannot be judged: it runs).
 * Everything runs when a file matching IMPACT_FULL_RUN_PATTERNS changes (package.json, tsconfig, config/…),
 * or changed code reaches no scenario (IMPACT_UNTIED_CODE=full, the default; `ignore` to skip it).
 * IMPACT_IGNORE_PATTERNS: changes that never call for tests (docs, pipeline files).
 *
 * Modes: IMPACT_ONLY_MODE=true runs the selection; IMPACT_OBSERVE=true runs everything and, at the end,
 * says whether the selection would have caught every failure (impact-observation.json in the results), to
 * build trust before turning the selection on.
 *
 * Singleton.
 *
 * @module impact
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { CSReporter } from '../reporter/CSReporter';
import { CSConfigurationManager } from '../core/CSConfigurationManager';
import { ImpactDataStore, ImpactFilterResult, ImpactScenario, ImpactSelection } from './CSImpactTypes';
import { chainOf, codeFiles, importGraph, reachedBy, tsAliases } from './CSImpactGraph';

export const DEFAULT_FULL_RUN_PATTERNS = 'package.json, package-lock.json, yarn.lock, pnpm-lock.yaml, tsconfig*.json, .npmrc, config/**';
export const DEFAULT_IGNORE_PATTERNS = '**/*.md, docs/**, .gitignore, .gitattributes, .github/**, azure-pipelines*.yml, .azuredevops/**, .vscode/**';

/** A path pattern as a regex: `**` any folders, `*` within a name, `?` one character; no `/`: the name anywhere. */
export function globRe(pattern: string): RegExp {
    const p = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    let re = '';
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '*' && p[i + 1] === '*') { re += p[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += p[i + 2] === '/' ? 2 : 1; }
        else if (c === '*') re += '[^/]*';
        else if (c === '?') re += '[^/]';
        else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(p.includes('/') ? `^${re}$` : `(^|/)${re}$`, 'i');
}
const matchesAny = (file: string, patterns: string[]) => patterns.some((p) => globRe(p).test(file));
const list = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs)$/i;

/**
 * The scenarios a change calls for (pure: the files come through `read` and `files`).
 * Paths are relative to `root` with `/`; a scenario's absolute paths are made relative here.
 */
export function selectScenarios(o: {
    root: string;
    changed: string[];
    scenarios: ImpactScenario[];
    store?: ImpactDataStore | null;
    fullRunPatterns?: string[];
    ignorePatterns?: string[];
    untiedCode?: 'full' | 'ignore';
    files?: string[];
    read?: (rel: string) => string | null;
}): ImpactSelection {
    const rel = (f: string) => (path.isAbsolute(f) ? path.relative(o.root, f) : f).split(path.sep).join('/').replace(/^\.\//, '');
    const read = o.read ?? ((f: string) => { try { return fs.readFileSync(path.join(o.root, f), 'utf8'); } catch { return null; } });
    const selected = new Map<string, string[]>();
    const add = (id: string, why: string) => { const r = selected.get(id) ?? []; if (!r.includes(why) && r.length < 5) r.push(why); selected.set(id, r); };
    const all = o.scenarios.map((s) => s.id);

    const full = o.changed.find((f) => matchesAny(f, o.fullRunPatterns ?? list(DEFAULT_FULL_RUN_PATTERNS)));
    if (full) return { fullRun: `${full} changed (a file every test depends on)`, selected: new Map(all.map((id) => [id, [`${full} changed`]])), skipped: [], untied: [] };

    const changed = o.changed.filter((f) => !matchesAny(f, o.ignorePatterns ?? list(DEFAULT_IGNORE_PATTERNS)));
    const files = o.files ?? codeFiles(o.root);
    const has = new Set(files);
    // Steps loaded from compiled output (dist/…/x.steps.js): their source file (…/x.steps.ts).
    const source = (f: string) => {
        if (has.has(f)) return f;
        const stem = f.replace(/^(dist|build|out)\//, '').replace(/\.(js|mjs|cjs)$/i, '');
        return [`${stem}.ts`, `${stem}.tsx`, `${stem}.js`].find((x) => has.has(x)) ?? f;
    };
    const scen = o.scenarios.map((s) => ({ ...s, feature: s.featureFile ? rel(s.featureFile) : undefined, steps: [...new Set(s.stepFiles.filter((x): x is string => !!x).map((x) => source(rel(x))))], unknown: s.stepFiles.some((x) => !x) }));
    for (const s of scen) if (s.unknown) add(s.id, 'a step has no definition found (it cannot be judged)');

    const aliases = tsAliases(o.root);
    let graph: ReturnType<typeof importGraph> | undefined;
    const featureText = new Map<string, string>();
    const textOf = (f: string) => { if (!featureText.has(f)) featureText.set(f, read(f) ?? ''); return featureText.get(f)!; };
    const untied: string[] = [];
    for (const c of changed) {
        let tied = false;
        if (/\.feature$/i.test(c)) {
            for (const s of scen) if (s.feature === c) { add(s.id, `its feature ${c} changed`); tied = true; }
        } else if (CODE.test(c)) {
            graph = graph ?? importGraph(files, read, aliases);
            const reach = reachedBy([c], files, read, aliases, graph);
            for (const s of scen) {
                const hit = s.steps.find((f) => reach.files.has(f));
                if (hit) { add(s.id, hit === c ? `uses steps in ${c}, which changed` : `uses steps in ${hit}, which ${chainOf(reach, hit)}`); tied = true; }
            }
        } else {
            const base = c.split('/').pop()!;
            for (const s of scen) if (s.feature && textOf(s.feature).includes(base)) { add(s.id, `its feature names ${base}, which changed`); tied = true; }
        }
        // A recorded run of the scenario loaded the file.
        for (const rec of Object.values(o.store?.tests ?? {})) {
            if (rec.files.includes(c) && all.includes(rec.testId)) { add(rec.testId, `a recorded run of it loaded ${c}`); tied = true; }
        }
        if (!tied) untied.push(c);
    }
    const untiedCode = untied.filter((f) => CODE.test(f));
    if (untiedCode.length && (o.untiedCode ?? 'full') === 'full') {
        const why = `${untiedCode.slice(0, 3).join(', ')}${untiedCode.length > 3 ? ` and ${untiedCode.length - 3} more` : ''} changed and no scenario's steps reach ${untiedCode.length === 1 ? 'it' : 'them'} in the code`;
        for (const id of all) if (!selected.has(id)) add(id, why);
        return { fullRun: why, selected, skipped: [], untied };
    }
    return { fullRun: null, selected, skipped: all.filter((id) => !selected.has(id)), untied };
}

export class CSImpactAnalyzer {
    private static instance: CSImpactAnalyzer;
    private config: CSConfigurationManager;

    private constructor() {
        this.config = CSConfigurationManager.getInstance();
    }

    public static getInstance(): CSImpactAnalyzer {
        if (!CSImpactAnalyzer.instance) {
            CSImpactAnalyzer.instance = new CSImpactAnalyzer();
        }
        return CSImpactAnalyzer.instance;
    }

    // ==========================================================================
    // Config
    // ==========================================================================

    /** Only-run-impacted-tests mode for the current run. */
    public isOnlyModeEnabled(): boolean {
        return this.config.getBoolean('IMPACT_ONLY_MODE', false);
    }

    /** Observation mode: everything runs; the selection is checked against the failures. */
    public isObserveModeEnabled(): boolean {
        return this.config.getBoolean('IMPACT_OBSERVE', false);
    }

    /** Git ref used as the base for the diff (e.g. `origin/main`). */
    public getBaseRef(): string {
        return this.config.get('IMPACT_BASE_REF', 'origin/main');
    }

    private getDataDir(): string {
        return this.config.get('IMPACT_DATA_DIR', '.cs-ai/impact');
    }

    // ==========================================================================
    // Public API
    // ==========================================================================

    /**
     * Compute the set of test ids to run given the configured base ref.
     * Returns null when neither mode is on OR when something goes wrong (git diff failed, etc.) so the
     * caller knows to fall through to the full run.
     *
     * With `scenarios` (their feature and step files), the selection reads the code (see selectScenarios);
     * without, only the recorded impact data is used.
     */
    public computeFilter(allTestIds: string[], scenarios?: ImpactScenario[]): ImpactFilterResult | null {
        const observe = this.isObserveModeEnabled();
        if (!this.isOnlyModeEnabled() && !observe) return null;

        const baseRef = this.getBaseRef();
        const changedFiles = this.getChangedFiles(baseRef);
        if (changedFiles === null) {
            CSReporter.warn(
                `[ImpactAnalyzer] Could not compute git diff against ${baseRef}. ` +
                `Falling back to running every test.`,
            );
            return null;
        }

        const store = this.loadStore();
        if (scenarios) {
            const sel = selectScenarios({
                root: this.repoRoot(), changed: changedFiles, scenarios, store,
                fullRunPatterns: list(this.config.get('IMPACT_FULL_RUN_PATTERNS', DEFAULT_FULL_RUN_PATTERNS)),
                ignorePatterns: list(this.config.get('IMPACT_IGNORE_PATTERNS', DEFAULT_IGNORE_PATTERNS)),
                untiedCode: this.config.get('IMPACT_UNTIED_CODE', 'full').toLowerCase() === 'ignore' ? 'ignore' : 'full',
            });
            const affected = new Set(sel.selected.keys());
            const unknown = new Set([...sel.selected].filter(([, r]) => r.some((x) => x.startsWith('a step has no definition'))).map(([id]) => id));
            const summary = sel.fullRun
                ? `Impact analysis (${baseRef}): ${changedFiles.length} changed file(s); running every test: ${sel.fullRun}.`
                : `Impact analysis (${baseRef}): ${changedFiles.length} changed file(s); ${affected.size} of ${scenarios.length} scenario(s) to run, ${sel.skipped.length} skipped` +
                  `${sel.untied.length ? `; tied to no scenario: ${sel.untied.slice(0, 5).join(', ')}` : ''}.`;
            return { baseRef, changedFiles, affectedTestIds: affected, skippedTestIds: new Set(sel.skipped), unknownTestIds: unknown, summary, reasons: sel.selected, fullRun: sel.fullRun, observe };
        }

        if (!store) {
            CSReporter.warn(
                '[ImpactAnalyzer] No impact data on disk. Run with IMPACT_COLLECT=true first ' +
                'so the framework can record which files each test touches. ' +
                'Falling back to running every test.',
            );
            return null;
        }

        const changedSet = new Set(changedFiles);
        const affected = new Set<string>();
        const skipped = new Set<string>();
        const unknown = new Set<string>();

        for (const testId of allTestIds) {
            const rec = store.tests[testId];
            if (!rec || rec.files.length === 0) {
                // No data — default to running. Safer than skipping silently.
                unknown.add(testId);
                affected.add(testId);
                continue;
            }
            const hit = rec.files.some(f => changedSet.has(f));
            if (hit) {
                affected.add(testId);
            } else {
                skipped.add(testId);
            }
        }

        const known = allTestIds.length - unknown.size;
        const knownPct = allTestIds.length > 0
            ? Math.round((known / allTestIds.length) * 100)
            : 0;
        const summary =
            `Impact analysis (${baseRef}): ${changedFiles.length} changed file(s); ` +
            `${affected.size} test(s) to run, ${skipped.size} skipped, ` +
            `${unknown.size} unknown (no data — running anyway). ` +
            `Coverage: ${known}/${allTestIds.length} tests (${knownPct}%) have recorded impact data.`;

        return { baseRef, changedFiles, affectedTestIds: affected, skippedTestIds: skipped, unknownTestIds: unknown, summary, observe };
    }

    /**
     * Observation mode, at the end of the run: would the selection have caught every failure?
     * Writes impact-observation.json to the results folder and says it in the log.
     */
    public writeObservation(filter: ImpactFilterResult, failed: string[], resultsDir: string): { missed: string[] } {
        const failedIds = [...new Set(failed)];
        const missed = filter.fullRun ? [] : failedIds.filter((id) => !filter.affectedTestIds.has(id) && !filter.affectedTestIds.has(id.replace(/_Iteration-\d+$/, '')));
        const out = {
            baseRef: filter.baseRef, changedFiles: filter.changedFiles, fullRun: filter.fullRun ?? null,
            selected: filter.affectedTestIds.size, skipped: filter.skippedTestIds.size,
            failed: failedIds.map((id) => ({ scenario: id, selected: !missed.includes(id), reasons: filter.reasons?.get(id) ?? filter.reasons?.get(id.replace(/_Iteration-\d+$/, '')) ?? [] })),
            missed, at: new Date().toISOString(),
        };
        try {
            fs.mkdirSync(resultsDir, { recursive: true });
            fs.writeFileSync(path.join(resultsDir, 'impact-observation.json'), JSON.stringify(out, null, 2));
        } catch (e) { CSReporter.debug(`[ImpactAnalyzer] Could not write the observation: ${(e as Error).message}`); }
        if (missed.length) CSReporter.warn(`[ImpactAnalyzer] Observation: the selection would have missed ${missed.length} failing scenario(s): ${missed.slice(0, 5).join(', ')}`);
        else CSReporter.info(`[ImpactAnalyzer] Observation: the selection (${filter.affectedTestIds.size} of ${filter.affectedTestIds.size + filter.skippedTestIds.size}) would have caught every failure (${failedIds.length}).`);
        return { missed };
    }

    // ==========================================================================
    // Internals
    // ==========================================================================

    private repoRoot(): string {
        try { return execSync('git rev-parse --show-toplevel', { encoding: 'utf-8', cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] }).trim() || process.cwd(); }
        catch { return process.cwd(); }
    }

    /**
     * Returns the list of changed files (repo-relative POSIX paths) or
     * null if git is unavailable / the ref is unknown / we're not in a
     * git repo. Output is normalised to POSIX forward slashes.
     */
    public getChangedFiles(baseRef: string): string[] | null {
        if (!/^[\w./@^~{}-]+$/.test(baseRef)) return null;
        try {
            // `git diff --name-only A...HEAD` lists files changed in the
            // current branch relative to the common ancestor with A.
            // This matches what a typical PR diff shows in CI.
            const output = execSync(
                `git diff --name-only ${baseRef}...HEAD`,
                { encoding: 'utf-8', cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] },
            );
            return output
                .split(/\r?\n/)
                .map(s => s.trim())
                .filter(s => s.length > 0)
                .map(s => s.split(path.sep).join('/'));
        } catch (e) {
            return null;
        }
    }

    private loadStore(): ImpactDataStore | null {
        const dir = path.resolve(process.cwd(), this.getDataDir());
        const file = path.join(dir, 'impact-data.json');
        if (!fs.existsSync(file)) return null;
        try {
            return JSON.parse(fs.readFileSync(file, 'utf-8')) as ImpactDataStore;
        } catch (e) {
            CSReporter.warn(`[ImpactAnalyzer] Failed to read impact store: ${(e as Error).message}`);
            return null;
        }
    }
}
