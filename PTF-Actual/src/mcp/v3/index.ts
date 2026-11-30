/**
 * v3 MCP module entry — re-exports the public surface for programmatic use.
 * The CLI (bin cs-playwright-mcp) lives at ./cli.ts.
 */

export { startServer } from './server';
export { Interceptor } from './interceptor';
export type { ToolRegistration, ToolContext, ToolAnnotations, JournalEntry, ContentProvenance } from './interceptor/types';
export { registerTool, listTools, getTool, findTools } from './tools';
export type { FindMatch } from './tools';
export { loadEnv, requireAdoConfig } from './config/env';
export type { CSMcpV3Env } from './config/env';
export * from './constants';
export * from './types/typed-errors';
export { askConfirm, askForm } from './elicitation';
export type { ConfirmResult, FormSchemaField, FormResult } from './elicitation';
export * as hmac from './hmac';
