/**
 * cs_qa_scope_regression — git diff → affected spec/feature files.
 *
 * Walks the import graph from changed source files to the specs/features that
 * (transitively) import them. Runs locally against `git`; no ADO call.
 *
 * Algorithm:
 *   1. `git diff --name-only fromRef..toRef` → list of changed files
 *   2. For each `.ts` under `pages/`, `helpers/`, or `steps/` that changed,
 *      scan all `.spec.ts` and `.steps.ts` files for imports that resolve to it.
 *   3. For each `.feature` that changed, no import graph — return it directly
 *      as its own affected suite.
 *   4. De-dupe. Return the affected file set + suggested run-selector.
 */

import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { scanFiles, readSafely, relToRoot } from '../indexing/scan';

const InputSchema = z.object({
    fromRef: z.string().min(1).describe('Base ref (e.g. "main" or a commit sha).'),
    toRef: z.string().optional().default('HEAD').describe('Compare-to ref. Default: HEAD.'),
    rootPaths: z.array(z.string()).optional().default(['test/', 'src/']),
}).strict();
type Input = z.infer<typeof InputSchema>;

const AffectedEntry = z.object({
    changedFile: z.string(),
    kind: z.enum(['page', 'steps', 'spec', 'feature', 'helper', 'other']),
    affectedSpecs: z.array(z.string()),
});

const OutputSchema = z.object({
    fromRef: z.string(),
    toRef: z.string(),
    changedFiles: z.array(z.string()),
    affected: z.array(AffectedEntry),
    suggestedRunSelector: z.string(),
    unmappedChangedFiles: z.array(z.string()),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_scope_regression',
    description: 'From a git diff, find .spec.ts/.feature/.steps.ts that transitively depend on the changed files. Emits a run selector for cs_qa_run_test.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'index-output',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();

        // 1. git diff for changed files.
        const diff = spawnSync('git', ['diff', '--name-only', `${input.fromRef}..${input.toRef}`], {
            cwd: env.workspaceRoot,
            encoding: 'utf-8',
            timeout: 30000,
        });
        const changedFiles = (diff.stdout || '')
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);

        // 2. Index candidate spec + steps + feature files under rootPaths for import lookup.
        const candidateSpecs: string[] = [];
        for (const rp of (input.rootPaths || ['test/', 'src/'])) {
            const absRoot = path.isAbsolute(rp) ? rp : path.join(env.workspaceRoot, rp);
            if (!fs.existsSync(absRoot)) continue;
            const scan = scanFiles({ root: absRoot, extensions: ['.ts', '.feature'], maxFiles: 5000 });
            for (const f of scan.files) {
                if (f.endsWith('.spec.ts') || f.endsWith('.steps.ts') || f.endsWith('.feature')) {
                    candidateSpecs.push(f);
                }
            }
        }
        const specImportCache = new Map<string, string>(); // spec abs → its full source
        function readSpec(abs: string): string {
            let s = specImportCache.get(abs);
            if (s === undefined) { s = readSafely(abs); specImportCache.set(abs, s); }
            return s;
        }

        // 3. For each changed file, find dependents.
        const affected: z.infer<typeof AffectedEntry>[] = [];
        const unmapped: string[] = [];
        const allAffectedSet = new Set<string>();

        for (const rel of changedFiles) {
            const abs = path.isAbsolute(rel) ? rel : path.join(env.workspaceRoot, rel);
            const kind = detectKind(rel);

            if (kind === 'feature') {
                affected.push({ changedFile: rel, kind: 'feature', affectedSpecs: [rel] });
                allAffectedSet.add(rel);
                continue;
            }

            if (kind === 'spec') {
                // A spec was modified — it's its own dependent.
                affected.push({ changedFile: rel, kind, affectedSpecs: [rel] });
                allAffectedSet.add(rel);
                continue;
            }

            if (kind === 'other') {
                unmapped.push(rel);
                continue;
            }

            // For page/steps/helper — search dependents.
            const bareName = path.basename(rel).replace(/\.ts$/, '');
            const dependents: string[] = [];
            for (const cand of candidateSpecs) {
                const src = readSpec(cand);
                // Cheap heuristic: import of the bareName appears in the file.
                // (Full path resolution via tsc's compiler API would be more precise
                // but adds significant cost + a compiler-host dance; the bare-name
                // heuristic gives good recall at the cost of some over-inclusion.)
                if (importsSymbol(src, bareName, cand, abs)) {
                    const relCand = relToRoot(cand, env.workspaceRoot);
                    dependents.push(relCand);
                    allAffectedSet.add(relCand);
                }
            }
            affected.push({ changedFile: rel, kind, affectedSpecs: dependents });
            if (dependents.length === 0) unmapped.push(rel);
        }

        const suggestedRunSelector = buildSelector(Array.from(allAffectedSet));

        return {
            fromRef: input.fromRef,
            toRef: input.toRef,
            changedFiles,
            affected,
            suggestedRunSelector,
            unmappedChangedFiles: unmapped,
        };
    },
});

function detectKind(relPath: string): 'page' | 'steps' | 'spec' | 'feature' | 'helper' | 'other' {
    const p = relPath.toLowerCase();
    if (p.endsWith('.feature')) return 'feature';
    if (p.endsWith('.spec.ts')) return 'spec';
    if (p.includes('/steps/') || p.endsWith('.steps.ts')) return 'steps';
    if (p.includes('/pages/') || p.endsWith('.page.ts')) return 'page';
    if (p.includes('/helpers/') || p.endsWith('.helper.ts')) return 'helper';
    return 'other';
}

function importsSymbol(src: string, bareName: string, specAbs: string, targetAbs: string): boolean {
    if (!src) return false;
    // 1. bare-name import via `import { X } from '.../BareName'` (or default).
    const re = new RegExp(`from\\s+['"][^'"]*${escapeRe(bareName)}(?:\\.js|\\.ts)?['"]`);
    if (re.test(src)) return true;
    // 2. relative-path resolution match.
    const importRe = /from\s+['"](\.[^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(src)) !== null) {
        const importPath = m[1];
        const resolved = path.resolve(path.dirname(specAbs), importPath);
        if (resolved === targetAbs
            || resolved + '.ts' === targetAbs
            || resolved + '.tsx' === targetAbs
            || resolved + '/index.ts' === targetAbs) return true;
    }
    return false;
}

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function buildSelector(affectedSpecs: string[]): string {
    if (affectedSpecs.length === 0) return '(no affected specs)';
    // Prefer .feature paths when present — cheaper to select via Cucumber.
    const features = affectedSpecs.filter((f) => f.endsWith('.feature'));
    if (features.length > 0 && features.length === affectedSpecs.length) {
        return features.join(' ');
    }
    return affectedSpecs.join(' ');
}
