/**
 * The phases of a load run, interval by interval (the service-level intervals), each with why it got its label:
 *   ramp-up / ramp-down   the users rising / falling;
 *   steady                the load and the response times holding;
 *   slowing down          response times (p95) well above the run's steady level at the same load;
 *   saturated             more users, but throughput no longer follows and response times climb (capacity reached);
 *   error burst           the error rate well above the run's own level;
 *   recovered             back near the steady level after one of the above.
 * Worked out from the numbers (no AI service needed); the Studio's assistant can word the story from them.
 */
import type { RunResult } from './engine';

export type PhaseLabel = 'ramp-up' | 'ramp-down' | 'steady' | 'slowing down' | 'saturated' | 'error burst' | 'recovered';
export interface Phase { from: number; to: number; label: PhaseLabel; users: number; p95: number; errorRate: number; throughput: number; why: string }

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };
const r1 = (x: number) => Math.round(x * 10) / 10;
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function runPhases(r: Pick<RunResult, 'intervals' | 'timeline'>): Phase[] {
    const ivs = (r.intervals ?? []).filter((i) => i.total.count > 0);
    if (!ivs.length) return [];
    // The users in each interval: the average of its seconds.
    const usersIn = (t0: number, t1: number) => { const xs = r.timeline.filter((s) => s.t >= t0 && s.t < t1).map((s) => s.users); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; };
    const rows = ivs.map((i) => ({ from: i.t0, to: i.t1, users: usersIn(i.t0, i.t1), p95: i.total.p95, errorRate: i.total.errorRate, throughput: i.total.throughput }));
    const maxUsers = Math.max(...rows.map((x) => x.users));
    // The steady level: intervals at (near) the most users; their median p95 and error rate.
    const atLoad = rows.filter((x) => x.users >= maxUsers * 0.9);
    // The faster half of those: a slow stretch must not raise the level it is compared with.
    const lower = (xs: number[]) => [...xs].sort((a, b) => a - b).slice(0, Math.max(1, Math.ceil(xs.length / 2)));
    const baseP95 = Math.max(1, median(lower((atLoad.length ? atLoad : rows).map((x) => x.p95))));
    const baseErr = median((atLoad.length ? atLoad : rows).map((x) => x.errorRate));
    const out: Phase[] = [];
    let wasBad = false;
    rows.forEach((x, k) => {
        const prev = rows[k - 1];
        // The first interval below the most users is the start of the ramp-up.
        const usersUp = prev ? x.users > prev.users * 1.1 + 0.5 : x.users < maxUsers * 0.9;
        const usersDown = prev && x.users < prev.users * 0.9 - 0.5;
        const errBad = x.errorRate > Math.max(1, baseErr * 3);
        const slow = x.p95 > baseP95 * 1.5;
        const throughputFlat = prev && prev.throughput > 0 && x.throughput < prev.throughput * (1 + (x.users / Math.max(prev.users, 1) - 1) / 3);
        let label: PhaseLabel, why: string;
        if (errBad) { label = 'error burst'; why = `${r1(x.errorRate)}% errors, against ${r1(baseErr)}% at the run's steady level`; }
        else if (usersUp && throughputFlat && prev!.p95 > 0 && x.p95 > prev!.p95 * 1.3) { label = 'saturated'; why = `users ${Math.round(prev!.users)} → ${Math.round(x.users)}, throughput ${r1(prev!.throughput)} → ${r1(x.throughput)}/s, p95 ${Math.round(prev!.p95)} → ${Math.round(x.p95)} ms: more users, no more work done`; }
        else if (usersUp) { label = 'ramp-up'; why = `users ${Math.round(prev ? prev.users : 0)} → ${Math.round(x.users)}`; }
        else if (usersDown) { label = 'ramp-down'; why = `users ${Math.round(prev!.users)} → ${Math.round(x.users)}`; }
        else if (slow) { label = 'slowing down'; why = `p95 ${Math.round(x.p95)} ms, ${r1(x.p95 / baseP95)}× the steady ${Math.round(baseP95)} ms at about the same load`; }
        else if (wasBad) { label = 'recovered'; why = `p95 ${Math.round(x.p95)} ms and ${r1(x.errorRate)}% errors, back near the steady level`; }
        else { label = 'steady'; why = `about ${Math.round(x.users)} users, p95 ${Math.round(x.p95)} ms, ${r1(x.errorRate)}% errors`; }
        wasBad = label === 'error burst' || label === 'slowing down' || label === 'saturated' ? true : label === 'recovered' ? false : wasBad;
        const ph: Phase = { from: x.from, to: x.to, label, users: Math.round(x.users), p95: Math.round(x.p95), errorRate: r1(x.errorRate), throughput: r1(x.throughput), why };
        const last = out[out.length - 1];
        // The same label in a row is one phase (its numbers: the worst of it, its first reason).
        if (last && last.label === label && last.to === ph.from) {
            last.to = ph.to; last.p95 = Math.max(last.p95, ph.p95); last.errorRate = Math.max(last.errorRate, ph.errorRate); last.users = Math.max(last.users, ph.users);
            // A ramp says where it went from and to.
            if (label === 'ramp-up' || label === 'ramp-down') last.why = last.why.replace(/→ \d+$/, `→ ${Math.round(x.users)}`);
        }
        else out.push(ph);
    });
    return out;
}

/** The phases told in a few sentences (what the assistant improves on when it is there). */
export function phasesStory(phases: Phase[]): string {
    if (!phases.length) return 'The run has no intervals to read.';
    const bad = phases.filter((p) => p.label === 'error burst' || p.label === 'slowing down' || p.label === 'saturated');
    const parts = phases.map((p) => `${mmss(p.from)}–${mmss(p.to)} ${p.label} (${p.why})`);
    const verdict = !bad.length ? 'The system held its response times and error rate through the run.'
        : `It got into trouble ${bad.length === 1 ? 'once' : `${bad.length} times`}: first ${bad[0].label} at ${mmss(bad[0].from)} with about ${bad[0].users} users.`;
    return `${verdict} Phases: ${parts.join('; ')}.`;
}

export const PHASES_INSTRUCTIONS = `You are a performance engineer explaining one load-test run to a team.
You get its phases (interval by interval, each with why it got its label), the run's findings (anomalies, capacity, likely causes), its slowest requests and the server monitors that moved with the response times.
Write 4 to 7 short sentences in plain words: what the load was, when and at how many users the system changed behaviour, what most likely caused it (only from the evidence given; say how sure you are), and what to look at or try next.
Use the times as m:ss and the numbers as given. No headings, no lists, no code.`;
