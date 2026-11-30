/**
 * cs_qa_db_select — the ONLY DB tool in v3.
 *
 * HARD RULE (per project memory: DB read-only): accepts SELECT and WITH (CTE)
 * statements only. Anything else — INSERT/UPDATE/DELETE/CREATE/DROP/ALTER/
 * TRUNCATE/GRANT/MERGE/EXEC/EXECUTE/CALL — is REJECTED at the interceptor
 * boundary with a typed error, BEFORE any DB driver is loaded.
 *
 * Every query is logged to .cct-qa/db.jsonl (redacted). Framework's
 * db.<env>.env conventions are used for connection config.
 *
 * Phase 1 stub: full db driver wiring is Cluster C+ (needs the framework's
 * CSDBUtils for driver selection). This ships the guard + shape now so the
 * `healer` and `generator` agents can call it — driver hookup lands next.
 */

import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { typedError } from '../../types/typed-errors';

// The strict allow-list — case-insensitive prefix match after trimming leading
// whitespace and stripping SQL comments. This regex accepts CTE-first queries
// like `WITH cte AS (SELECT ...) SELECT ...`.
const ALLOWED_PREFIX_RE = /^\s*(SELECT|WITH)\b/i;

// Explicit block-list — any of these tokens anywhere in the statement fails.
const FORBIDDEN_TOKENS = [
    'INSERT ', 'UPDATE ', 'DELETE ', 'MERGE ', 'REPLACE ',
    'CREATE ', 'DROP ', 'ALTER ', 'TRUNCATE ',
    'GRANT ', 'REVOKE ', 'DENY ',
    'EXEC ', 'EXECUTE ', 'CALL ',
    'BULK ', 'BACKUP ', 'RESTORE ',
] as const;

function stripSqlComments(sql: string): string {
    return sql
        .replace(/--[^\n]*/g, '')          // line comments
        .replace(/\/\*[\s\S]*?\*\//g, ''); // block comments
}

function assertSelectOnly(sql: string): void {
    const stripped = stripSqlComments(sql).trim();
    if (!ALLOWED_PREFIX_RE.test(stripped)) {
        throw typedError('db-forbidden-statement',
            'DB access is READ-ONLY: only SELECT or WITH statements are allowed. Rewrite the query.',
            'sql',
            { firstWord: stripped.split(/\s+/)[0] || '' },
        );
    }
    const upper = stripped.toUpperCase();
    for (const bad of FORBIDDEN_TOKENS) {
        if (upper.includes(bad)) {
            throw typedError('db-forbidden-statement',
                `DB access is READ-ONLY: forbidden keyword found: '${bad.trim()}'. Even a SELECT that embeds a mutation via CTE or subquery is rejected.`,
                'sql',
                { keyword: bad.trim() },
            );
        }
    }
}

const InputSchema = z.object({
    env: z.string().min(1).describe('Framework environment name — e.g. "dev", "sit", "uat". Reads config from db.<env>.env.'),
    sql: z.string().min(1).max(8000),
    params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe('Positional parameters (${1}, ${2}, ...). Use parameterized queries — never string-concat user input.'),
    maxRows: z.number().int().min(1).max(10000).optional().default(1000),
}).strict();
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    columns: z.array(z.string()),
    rows: z.array(z.record(z.string(), z.unknown())),
    rowCount: z.number(),
    truncated: z.boolean(),
    env: z.string(),
    executionTimeMs: z.number(),
    note: z.string().optional(),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_db_select',
    description: 'READ-ONLY DB query. Accepts SELECT/WITH only; writes rejected at boundary. Reads db.<env>.env; logs to .cct-qa/db.jsonl.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input, ctx) => {
        assertSelectOnly(input.sql);
        const envConfig = loadEnv();

        // Journal the intent regardless of driver readiness.
        ctx.writeJournal('db', {
            env: input.env,
            sqlPrefix: input.sql.slice(0, 120),
            paramsCount: input.params?.length || 0,
            maxRows: input.maxRows,
        });

        // Phase 1 stub — no driver wiring yet. Return a clear "driver-not-wired"
        // response so the shape is stable + testable. Cluster C follow-up wires
        // framework's CSDBUtils (mssql/oracledb/pg — per project's driver).
        const started = Date.now();
        const configPath = path.join(envConfig.workspaceRoot, 'config', `db.${input.env}.env`);
        const hasConfig = fs.existsSync(configPath);

        return {
            columns: [],
            rows: [],
            rowCount: 0,
            truncated: false,
            env: input.env,
            executionTimeMs: Date.now() - started,
            note: hasConfig
                ? `DB driver not yet wired in Phase 2 Cluster C. Config was found at ${configPath}. Query passed SELECT-only guard + was journaled. Driver hookup lands in Cluster C follow-up.`
                : `db.${input.env}.env not found at ${configPath}. Expected framework's DB config convention.`,
        };
    },
});
