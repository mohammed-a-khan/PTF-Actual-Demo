/**
 * cs_qa_get_resource — read a persisted payload previously truncated by
 * the payload-cap enforcer.
 *
 * When a tool returns more than its category cap allows, the interceptor
 * writes the FULL payload to <journalDir>/resources/<hash>.json and returns
 * a resource URI `cs-qa-resource://<hash>` in the truncated wrapper. This
 * tool reads that file back.
 *
 * Without this tool, the resource URIs are dead references — the log
 * evidence showed Copilot searching 3× for "cached payload" and giving up
 * before generating fabricated content from partial context.
 *
 * Own cap category so a fetched resource doesn't itself truncate.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    uri: z.string().min(1).optional().describe('Resource URI from a truncated response. Format: cs-qa-resource://<hash>. Accepts the bare <hash> too.'),
    resourceUri: z.string().min(1).optional().describe('Alias for uri — accepted because LLM callers frequently reach for this name.'),
    maxBytes: z.number().int().positive().optional().describe('Ignored — kept for backwards compat with an old client that passed it.'),
}).strict().refine((v) => v.uri || v.resourceUri, {
    message: 'Provide uri (or resourceUri).',
});
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    uri: z.string(),
    bytes: z.number(),
    /** The full original payload (parsed JSON, not a stringified blob). */
    payload: z.unknown(),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_get_resource',
    description: 'Fetch the full payload persisted when a previous tool result was truncated by the payload cap. Pass the resource URI from the truncated wrapper.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    // Its own generous category so a fetched resource does not itself truncate.
    payloadCategory: 'resource-fetch',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        // Accept `cs-qa-resource://<hash>`, `<hash>`, via either uri or resourceUri key
        const rawInput = (input.uri || input.resourceUri || '').trim();
        const raw = rawInput.replace(/^cs-qa-resource:\/\//, '').trim();
        // Basic guard: hash must be alphanumeric, prevents path traversal
        if (!/^[a-z0-9]{4,64}$/i.test(raw)) {
            throw typedError('input-value', `Invalid resource URI: ${rawInput}. Expected cs-qa-resource://<hex-hash>. Filesystem paths not supported.`, 'uri');
        }
        const file = path.join(env.journalDir, 'resources', `${raw}.json`);
        if (!fs.existsSync(file)) {
            throw typedError('file-not-found', `Resource not found: ${rawInput}. It may have been rotated out of the local journal — re-run the original tool call.`, 'uri');
        }
        const contents = fs.readFileSync(file, 'utf-8');
        let payload: unknown;
        try {
            payload = JSON.parse(contents);
        } catch {
            payload = contents; // fall back to raw string if not valid JSON
        }
        return {
            uri: `cs-qa-resource://${raw}`,
            bytes: Buffer.byteLength(contents, 'utf-8'),
            payload,
        };
    },
});
