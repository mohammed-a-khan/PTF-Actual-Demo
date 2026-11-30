/**
 * Shared types for the interceptor pipeline.
 */

import type { ZodType } from 'zod';
import type { PayloadCap } from '../constants';

/** Content-provenance tag applied to any string that came from an external system. */
export type ContentProvenance = 'external' | 'internal' | 'user';

/** Metadata attached to a tool at registration time. */
export interface ToolAnnotations {
    /** MCP `destructiveHint` — surfaces the destructive badge in Copilot approval UI. */
    destructiveHint?: boolean;
    /** MCP `readOnlyHint` — reads only, safe. */
    readOnlyHint?: boolean;
    /** MCP `idempotentHint` — safe to call twice. */
    idempotentHint?: boolean;
    /** MCP `openWorldHint` — reaches outside the workspace (network, DB, etc). */
    openWorldHint?: boolean;
}

export interface ToolRegistration<TIn, TOut> {
    name: string;
    /** Zod schema for input validation. */
    inputSchema: ZodType<TIn>;
    /** Zod schema for output shape validation (defense against poisoning). */
    outputSchema: ZodType<TOut>;
    /** Payload-cap category (from constants/payload-caps.ts). */
    payloadCategory: string;
    /** MCP annotations. */
    annotations: ToolAnnotations;
    /** Short description used in the tool list surfaced to the model. */
    description: string;
    /** The actual tool implementation. */
    handler: (input: TIn, ctx: ToolContext) => Promise<TOut>;
    /** Optional per-tool payload cap override (rare). */
    payloadCapOverride?: PayloadCap;
}

/** Context handed to every tool handler. */
export interface ToolContext {
    /** Session id — deterministic hash over input for cache key + audit correlation. */
    sessionId: string;
    /** Actor id — from env if set; else 'anonymous'. */
    actor: string;
    /** Journal writer — tools can add tool-specific entries. */
    writeJournal: (fileKey: string, entry: Record<string, unknown>) => void;
    /** Content-provenance tagger. */
    tagProvenance: (s: string, kind: ContentProvenance) => string;
}

export interface JournalEntry {
    ts: string;
    tool: string;
    actor: string;
    sessionId: string;
    inputHash: string;
    result: 'ok' | 'error' | 'refused' | 'truncated';
    /** Estimated tokens (input + output) for this call. */
    tokensEst: number;
    /** Bytes returned to the model after cap enforcement. */
    payloadBytes: number;
    /** Error code if result != ok. */
    errorCode?: string;
    /** Milliseconds spent in the handler. */
    durationMs: number;
}
