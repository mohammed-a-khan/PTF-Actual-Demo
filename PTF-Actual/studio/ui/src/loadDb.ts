/**
 * Database users for a load test: the statements a virtual user runs on one of the project's database connections,
 * in order, each one a transaction (its time and errors in the results). Kept as an API collection of SQL requests
 * (db://ALIAS), so everything a load scenario offers works for them: test data ({{column}} in a statement), think
 * time, logic, service levels, several user paths, load generators. Each virtual user keeps its own database session.
 */
import type { ApiCollectionDef, ApiRequestDef } from './api';

export interface DbStatement { name: string; sql: string; /** Text the result must contain (a value, "rowCount":1…); empty: none. */ contains?: string }

/** The statements as a collection of SQL requests on db://ALIAS (problems: what to fix first). */
export function dbUsersCollection(name: string, alias: string, statements: DbStatement[]): { collection?: ApiCollectionDef; problems: string[] } {
    const problems: string[] = [];
    if (!/^[A-Za-z0-9_]{1,64}$/.test(alias)) problems.push('Choose a database connection.');
    const list = statements.filter((s) => s.sql.trim() || s.name.trim());
    if (!list.length) problems.push('Add at least one statement.');
    if (list.length > 50) problems.push('At most 50 statements.');
    list.forEach((s, i) => { if (!s.sql.trim()) problems.push(`Statement ${i + 1}: write its SQL.`); });
    const names = list.map((s, i) => s.name.trim() || `Statement ${i + 1}`);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) problems.push(`Two statements are named "${dup}": each is a row of the results, name them apart.`);
    if (problems.length) return { problems };
    const items: ApiRequestDef[] = list.map((s, i) => ({
        kind: 'request', id: `db${i + 1}`, name: names[i], method: 'GET', url: `db://${alias.toUpperCase()}`, query: [], headers: [], body: { mode: 'none' }, auth: { type: 'inherit' }, checks: [], extract: [],
        ws: { protocol: 'sql', steps: [{ kind: 'send', text: s.sql.trim() }, ...(s.contains?.trim() ? [{ kind: 'expect' as const, text: s.contains.trim(), timeoutMs: 30_000 }] : [])] },
    }));
    return { collection: { format: 'cs-studio-api/1', name, description: `Database users on ${alias.toUpperCase()} (load test)`, baseUrl: '', variables: [], auth: { type: 'none' }, items }, problems: [] };
}
