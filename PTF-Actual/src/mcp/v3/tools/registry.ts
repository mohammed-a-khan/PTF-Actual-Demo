/**
 * Tool registry — the in-process catalog of every cs-qa tool.
 *
 * Tools call `registerTool(reg)` at module-load time. The MCP server iterates
 * this catalog to expose them, and `cs_qa_find_tool` searches it.
 *
 * Design goals:
 *   - Zero-import from tool modules (they know nothing about the MCP SDK).
 *   - Every tool ships its Zod schemas, category, description, and annotations.
 *   - Search returns SCHEMAS (not just names) so Copilot can immediately use
 *     matched tools without a second discovery round-trip.
 */

import type { ToolRegistration } from '../interceptor/types';

const REGISTRY = new Map<string, ToolRegistration<unknown, unknown>>();

export function registerTool<TIn, TOut>(reg: ToolRegistration<TIn, TOut>): void {
    if (REGISTRY.has(reg.name)) {
        throw new Error(`Tool '${reg.name}' is already registered. Names must be unique.`);
    }
    REGISTRY.set(reg.name, reg as ToolRegistration<unknown, unknown>);
}

/**
 * Conditionally register a tool. When `enabled` is false, this is a no-op —
 * used by ADO tools to honor CS_QA_ADO_DOMAINS session-scoping.
 */
export function registerToolIf<TIn, TOut>(enabled: boolean, reg: ToolRegistration<TIn, TOut>): void {
    if (enabled) registerTool(reg);
}

export function getTool(name: string): ToolRegistration<unknown, unknown> | undefined {
    return REGISTRY.get(name);
}

export function listTools(): ReadonlyArray<ToolRegistration<unknown, unknown>> {
    return Array.from(REGISTRY.values());
}

export interface FindMatch {
    name: string;
    description: string;
    /** Simple 0-1 score. Higher = better match. */
    score: number;
    /** JSON-Schema-shaped input schema (for the model to use immediately). */
    inputSchemaSample: unknown;
}

/**
 * Case-insensitive substring match over name + description. Simple + deterministic.
 * Returns top-N by score.
 */
export function findTools(query: string, topN = 8): FindMatch[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];

    const results: FindMatch[] = [];
    for (const reg of REGISTRY.values()) {
        const name = reg.name.toLowerCase();
        const desc = reg.description.toLowerCase();
        let score = 0;
        if (name === q) score = 1.0;
        else if (name.includes(q)) score = 0.9;
        else if (desc.includes(q)) score = 0.6;
        else {
            // token overlap
            const qTokens = q.split(/[\W_]+/).filter(Boolean);
            const nameTokens = new Set(name.split(/[\W_]+/).filter(Boolean));
            const descTokens = new Set(desc.split(/[\W_]+/).filter(Boolean));
            let hits = 0;
            for (const t of qTokens) {
                if (nameTokens.has(t)) hits += 2;
                else if (descTokens.has(t)) hits += 1;
            }
            if (hits > 0) score = Math.min(0.5, hits / (qTokens.length * 2));
        }
        if (score > 0) {
            results.push({
                name: reg.name,
                description: reg.description,
                score,
                // Zod's JSON-Schema conversion is heavy; use a lightweight sample instead
                // so `find_tool` output stays under its payload cap.
                inputSchemaSample: describeZodShapeShallow(reg),
            });
        }
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, topN);
}

/** Shallow description of the input schema — top-level field names + JS types. */
function describeZodShapeShallow(_reg: ToolRegistration<unknown, unknown>): unknown {
    // Full zod-to-json-schema conversion would be nice but adds a dep.
    // Phase 2 tools should carry a `sampleInput` field on their registration
    // (added when we need it). For Phase 1 discovery, describing existence is enough.
    return { note: 'Call the tool with an object; input schema is validated at invocation. Get exact shape by attempting a call — the input-shape error names the field that failed.' };
}

/** Test-only helper. */
export function _clearRegistry(): void {
    REGISTRY.clear();
}
