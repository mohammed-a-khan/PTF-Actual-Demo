/**
 * Full activity recorder for agent conversations.
 *
 * The agents runtime reports everything it does as events (179 kinds in the runtime the Studio installs): the prompt
 * as sent, every model call, reasoning, each tool call with its arguments and result, permission requests and
 * decisions (also the ones the runtime takes itself: rules, earlier approvals, hooks), hooks, MCP servers, usage and
 * errors. Some of them are never written to disk by the runtime ("ephemeral": token usage, failed model calls, live
 * shell output); the recorder subscribes to the live stream, so it keeps those too.
 *
 * One file per conversation: <home>/agent-recordings/<session>.jsonl. Every string goes through the same masking as
 * what the model is sent (data protection when it is on, the Studio's secrets always) before it is written. Each line
 * carries the hash of the line before it (SHA-256), so a removed, changed or reordered line is detected by `verify`.
 * Recordings older than the retention period are removed when the Studio starts.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface RecorderSettings {
    /** Off by default: an extra feature, turned on in the agent settings (or required by the repository's policy). */
    enabled: boolean;
    /** Also keep the streaming pieces (token by token text, partial tool output); the final messages are kept anyway. */
    streaming: boolean;
    /** Days a recording is kept (1–3650). */
    retentionDays: number;
    /** OpenTelemetry export of the runtime's own spans and metrics (gen_ai.* conventions) to the team's collector. */
    otel: { enabled: boolean; endpoint: string; captureContent: boolean };
    /** Forwarding to the team's SIEM or log collector: recording lines and data-protection decisions, as JSON lines over HTTPS. */
    forward: { enabled: boolean; url: string; header: string; secret: string };
}

export const DEFAULT_RECORDER: RecorderSettings = { enabled: false, streaming: false, retentionDays: 90, otel: { enabled: false, endpoint: '', captureContent: false }, forward: { enabled: false, url: '', header: '', secret: '' } };

export function readRecorder(v: unknown): RecorderSettings {
    const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    const ot = (o.otel && typeof o.otel === 'object' ? o.otel : {}) as Record<string, unknown>;
    const days = Number(o.retentionDays);
    return {
        enabled: o.enabled === true,
        streaming: o.streaming === true,
        retentionDays: Number.isInteger(days) && days >= 1 && days <= 3650 ? days : DEFAULT_RECORDER.retentionDays,
        otel: { enabled: ot.enabled === true, endpoint: typeof ot.endpoint === 'string' ? ot.endpoint.trim() : '', captureContent: ot.captureContent === true },
        forward: (() => { const f = (o.forward && typeof o.forward === 'object' ? o.forward : {}) as Record<string, unknown>; const str = (x: unknown) => (typeof x === 'string' ? x.trim() : ''); return { enabled: f.enabled === true, url: str(f.url), header: str(f.header), secret: str(f.secret) }; })(),
    };
}

/** An OpenTelemetry collector address the runtime will really export to (it silently drops plain http, except locally). */
export function otelEndpointProblem(u: string): string | null {
    if (!u) return 'Give the collector address, e.g. https://otel.example.com:4318';
    let url: URL;
    try { url = new URL(u); } catch { return 'The collector address must look like https://otel.example.com:4318'; }
    if (url.username || url.password) return 'Put credentials in the collector\'s headers, not in the address.';
    if (url.protocol === 'https:') return null;
    if (url.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) return null;
    return 'Use https:// (the runtime does not export over plain http, except to this computer).';
}

/** Problems with the forwarding settings (null when fine). */
export function forwardProblem(f: RecorderSettings['forward']): string | null {
    let u: URL;
    try { u = new URL(f.url); } catch { return 'Give the collector address, e.g. https://siem.example.com/ingest'; }
    if (u.username || u.password) return 'Put credentials in the header (from a Studio secret), not in the address.';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname))) return 'Use https:// (plain http only to this computer).';
    if (f.header && !/^[A-Za-z0-9-]{1,64}$/.test(f.header)) return 'Header name: letters, digits and - (e.g. Authorization, X-Api-Key).';
    if (f.header && !f.secret) return 'Choose the Studio secret that holds the header value.';
    if (f.secret && !/^[\w.-]{1,100}$/.test(f.secret)) return 'Secret name: letters, digits, _ . -';
    return null;
}

/**
 * Forwarding: lines wait in a queue file (kept across restarts) and are sent in batches of JSON lines; what the
 * collector accepted (2xx) leaves the queue, anything else stays for the next attempt (oldest first, the queue
 * capped so a long outage cannot fill the disk).
 */
export class Forwarder {
    private sending: Promise<unknown> | null = null;
    constructor(private readonly file: string, private readonly send: (url: string, headers: Record<string, string>, body: string) => Promise<number>, private readonly maxLines = 200_000) {}
    enqueue(lines: Array<Record<string, unknown>>): void {
        if (!lines.length) return;
        try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.appendFileSync(this.file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', { mode: 0o600 }); } catch { /* best effort */ }
    }
    pending(): number { try { return fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } }
    /** Send what waits (one run at a time). */
    async flush(url: string, headers: Record<string, string>, batch = 500): Promise<{ sent: number; left: number; dropped?: number; status?: number; error?: string }> {
        if (this.sending) await this.sending.catch(() => undefined);
        const run = (async () => {
            let all: string[];
            try { all = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean); } catch { return { sent: 0, left: 0 }; }
            // Over the cap: the oldest lines are dropped (said in the result), the newest kept.
            const dropped = Math.max(0, all.length - this.maxLines);
            const lines = all.slice(dropped);
            let sent = 0, status: number | undefined, error: string | undefined;
            while (sent < lines.length) {
                const chunk = lines.slice(sent, sent + batch);
                try { status = await this.send(url, { 'content-type': 'application/x-ndjson', ...headers }, chunk.join('\n') + '\n'); }
                catch (e) { error = (e as Error).message; break; }
                if (status < 200 || status >= 300) break;
                sent += chunk.length;
            }
            // What is left, plus whatever was added while sending (appended after the lines read above).
            try {
                const now = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
                const rest = [...lines.slice(sent), ...now.slice(all.length)];
                fs.writeFileSync(this.file, rest.length ? rest.join('\n') + '\n' : '', { mode: 0o600 });
                return { sent, left: rest.length, ...(dropped ? { dropped } : {}), ...(status !== undefined ? { status } : {}), ...(error ? { error } : {}) };
            } catch { return { sent, left: lines.length - sent, ...(status !== undefined ? { status } : {}), ...(error ? { error } : {}) }; }
        })();
        this.sending = run;
        try { return await run; } finally { this.sending = null; }
    }
}

/** Environment for the runtime: its OpenTelemetry export (content capture stays off unless asked for). */
export function otelEnv(r: RecorderSettings): Record<string, string> {
    if (!r.enabled || !r.otel.enabled || otelEndpointProblem(r.otel.endpoint)) return {};
    return {
        COPILOT_OTEL_ENABLED: 'true',
        OTEL_EXPORTER_OTLP_ENDPOINT: r.otel.endpoint,
        OTEL_SERVICE_NAME: 'cs-test-studio-agents',
        OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: r.otel.captureContent ? 'SPAN_AND_EVENT' : 'NO_CONTENT',
    };
}

/** Pieces of streaming output: left out unless "streaming" is on (the final message or result carries the same). */
const STREAMING = new Set(['assistant.message_delta', 'assistant.streaming_delta', 'assistant.reasoning_delta', 'assistant.tool_call_delta', 'tool.execution_partial_result', 'tool.shell_output']);
const MAX_STRING = 32_000;

export interface RecordLine { seq: number; at: string; session: string; type: string; ephemeral?: boolean; id?: string; parentId?: string; agentId?: string; data: unknown; prev: string; hash: string }

const hashOf = (prev: string, body: Omit<RecordLine, 'hash'>) => crypto.createHash('sha256').update(prev).update(JSON.stringify(body)).digest('hex');

export class AgentRecorder {
    private chains = new Map<string, { seq: number; hash: string }>();
    constructor(private readonly dir: string) {}

    file(session: string) { return path.join(this.dir, `${session.replace(/[^\w-]/g, '_')}.jsonl`); }

    /** Where the chain of a conversation stands (read once from its file: a resumed conversation continues it). */
    private chain(session: string) {
        let c = this.chains.get(session);
        if (!c) {
            c = { seq: 0, hash: 'genesis' };
            try {
                const lines = fs.readFileSync(this.file(session), 'utf8').trimEnd().split('\n');
                const last = JSON.parse(lines[lines.length - 1]) as RecordLine;
                c = { seq: last.seq, hash: last.hash };
            } catch { /* new */ }
            this.chains.set(session, c);
        }
        return c;
    }

    /** Record one runtime event (or a Studio note such as a data-protection decision). */
    record(session: string, e: { type: string; data?: unknown; id?: string; parentId?: string | null; agentId?: string; ephemeral?: boolean }, o: { mask: (s: string) => string; streaming: boolean }): RecordLine | null {
        if (!o.streaming && STREAMING.has(e.type)) return null;
        try {
            const c = this.chain(session);
            const cut = (s: string) => { const m = o.mask(s); return m.length > MAX_STRING ? `${m.slice(0, MAX_STRING)}… [${m.length - MAX_STRING} more characters not recorded]` : m; };
            const data = mapAll(e.data ?? {}, cut);
            const body: Omit<RecordLine, 'hash'> = {
                seq: c.seq + 1, at: new Date().toISOString(), session, type: e.type,
                ...(e.ephemeral ? { ephemeral: true } : {}), ...(e.id ? { id: e.id } : {}), ...(e.parentId ? { parentId: e.parentId } : {}), ...(e.agentId ? { agentId: e.agentId } : {}),
                data, prev: c.hash,
            };
            const line: RecordLine = { ...body, hash: hashOf(c.hash, body) };
            fs.mkdirSync(this.dir, { recursive: true });
            fs.appendFileSync(this.file(session), `${JSON.stringify(line)}\n`, { mode: 0o600 });
            c.seq = line.seq; c.hash = line.hash;
            return line;
        } catch { return null; /* recording is best effort: the conversation goes on */ }
    }

    /** Every recording: conversation, size, lines, last change. */
    list(): Array<{ session: string; bytes: number; lines: number; updated: string }> {
        try {
            return fs.readdirSync(this.dir).filter((f) => f.endsWith('.jsonl') && !f.startsWith('.')).map((f) => {
                const p = path.join(this.dir, f); const st = fs.statSync(p);
                let lines = 0; try { lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length; } catch { /* unreadable */ }
                return { session: f.replace(/\.jsonl$/, ''), bytes: st.size, lines, updated: st.mtime.toISOString() };
            }).sort((a, b) => b.updated.localeCompare(a.updated));
        } catch { return []; }
    }

    read(session: string): string | null { try { return fs.readFileSync(this.file(session), 'utf8'); } catch { return null; } }

    /** Check the hash chain: intact, or the first line that does not follow from the one before. */
    verify(session: string): { ok: boolean; lines: number; brokenAt?: number; reason?: string; last?: string } {
        const text = this.read(session);
        if (text === null) return { ok: false, lines: 0, reason: 'No recording.' };
        let prev = 'genesis', seq = 0, n = 0;
        for (const raw of text.split('\n')) {
            if (!raw.trim()) continue;
            n++;
            let line: RecordLine;
            try { line = JSON.parse(raw); } catch { return { ok: false, lines: n, brokenAt: n, reason: 'A line is not valid JSON.' }; }
            const { hash, ...body } = line;
            if (line.prev !== prev) return { ok: false, lines: n, brokenAt: n, reason: 'A line is missing or out of order before this one.' };
            if (line.seq !== seq + 1) return { ok: false, lines: n, brokenAt: n, reason: 'The numbering jumps here.' };
            if (hashOf(prev, body) !== hash) return { ok: false, lines: n, brokenAt: n, reason: 'This line was changed.' };
            prev = hash; seq = line.seq;
        }
        return { ok: true, lines: n, last: prev };
    }

    remove(session: string) { this.chains.delete(session); try { fs.rmSync(this.file(session), { force: true }); } catch { /* gone */ } }

    /** Remove recordings older than the retention period. */
    prune(retentionDays: number, now = Date.now()): number {
        let removed = 0;
        for (const r of this.list()) if (now - Date.parse(r.updated) > retentionDays * 86_400_000) { this.remove(r.session); removed++; }
        return removed;
    }
}

function mapAll(v: unknown, f: (s: string) => string, depth = 0): unknown {
    if (depth > 25) return '[nested too deep]';
    if (typeof v === 'string') return f(v);
    if (Array.isArray(v)) return v.map((x) => mapAll(x, f, depth + 1));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, mapAll(x, f, depth + 1)]));
    return v;
}
