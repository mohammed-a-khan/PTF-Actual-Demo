/**
 * ADO domain gate — session-scoped tool loading via CS_QA_ADO_DOMAINS.
 *
 * Each ADO tool file calls `if (!adoDomainEnabled('<domain>')) return;` at
 * module load. When the env var is empty (default), every domain is enabled.
 * When set to a comma-list ("work-items,test-plans"), only tools in the listed
 * domains register.
 *
 * Domain names match the folder / module partition:
 *   work-items | test-plans | test-runs | iteration | pr-git | repo | defects
 *
 * This keeps per-session tool-definition token cost proportional to the
 * declared scope — a `.prompt.md` that only touches Work Items can enable
 * only that domain and cut ~30K tokens of tool schemas from session start.
 */

import { loadEnv } from '../../config/env';

export type AdoDomain =
    | 'work-items'
    | 'test-plans'
    | 'test-runs'
    | 'iteration'
    | 'pr-git'
    | 'repo'
    | 'defects';

const ALL_DOMAINS: readonly AdoDomain[] = [
    'work-items', 'test-plans', 'test-runs', 'iteration', 'pr-git', 'repo', 'defects',
];

let cachedAllowed: Set<AdoDomain> | null = null;

function computeAllowed(): Set<AdoDomain> {
    const env = loadEnv();
    if (env.adoDomains.length === 0) return new Set(ALL_DOMAINS);
    const known = new Set<AdoDomain>();
    for (const d of env.adoDomains) {
        const n = d.trim().toLowerCase() as AdoDomain;
        if (ALL_DOMAINS.includes(n)) known.add(n);
    }
    // If the caller specified nothing recognized, fall back to everything —
    // strictly filtering to an empty set would silently ship a broken server.
    return known.size > 0 ? known : new Set(ALL_DOMAINS);
}

export function adoDomainEnabled(domain: AdoDomain): boolean {
    if (!cachedAllowed) cachedAllowed = computeAllowed();
    return cachedAllowed.has(domain);
}

/** Test-only helper — force re-read of env on the next check. */
export function _resetDomainCache(): void {
    cachedAllowed = null;
}
