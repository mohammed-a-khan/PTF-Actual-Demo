/**
 * Per-tool-category payload size caps.
 *
 * Enforced by the interceptor (not documentation-only — that was v2's mistake).
 * When exceeded, the interceptor either truncates + returns a resource URI or
 * refuses hard, per the policy encoded here.
 *
 * See docs/mcp/AGENTIC_QA_V3_ARCHITECTURE.md §8.3 for the source table.
 */

export type OverflowPolicy = 'truncate-with-uri' | 'refuse' | 'warn-and-narrow';

export interface PayloadCap {
    /** Hard byte cap on the JSON-serialized tool result. */
    maxBytes: number;
    policy: OverflowPolicy;
}

/**
 * Category keys are set by each tool via `interceptor.registerCap(toolName, category)`.
 * The interceptor looks up the cap when the tool returns and applies the policy.
 */
export const PAYLOAD_CAPS: Record<string, PayloadCap> = {
    // ADO reads (workitem_get, testcase_get, ...) — raised from 4K to 32K
    // because 20-AC user stories were truncating at AC-7 and downstream
    // generation was fabricating the missing ACs from imagination.
    'ado-read':                { maxBytes:  32 * 1024, policy: 'truncate-with-uri' },
    // ADO writes (echo of created/updated shape)
    'ado-write':               { maxBytes:   4 * 1024, policy: 'truncate-with-uri' },
    // File reads via ADO repo — hunks by default
    'ado-file-read-hunks':     { maxBytes:   4 * 1024, policy: 'truncate-with-uri' },
    'ado-file-read-full':      { maxBytes:  40 * 1024, policy: 'refuse' },
    // Test run results — compact summary
    'test-run-result':         { maxBytes:   2 * 1024, policy: 'truncate-with-uri' },
    // Playwright snapshots
    'playwright-snapshot-scoped': { maxBytes:  8 * 1024, policy: 'warn-and-narrow' },
    'playwright-snapshot-full':   { maxBytes: 40 * 1024, policy: 'refuse' },
    // Doc parser outputs
    'doc-parser':              { maxBytes:   4 * 1024, policy: 'truncate-with-uri' },
    // Index tool outputs (top-N ranked)
    'index-output':            { maxBytes:   4 * 1024, policy: 'truncate-with-uri' },
    // Meta / status
    'meta':                    { maxBytes:   8 * 1024, policy: 'truncate-with-uri' },
    // Discovery (tool_find results — schemas can be big-ish)
    'discovery':               { maxBytes:  16 * 1024, policy: 'truncate-with-uri' },
    // File writes (echoed shape + validation diagnostics)
    'file-write':              { maxBytes:   4 * 1024, policy: 'truncate-with-uri' },
    // Resource fetches (cs_qa_get_resource) — must be large enough that a
    // fetched resource doesn't itself truncate. 128K covers even oversized
    // ADO story descriptions.
    'resource-fetch':          { maxBytes: 128 * 1024, policy: 'refuse' },
    // Fallback
    'default':                 { maxBytes:   8 * 1024, policy: 'truncate-with-uri' },
};

export function capFor(category: string): PayloadCap {
    return PAYLOAD_CAPS[category] || PAYLOAD_CAPS.default;
}
