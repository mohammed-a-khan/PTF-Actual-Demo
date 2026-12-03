/**
 * A browser–server protocol capture (a recording's or a BDD run's HTTP, saved as a collection) made into a load scenario
 * that is ready to run: the collection's requests in order, each with the pause the browser left after it as its think
 * time (±20%), so the users keep the recorded pace. Saved under the project's load folder, shown in Load scenarios.
 */
import { api, ApiCollectionDef, LoadScenarioDef } from './api';

type Item = ApiCollectionDef['items'][number];

/** The collection's requests in order, with their recorded pauses. */
function requestsOf(items: Item[]): Array<{ id: string; recordedThinkMs?: number }> {
    const out: Array<{ id: string; recordedThinkMs?: number }> = [];
    const walk = (list: Item[]) => { for (const it of list) { if (it.kind === 'folder') walk(it.items as Item[]); else out.push({ id: it.id, ...(it.recordedThinkMs !== undefined ? { recordedThinkMs: it.recordedThinkMs } : {}) }); } };
    walk(items);
    return out;
}

export function protocolScenario(name: string, collectionFile: string, c: ApiCollectionDef): { scenario: LoadScenarioDef; recordedThinks: number } {
    const reqs = requestsOf(c.items);
    const recordedThinks = reqs.filter((r) => r.recordedThinkMs !== undefined).length;
    const scenario: LoadScenarioDef = {
        format: 'cs-studio-load/1', name, collection: collectionFile, requests: [],
        description: 'Browser–server protocol load: the HTTP a browser exchanged with the server, replayed by lightweight users (no real browser each). Server-side load, not a UI test.',
        // A request without a recorded pause uses this.
        thinkTime: { min: 1000, max: 3000 }, pacing: 0, timeout: 30_000,
        policy: { type: 'ramp', users: 10, duration: 300, rampUp: 60, rampDown: 30 },
        slas: [{ target: '*', p95: 1000, errorRate: 1 }],
        ...(recordedThinks ? { logic: { actions: reqs.map((r) => ({ kind: 'request' as const, id: r.id, ...(r.recordedThinkMs !== undefined ? { think: { min: Math.round(r.recordedThinkMs * 0.8), max: Math.round(r.recordedThinkMs * 1.2) } } : {}) })) } } : {}),
    };
    return { scenario, recordedThinks };
}

/** Save the scenario under the first free name ("name", "name (protocol)", "name (2)"…). */
export async function saveProtocolScenario(project: string, name: string, collectionFile: string, c: ApiCollectionDef): Promise<{ file: string; name: string; recordedThinks: number }> {
    const names = [name, `${name} (protocol)`, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${name} (protocol ${n})`)];
    let last: unknown;
    for (const n of names) {
        const { scenario, recordedThinks } = protocolScenario(n, collectionFile, c);
        try { const r = await api.loadSaveScenario(project, scenario); return { file: r.file, name: n, recordedThinks }; }
        catch (e) { last = e; if (!/already exists/i.test(String((e as Error)?.message ?? e))) throw e; }
    }
    throw last;
}
