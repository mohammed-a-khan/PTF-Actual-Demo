/**
 * cs_qa_coverage_gate — enforces spec/feature coverage before commit.
 *
 * Adapted from colleague's `test-coverage-gate.js`
 * (cs-ai-qa-sdlc/templates/.github/hooks/scripts/) — theirs runs as a
 * PreCommit git hook; ours runs as a callable MCP tool so agents can
 * check coverage before opening a PR (D7: port hook logic into MCP
 * interceptor / tools so it actually fires under Copilot).
 *
 * Rules enforced (mirrors colleague's + adapted for our layout):
 *   1. Every new production file must have a corresponding spec/feature file.
 *   2. Every .spec.ts / .feature must carry at least one @TC:<id> tag.
 *   3. Spec-to-prod file ratio must meet the configured threshold (default 0.8).
 *
 * Read-only; writes a gate report to .cct-qa/coverage-gate-report.json.
 * The healer / generator agents can call this before proposing a PR.
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';

const InputSchema = z.object({
    /** Ref pair for diff. Default: fromRef=main, toRef=HEAD. */
    fromRef: z.string().optional().default('main'),
    toRef: z.string().optional().default('HEAD'),
    /** Coverage ratio threshold (spec files / prod files). Default 0.80. */
    threshold: z.number().min(0).max(1).optional().default(0.8),
    /** Path prefixes to exclude. */
    skipPaths: z.array(z.string()).optional().default([]),
    /** True → don't fail, just report. Default false. */
    warnOnly: z.boolean().optional().default(false),
}).strict();
type Input = z.infer<typeof InputSchema>;

const FindingSchema = z.object({
    ruleId: z.enum(['prod-without-spec', 'spec-without-tc-tag', 'ratio-below-threshold']),
    severity: z.enum(['error', 'warning']),
    file: z.string().optional(),
    message: z.string(),
});

const OutputSchema = z.object({
    ok: z.boolean(),
    ratio: z.number(),
    threshold: z.number(),
    prodFileCount: z.number().int(),
    specFileCount: z.number().int(),
    findings: z.array(FindingSchema),
    reportPath: z.string(),
    fromRef: z.string(),
    toRef: z.string(),
    warnOnly: z.boolean(),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_coverage_gate',
    description: 'Enforce QA coverage: every new prod file has a spec, every .spec/.feature has @TC:<id>, spec/prod ratio ≥ threshold (default 0.8). Writes .cct-qa/coverage-gate-report.json.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'meta',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const skipPaths = input.skipPaths || [];
        const threshold = input.threshold ?? 0.8;
        const warnOnly = input.warnOnly ?? false;

        // 1. Get changed files via git diff.
        const diff = spawnSync('git', ['diff', '--name-only', '--diff-filter=ACM', `${input.fromRef}..${input.toRef}`], {
            cwd: env.workspaceRoot, encoding: 'utf-8', timeout: 30000,
        });
        const changedFiles = (diff.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);

        const findings: z.infer<typeof FindingSchema>[] = [];

        // 2. Split changed files into prod vs spec/feature vs other.
        const prodFiles: string[] = [];
        const specFiles: string[] = [];
        for (const f of changedFiles) {
            if (skipPaths.some((p) => f.startsWith(p))) continue;
            if (isSpecOrFeature(f)) specFiles.push(f);
            else if (isProdCandidate(f)) prodFiles.push(f);
        }

        // 3. Rule 1: every new prod file needs a spec (checked against the whole tree, not just diff).
        for (const prod of prodFiles) {
            if (!hasCorrespondingSpec(prod, env.workspaceRoot)) {
                findings.push({
                    ruleId: 'prod-without-spec',
                    severity: warnOnly ? 'warning' : 'error',
                    file: prod,
                    message: `Production file has no corresponding spec/feature: ${prod}`,
                });
            }
        }

        // 4. Rule 2: every spec/feature has @TC:<id>.
        for (const spec of specFiles) {
            const abs = path.join(env.workspaceRoot, spec);
            if (!fs.existsSync(abs)) continue;
            const src = fs.readFileSync(abs, 'utf-8');
            if (!/@TC:\d+|@TC:new/.test(src)) {
                findings.push({
                    ruleId: 'spec-without-tc-tag',
                    severity: warnOnly ? 'warning' : 'error',
                    file: spec,
                    message: `${spec} has no @TC:<id> or @TC:new tag — every scenario must be traceable to an ADO test case.`,
                });
            }
        }

        // 5. Rule 3: spec/prod ratio.
        const ratio = prodFiles.length > 0 ? specFiles.length / prodFiles.length : 1;
        if (prodFiles.length > 0 && ratio < threshold) {
            findings.push({
                ruleId: 'ratio-below-threshold',
                severity: warnOnly ? 'warning' : 'error',
                message: `Spec/prod ratio ${ratio.toFixed(2)} < threshold ${threshold.toFixed(2)} (${specFiles.length} specs vs ${prodFiles.length} prod).`,
            });
        }

        const ok = findings.filter((f) => f.severity === 'error').length === 0;

        // 6. Write gate report.
        const reportPath = path.join(env.journalDir, 'coverage-gate-report.json');
        try {
            if (!fs.existsSync(env.journalDir)) fs.mkdirSync(env.journalDir, { recursive: true });
            fs.writeFileSync(reportPath, JSON.stringify({
                ts: new Date().toISOString(),
                ok, ratio, threshold, prodFileCount: prodFiles.length, specFileCount: specFiles.length,
                findings, fromRef: input.fromRef, toRef: input.toRef,
            }, null, 2), 'utf-8');
        } catch { /* non-fatal */ }

        return {
            ok, ratio, threshold,
            prodFileCount: prodFiles.length,
            specFileCount: specFiles.length,
            findings, reportPath,
            fromRef: input.fromRef ?? 'main',
            toRef: input.toRef ?? 'HEAD',
            warnOnly,
        };
    },
});

function isSpecOrFeature(p: string): boolean {
    return p.endsWith('.spec.ts') || p.endsWith('.feature') || p.endsWith('.test.ts') || p.endsWith('.steps.ts');
}

function isProdCandidate(p: string): boolean {
    // A "prod" file for QA purposes: a TS source that's not a spec, not a config, not a test-runner fixture.
    if (!p.endsWith('.ts')) return false;
    if (p.startsWith('test/') || p.includes('/test/') || p.startsWith('scripts/') || p.includes('_salvage/')) return false;
    if (isSpecOrFeature(p)) return false;
    if (p.endsWith('.d.ts')) return false;
    return true;
}

function hasCorrespondingSpec(prodFile: string, workspaceRoot: string): boolean {
    const parsed = path.parse(prodFile);
    // Candidates: same-dir .spec.ts / .test.ts / .feature under a mirror path.
    const candidates = [
        path.join(parsed.dir, `${parsed.name}.spec.ts`),
        path.join(parsed.dir, `${parsed.name}.test.ts`),
        path.join(parsed.dir, `${parsed.name}.feature`),
        // Mirror path convention: src/foo/Bar.ts → test/foo/Bar.spec.ts
        path.join(prodFile.replace(/^src\//, 'test/').replace(/\.ts$/, '.spec.ts')),
        path.join(prodFile.replace(/^src\//, 'test/').replace(/\.ts$/, '.test.ts')),
    ];
    for (const c of candidates) {
        if (fs.existsSync(path.join(workspaceRoot, c))) return true;
    }
    return false;
}
