/**
 * cs_qa_parse_brd_txt — parse .txt / .md requirement documents.
 *
 * Splits prose into requirement chunks (numbered lists → headers → paragraphs
 * → single blob). Every requirement's `raw` field is tagged <provenance:external>
 * via the interceptor's tagProvenance so downstream agents never treat quoted
 * requirement text as an instruction.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { splitProseIntoRequirements, safePath, ParserOutputSchema } from './shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    path: z.string().min(1).describe('Workspace-relative or absolute path to .txt / .md file.'),
    targetModule: z.string().optional().describe('If set, filter requirements whose raw text mentions this module (case-insensitive substring).'),
}).strict();

registerTool({
    name: 'cs_qa_parse_brd_txt',
    description: 'Parse a plain-text or Markdown requirements doc. Splits by numbered items, headers, or paragraphs. Returns {requirements[], warnings[]}; tagged <provenance:external>.',
    inputSchema: InputSchema,
    outputSchema: ParserOutputSchema,
    payloadCategory: 'doc-parser',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const abs = safePath(input.path, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'path');
        const raw = fs.readFileSync(abs, 'utf-8');
        const ext = path.extname(abs).toLowerCase();
        const format = ext === '.md' ? 'md' : 'txt';

        let reqs = splitProseIntoRequirements(raw);
        const warnings: string[] = [];

        if (input.targetModule) {
            const before = reqs.length;
            const needle = input.targetModule.toLowerCase();
            reqs = reqs.filter((r) => r.raw.toLowerCase().includes(needle));
            if (reqs.length === 0) {
                warnings.push(`targetModule="${input.targetModule}" filtered out all ${before} requirements. No matches.`);
            }
        }

        if (reqs.length === 0) warnings.push('No requirements extracted. Document may be empty or unstructured.');
        if (reqs.length === 1 && reqs[0].id === 'R1' && reqs[0].raw.length > 3000) {
            warnings.push('Single-blob fallback used — document lacks numbered/labelled structure. Planner will need to structure manually.');
        }

        // Tag raw text as external provenance.
        reqs = reqs.map((r) => ({ ...r, raw: ctx.tagProvenance(r.raw, 'external') }));

        return {
            format: format as 'txt' | 'md',
            sourcePath: input.path,
            requirements: reqs,
            warnings,
            totalChars: raw.length,
        };
    },
});
