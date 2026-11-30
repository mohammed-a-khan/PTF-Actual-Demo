import * as fs from 'fs';
import * as path from 'path';
import { getCsQaPaths, runDir, type CsQaPaths } from '../runtime/cs-qa-paths';
import { withFileLock } from '../runtime/flock';
import type { IAuditWriter, AuditEvent } from '../runtime/interfaces';

const NDJSON_NL = '\n';

export interface AuditWriterOptions {
    paths?: CsQaPaths;
    /** Redactor applied to input/output/reasoning before write. Injected by governance. */
    redactor?: (v: unknown) => unknown;
}

export class FileAuditWriter implements IAuditWriter {
    private readonly paths: CsQaPaths;
    private readonly redactor: (v: unknown) => unknown;

    constructor(opts: AuditWriterOptions = {}) {
        this.paths = opts.paths ?? getCsQaPaths();
        this.redactor = opts.redactor ?? ((v) => v);
    }

    async append(runId: string, event: AuditEvent): Promise<void> {
        const target = this.pathForRun(runId);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const scrubbed: AuditEvent = {
            ...event,
            input: this.safeRedact(event.input),
            output: this.safeRedact(event.output),
            reasoning: typeof event.reasoning === 'string' ? String(this.safeRedact(event.reasoning)) : event.reasoning,
        };
        const line = JSON.stringify(scrubbed) + NDJSON_NL;
        await withFileLock(target, async () => {
            fs.appendFileSync(target, line, 'utf-8');
        }, { timeoutMs: 5000 });
    }

    async flush(): Promise<void> {
        // fs.appendFileSync is synchronous; nothing buffered.
    }

    private pathForRun(runId: string): string {
        if (!runId || runId === 'noop') {
            return path.join(this.paths.root, 'orphan-audit.jsonl');
        }
        return path.join(runDir(runId, this.paths), 'audit.jsonl');
    }

    private safeRedact(v: unknown): unknown {
        try { return this.redactor(v); } catch { return { _redactionFailed: true }; }
    }
}

export function readAuditTrail(runId: string, paths: CsQaPaths = getCsQaPaths()): AuditEvent[] {
    const target = runId === 'noop'
        ? path.join(paths.root, 'orphan-audit.jsonl')
        : path.join(runDir(runId, paths), 'audit.jsonl');
    if (!fs.existsSync(target)) return [];
    const raw = fs.readFileSync(target, 'utf-8');
    const events: AuditEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            events.push(JSON.parse(line) as AuditEvent);
        } catch {
            // skip malformed line
        }
    }
    return events;
}
