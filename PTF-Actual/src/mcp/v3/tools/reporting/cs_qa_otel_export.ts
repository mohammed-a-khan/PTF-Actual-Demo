/**
 * cs_qa_otel_export — opt-in OpenTelemetry export path.
 *
 * Reads the audit journal + emits OTLP spans matching the MCP semantic
 * conventions merged into OTel Jan 2026. Zero dep footprint when the OTel
 * endpoint isn't configured — this tool only ACTIVATES when
 * `OTEL_EXPORTER_OTLP_ENDPOINT` is set + the caller invokes it explicitly.
 *
 * Design note: rather than lazy-loading @opentelemetry/sdk-trace-base
 * (heavy package, transitive tree), this Phase-6 shim POSTs the spans
 * directly to the OTLP/HTTP endpoint using Node's built-in `https` — same
 * approach CSAdoAdapter uses for ADO REST. Consumers with a Jaeger /
 * Datadog / Grafana Tempo backend just need the URL. Full SDK integration
 * is a Phase 7+ deferred task.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import { URL } from 'url';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { JOURNAL_FILES } from '../../constants';

const InputSchema = z.object({
    sinceIso: z.string().optional().describe('Only export entries with ts >= this ISO timestamp. Default: last hour.'),
    /** Cap on entries to export in one call (server-side truncation guard). */
    maxSpans: z.number().int().min(1).max(5000).optional().default(500),
    /** Dry-run: build the OTLP payload but don't POST. Default false. */
    dryRun: z.boolean().optional().default(false),
}).strict();
type Input = z.infer<typeof InputSchema>;

const OutputSchema = z.object({
    endpoint: z.string().nullable(),
    exportedSpans: z.number().int(),
    truncated: z.boolean(),
    windowStart: z.string(),
    windowEnd: z.string(),
    dryRun: z.boolean(),
    postResult: z.object({
        statusCode: z.number().nullable(),
        errorMessage: z.string().optional(),
    }).optional(),
    note: z.string().optional(),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_otel_export',
    description: 'Export recent audit journal entries as OTLP spans to OTEL_EXPORTER_OTLP_ENDPOINT. Emits MCP-semantic spans (tool.name, tool.result, session.id, actor, tokens_est). Opt-in.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'meta',
    annotations: { readOnlyHint: true, idempotentHint: false, openWorldHint: true },
    handler: async (input) => {
        const env = loadEnv();
        const endpoint = env.otelExporterOtlpEndpoint || null;
        const sinceMs = input.sinceIso ? Date.parse(input.sinceIso) : Date.now() - 60 * 60 * 1000;
        const auditPath = path.join(env.journalDir, JOURNAL_FILES.audit);
        if (!fs.existsSync(auditPath)) {
            return {
                endpoint, exportedSpans: 0, truncated: false,
                windowStart: new Date(sinceMs).toISOString(),
                windowEnd: new Date().toISOString(),
                dryRun: input.dryRun ?? false,
                note: `No audit journal at ${auditPath}.`,
            };
        }
        const lines = fs.readFileSync(auditPath, 'utf-8').split('\n').filter(Boolean);
        const cap = input.maxSpans ?? 500;
        const spans: Record<string, unknown>[] = [];
        for (const line of lines) {
            try {
                const entry = JSON.parse(line) as {
                    ts: string; tool: string; actor: string; sessionId: string;
                    inputHash: string; result: string; tokensEst: number;
                    payloadBytes: number; errorCode?: string; durationMs: number;
                };
                if (Date.parse(entry.ts) < sinceMs) continue;
                spans.push(buildSpan(entry));
                if (spans.length >= cap) break;
            } catch { /* skip malformed */ }
        }
        const truncated = spans.length >= cap;
        const windowStart = spans.length > 0 ? (spans[0] as { startTimeUnixNano: string }).startTimeUnixNano : new Date(sinceMs).toISOString();
        const windowEnd = new Date().toISOString();

        if (!endpoint) {
            return {
                endpoint, exportedSpans: spans.length, truncated,
                windowStart, windowEnd,
                dryRun: input.dryRun ?? false,
                note: 'OTEL_EXPORTER_OTLP_ENDPOINT not set — no export attempted. Set the env var to enable.',
            };
        }
        if (input.dryRun) {
            return {
                endpoint, exportedSpans: spans.length, truncated, windowStart, windowEnd,
                dryRun: true,
                note: `Dry run — would POST ${spans.length} spans to ${endpoint}.`,
            };
        }

        const payload = buildOtlpPayload(spans);
        const postResult = await postJson(endpoint, payload);
        return {
            endpoint, exportedSpans: spans.length, truncated, windowStart, windowEnd,
            dryRun: false, postResult,
        };
    },
});

function buildSpan(entry: {
    ts: string; tool: string; actor: string; sessionId: string;
    inputHash: string; result: string; tokensEst: number;
    payloadBytes: number; errorCode?: string; durationMs: number;
}): Record<string, unknown> {
    const startMs = Date.parse(entry.ts);
    const endMs = startMs + (entry.durationMs || 0);
    return {
        // Deterministic pseudo-trace id — one trace per (session, tool) pair.
        // NOT cryptographically random per OTel spec but stable + non-colliding for
        // our journal-based export scheme. Real SDK integration replaces this.
        traceId: pseudoId(entry.sessionId + '|' + entry.tool, 32),
        spanId: pseudoId(entry.inputHash + '|' + entry.ts, 16),
        name: entry.tool,
        kind: 3, // SPAN_KIND_CLIENT — the MCP tool acts as a client against ADO/Playwright/DB/etc
        startTimeUnixNano: `${startMs}000000`,
        endTimeUnixNano: `${endMs}000000`,
        attributes: [
            { key: 'mcp.tool.name', value: { stringValue: entry.tool } },
            { key: 'mcp.tool.result', value: { stringValue: entry.result } },
            { key: 'mcp.session.id', value: { stringValue: entry.sessionId } },
            { key: 'mcp.actor', value: { stringValue: entry.actor } },
            { key: 'mcp.tokens_est', value: { intValue: entry.tokensEst } },
            { key: 'mcp.payload.bytes', value: { intValue: entry.payloadBytes } },
            { key: 'mcp.duration.ms', value: { intValue: entry.durationMs } },
            ...(entry.errorCode ? [{ key: 'mcp.error.code', value: { stringValue: entry.errorCode } }] : []),
        ],
        status: {
            code: entry.result === 'error' || entry.result === 'refused' ? 2 : 1, // ERROR : OK
            message: entry.errorCode || '',
        },
    };
}

function buildOtlpPayload(spans: Record<string, unknown>[]): Record<string, unknown> {
    return {
        resourceSpans: [{
            resource: {
                attributes: [
                    { key: 'service.name', value: { stringValue: 'cs-qa-mcp-v3' } },
                    { key: 'service.version', value: { stringValue: 'v3' } },
                ],
            },
            scopeSpans: [{
                scope: { name: 'cs-qa.interceptor', version: 'v3' },
                spans,
            }],
        }],
    };
}

function pseudoId(seed: string, hexLen: number): string {
    // Non-cryptographic — good enough for span/trace correlation from a journal.
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        h = (h ^ seed.charCodeAt(i)) * 16777619 >>> 0;
    }
    let s = h.toString(16);
    while (s.length < hexLen) s = s + s;
    return s.slice(0, hexLen);
}

async function postJson(endpoint: string, body: unknown): Promise<{ statusCode: number | null; errorMessage?: string }> {
    return new Promise((resolve) => {
        try {
            const u = new URL(endpoint);
            const lib = u.protocol === 'http:' ? http : https;
            const bodyStr = JSON.stringify(body);
            const req = lib.request({
                hostname: u.hostname,
                port: u.port || (u.protocol === 'http:' ? 80 : 443),
                path: `${u.pathname || '/'}${u.search || ''}`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': String(Buffer.byteLength(bodyStr, 'utf-8')),
                },
            }, (res) => {
                res.on('data', () => { /* drain */ });
                res.on('end', () => resolve({ statusCode: res.statusCode ?? null }));
            });
            req.on('error', (err: Error) => resolve({ statusCode: null, errorMessage: err.message }));
            req.write(bodyStr);
            req.end();
        } catch (err) {
            resolve({ statusCode: null, errorMessage: err instanceof Error ? err.message : String(err) });
        }
    });
}
