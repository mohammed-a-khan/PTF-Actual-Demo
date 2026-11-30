/**
 * cs_qa_write_file — atomically write a generated file after pre-flighting
 * validate_generated_code. Refuses on validation errors so bad code never
 * lands on disk.
 *
 * Every generative workflow (generate-from-story, generate-from-requirements,
 * migrate-legacy, /explore capture, healer patches) MUST use this instead of
 * relying on the host agent's built-in file-edit tool. Reasons:
 *   - Not every agent has a built-in edit tool (log evidence: session
 *     without terminal/apply-patch → generated code dumped as chat text).
 *   - Wrapper enforcement + JSDoc-strip + no-app-source-ref checks must
 *     ALL fire before disk write, deterministically.
 *   - Atomic write via temp + rename prevents partial-file corruption.
 *   - Journaled write path gives audit trail.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { detectFileKind, detectViolations } from './violations';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    path: z.string().min(1).describe('Workspace-relative or absolute path to write. Must be inside the workspace root — writes outside are refused.'),
    content: z.string().describe('Full file content. Not a diff — always the complete file.'),
    /** Skip validation entirely (for `.feature` files, JSON data, or `.md` where the wrapper check does not apply). */
    skipValidation: z.boolean().optional().default(false),
    /** Create parent dirs if missing. Default true. */
    createDirs: z.boolean().optional().default(true),
    /** Refuse if file already exists (safer for first-time creates). Default false — overwrites. */
    refuseIfExists: z.boolean().optional().default(false),
}).strict();

type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    path: z.string(),
    bytesWritten: z.number(),
    created: z.boolean(),
    overwrote: z.boolean(),
    validation: z.object({
        performed: z.boolean(),
        ok: z.boolean(),
        errorCount: z.number(),
        warningCount: z.number(),
        diagnostics: z.array(z.object({
            ruleId: z.string(),
            severity: z.enum(['error', 'warning']),
            line: z.number(),
            message: z.string(),
            fixHint: z.string(),
        })).optional(),
    }),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_write_file',
    description: 'Write a generated file to disk atomically, pre-flighted by validate_generated_code. Refuses on wrapper violations. Use this for every generated file (features/steps/pages/data).',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'file-write',
    annotations: { destructiveHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const abs = path.isAbsolute(input.path)
            ? input.path
            : path.join(env.workspaceRoot, input.path);

        // Refuse writes outside the workspace root — prevents accidental
        // node_modules / OS-file overwrites.
        const relCheck = path.relative(env.workspaceRoot, abs);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
            throw typedError('file-path-escape', `Refused write outside workspace root: ${abs}`, 'path');
        }

        // Validation — skip for .feature / .md / .json (only .ts / .tsx get wrapper checks).
        const ext = path.extname(abs).toLowerCase();
        const shouldValidate = !input.skipValidation && (ext === '.ts' || ext === '.tsx');
        let validationOk = true;
        let errorCount = 0;
        let warningCount = 0;
        let diagnostics: Array<{ ruleId: string; severity: 'error' | 'warning'; line: number; message: string; fixHint: string }> = [];

        if (shouldValidate) {
            const kind = detectFileKind(input.path);
            const rawDiag = detectViolations(input.content, kind);
            diagnostics = rawDiag.map(d => ({ ruleId: d.ruleId, severity: d.severity, line: d.line, message: d.message, fixHint: d.fixHint }));
            errorCount = diagnostics.filter(d => d.severity === 'error').length;
            warningCount = diagnostics.filter(d => d.severity === 'warning').length;
            validationOk = errorCount === 0;
            if (!validationOk) {
                throw typedError(
                    'output-shape',
                    `Refused write to ${input.path}: ${errorCount} wrapper-enforcement error(s). Fix the reported issues and call cs_qa_write_file again with corrected content.`,
                    'content',
                    { diagnostics, errorCount, warningCount },
                );
            }
        }

        const exists = fs.existsSync(abs);
        if (exists && input.refuseIfExists) {
            throw typedError('file-write-error', `Refused overwrite: ${input.path} exists and refuseIfExists=true.`, 'path');
        }

        if (input.createDirs) fs.mkdirSync(path.dirname(abs), { recursive: true });

        // Atomic write: temp file → rename. Prevents partial-write corruption
        // if the process is killed mid-write.
        const tmp = `${abs}.tmp-${process.pid}-${Date.now().toString(36)}`;
        fs.writeFileSync(tmp, input.content, 'utf-8');
        fs.renameSync(tmp, abs);

        return {
            path: abs,
            bytesWritten: Buffer.byteLength(input.content, 'utf-8'),
            created: !exists,
            overwrote: exists,
            validation: {
                performed: shouldValidate,
                ok: validationOk,
                errorCount,
                warningCount,
                diagnostics: shouldValidate && diagnostics.length > 0 ? diagnostics : undefined,
            },
        };
    },
});
