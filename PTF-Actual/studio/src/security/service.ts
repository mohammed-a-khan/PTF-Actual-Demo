/**
 * The Studio's security scans: started from the Security screen (or an agent), run in the background, kept on
 * this computer (the last 50, in the repository's .git/cs-studio/security), with the team's settings and accepted
 * risks committed in .cs-studio/security.json (so the pipeline and every Studio of the team read them).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { AcceptedRisk, Exchange, SecurityFinding, Severity } from './passive';
import { markAccepted, passiveScan, RULES, SEVERITIES } from './passive';
import type { SecurityScan } from './report';
import { scanSummary } from './report';

export const SETTINGS_PATH = '.cs-studio/security.json';
export interface SecuritySettings {
    /** Rules switched off for this repository. */
    disabled: string[];
    /** The gate: a scan fails at this severity or worse. */
    failOn: Severity | 'none';
    /** ZAP's API, when the team has one, and the secret (Studio secret or {env:NAME}) with its API key. */
    zap?: { api: string; key?: string };
    accepted: AcceptedRisk[];
}
const DEFAULTS: SecuritySettings = { disabled: [], failOn: 'high', accepted: [] };

export function readSettings(repoRoot: string): SecuritySettings {
    try {
        const j = JSON.parse(fs.readFileSync(path.join(repoRoot, SETTINGS_PATH), 'utf8')) as Partial<SecuritySettings>;
        return {
            disabled: Array.isArray(j.disabled) ? j.disabled.filter((x) => typeof x === 'string') : [],
            failOn: (SEVERITIES as string[]).includes(String(j.failOn)) || j.failOn === 'none' ? j.failOn as SecuritySettings['failOn'] : 'high',
            ...(j.zap && typeof j.zap.api === 'string' ? { zap: { api: j.zap.api, ...(typeof j.zap.key === 'string' ? { key: j.zap.key } : {}) } } : {}),
            accepted: Array.isArray(j.accepted) ? j.accepted.filter((a) => a && typeof a.rule === 'string' && typeof a.origin === 'string') : [],
        };
    } catch { return { ...DEFAULTS, accepted: [] }; }
}
export function writeSettings(repoRoot: string, s: SecuritySettings): void {
    const f = path.join(repoRoot, SETTINGS_PATH);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `${JSON.stringify(s, null, 2)}\n`);
}

export type ScanSummaryRow = Omit<SecurityScan, 'findings' | 'pages' | 'problems'> & { counts: Record<Severity, number>; accepted: number; failed: boolean; findings: number; pages: number };

export class SecurityScans {
    private live = new Map<string, { scan: SecurityScan; abort: AbortController }>();
    constructor(private o: { dir: string; repoRoot: string; knownSecrets: () => string[]; log?: (action: string, summary: string) => void }) {}

    private file(id: string) { if (!/^[a-z0-9]+$/.test(id)) throw new Error('Unknown scan.'); return path.join(this.o.dir, `${id}.json`); }
    private keep(s: SecurityScan) {
        fs.mkdirSync(this.o.dir, { recursive: true });
        fs.writeFileSync(this.file(s.id), JSON.stringify(s));
        const files = fs.readdirSync(this.o.dir).filter((f) => f.endsWith('.json')).map((f) => ({ f, t: fs.statSync(path.join(this.o.dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
        for (const x of files.slice(50)) fs.rmSync(path.join(this.o.dir, x.f), { force: true });
    }

    get(id: string): SecurityScan | null {
        const l = this.live.get(id);
        const s = l ? l.scan : (() => { try { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')) as SecurityScan; } catch { return null; } })();
        // The team's accepted risks as they are now (accepted after the scan too).
        return s ? { ...s, findings: markAccepted(s.findings.map(({ accepted: _a, ...f }) => f), readSettings(this.o.repoRoot).accepted) } : null;
    }

    list(project?: string): ScanSummaryRow[] {
        const ids = new Set<string>([...this.live.keys()]);
        try { for (const f of fs.readdirSync(this.o.dir)) if (f.endsWith('.json')) ids.add(f.slice(0, -5)); } catch { /* none yet */ }
        return [...ids].map((id) => this.get(id)).filter((s): s is SecurityScan => !!s && (!project || s.project === project))
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .map((s) => { const { findings, pages, problems: _p, ...rest } = s; const sum = scanSummary(s); return { ...rest, ...sum, findings: findings.length, pages: pages?.length ?? 0 }; });
    }

    remove(id: string) { if (this.live.has(id)) throw new Error('The scan is running: stop it first.'); fs.rmSync(this.file(id), { force: true }); }
    stop(id: string) { const l = this.live.get(id); if (!l) throw new Error('The scan is not running.'); l.abort.abort(); }

    /**
     * Starts a scan: `read` brings the exchanges (or ZAP's findings); the passive checks read them, and the
     * team's switched-off rules and accepted risks are applied.
     */
    start(head: { project: string; kind: SecurityScan['kind']; target: string; failOn?: SecurityScan['failOn'] },
        read: (ctl: { signal: AbortSignal; progress: (t: string) => void }) => Promise<{ exchanges?: Exchange[]; findings?: SecurityFinding[]; pages?: string[]; problems?: Array<{ url: string; error: string }> }>): SecurityScan {
        const settings = readSettings(this.o.repoRoot);
        const scan: SecurityScan = { id: crypto.randomBytes(6).toString('hex').replace(/[^a-z0-9]/g, 'a'), project: head.project, kind: head.kind, target: head.target, startedAt: new Date().toISOString(), state: 'running', requests: 0, findings: [], failOn: head.failOn ?? settings.failOn };
        const abort = new AbortController();
        this.live.set(scan.id, { scan, abort });
        void (async () => {
            try {
                const r = await read({ signal: abort.signal, progress: (t) => { scan.progress = t; } });
                const passive = r.exchanges ? passiveScan(r.exchanges, { knownSecrets: this.o.knownSecrets(), disabled: settings.disabled }) : [];
                scan.findings = [...(r.findings ?? []).filter((f) => !settings.disabled.includes(f.rule)), ...passive];
                const rank = (s: Severity) => SEVERITIES.indexOf(s);
                scan.findings.sort((a, b) => rank(a.severity) - rank(b.severity) || a.title.localeCompare(b.title));
                scan.requests = r.exchanges?.length ?? scan.requests;
                if (r.pages) scan.pages = r.pages;
                if (r.problems?.length) scan.problems = r.problems.slice(0, 200);
                scan.state = abort.signal.aborted ? 'stopped' : 'finished';
            } catch (e) {
                scan.state = abort.signal.aborted ? 'stopped' : 'failed';
                scan.error = (e as Error).message.split('\n')[0];
            }
            scan.endedAt = new Date().toISOString();
            delete scan.progress;
            try { this.keep(scan); } catch { /* shown while the Studio runs */ }
            this.live.delete(scan.id);
            const sum = scanSummary({ ...scan, findings: markAccepted(scan.findings, settings.accepted) });
            this.o.log?.('security.scan', `Security checks of ${scan.target}: ${scan.state}${scan.state === 'finished' ? `, ${SEVERITIES.map((v) => `${sum.counts[v]} ${v}`).join(', ')}` : ''}`);
        })();
        return scan;
    }

    /** For tests: wait until a scan ends. */
    async done(id: string, timeoutMs = 60_000): Promise<SecurityScan> {
        const t0 = Date.now();
        while (this.live.has(id)) { if (Date.now() - t0 > timeoutMs) throw new Error('The scan did not end in time.'); await new Promise((r) => setTimeout(r, 50)); }
        return this.get(id)!;
    }
}

export const ruleList = () => Object.entries(RULES).map(([id, r]) => ({ id, ...r }));
