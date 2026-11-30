/**
 * cs_qa_find_tool — progressive tool discovery.
 *
 * With ~60-75 tools in Phase 2+, loading all schemas on every session start
 * would burn ~20K tokens before the first prompt. Progressive discovery
 * inverts that: the model calls `cs_qa_find_tool({query: "..."})` and gets
 * back only the tools relevant to the query. Copilot loads their schemas for
 * the NEXT turn only.
 */

import { z } from 'zod';
import type { ToolRegistration } from '../../interceptor/types';
import { registerTool } from '../registry';
import { findTools } from '../registry';

const InputSchema = z.object({
    query: z.string().min(1).max(200).describe('Natural language or keywords. E.g., "publish feature to ADO test plan", "create bug", "run test", "audit PR conventions".'),
    topN: z.number().int().min(1).max(20).optional().default(8),
}).strict();
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    matches: z.array(z.object({
        name: z.string(),
        description: z.string(),
        score: z.number(),
        inputSchemaSample: z.unknown(),
    })),
    query: z.string(),
    note: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

const registration: ToolRegistration<Input, Output> = {
    name: 'cs_qa_find_tool',
    description: 'Search the cs-qa tool catalog. Prefer this over loading all tool schemas at session start. Returns top-N matching tools with descriptions and input-schema samples.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'discovery',
    annotations: {
        readOnlyHint: true,
        idempotentHint: true,
    },
    handler: async (input, _ctx) => {
        const matches = findTools(input.query, input.topN ?? 8);
        return {
            matches,
            query: input.query,
            note: matches.length === 0
                ? 'No matches. Try a broader query (a domain like "ado", "bug", "pr", "test", "heal").'
                : `Top ${matches.length} matches. Call any tool by name; the input-shape error on the first attempt will describe the missing/wrong fields.`,
        };
    },
};

registerTool(registration);
export default registration;
