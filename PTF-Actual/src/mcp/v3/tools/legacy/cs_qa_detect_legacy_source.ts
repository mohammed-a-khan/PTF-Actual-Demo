/**
 * cs_qa_detect_legacy_source — sniff a source file to identify its framework.
 *
 * File-only (no line-by-line scan). Reads the first ~4KB looking for
 * signature imports + syntax markers. Returns { framework, confidence, evidence }.
 * Confidence 'low' with framework=null means "no known signatures found —
 * this file may not be a test at all, or uses a framework we don't ingest."
 */

import * as fs from 'fs';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { detectFrameworkFromSource, LegacyFrameworkSchema } from './shared';
import { safePath } from '../parsers/shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    path: z.string().min(1).describe('Workspace-relative or absolute path to a source file.'),
}).strict();

const OutputSchema = z.object({
    path: z.string(),
    framework: LegacyFrameworkSchema.nullable(),
    confidence: z.enum(['high', 'medium', 'low']),
    evidence: z.array(z.string()),
    supported: z.boolean().describe('True iff we ship a transpiler + skill for this framework.'),
});

registerTool({
    name: 'cs_qa_detect_legacy_source',
    description: 'Detect the legacy framework of a source file (selenium-java/csharp, cucumber-jvm, python/js-playwright, uft-vbscript). Returns null on no match.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'meta',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const abs = safePath(input.path, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'path');
        const src = fs.readFileSync(abs, 'utf-8');
        const result = detectFrameworkFromSource(src, abs);
        return {
            path: input.path,
            framework: result.framework,
            confidence: result.confidence,
            evidence: result.evidence,
            supported: result.framework !== null,
        };
    },
});
