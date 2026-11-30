/**
 * cs_qa_parse_brd_xlsx — parse .xlsx requirement documents.
 *
 * If `sheet` is provided, only that sheet is read. Otherwise the first sheet is used.
 * If sheet name is `*`, iterates every sheet and collects requirements from all.
 * Uses the same header→field mapping as the CSV parser.
 */

import * as fs from 'fs';
import * as XLSX from 'xlsx';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { safePath, rowToRequirement, resolveColumn, COL_ALIASES, ParserOutputSchema, type Requirement } from './shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    path: z.string().min(1),
    sheet: z.string().optional().describe('Sheet name to read. Omit for first sheet. Use "*" to iterate all sheets.'),
    targetModule: z.string().optional(),
}).strict();

registerTool({
    name: 'cs_qa_parse_brd_xlsx',
    description: 'Parse an Excel requirements doc. Recognizes id/actor/precondition/action/expected headers + aliases. sheet="*" iterates all sheets. Returns {requirements[], warnings[]}.',
    inputSchema: InputSchema,
    outputSchema: ParserOutputSchema,
    payloadCategory: 'doc-parser',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const abs = safePath(input.path, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'path');

        const wb = XLSX.readFile(abs);
        const warnings: string[] = [];
        const targetSheets = input.sheet === '*'
            ? wb.SheetNames
            : (input.sheet ? [input.sheet] : [wb.SheetNames[0]]);

        let allReqs: Requirement[] = [];
        let rowsSeen = 0;
        for (const name of targetSheets) {
            if (!wb.SheetNames.includes(name)) {
                warnings.push(`Sheet not found: "${name}"`);
                continue;
            }
            const sheet = wb.Sheets[name];
            const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '', raw: false });
            if (rows.length === 0) {
                warnings.push(`Sheet "${name}" has no data rows.`);
                continue;
            }
            rowsSeen += rows.length;
            // Coerce all cell values to string for the mapper.
            const stringRows = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v == null ? '' : String(v)])));
            const headers = Object.keys(stringRows[0]);
            const hasAny = (Object.keys(COL_ALIASES) as (keyof typeof COL_ALIASES)[])
                .some((k) => resolveColumn(headers, COL_ALIASES[k]) !== undefined);
            if (!hasAny) {
                warnings.push(`Sheet "${name}": no recognized requirement columns in headers [${headers.join(', ')}].`);
            }
            const sheetReqs = stringRows.map((r, i) => {
                const req = rowToRequirement(r, headers, i);
                // Prefix id with sheet for uniqueness when multi-sheet.
                return targetSheets.length > 1 ? { ...req, id: `${name}:${req.id}` } : req;
            });
            allReqs = allReqs.concat(sheetReqs);
        }

        if (input.targetModule) {
            const before = allReqs.length;
            const needle = input.targetModule.toLowerCase();
            allReqs = allReqs.filter((r) => r.raw.toLowerCase().includes(needle));
            if (allReqs.length === 0) warnings.push(`targetModule="${input.targetModule}" filtered out all ${before} rows.`);
        }

        allReqs = allReqs.map((r) => ({ ...r, raw: ctx.tagProvenance(r.raw, 'external') }));

        return {
            format: 'xlsx',
            sourcePath: input.path,
            requirements: allReqs,
            warnings,
            totalChars: rowsSeen * 100, // rough
        };
    },
});
