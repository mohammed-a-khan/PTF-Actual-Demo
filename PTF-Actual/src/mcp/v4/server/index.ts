import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { listPrimitives, getPrimitive } from '../runtime/Primitive';
import { executePrimitive } from '../runtime/executor';
import { buildPrimitiveContext } from './context-builder';
import { makeFallbackElicit } from './elicit-fallback';
import { zodToJsonSchema } from './zod-to-json-schema';

// Register all primitives at module load
import '../tools';

const SERVER_NAME = '@mdakhan.mak/cs-qa-v4';
const SERVER_VERSION = '4.0.0-alpha';

export async function startV4Server(): Promise<void> {
    const server = new Server(
        { name: SERVER_NAME, version: SERVER_VERSION },
        { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
            tools: listPrimitives().map((p) => ({
                name: p.name,
                description: p.description,
                inputSchema: zodToJsonSchema(p.inputSchema) as { type: 'object' },
            })),
        };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const name = request.params.name;
        const args = request.params.arguments ?? {};
        const primitive = getPrimitive(name);
        if (!primitive) {
            return {
                isError: true,
                content: [{ type: 'text', text: `Unknown primitive: ${name}` }],
                structuredContent: { error: { code: 'input-shape', message: `Unknown primitive: ${name}` } },
            };
        }
        const argObj = args as Record<string, unknown>;
        const runIdArg = typeof argObj.runId === 'string' ? argObj.runId : undefined;
        const ctx = buildPrimitiveContext({
            elicit: makeFallbackElicit(),
            runId: runIdArg,
            primitiveName: primitive.name,
        });
        try {
            const result = await executePrimitive(primitive, ctx, args);
            // v4 uses structuredContent-only per vscode #290063 mitigation
            return result as unknown as { structuredContent: unknown };
        } catch (e) {
            return {
                isError: true,
                structuredContent: {
                    error: {
                        code: 'unknown',
                        message: `Primitive '${name}' threw uncaught: ${(e as Error).message}`,
                    },
                },
            };
        }
    });

    const transport = new StdioServerTransport();
    await server.connect(transport);
}

// This module exports startV4Server for programmatic use. The actual
// entry-point that runs on stdin/stdout lives in ./bin.ts so require()
// from tests never accidentally starts a server.
