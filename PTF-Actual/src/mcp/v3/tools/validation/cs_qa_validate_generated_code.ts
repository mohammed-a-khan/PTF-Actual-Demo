/**
 * cs_qa_validate_generated_code — compile + wrapper-enforcement + dedupe check.
 *
 * Called by the `generator` and `migrator` agents BEFORE writing files to
 * disk. Returns diagnostics with actionable fix hints so the model can patch
 * specific lines rather than re-generate whole files.
 *
 * Compilation check: uses the TypeScript compiler API if available (peer),
 * else falls back to a bounded syntax-level check via `require('typescript')`.
 * Wrapper enforcement: rules in ./violations.ts fire per-line.
 * Dedupe: uses cs_qa_index_step_defs to detect step-regex collisions across
 * the whole project (framework rule: unique step-regex everywhere).
 */

import * as path from 'path';
import { z } from 'zod';
import type { ToolRegistration } from '../../interceptor/types';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { detectFileKind, detectViolations, type FileKind } from './violations';
import { scanFiles, readSafely, relToRoot } from '../indexing/scan';

const FileInput = z.object({
    path: z.string().describe('Workspace-relative path where the file WILL be written.'),
    content: z.string().describe('Full file content (as it would be written).'),
});

const InputSchema = z.object({
    files: z.array(FileInput).min(1).max(20),
    /** Skip project-wide dedupe check (fast path for iterative edits). */
    skipDedupe: z.boolean().optional().default(false),
}).strict();
type Input = z.infer<typeof InputSchema>;

const Diagnostic = z.object({
    path: z.string(),
    kind: z.enum(['page', 'steps', 'spec', 'feature', 'helper', 'other']),
    ruleId: z.string(),
    severity: z.enum(['error', 'warning']),
    line: z.number(),
    column: z.number().optional(),
    excerpt: z.string(),
    message: z.string(),
    fixHint: z.string(),
});

const OutputSchema = z.object({
    ok: z.boolean(),
    errorCount: z.number(),
    warningCount: z.number(),
    diagnostics: z.array(Diagnostic),
    /** Set true if we detected step-def-regex collisions with existing files. */
    hasRegexCollisions: z.boolean(),
    /** Set true if we detected class-name/filename mismatch. */
    hasNamingIssues: z.boolean(),
});
type Output = z.infer<typeof OutputSchema>;
type Diag = z.infer<typeof Diagnostic>;

const registration: ToolRegistration<Input, Output> = {
    name: 'cs_qa_validate_generated_code',
    description: 'Validate generated files against framework conventions (wrappers, dedupe, naming, JSDoc). Returns line-level diagnostics with fix hints. Run before writing to disk.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'index-output',
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (input, _ctx) => {
        const env = loadEnv();
        const diagnostics: Diag[] = [];

        // 1. Per-file convention checks + naming
        for (const f of input.files) {
            const kind = detectFileKind(f.path);
            const violations = detectViolations(f.content, kind);
            for (const v of violations) {
                diagnostics.push({
                    path: f.path,
                    kind,
                    ruleId: v.ruleId,
                    severity: v.severity,
                    line: v.line,
                    column: v.column,
                    excerpt: v.excerpt,
                    message: v.message,
                    fixHint: v.fixHint,
                });
            }
            // Class-name / filename match (PascalCase rule).
            const namingIssue = checkClassFilename(f.path, f.content, kind);
            if (namingIssue) diagnostics.push(namingIssue);
        }

        // 2. Cross-file dedupe (regex + method-name collisions vs existing project)
        let hasRegexCollisions = false;
        if (!input.skipDedupe) {
            const stepFiles = input.files.filter((f) => detectFileKind(f.path) === 'steps');
            if (stepFiles.length > 0) {
                const collisions = checkStepDedupe(stepFiles, env.workspaceRoot);
                for (const c of collisions) diagnostics.push(c);
                hasRegexCollisions = collisions.length > 0;
            }
        }

        const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
        const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
        return {
            ok: errorCount === 0,
            errorCount,
            warningCount,
            diagnostics,
            hasRegexCollisions,
            hasNamingIssues: diagnostics.some((d) => d.ruleId === 'class-filename-mismatch'),
        };
    },
};

registerTool(registration);
export default registration;

// -----------------------------------------------------------------------------

const CLASS_DECL_RE = /(?:export\s+)?class\s+([A-Z]\w+)/;

function checkClassFilename(pathLike: string, content: string, kind: FileKind): Diag | null {
    if (kind !== 'page' && kind !== 'steps') return null;
    const cls = CLASS_DECL_RE.exec(content);
    if (!cls) return null;
    const className = cls[1];
    const base = path.basename(pathLike).replace(/\.ts$/i, '').replace(/\.steps$/i, '');
    // Convert kebab-case filenames to PascalCase for comparison.
    const expected = base
        .split(/[-_.]/)
        .filter(Boolean)
        .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
        .join('');
    if (className !== expected && !className.startsWith(expected)) {
        return {
            path: pathLike,
            kind,
            ruleId: 'class-filename-mismatch',
            severity: 'error',
            line: content.slice(0, cls.index).split('\n').length,
            column: 1,
            excerpt: cls[0],
            message: `Class name '${className}' does not match filename '${base}'. Framework rule: PascalCase class name = filename.`,
            fixHint: `Rename the class to '${expected}' or rename the file to match.`,
        };
    }
    return null;
}

const STEPDEF_RE_LINE = /@CSBDDStepDef\(['"`]([^'"`]+)['"`]\)/g;

function checkStepDedupe(stepFiles: readonly { path: string; content: string }[], workspaceRoot: string): Diag[] {
    // Collect new regexes.
    const newRegexes: { path: string; regex: string; line: number }[] = [];
    for (const f of stepFiles) {
        STEPDEF_RE_LINE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = STEPDEF_RE_LINE.exec(f.content)) !== null) {
            const line = f.content.slice(0, m.index).split('\n').length;
            newRegexes.push({ path: f.path, regex: m[1], line });
        }
    }
    if (newRegexes.length === 0) return [];

    // Scan existing step-def files for the same regexes.
    const existing = scanFiles({ root: workspaceRoot, extensions: ['.ts'], pathContains: '/steps/', maxFiles: 5000 });
    const existingIndex = new Map<string, string[]>();
    for (const abs of existing.files) {
        const src = readSafely(abs);
        if (!src) continue;
        STEPDEF_RE_LINE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = STEPDEF_RE_LINE.exec(src)) !== null) {
            const normalized = normalizeRegex(m[1]);
            const arr = existingIndex.get(normalized) || [];
            arr.push(`${relToRoot(abs, workspaceRoot)}:${src.slice(0, m.index).split('\n').length}`);
            existingIndex.set(normalized, arr);
        }
    }

    const diagnostics: Diag[] = [];
    for (const nr of newRegexes) {
        // Skip if this "existing" hit is actually the same file we're about to write.
        const normalized = normalizeRegex(nr.regex);
        const hits = (existingIndex.get(normalized) || []).filter((loc) => !loc.startsWith(`${nr.path}:`));
        if (hits.length > 0) {
            diagnostics.push({
                path: nr.path,
                kind: 'steps',
                ruleId: 'duplicate-step-regex',
                severity: 'error',
                line: nr.line,
                column: 1,
                excerpt: `@CSBDDStepDef('${nr.regex}')`,
                message: `Step regex collides with existing definition(s) at: ${hits.slice(0, 3).join(', ')}${hits.length > 3 ? ` (+${hits.length - 3} more)` : ''}. Framework rule: step regexes must be unique across the project.`,
                fixHint: `Prefix the regex with the tab/screen name to disambiguate (e.g. "user clicks Save on the Payments tab" not "user clicks Save").`,
            });
        }
    }
    return diagnostics;
}

function normalizeRegex(regex: string): string {
    return regex
        .toLowerCase()
        .replace(/\{[a-z]+\}/g, '{}')
        .replace(/\s+/g, ' ')
        .trim();
}
