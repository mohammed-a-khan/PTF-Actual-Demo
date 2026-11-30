/**
 * Release readiness (go / no-go): one verdict from what the Studio already knows, each reason shown.
 *  - The quality gate on the latest run (Quality page).
 *  - The requirements in scope (a team's sprint, or all open ones): none failing; untested or unproved ones are risks.
 *  - Open bugs in the same scope: blocking severities (default 1 - Critical and 2 - High) stop the release.
 *  - Quarantined scenarios: their results are left out of the gate, so they are a risk.
 * A part that could not be read is "unknown" and never counted as passed.
 */
import type { CoverageRequirement, CoverageSummary } from '../ado/coverage';
import type { GateRule } from './quality';

export type ReleaseVerdict = 'go' | 'risks' | 'no-go';
export type CheckLevel = 'pass' | 'warn' | 'fail' | 'unknown';
export interface ReleaseItem { id?: number; title: string; url?: string; note?: string }
export interface ReleaseCheck { key: string; name: string; level: CheckLevel; detail: string; items?: ReleaseItem[] }
export interface OpenBug { id: number; title: string; state: string; severity?: string; priority?: number; url: string }
export interface ReleaseSettings { blockingSeverities: string[] }
export const DEFAULT_RELEASE: ReleaseSettings = { blockingSeverities: ['1 - Critical', '2 - High'] };

export interface ReleaseInput {
    scope: string;
    gate?: { ok: boolean; run: string | null; rules: GateRule[]; project?: string } | { error: string };
    coverage?: { requirements: CoverageRequirement[]; summary: CoverageSummary; capped?: boolean } | { error: string };
    bugs?: OpenBug[] | { error: string };
    quarantined?: number;
    settings?: ReleaseSettings;
    /** More signals: security checks, production monitors, application coverage (see signalChecks). */
    extra?: ReleaseCheck[];
}

/** The Studio's other signals as release checks (each only when it has data). */
export function signalChecks(s: {
    security?: { target: string; at: string; failed: boolean; failOn: string; counts: Record<string, number> } | null;
    monitors?: Array<{ name: string; enabled: boolean; ok: boolean | null; error?: string; uptime24?: number | null }>;
    coverage?: { at: string; percent: number; known: number; untestedFiles: number } | null;
}): ReleaseCheck[] {
    const out: ReleaseCheck[] = [];
    if (s.security) out.push({
        key: 'security', name: 'Security checks', level: s.security.failed ? 'fail' : (s.security.counts.medium ?? 0) + (s.security.counts.low ?? 0) ? 'warn' : 'pass',
        detail: `${s.security.failed ? `Failed the gate (${s.security.failOn} or worse)` : 'Passed the gate'} on ${s.security.target}: ${['high', 'medium', 'low'].map((k) => `${s.security!.counts[k] ?? 0} ${k}`).join(', ')}.`,
    });
    const mons = (s.monitors ?? []).filter((m) => m.enabled && m.ok !== null);
    if (mons.length) {
        const down = mons.filter((m) => m.ok === false);
        out.push({ key: 'monitors', name: 'Monitors up', level: down.length ? 'fail' : 'pass', detail: down.length ? `${n(down.length, 'monitor')} down now.` : `All ${n(mons.length, 'monitor')} up.`,
            items: mons.map((m) => ({ title: m.name, note: `${m.ok ? 'up' : `down: ${m.error ?? ''}`}${m.uptime24 !== undefined && m.uptime24 !== null ? `, ${m.uptime24}% in 24 h` : ''}` })) });
    }
    if (s.coverage) out.push({ key: 'app-coverage', name: 'Application code run by tests', level: s.coverage.percent < 50 ? 'warn' : 'pass',
        detail: `${s.coverage.percent}% of ${s.coverage.known} lines${s.coverage.untestedFiles ? `; ${n(s.coverage.untestedFiles, 'file')} no test runs` : ''}.` });
    return out;
}

const n = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
const isErr = (v: unknown): v is { error: string } => !!v && typeof v === 'object' && 'error' in (v as object);
/** "2 - High", "2", "High" all match "2 - High". */
export function severityMatches(sev: string | undefined, list: string[]): boolean {
    if (!sev) return false;
    const parts = (v: string) => { const m = /^\s*(\d+)\s*(?:-\s*(.*))?$/.exec(v); return m ? { num: m[1], word: (m[2] ?? '').trim().toLowerCase() } : { num: '', word: v.trim().toLowerCase() }; };
    const a = parts(sev);
    return list.some((x) => { const b = parts(x); return (!!a.num && a.num === b.num) || (!!a.word && a.word === b.word); });
}

export function releaseReadiness(input: ReleaseInput): { verdict: ReleaseVerdict; checks: ReleaseCheck[]; markdown: string } {
    const settings = input.settings ?? DEFAULT_RELEASE;
    const checks: ReleaseCheck[] = [];

    // 1. Quality gate
    const g = input.gate;
    if (!g) checks.push({ key: 'gate', name: 'Quality gate', level: 'unknown', detail: 'No test runs to judge.' });
    else if (isErr(g)) checks.push({ key: 'gate', name: 'Quality gate', level: 'unknown', detail: `Could not be read: ${g.error}` });
    else if (!g.run) checks.push({ key: 'gate', name: 'Quality gate', level: 'unknown', detail: 'No test runs yet.' });
    else checks.push({
        key: 'gate', name: `Quality gate${g.project ? ` (${g.project})` : ''}`, level: g.ok ? 'pass' : 'fail',
        detail: g.ok ? `Passed on run ${g.run}.` : `Failed on run ${g.run}: ${g.rules.filter((r) => !r.ok).map((r) => r.name).join(', ')}.`,
        items: g.rules.map((r) => ({ title: r.name, note: `${r.ok ? 'passed' : 'failed'}: ${r.detail}` })),
    });

    // 2. Requirements
    const c = input.coverage;
    if (!c) checks.push({ key: 'reqs', name: 'Requirements', level: 'unknown', detail: 'Not read.' });
    else if (isErr(c)) checks.push({ key: 'reqs', name: 'Requirements', level: 'unknown', detail: `Could not be read: ${c.error}` });
    else {
        const by = (st: CoverageRequirement['status']) => c.requirements.filter((r) => r.status === st);
        const failing = by('failing'), untested = by('no-tests'), unproved = [...by('partial'), ...by('not-run')];
        const item = (r: CoverageRequirement, note: string): ReleaseItem => ({ id: r.id, title: r.title, url: r.url, note });
        const capped = c.capped ? ' (only the first requirements were read: narrow the scope)' : '';
        if (!c.requirements.length) checks.push({ key: 'reqs', name: 'Requirements', level: 'unknown', detail: `No requirements in scope${capped}.` });
        else {
            checks.push({
                key: 'reqs-failing', name: 'No failing requirements', level: failing.length ? 'fail' : 'pass',
                detail: failing.length ? `${n(failing.length, 'requirement')} of ${c.requirements.length} failing${capped}.` : `None of ${n(c.requirements.length, 'requirement')} failing${capped}.`,
                items: failing.map((r) => item(r, r.testCases.filter((t) => t.verdict === 'failed' || t.verdict === 'blocked').map((t) => `${t.id} ${t.verdict}`).join(', '))),
            });
            checks.push({
                key: 'reqs-tested', name: 'Every requirement has test cases', level: untested.length ? 'warn' : 'pass',
                detail: untested.length ? `${n(untested.length, 'requirement')} with no test case.` : 'All have test cases.',
                items: untested.map((r) => item(r, 'no test case')),
            });
            checks.push({
                key: 'reqs-proved', name: 'Every test case has a result', level: unproved.length ? 'warn' : 'pass',
                detail: unproved.length ? `${n(unproved.length, 'requirement')} with test cases not run yet.` : 'All have results.',
                items: unproved.map((r) => item(r, `${r.testCases.filter((t) => t.verdict === 'passed').length}/${r.testCases.length} passed`)),
            });
        }
    }

    // 3. Bugs
    const b = input.bugs;
    if (!b) checks.push({ key: 'bugs', name: 'Open bugs', level: 'unknown', detail: 'Not read.' });
    else if (isErr(b)) checks.push({ key: 'bugs', name: 'Open bugs', level: 'unknown', detail: `Could not be read: ${b.error}` });
    else {
        const blocking = b.filter((x) => severityMatches(x.severity, settings.blockingSeverities));
        checks.push({
            key: 'bugs', name: `No open ${settings.blockingSeverities.join(' or ')} bugs`, level: blocking.length ? 'fail' : 'pass',
            detail: `${blocking.length ? `${n(blocking.length, 'blocking bug')} open` : 'None blocking'}${b.length - blocking.length ? `; ${b.length - blocking.length} other open` : ''}.`,
            items: blocking.map((x) => ({ id: x.id, title: x.title, url: x.url, note: `${x.severity ?? 'no severity'}, ${x.state}` })),
        });
    }

    // 4. Quarantine
    if (input.quarantined) checks.push({ key: 'quarantine', name: 'No quarantined scenarios', level: 'warn', detail: `${n(input.quarantined, 'scenario')} quarantined: left out of the gate.` });

    // 5. The other signals (security, monitors, application coverage)
    checks.push(...(input.extra ?? []));

    const verdict: ReleaseVerdict = checks.some((x) => x.level === 'fail') ? 'no-go' : checks.some((x) => x.level !== 'pass') ? 'risks' : 'go';
    const ICON: Record<CheckLevel, string> = { pass: '✅', warn: '⚠️', fail: '❌', unknown: '❔' };
    const md = [
        `## Release readiness: ${verdict === 'go' ? 'Go' : verdict === 'risks' ? 'Go with risks' : 'No-go'}`,
        '', `Scope: ${input.scope}`, '',
        ...checks.flatMap((x) => [
            `- ${ICON[x.level]} **${x.name}**: ${x.detail}`,
            ...(x.level === 'pass' ? [] : (x.items ?? []).slice(0, 15).map((i) => `  - ${i.id !== undefined ? `${i.id} ` : ''}${i.title}${i.note ? ` (${i.note})` : ''}`)),
        ]),
    ].join('\n');
    return { verdict, checks, markdown: md };
}
