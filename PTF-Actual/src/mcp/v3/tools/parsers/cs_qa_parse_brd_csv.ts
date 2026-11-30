/**
 * cs_qa_parse_brd_csv — parse .csv requirement documents.
 *
 * Recognizes column headers matching common requirement fields
 * (id/actor/precondition/action/expected — with aliases). Rows with matching
 * columns become structured requirements; rows without become raw JSON in
 * the requirement's `raw` field.
 */

import * as fs from 'fs';
import { z } from 'zod';
import { parse as parseCsv } from 'csv-parse/sync';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { safePath, rowToRequirement, resolveColumn, COL_ALIASES, ParserOutputSchema } from './shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    path: z.string().min(1),
    delimiter: z.string().length(1).optional().default(','),
    targetModule: z.string().optional(),
}).strict();

registerTool({
    name: 'cs_qa_parse_brd_csv',
    description: 'Parse a CSV requirements doc. Matches id/actor/precondition/action/expected headers + aliases. Returns {requirements[], warnings[]}.',
    inputSchema: InputSchema,
    outputSchema: ParserOutputSchema,
    payloadCategory: 'doc-parser',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const abs = safePath(input.path, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'path');
        const raw = fs.readFileSync(abs, 'utf-8');

        const rows = parseCsv(raw, {
            columns: true,
            skip_empty_lines: true,
            trim: true,
            delimiter: input.delimiter ?? ',',
        }) as Record<string, string>[];

        if (rows.length === 0) {
            return { format: 'csv' as const, sourcePath: input.path, requirements: [], warnings: ['No data rows.'], totalChars: raw.length };
        }
        const headers = Object.keys(rows[0]);
        const warnings: string[] = [];

        // Emit warnings when key columns are missing.
        const hasAny = (Object.keys(COL_ALIASES) as (keyof typeof COL_ALIASES)[])
            .some((k) => resolveColumn(headers, COL_ALIASES[k]) !== undefined);
        if (!hasAny) {
            warnings.push(`No recognized requirement columns in headers: [${headers.join(', ')}]. Rows returned with raw-JSON body — planner will need to structure manually.`);
        }

        let reqs = rows.map((row, i) => rowToRequirement(row, headers, i));
        if (input.targetModule) {
            const before = reqs.length;
            const needle = input.targetModule.toLowerCase();
            reqs = reqs.filter((r) => r.raw.toLowerCase().includes(needle));
            if (reqs.length === 0) warnings.push(`targetModule="${input.targetModule}" filtered out all ${before} rows.`);
        }
        reqs = reqs.map((r) => ({ ...r, raw: ctx.tagProvenance(r.raw, 'external') }));

        return {
            format: 'csv',
            sourcePath: input.path,
            requirements: reqs,
            warnings,
            totalChars: raw.length,
        };
    },
});
