/**
 * A load scenario straight from an API description (OpenAPI): its operations become an API collection, and the
 * scenario runs them. Reads (GET, HEAD) by default: a load test that writes (POST, PUT, PATCH, DELETE) changes the
 * system's data at volume, so writes are added only when asked. Operations whose address needs a value that has
 * no example (a path parameter, e.g. /orders/{id}) are left out and said, so the run does not fail on "not filled
 * in" (fill them with test data or a value saved from an earlier request, then add them).
 */
import type { ApiCollection, ApiItem, ApiRequest } from '../api/model';
import { LoadScenario, newScenario } from './scenario';

const READS = new Set(['GET', 'HEAD']);
const flat = (items: ApiItem[]): ApiRequest[] => items.flatMap((it) => (it.kind === 'folder' ? flat(it.items) : [it]));

export interface FromSpecReport {
    /** Requests the scenario runs, in the order of the description. */
    included: Array<{ id: string; name: string; method: string }>;
    /** Left out, and why (a write not asked for, a value with no example). */
    skipped: Array<{ name: string; method: string; why: string }>;
}

/** The values a request's address needs that nothing fills ({{name}} with no collection variable). */
function unfilled(r: ApiRequest, c: ApiCollection): string[] {
    // A collection variable with a value fills it; one left empty (a path parameter with no example) does not.
    const have = new Set((c.variables ?? []).filter((v) => String(v.value ?? '').trim() !== '').map((v) => v.key));
    const names = [...`${r.url} ${(r.query ?? []).map((q) => q.value).join(' ')}`.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)].map((m) => m[1]);
    return [...new Set(names.filter((n) => !have.has(n) && !/^(baseUrl|\$)/.test(n)))];
}

export function scenarioFromCollection(c: ApiCollection, collectionFile: string, name: string, o: { writes?: boolean } = {}): { scenario: LoadScenario; report: FromSpecReport } {
    const report: FromSpecReport = { included: [], skipped: [] };
    for (const r of flat(c.items)) {
        const method = (r.method || 'GET').toUpperCase();
        if (r.ws) { report.skipped.push({ name: r.name, method, why: 'a message exchange (add it by hand)' }); continue; }
        if (!READS.has(method) && !o.writes) { report.skipped.push({ name: r.name, method, why: 'changes data (add writes on purpose)' }); continue; }
        const need = unfilled(r, c);
        if (need.length) { report.skipped.push({ name: r.name, method, why: `needs ${need.map((n) => `{{${n}}}`).join(', ')} (test data or a value saved from an earlier request)` }); continue; }
        report.included.push({ id: r.id, name: r.name, method });
    }
    const scenario = { ...newScenario(name, collectionFile), requests: report.included.map((x) => x.id) };
    return { scenario, report };
}
