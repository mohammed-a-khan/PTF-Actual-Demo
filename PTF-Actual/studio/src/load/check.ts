/**
 * "Check user path" (as NeoLoad's "Check Virtual User"): one virtual user runs the user path once — its Init,
 * Actions and End, or its requests in order; a browser path's steps — with the scenario's first test data row, and
 * every request is shown in full: what was sent (the values filled in, and where each came from), what came back,
 * each validation, each value saved for later requests. Think time is skipped (said in the result). Nothing is
 * measured as load; secrets are masked.
 */
import { performance } from 'perf_hooks';
import type { Connection } from '../core/network';
import { apiUserPath, masker, type EngineInput, type Outcome, type PopulationInput, type TraceStep } from './engine';
import { browserUserPath } from './browserPath';
import { PathShared } from './logic';
import { isMeasurement } from './metrics';

export interface CheckStep extends Partial<TraceStep> {
    /** request: an HTTP / SQL / messaging request; transaction: a named group of the logic; step: a browser step. */
    kind: 'request' | 'transaction' | 'step';
    id: string; name: string; ms: number; ok: boolean; error?: string;
    /** Web Vitals the browser measured on this step's page (CLS as the shift score, not ×1000). */
    vitals?: Array<{ metric: 'lcp' | 'fcp' | 'ttfb' | 'inp' | 'cls'; value: number }>;
}
export interface CheckResult {
    ok: boolean; path: string; durationMs: number; steps: CheckStep[];
    /** The test data row the user got (masked), and how many rows there are. */
    row: Record<string, string> | null; rows: number;
    notes: string[];
}

type PathInput = Pick<PopulationInput, 'collection' | 'requests' | 'values' | 'secrets' | 'browser' | 'logic'>;

export async function checkUserPath(input: Omit<EngineInput, 'connection'> & { populations?: PopulationInput[] }, o: { connection?: Connection; timeoutMs: number; readFile?: (rel: string) => Buffer; population?: string; limitMs?: number }): Promise<CheckResult> {
    const pop = o.population ? input.populations?.find((p) => p.name === o.population) : undefined;
    if (o.population && !pop) throw new Error(`No user path named ${o.population}.`);
    const path: PathInput = pop ?? { ...input, logic: input.scenario.logic };
    const label = pop?.name ?? input.scenario.mainName?.trim() ?? 'Main';
    const mask = masker(path.secrets ?? []);
    const row0 = input.rows[0] ?? null;
    const steps: CheckStep[] = [];
    const notes: string[] = [];
    let thinks = 0;
    const t0 = performance.now();
    const pending = new Map<string, CheckStep>();
    const trace = (t: TraceStep) => { const s: CheckStep = { kind: 'request', ms: 0, ok: !t.error, ...t }; steps.push(s); pending.set(t.id, s); };
    const shared = new PathShared(() => 1, () => false);
    const up = path.browser
        ? browserUserPath(path.browser.def, { projectRoot: path.browser.projectRoot, headless: true, timeout: o.timeoutMs, row: () => row0 ?? {}, ...(path.browser.env ? { env: path.browser.env } : {}) })
        : apiUserPath({ collection: path.collection as never, requests: path.requests, values: path.values, connection: o.connection, timeout: o.timeoutMs, row: () => row0 ?? {}, readFile: o.readFile, secrets: path.secrets, projectRoot: input.projectRoot, environment: input.environment, logic: path.logic, shared, sleep: async () => undefined, trace } as never);
    const measure = async (id: string, name: string, fn: (timed: (t: unknown) => void) => Promise<Outcome>): Promise<string | null> => {
        const s0 = performance.now();
        let out: Outcome;
        try { out = await fn(() => undefined); } catch (e) { out = (e as Error).message; }
        const ms = Math.round((performance.now() - s0) * 10) / 10;
        const error = out === null ? null : typeof out === 'string' ? out : out.error;
        const traced = pending.get(id);
        if (traced) { traced.ms = ms; pending.delete(id); }
        else steps.push({ kind: id.startsWith('tx:') ? 'transaction' : path.browser ? 'step' : 'request', id, name, ms, ok: !error, ...(error ? { error: mask.text(error) } : {}) });
        return error ? mask.text(error) : null;
    };
    const pause = async () => { thinks++; };
    // A Web Vital belongs to the page of the step just run: shown with it, not as a step of its own.
    const report = (id: string, name: string, ms: number) => {
        const m = /cwv:(lcp|fcp|ttfb|inp|cls):/.exec(id);
        if (isMeasurement(id) && m) {
            const metric = m[1] as NonNullable<CheckStep['vitals']>[number]['metric'];
            const at = id.slice(id.indexOf(m[0]) + m[0].length);
            const owner = [...steps].reverse().find((x) => x.kind !== 'transaction' && (x.name === at || x.name.endsWith(at))) ?? [...steps].reverse().find((x) => x.kind !== 'transaction');
            const value = metric === 'cls' ? Math.round(ms) / 1000 : Math.round(ms);
            if (owner) (owner.vitals ??= []).push({ metric, value });
            else steps.push({ kind: 'step', id, name, ms: value, ok: true, vitals: [{ metric, value }] });
            return;
        }
        steps.push({ kind: 'step', id, name, ms: Math.round(ms * 10) / 10, ok: true });
    };
    const limit = new Promise<'timeout'>((r) => { const t = setTimeout(() => r('timeout'), o.limitMs ?? 5 * 60_000); t.unref?.(); });
    let session: Awaited<ReturnType<typeof up.start>> | null = null;
    try {
        const run = (async () => {
            session = await up.start(0);
            await session.iteration(measure as never, pause, () => false, report);
            await session.finish?.(measure as never, pause);
            return 'done' as const;
        })();
        if (await Promise.race([run, limit]) === 'timeout') notes.push(`Stopped after ${Math.round((o.limitMs ?? 300_000) / 1000)} s.`);
    } catch (e) { steps.push({ kind: 'step', id: '_error', name: 'The user path could not run', ms: 0, ok: false, error: mask.text((e as Error).message.split('\n')[0]) }); }
    finally {
        try { await (session as { close?: () => Promise<void> } | null)?.close?.(); } catch { /* gone */ }
        try { await up.dispose(); } catch { /* gone */ }
    }
    if (thinks) notes.push(`Think time skipped ${thinks} time${thinks === 1 ? '' : 's'} (a check runs the path without pauses; the load test keeps them).`);
    if (!row0 && input.scenario.data) notes.push('The test data has no rows.');
    const reqSteps = steps.filter((s) => s.kind !== 'transaction');
    return {
        ok: reqSteps.length > 0 && steps.every((s) => s.ok), path: label, durationMs: Math.round(performance.now() - t0), steps,
        row: row0 ? Object.fromEntries(Object.entries(row0).map(([k, v]) => [k, mask.text(String(v))])) : null, rows: input.rows.length, notes,
    };
}
