/**
 * Environment + file-based configuration parsing for the v3 MCP server.
 *
 * Sources (highest priority first):
 *   1. process.env
 *   2. cs-playwright-mcp.config.json (auto-decrypted; see config-file.ts)
 *   3. defaults baked in below
 */

import * as path from 'path';
import { CACHE_TTL_MS_DEFAULT } from '../constants';
import { typedError } from '../types/typed-errors';
import { loadConfigFile, parseTruthyFlag, type CSMcpV3Config, type LoadConfigFileOptions } from './config-file';

export interface CSMcpV3ProxyEnv {
    enabled: boolean;
    host: string;
    port: number;
    protocol?: 'http' | 'https';
    auth?: { username: string; password: string };
    bypassList?: string[];
}

export interface CSMcpV3Env {
    /** ADO organization URL — for on-prem: https://ado.example.com/tfs/DefaultCollection */
    adoOrgUrl?: string;
    adoProject?: string;
    /** PAT — used for on-prem ADO Server (Entra not supported on-prem). */
    adoPat?: string;
    /** API version — default 7.1 for on-prem compatibility. */
    adoApiVersion: string;
    /** Comma-separated domain scope for ADO tools (e.g. "work-items,test-plans"). Empty = all domains. */
    adoDomains: string[];
    /** LRU + TTL cache lifetime in ms. */
    cacheTtlMs: number;
    /** Directory for JSONL journals. */
    journalDir: string;
    /** Optional OTel endpoint (Phase 6+ opt-in). */
    otelExporterOtlpEndpoint?: string;
    /** HMAC secret for preview+confirm tokens. If unset, a per-process ephemeral secret is generated (tokens don't survive restart). */
    hmacSecret?: string;
    /** Extra trusted CA certs for corporate proxies. */
    nodeExtraCaCerts?: string;
    /** Set true to allow tools that would otherwise refuse in strict mode. Prod = false. */
    strictMode: boolean;
    /** Repo workspace root — used for journal-dir default + config file discovery. */
    workspaceRoot: string;
    /** Proxy config resolved from file + env. Absent when disabled. */
    proxy?: CSMcpV3ProxyEnv;
    /** ADO defaults from config file (test plan/suite/case IDs etc). Unused by env-only tools; consumed by tools that accept a default. */
    adoDefaults?: NonNullable<CSMcpV3Config['ado']>['defaults'];
    /** Legacy source paths from config file. */
    legacySourcePaths: string[];
    /** Where the config file was loaded from (if any). Diagnostic only. */
    configSourcePath?: string;
    /** Framework runner config — read by cs_qa_run_test and cs_qa_heal_loop. */
    framework: {
        runCommand: string;  // default: 'test'
        packageManager: 'npm' | 'yarn' | 'pnpm';  // default: 'npm'
    };
}

export interface LoadEnvOptions {
    overrides?: NodeJS.ProcessEnv;
    /** Pre-loaded config file (skips discovery); for tests. */
    configFile?: CSMcpV3Config;
    /** Loader options passed through to loadConfigFile when configFile not injected. */
    configFileOptions?: LoadConfigFileOptions;
    /** Skip file loading entirely; env-only. */
    skipConfigFile?: boolean;
}

export function loadEnv(overridesOrOpts: NodeJS.ProcessEnv | LoadEnvOptions = process.env): CSMcpV3Env {
    const opts: LoadEnvOptions = isProcessEnv(overridesOrOpts)
        ? { overrides: overridesOrOpts }
        : overridesOrOpts;
    const env = opts.overrides ?? process.env;

    const workspaceRoot = env.CS_QA_WORKSPACE_ROOT || env.WORKSPACE_ROOT || process.cwd();

    // Load file config unless suppressed (test injection or explicit skip)
    let fileConfig: CSMcpV3Config | undefined;
    let configSourcePath: string | undefined;
    if (opts.configFile) {
        fileConfig = opts.configFile;
    } else if (!opts.skipConfigFile) {
        const loaded = loadConfigFile({
            env,
            workspaceRoot,
            ...(opts.configFileOptions ?? {}),
        });
        if (loaded) {
            fileConfig = loaded.config;
            configSourcePath = loaded.sourcePath;
        }
    }
    const ado = fileConfig?.ado;
    const mcp = fileConfig?.mcp;

    // ADO connection — env wins, file next, defaults last
    const adoOrgUrl = env.ADO_ORG_URL || composeOrgUrl(ado?.baseUrl, ado?.organization);
    const adoProject = env.ADO_PROJECT || ado?.project;
    const adoPat = env.ADO_PAT || ado?.personalAccessToken;
    const adoApiVersion = env.ADO_API_VERSION || ado?.apiVersion || '7.1';

    // Domains — CSV env or array file
    const envDomainsRaw = env.CS_QA_ADO_DOMAINS;
    const adoDomains = envDomainsRaw !== undefined
        ? envDomainsRaw.split(',').map(s => s.trim()).filter(Boolean)
        : (mcp?.adoDomains ?? []);

    // Cache TTL — env parsed as integer, else file, else default
    let cacheTtlMs: number;
    if (env.CS_QA_CACHE_TTL_MS) {
        cacheTtlMs = parseInt(env.CS_QA_CACHE_TTL_MS, 10);
    } else if (mcp?.cacheTtlMs !== undefined) {
        cacheTtlMs = mcp.cacheTtlMs;
    } else {
        cacheTtlMs = CACHE_TTL_MS_DEFAULT;
    }
    if (Number.isNaN(cacheTtlMs) || cacheTtlMs < 0) {
        throw typedError('config-invalid', 'cacheTtlMs must be a non-negative integer (ms)', 'cacheTtlMs');
    }

    // Journal dir
    const journalDir = env.CS_QA_JOURNAL_DIR
        ? path.resolve(env.CS_QA_JOURNAL_DIR)
        : mcp?.journalDir
            ? path.resolve(workspaceRoot, mcp.journalDir)
            : path.join(workspaceRoot, '.cct-qa');

    // Strict mode
    const strictMode = env.CS_QA_STRICT_MODE !== undefined
        ? env.CS_QA_STRICT_MODE === 'true'
        : (mcp?.strictMode ?? false);

    // Proxy — env wins for enabled, host, port, auth; file provides everything when env silent
    const proxy = composeProxy(ado?.proxy, env);

    return {
        adoOrgUrl,
        adoProject,
        adoPat,
        adoApiVersion,
        adoDomains,
        cacheTtlMs,
        journalDir,
        otelExporterOtlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT || fileConfig?.otel?.exporterOtlpEndpoint || undefined,
        hmacSecret: env.CS_QA_HMAC_SECRET || mcp?.hmacSecret || undefined,
        nodeExtraCaCerts: env.NODE_EXTRA_CA_CERTS || fileConfig?.nodeExtraCaCerts || undefined,
        strictMode,
        workspaceRoot,
        proxy,
        adoDefaults: ado?.defaults,
        legacySourcePaths: fileConfig?.legacy?.sourcePaths ?? [],
        configSourcePath,
        framework: {
            runCommand: fileConfig?.framework?.runCommand || 'test',
            packageManager: fileConfig?.framework?.packageManager || 'npm',
        },
    };
}

/**
 * Assert an ADO-requiring tool has the config it needs. Throws typed error the
 * interceptor can surface cleanly.
 */
export function requireAdoConfig(env: CSMcpV3Env): asserts env is CSMcpV3Env & { adoOrgUrl: string; adoProject: string; adoPat: string } {
    if (!env.adoOrgUrl || !env.adoProject || !env.adoPat) {
        throw typedError('ado-not-configured',
            'ADO is not configured. Set ADO_ORG_URL/ADO_PROJECT/ADO_PAT env vars, or add ado.{organization,project,personalAccessToken} to cs-playwright-mcp.config.json.',
            '',
            { missing: ['adoOrgUrl', 'adoProject', 'adoPat'].filter((k) => !(env as unknown as Record<string, unknown>)[k]) },
        );
    }
}

function isProcessEnv(v: NodeJS.ProcessEnv | LoadEnvOptions): v is NodeJS.ProcessEnv {
    if (!v || typeof v !== 'object') return true;
    const asOpts = v as LoadEnvOptions;
    return asOpts.overrides === undefined
        && asOpts.configFile === undefined
        && asOpts.configFileOptions === undefined
        && asOpts.skipConfigFile === undefined;
}

/**
 * Compose ADO_ORG_URL from file config's (baseUrl + organization).
 *   baseUrl='https://dev.azure.com', organization='CSTeam' → 'https://dev.azure.com/CSTeam'
 *   baseUrl='https://ado.example.com/tfs', organization='DefaultCollection' → 'https://ado.example.com/tfs/DefaultCollection'
 * Returns undefined if either is missing.
 */
function composeOrgUrl(baseUrl?: string, organization?: string): string | undefined {
    if (!baseUrl || !organization) return undefined;
    const trimmed = baseUrl.replace(/\/+$/, '');
    return `${trimmed}/${organization}`;
}

function composeProxy(fileProxy: NonNullable<CSMcpV3Config['ado']>['proxy'], env: NodeJS.ProcessEnv): CSMcpV3ProxyEnv | undefined {
    // Enabled: env wins if set (any value), else file, else false.
    const envEnabledRaw = env.ADO_PROXY_ENABLED;
    let enabled: boolean;
    if (envEnabledRaw !== undefined && envEnabledRaw.trim() !== '') {
        enabled = parseTruthyFlag(envEnabledRaw);
    } else if (fileProxy?.enabled !== undefined) {
        enabled = parseTruthyFlag(fileProxy.enabled);
    } else {
        enabled = false;
    }
    if (!enabled) return undefined;

    const host = (env.ADO_PROXY_HOST?.trim()) || fileProxy?.host;
    const portStr = env.ADO_PROXY_PORT?.trim();
    const port = portStr && /^\d+$/.test(portStr) ? Number(portStr) : fileProxy?.port;
    if (!host || !port) {
        throw typedError('config-invalid',
            'Proxy enabled but host/port missing. Set ADO_PROXY_HOST + ADO_PROXY_PORT env vars, or ado.proxy.{host,port} in config file, or set ado.proxy.enabled=false.',
            'proxy',
            { host, port });
    }

    const envAuthReqRaw = env.ADO_PROXY_AUTH_REQUIRED;
    let authRequired: boolean;
    if (envAuthReqRaw !== undefined && envAuthReqRaw.trim() !== '') {
        authRequired = parseTruthyFlag(envAuthReqRaw);
    } else if (fileProxy?.authRequired !== undefined) {
        authRequired = parseTruthyFlag(fileProxy.authRequired);
    } else {
        authRequired = false;
    }

    let auth: { username: string; password: string } | undefined;
    if (authRequired) {
        const username = (env.ADO_PROXY_USERNAME?.trim()) || fileProxy?.auth?.username;
        const password = (env.ADO_PROXY_PASSWORD?.trim()) || fileProxy?.auth?.password;
        if (!username || !password) {
            throw typedError('config-invalid',
                'Proxy authRequired=true but username/password missing. Set ADO_PROXY_USERNAME + ADO_PROXY_PASSWORD env vars, or ado.proxy.auth.{username,password} in config file (encrypt the password with `npx cs-playwright-mcp encrypt <pw>`), or set ado.proxy.authRequired=false.',
                'proxy.auth',
                {});
        }
        auth = { username, password };
    }

    const protocolCandidate = env.ADO_PROXY_PROTOCOL?.trim() || fileProxy?.protocol;
    const protocol: 'http' | 'https' | undefined = protocolCandidate === 'https' ? 'https' : protocolCandidate === 'http' ? 'http' : undefined;

    return {
        enabled: true,
        host,
        port,
        protocol,
        auth,
        bypassList: fileProxy?.bypassList,
    };
}
