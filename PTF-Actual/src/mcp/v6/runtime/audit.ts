import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AuditEvent } from './Primitive';

export function auditRoot(): string {
    return process.env.CS_QA_V6_HOME
        ? path.join(process.env.CS_QA_V6_HOME, 'audit')
        : path.join(os.homedir(), '.cs-qa', 'v5', 'audit');
}

/** Keys whose values never go into the audit log (a token passed as a tool input was written in plain text). */
const SECRET_KEY = /(^|_|-)(pat|token|password|passwd|pwd|secret|api_?key|apikey|authorization|cookie|private_?key|client_?secret)$/i;

/** A copy of a tool input with secret-looking values replaced (nested objects and arrays too). */
export function redactSecrets(v: unknown, depth = 0): unknown {
    if (depth > 8 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => redactSecrets(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = SECRET_KEY.test(k) && x !== undefined && x !== null && x !== '' ? '***' : typeof x === 'string' && /^ENCRYPTED:/.test(x) ? 'ENCRYPTED:***' : redactSecrets(x, depth + 1);
    }
    return out;
}

export async function appendAudit(event: AuditEvent): Promise<void> {
    event = { ...event, input: redactSecrets(event.input) };
    const dir = auditRoot();
    fs.mkdirSync(dir, { recursive: true });
    const day = new Date(event.ts).toISOString().slice(0, 10);
    const file = path.join(dir, `${day}.jsonl`);
    fs.appendFileSync(file, JSON.stringify(event) + '\n', 'utf-8');
}
