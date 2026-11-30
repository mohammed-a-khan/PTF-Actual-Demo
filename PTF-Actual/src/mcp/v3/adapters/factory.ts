/**
 * Adapter factory — builds a configured CSAdoAdapterV3 from env.
 *
 * Cached at module scope. In tests, callers can inject via `setAdoAdapter(inst)`.
 * Env parsing lives in ../config/env; this file just wires the two together.
 */

import type { AdoAdapter } from '../../_salvage/adapters/CSAdoAdapter';
import { CSAdoAdapterV3 } from './CSAdoAdapterV3';
import { loadEnv, requireAdoConfig } from '../config/env';

let cached: (AdoAdapter & CSAdoAdapterV3) | null = null;
let injected: (AdoAdapter & CSAdoAdapterV3) | null = null;

/**
 * Return the shared ADO adapter (built lazily). Throws typed error if config
 * is missing (via requireAdoConfig).
 */
export function getAdoAdapter(): AdoAdapter & CSAdoAdapterV3 {
    if (injected) return injected;
    if (!cached) {
        const env = loadEnv();
        requireAdoConfig(env);
        // AdoConfig expects organization + project + PAT + optional baseUrl.
        // On-prem: baseUrl is the whole `https://ado.example.com/tfs` prefix and
        // organization is the collection name (e.g. `DefaultCollection`). Cloud:
        // baseUrl is `https://dev.azure.com` and organization is `YOURORG`.
        const { baseUrl, organization } = splitOrgUrl(env.adoOrgUrl);
        cached = new CSAdoAdapterV3({
            organization,
            project: env.adoProject,
            personalAccessToken: env.adoPat,
            baseUrl,
            proxy: env.proxy && {
                enabled: env.proxy.enabled,
                protocol: env.proxy.protocol ?? 'http',
                host: env.proxy.host,
                port: env.proxy.port,
                auth: env.proxy.auth,
            },
        });
    }
    return cached;
}

/** Test-only — inject a stub (in-memory) adapter. */
export function _injectAdoAdapter(inst: AdoAdapter & CSAdoAdapterV3): void {
    injected = inst;
    cached = null;
}

/** Test-only — clear injection + cached instance. */
export function _resetAdoAdapter(): void {
    injected = null;
    cached = null;
}

/**
 * Split `ADO_ORG_URL` into (baseUrl, organization).
 *
 *   https://dev.azure.com/CSTeam                    → baseUrl=https://dev.azure.com, org=CSTeam
 *   https://ado.example.com/tfs/DefaultCollection   → baseUrl=https://ado.example.com/tfs, org=DefaultCollection
 *   https://ado.example.com/CSTeam                   → baseUrl=https://ado.example.com, org=CSTeam
 */
function splitOrgUrl(url: string): { baseUrl: string; organization: string } {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length === 0) {
        // No org in path — leave organization empty; caller likely errors out.
        return { baseUrl: `${u.protocol}//${u.host}`, organization: '' };
    }
    const organization = parts[parts.length - 1];
    const basePath = parts.slice(0, -1).join('/');
    const baseUrl = basePath ? `${u.protocol}//${u.host}/${basePath}` : `${u.protocol}//${u.host}`;
    return { baseUrl, organization };
}
