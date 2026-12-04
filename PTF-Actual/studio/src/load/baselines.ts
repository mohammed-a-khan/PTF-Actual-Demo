/**
 * Industry-standard baselines, applied by default to every new load scenario (changeable, and put back with one
 * click). Each level says where it comes from: a standard (Google Web Vitals, Apdex, TPC-C), a well-known published
 * example (Google SRE, AWS / Azure Well-Architected, Grafana k6), or a rule of thumb where no standard exists (a
 * single SQL statement). Researched December 2026; the sources are listed in BASELINE_SOURCES.
 *
 * No browser or Node imports: the screens use this file too.
 */

export type BaselineKind = 'api' | 'browser' | 'db';
export const BASELINE_VERSION = '2026.12';

type Sla = { target: string; basis: string; avg?: number; p75?: number; p90?: number; p95?: number; p99?: number; errorRate?: number; warn?: { avg?: number; p75?: number; p90?: number; p95?: number; p99?: number; errorRate?: number } };

export interface Baseline {
    kind: BaselineKind;
    label: string;
    thinkTime: { min: number; max: number };
    pacing: number;
    timeout: number;
    policy: { type: 'ramp'; users: number; duration: number; rampUp: number; rampDown: number };
    slas: Sla[];
    stopOnErrorRate: number;
    /** One line per setting: why this value (shown in the editor). */
    why: Array<{ what: string; value: string; basis: string; evidence: 'standard' | 'published example' | 'rule of thumb' }>;
}

// Ramp-up about 10% of the run (k6: 5–15%), steady state 30 minutes (15 minutes at least), ramp-down as long as the ramp-up.
const POLICY = (users: number) => ({ type: 'ramp' as const, users, duration: 1800, rampUp: 180, rampDown: 180 });

export const BASELINES: Record<BaselineKind, Baseline> = {
    api: {
        kind: 'api', label: 'API / browser–server protocol users',
        thinkTime: { min: 1000, max: 1000 }, pacing: 0, timeout: 60_000, policy: POLICY(10), stopOnErrorRate: 90,
        slas: [
            { target: '*', basis: 'Industry baseline: p95 under 1 s (warning 500 ms) — Apdex T = 0.5 s; k6 / AWS examples', p95: 1000, warn: { p95: 500 } },
            { target: '*', basis: 'Industry baseline: p99 under 2 s (warning 1 s) — Apdex frustrated from 4T; Google SRE workbook 99% < 900 ms', p99: 2000, warn: { p99: 1000 } },
            { target: '*', basis: 'Industry baseline: errors under 1% (warning 0.1%) — k6 http_req_failed < 1%, Azure Well-Architected 1% budget, 99.9% availability', errorRate: 1, warn: { errorRate: 0.1 } },
        ],
        why: [
            { what: 'Response time p95', value: 'warning 500 ms · fails over 1 s', basis: 'Apdex T = 0.5 s (satisfied); k6 and AWS load-testing examples', evidence: 'published example' },
            { what: 'Response time p99', value: 'warning 1 s · fails over 2 s', basis: 'Apdex "frustrated" starts at 4T = 2 s; Google SRE workbook example 99% < 900 ms', evidence: 'standard' },
            { what: 'Error rate', value: 'warning 0.1% · fails over 1%', basis: 'k6 http_req_failed rate < 0.01; Azure Well-Architected 1% failed requests; 99.9% availability = 0.1%', evidence: 'published example' },
            { what: 'Think time', value: '1 s between requests', basis: 'k6 load-test guide (sleep 1 s); recorded pauses are used instead when the path has them', evidence: 'published example' },
            { what: 'Load shape', value: '10 users · ramp-up 3 min · steady 30 min · ramp-down 3 min', basis: 'k6: ramp-up 5–15% of the run, steady state at least 5× the ramp-up; 15–20 min minimum steady state', evidence: 'published example' },
            { what: 'Request timeout', value: '60 s', basis: 'k6 default HTTP timeout', evidence: 'published example' },
            { what: 'Stop early', value: 'when errors exceed 90%', basis: 'Azure Load Testing default auto-stop (90% errors over 60 s): a broken test stops instead of running on', evidence: 'published example' },
        ],
    },
    browser: {
        kind: 'browser', label: 'Real-browser users',
        thinkTime: { min: 3000, max: 10000 }, pacing: 0, timeout: 60_000, policy: POLICY(5), stopOnErrorRate: 90,
        slas: [
            { target: '*', basis: 'Industry baseline: step p95 under 5 s (warning 3 s) — Google RAIL load ≤ 5 s', p95: 5000, warn: { p95: 3000 } },
            { target: '*', basis: 'Industry baseline: step errors under 2% (warning 1%)', errorRate: 2, warn: { errorRate: 1 } },
            { target: 'cwv:lcp:*', basis: 'Google Core Web Vitals: LCP good ≤ 2.5 s, poor > 4 s, at the 75th percentile', p75: 4000, warn: { p75: 2500 } },
            { target: 'cwv:inp:*', basis: 'Google Core Web Vitals: INP good ≤ 200 ms, poor > 500 ms, at the 75th percentile', p75: 500, warn: { p75: 200 } },
            { target: 'cwv:cls:*', basis: 'Google Core Web Vitals: CLS good ≤ 0.1, poor > 0.25, at the 75th percentile (measured ×1000)', p75: 250, warn: { p75: 100 } },
            { target: 'cwv:fcp:*', basis: 'Google Web Vitals: FCP good ≤ 1.8 s, poor > 3 s, at the 75th percentile', p75: 3000, warn: { p75: 1800 } },
            { target: 'cwv:ttfb:*', basis: 'Google Web Vitals: TTFB good ≤ 0.8 s, poor > 1.8 s, at the 75th percentile', p75: 1800, warn: { p75: 800 } },
        ],
        why: [
            { what: 'LCP, INP, CLS (Core Web Vitals)', value: '"good" = warning level, "poor" = fails; at p75', basis: 'Google Core Web Vitals thresholds, assessed at the 75th percentile', evidence: 'standard' },
            { what: 'FCP, TTFB', value: 'FCP 1.8 s / 3 s · TTFB 0.8 s / 1.8 s at p75', basis: 'Google Web Vitals (supporting metrics)', evidence: 'standard' },
            { what: 'Step time p95', value: 'warning 3 s · fails over 5 s', basis: 'Google RAIL: a page loads and is interactive within 5 s', evidence: 'standard' },
            { what: 'Step errors', value: 'warning 1% · fails over 2%', basis: 'No standard for browser steps', evidence: 'rule of thumb' },
            { what: 'Think time', value: '3–10 s random', basis: 'Realistic reading time; TPC-C means 5–12 s; zero think time overstates the load', evidence: 'rule of thumb' },
            { what: 'Load shape', value: '5 users · ramp-up 3 min · steady 30 min · ramp-down 3 min', basis: 'k6 ramp and steady-state guidance; browsers are heavy, so fewer users per computer', evidence: 'published example' },
            { what: 'Timeout', value: '60 s', basis: 'k6 default; browser navigation default', evidence: 'published example' },
        ],
    },
    db: {
        kind: 'db', label: 'Database users',
        thinkTime: { min: 0, max: 1000 }, pacing: 0, timeout: 60_000, policy: POLICY(10), stopOnErrorRate: 90,
        slas: [
            { target: '*', basis: 'Industry baseline: statement p95 under 150 ms (warning 50 ms) — Azure Well-Architected 150 ms DB budget (rule of thumb: no standard for one statement)', p95: 150, warn: { p95: 50 } },
            { target: '*', basis: 'Rule of thumb: statement p99 under 500 ms (warning 200 ms)', p99: 500, warn: { p99: 200 } },
            { target: '*', basis: 'Industry baseline: errors (deadlocks, timeouts) under 1% (warning 0.1%)', errorRate: 1, warn: { errorRate: 0.1 } },
        ],
        why: [
            { what: 'Statement time p95', value: 'warning 50 ms · fails over 150 ms', basis: 'Azure Well-Architected example budget of 150 ms for database queries; no standard exists for a single statement', evidence: 'rule of thumb' },
            { what: 'Statement time p99', value: 'warning 200 ms · fails over 500 ms', basis: 'No standard exists', evidence: 'rule of thumb' },
            { what: 'Stored procedures / business transactions', value: 'raise to 1 s / 5 s (p90) for heavy procedures', basis: 'TPC-C: 90% of business transactions within 5 s', evidence: 'standard' },
            { what: 'Error rate', value: 'warning 0.1% · fails over 1%', basis: 'As for APIs', evidence: 'published example' },
            { what: 'Think time', value: '0–1 s', basis: 'Application connection traffic', evidence: 'rule of thumb' },
            { what: 'Load shape', value: '10 users · ramp-up 3 min · steady 30 min', basis: 'k6 ramp and steady-state guidance', evidence: 'published example' },
        ],
    },
};

export const BASELINE_SOURCES: Array<{ name: string; url: string }> = [
    { name: 'Google Core Web Vitals (web.dev/articles/vitals)', url: 'https://web.dev/articles/vitals' },
    { name: 'Google RAIL model', url: 'https://web.dev/articles/rail' },
    { name: 'Apdex (satisfied ≤ T, tolerating ≤ 4T)', url: 'https://www.apdex.org/' },
    { name: 'Google SRE workbook: implementing SLOs', url: 'https://sre.google/workbook/implementing-slos/' },
    { name: 'AWS: defining success for load tests', url: 'https://docs.aws.amazon.com/solutions/latest/performance-testing/defining-success.html' },
    { name: 'Azure Well-Architected PE:06 performance testing', url: 'https://learn.microsoft.com/en-us/azure/well-architected/performance-efficiency/performance-test' },
    { name: 'Grafana k6 thresholds and load-testing guide', url: 'https://grafana.com/docs/k6/latest/using-k6/thresholds/' },
    { name: 'TPC-C specification (transaction response times)', url: 'https://www.tpc.org/TPC_Documents_Current_Versions/pdf/tpc-c_v5.11.0.pdf' },
];

/** The scenario settings of a baseline (what a new scenario starts with). */
export function baselineSettings(kind: BaselineKind) {
    const b = BASELINES[kind];
    return {
        thinkTime: { ...b.thinkTime }, pacing: b.pacing, timeout: b.timeout, policy: { ...b.policy },
        slas: b.slas.map((x) => JSON.parse(JSON.stringify(x))), stopOnErrorRate: b.stopOnErrorRate,
        baseline: { kind, version: BASELINE_VERSION },
    };
}

/** Which baseline settings a scenario no longer follows (none: it is on the baseline). */
export function baselineChanges(sc: { thinkTime: { min: number; max: number }; pacing: number; timeout: number; slas: unknown[]; stopOnErrorRate?: number; policy: unknown; baseline?: { kind: BaselineKind } }): string[] {
    if (!sc.baseline) return [];
    const b = baselineSettings(sc.baseline.kind);
    const out: string[] = [];
    const same = (a: unknown, c: unknown) => JSON.stringify(a) === JSON.stringify(c);
    if (!same(sc.slas, b.slas)) out.push('service levels');
    if (!same(sc.thinkTime, b.thinkTime) || sc.pacing !== b.pacing) out.push('think time');
    if (sc.timeout !== b.timeout) out.push('timeout');
    if ((sc.stopOnErrorRate ?? null) !== b.stopOnErrorRate) out.push('stop early');
    return out;
}
