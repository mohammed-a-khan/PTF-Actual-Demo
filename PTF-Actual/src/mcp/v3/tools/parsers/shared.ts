/**
 * Shared parser types + extraction helpers.
 *
 * Design principle: parsers do STRUCTURAL work only — split raw prose or
 * tables into requirement chunks. Semantic transformation (turning "The
 * user should be able to..." into Given/When/Then) is the planner agent's
 * job. Parsers stay dumb + fast + testable + cheap.
 */

import { z } from 'zod';

/**
 * Normalized requirement shape returned by every parser. Fields other than
 * `id` and `raw` are optional — a prose parser can only extract `raw`, an
 * XLSX/CSV parser with structured columns fills more of them.
 */
export const RequirementSchema = z.object({
    id: z.string().describe('Stable id — from source doc if present (e.g. "REQ-042") or "R{sourceRow}" auto-numbered.'),
    actor: z.string().optional().describe('Who performs the action ("user", "admin", "system").'),
    precondition: z.string().optional().describe('State before the action.'),
    action: z.string().optional().describe('What the actor does.'),
    expected: z.string().optional().describe('Observable outcome.'),
    /** The raw source text this requirement came from — always populated. */
    raw: z.string(),
    /** Source-doc line/row number for traceability. */
    sourceLine: z.number().int().optional(),
});
export type Requirement = z.infer<typeof RequirementSchema>;

/**
 * Every parser returns this shape + tags requirements as external content.
 */
export const ParserOutputSchema = z.object({
    format: z.enum(['pdf', 'docx', 'xlsx', 'csv', 'txt', 'md']),
    sourcePath: z.string(),
    /** Extracted requirements — MAY be shallow (raw text only) for prose docs. */
    requirements: z.array(RequirementSchema),
    /** Non-fatal parser issues — missing headers, unparseable rows, etc. */
    warnings: z.array(z.string()),
    /** Total raw chars extracted (post-clean) — useful for cost budgeting. */
    totalChars: z.number(),
});
export type ParserOutput = z.infer<typeof ParserOutputSchema>;

// ---------------------------------------------------------------------------
// Prose splitter — used by pdf/docx/txt/md parsers.
// ---------------------------------------------------------------------------

/**
 * Split raw prose into requirement chunks. Detection order:
 *   1. Numbered lists (`1.`, `1)`, `REQ-42`, `US-042` at line start)
 *   2. Markdown headers (`## Requirement 1`)
 *   3. Blank-line-separated paragraphs (fallback)
 *
 * Each chunk becomes one requirement. Empty chunks are dropped.
 * If NOTHING splits (single blob), returns one requirement with the whole text.
 */
export function splitProseIntoRequirements(text: string): Requirement[] {
    const cleaned = text.replace(/\r\n/g, '\n').trim();
    if (!cleaned) return [];

    // Strategy 1: prefix labels like "REQ-42", "US-042", "SR-1", "FR-01"
    const labelRe = /^(?:[A-Z]{2,4}-\d+|Requirement\s+\d+|Story\s+\d+)/im;
    if (labelRe.test(cleaned)) {
        return splitByLineRegex(cleaned, /^(?:[A-Z]{2,4}-\d+|Requirement\s+\d+|Story\s+\d+)[:.]?\s*/im);
    }

    // Strategy 2: numbered list at line start (`1.`, `1)`)
    if (/^\s*\d+[.)]\s+/m.test(cleaned)) {
        return splitByLineRegex(cleaned, /^\s*(\d+)[.)]\s+/m);
    }

    // Strategy 3: Markdown headers `## <title>`
    if (/^#{1,3}\s+/m.test(cleaned)) {
        return splitByLineRegex(cleaned, /^(#{1,3})\s+/m);
    }

    // Strategy 4: blank-line-separated paragraphs
    const paras = cleaned.split(/\n\s*\n/).map((s) => s.trim()).filter((s) => s.length >= 20);
    if (paras.length > 1) {
        return paras.map((raw, i) => ({
            id: `R${i + 1}`,
            raw,
            sourceLine: undefined,
        }));
    }

    // Strategy 5: single blob.
    return [{ id: 'R1', raw: cleaned }];
}

/**
 * Split `text` on `lineRe` (multi-line anchored). Each split boundary becomes
 * the start of a new requirement. The id is auto-generated `R{N}`.
 */
function splitByLineRegex(text: string, lineRe: RegExp): Requirement[] {
    const lines = text.split('\n');
    const chunks: { startLine: number; lines: string[] }[] = [];
    let current: { startLine: number; lines: string[] } | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (lineRe.test(line)) {
            if (current) chunks.push(current);
            current = { startLine: i + 1, lines: [line] };
        } else if (current) {
            current.lines.push(line);
        }
        // else: pre-first-marker prelude — dropped
    }
    if (current) chunks.push(current);
    return chunks.map((c, i) => {
        const raw = c.lines.join('\n').trim();
        // Try to extract an id from the first line (e.g., "REQ-42:" → id="REQ-42")
        const idMatch = /^([A-Z]{2,4}-\d+|Requirement\s+\d+|Story\s+\d+|\d+)/i.exec(c.lines[0]);
        const id = idMatch ? idMatch[1].replace(/\s+/g, '-') : `R${i + 1}`;
        return { id, raw, sourceLine: c.startLine };
    });
}

// ---------------------------------------------------------------------------
// Structured column-to-field mapper — used by xlsx/csv parsers.
// ---------------------------------------------------------------------------

/**
 * Case-insensitive column-name resolver. Returns the actual header name from
 * `headers` that matches any of the `candidates` (first match wins).
 */
export function resolveColumn(headers: readonly string[], candidates: readonly string[]): string | undefined {
    const lc = headers.map((h) => h.toLowerCase().trim());
    for (const c of candidates) {
        const idx = lc.indexOf(c.toLowerCase());
        if (idx >= 0) return headers[idx];
    }
    return undefined;
}

/** Standard mapping for structured requirement columns. */
export const COL_ALIASES = {
    id: ['id', 'req id', 'req-id', 'requirement id', 'story id', 'us id', 'reference'],
    actor: ['actor', 'role', 'user', 'persona', 'who'],
    precondition: ['precondition', 'pre-condition', 'given', 'setup', 'context'],
    action: ['action', 'when', 'step', 'behavior', 'behaviour', 'description'],
    expected: ['expected', 'expected result', 'expectation', 'then', 'outcome', 'acceptance criteria', 'ac'],
} as const;

/**
 * Map a row (Record<string,string>) to a Requirement using the header aliases.
 * Auto-generates `id` if the source didn't have one.
 */
export function rowToRequirement(row: Record<string, string>, headers: readonly string[], rowIndex: number): Requirement {
    const cols = {
        id: resolveColumn(headers, COL_ALIASES.id),
        actor: resolveColumn(headers, COL_ALIASES.actor),
        precondition: resolveColumn(headers, COL_ALIASES.precondition),
        action: resolveColumn(headers, COL_ALIASES.action),
        expected: resolveColumn(headers, COL_ALIASES.expected),
    };
    const rawParts: string[] = [];
    for (const [k, colName] of Object.entries(cols)) {
        if (colName && row[colName]) rawParts.push(`${k}: ${row[colName]}`);
    }
    return {
        id: cols.id && row[cols.id] ? String(row[cols.id]).trim() : `R${rowIndex + 1}`,
        actor: cols.actor ? row[cols.actor]?.trim() : undefined,
        precondition: cols.precondition ? row[cols.precondition]?.trim() : undefined,
        action: cols.action ? row[cols.action]?.trim() : undefined,
        expected: cols.expected ? row[cols.expected]?.trim() : undefined,
        raw: rawParts.join('\n') || JSON.stringify(row),
        sourceLine: rowIndex + 2, // +1 for 1-based, +1 for header
    };
}

// ---------------------------------------------------------------------------
// File-safety helpers.
// ---------------------------------------------------------------------------

/** Reject paths that try to escape the workspace or read absolute /etc/passwd etc. */
export function safePath(rawPath: string, workspaceRoot: string): string {
    // Absolute paths must be within workspace root.
    const abs = require('path').isAbsolute(rawPath) ? rawPath : require('path').join(workspaceRoot, rawPath);
    const resolved = require('path').resolve(abs);
    if (!resolved.startsWith(require('path').resolve(workspaceRoot))) {
        throw new Error(`Path escapes workspace root: ${rawPath}`);
    }
    return resolved;
}
