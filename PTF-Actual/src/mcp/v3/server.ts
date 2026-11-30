/**
 * v3 MCP server bootstrap.
 *
 * Wires the SDK's low-level `Server` to:
 *   - `ListToolsRequestSchema`     → enumerate our registry
 *   - `CallToolRequestSchema`      → route through the Interceptor
 *
 * We use the low-level `Server` (not `McpServer` sugar) because:
 *   (a) our tool registration is our own — `McpServer.registerTool`'s
 *       ZodRawShapeCompat expects a raw shape, but our tools ship full
 *       ZodType schemas already for validator reuse.
 *   (b) every tool call MUST route through the Interceptor for governance.
 *       Owning the request handler makes that non-optional.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
    type ListToolsResult,
    type CallToolResult,
    type Tool,
} from '@modelcontextprotocol/sdk/types.js';

import { Interceptor } from './interceptor';
import { loadEnv } from './config/env';
import { listTools, getTool } from './tools';
import './tools'; // triggers tool registration via side-effect imports

const SERVER_NAME = 'cs-qa';
const SERVER_VERSION = 'v3-phase-1';

export interface StartServerOptions {
    /** Fixed session id for testing. */
    sessionId?: string;
}

export async function startServer(_opts: StartServerOptions = {}): Promise<Server> {
    const env = loadEnv();
    const interceptor = new Interceptor({
        journalDir: env.journalDir,
        sessionId: _opts.sessionId,
    });

    // Server capabilities declare what THIS server supports (tools/prompts/resources).
    // Elicitation is a CLIENT capability — we don't declare it here; `server.elicitInput`
    // just fails at call time if the connected client can't handle it, and our
    // elicitation helper falls back to the HMAC preview+confirm pattern.
    const server = new Server(
        { name: SERVER_NAME, version: SERVER_VERSION },
        { capabilities: { tools: {} } },
    );

    // ── ListTools ─────────────────────────────────────────────────────────
    server.setRequestHandler(ListToolsRequestSchema, async (): Promise<ListToolsResult> => {
        const tools: Tool[] = listTools().map((reg) => ({
            name: reg.name,
            description: reg.description,
            // NOTE: we ship a stub input schema in the list — the model gets
            // full validation on invocation via our interceptor. Real ZodType-
            // to-JSON-Schema conversion adds a heavy dep; we skip it for Phase
            // 1 and let the input-shape error path teach the model the shape
            // (small cost per tool per session, one-time).
            inputSchema: {
                type: 'object',
                additionalProperties: true,
            },
            annotations: reg.annotations as Tool['annotations'],
        }));
        return { tools };
    });

    // ── CallTool ──────────────────────────────────────────────────────────
    server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
        const name = request.params.name;
        const args = request.params.arguments ?? {};

        const reg = getTool(name);
        if (!reg) {
            return {
                content: [{ type: 'text', text: `Unknown tool: ${name}. Try \`cs_qa_find_tool\` with a query for the capability you need.` }],
                isError: true,
            };
        }

        // Route through the interceptor. Interceptor handles validation,
        // capping, journaling, and typed-error surfacing.
        const result = await interceptor.invoke(reg, args);
        const text = JSON.stringify(result, null, 2);
        const isError = typeof result === 'object' && result !== null && (result as { isError?: boolean }).isError === true;
        return {
            content: [{ type: 'text', text }],
            isError,
        };
    });

    const transport = new StdioServerTransport();
    await server.connect(transport);
    // stderr note so users tailing logs see the boot line.
    process.stderr.write(`[cs-qa] server ready. tools: ${listTools().length}. journal: ${env.journalDir}\n`);
    return server;
}
