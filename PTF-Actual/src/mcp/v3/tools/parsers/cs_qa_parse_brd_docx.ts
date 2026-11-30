/**
 * cs_qa_parse_brd_docx — parse .docx requirement documents.
 *
 * Uses mammoth to extract text (preserving paragraph breaks). Then splits
 * via the shared prose splitter.
 */

import * as fs from 'fs';
import { z } from 'zod';
import mammoth from 'mammoth';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { safePath, splitProseIntoRequirements, ParserOutputSchema } from './shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    path: z.string().min(1),
    targetModule: z.string().optional(),
}).strict();

registerTool({
    name: 'cs_qa_parse_brd_docx',
    description: 'Parse a Word (.docx) requirements document via mammoth. Paragraph-preserving text extraction. Splits by numbered items or headers. Returns {requirements[], warnings[]}.',
    inputSchema: InputSchema,
    outputSchema: ParserOutputSchema,
    payloadCategory: 'doc-parser',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const abs = safePath(input.path, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'path');

        const result = await mammoth.extractRawText({ path: abs });
        const raw = (result.value || '').trim();
        const warnings: string[] = [];
        for (const msg of (result.messages || [])) {
            if (msg.type === 'warning' || msg.type === 'error') {
                warnings.push(`mammoth ${msg.type}: ${msg.message}`);
            }
        }
        if (raw.length < 50) {
            warnings.push('Extracted less than 50 chars of text — .docx may be image-based or empty.');
        }

        let reqs = splitProseIntoRequirements(raw);
        if (input.targetModule) {
            const before = reqs.length;
            const needle = input.targetModule.toLowerCase();
            reqs = reqs.filter((r) => r.raw.toLowerCase().includes(needle));
            if (reqs.length === 0) warnings.push(`targetModule="${input.targetModule}" filtered out all ${before} requirements.`);
        }
        reqs = reqs.map((r) => ({ ...r, raw: ctx.tagProvenance(r.raw, 'external') }));

        return {
            format: 'docx',
            sourcePath: input.path,
            requirements: reqs,
            warnings,
            totalChars: raw.length,
        };
    },
});
