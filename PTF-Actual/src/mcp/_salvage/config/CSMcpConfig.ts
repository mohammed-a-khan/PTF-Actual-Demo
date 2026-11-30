/**
 * MCP v2 configuration file — `cs-ai-auto-assist.config.json`.
 *
 * A single JSON file at the consumer's repo root that supplies the MCP server
 * with ADO credentials, proxy settings, session-store location, and hooks for
 * future mode-specific config. Any string value prefixed with `ENCRYPTED:` is
 * decrypted on load via the framework's `CSEncryptionUtil` — the SAME format
 * used by `.env` files, so a value encrypted with `cs-playwright-mcp encrypt`
 * or the framework's config manager works identically in either place.
 *
 * # Discovery
 * The loader searches, in order:
 *   1. explicit `opts.explicitPath` (from CLI arg / test)
 *   2. `CS_AI_AUTO_ASSIST_CONFIG` env var (absolute path)
 *   3. `<projectRoot>/cs-ai-auto-assist.config.json`
 *   4. `~/.cs-ai-auto-assist/config.json`
 * Returns `null` if none exists — the server proceeds with env-only config,
 * unchanged from pre-v1.48.0 behaviour.
 *
 * # Precedence when composed with other sources
 * When multiple sources define the same key, the winner is (highest first):
 *   1. programmatic override passed on the tool call
 *   2. `process.env` (ADO_ORGANIZATION, ADO_PAT, HTTPS_PROXY, …)
 *   3. `cs-ai-auto-assist.config.json`
 *   4. `CSConfigurationManager` (framework `.env` files, if initialized)
 * This matches conventional tsconfig/eslintrc/jest ergonomics — file is the
 * durable default, env vars are the ad-hoc/CI override.
 *
 * # Redaction
 * `redactSecrets()` returns a deep-cloned config with every field whose key
 * looks like a secret (`personalAccessToken`, `pat`, `password`, `token`,
 * anything ending `Secret`) replaced by `***REDACTED***`. Used by the
 * `mcp-config show` CLI and by any diagnostic surface — the raw config is
 * never printed anywhere.
 *
 * @module mcp/v2/config/CSMcpConfig
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Public types — the JSON schema, essentially
// ---------------------------------------------------------------------------

export interface CSMcpConfig {
    /** Schema version. Only `"1"` is understood today. */
    version: string;

    ado?: CSMcpAdoConfig;

    session?: {
        /** Where MCP sessions get persisted. Default: `.work/mcp-sessions`. */
        dir?: string;
    };

    logging?: {
        level?: 'debug' | 'info' | 'warn' | 'error';
    };

    /** Extensible bucket for future modes. Unknown keys are preserved verbatim. */
    [key: string]: unknown;
}

export interface CSMcpAdoConfig {
    organization?: string;
    project?: string;
    /** `https://dev.azure.com` unless the org runs on-prem TFS. */
    baseUrl?: string;
    /** Personal Access Token. May be plain or `ENCRYPTED:...`. */
    personalAccessToken?: string;
    /** REST api-version. Defaults to '7.1' inside the adapter. */
    apiVersion?: string;
    proxy?: CSMcpProxyConfig;
}

/**
 * Truthy flag — accepts native booleans, numbers, or the strings people
 * actually type into hand-edited JSON: `"true"|"True"|"TRUE"|"yes"|"Yes"|
 * "YES"|"1"|"on"|"y"`. Anything else (including undefined, "false", "no",
 * "0", "off", "n", empty string) is treated as false. Matches the framework's
 * env-var parsing so a `.env` and a `.config.json` behave identically.
 */
export type TruthyFlag = boolean | string | number;

export interface CSMcpProxyConfig {
    /**
     * Master switch — when truthy the request goes through host:port; when
     * falsy the proxy block is ignored entirely (as if it wasn't in the file).
     * Accepts lenient truthy values (`true`, `"true"`, `"yes"`, `1`, …).
     */
    enabled?: TruthyFlag;
    host?: string;
    port?: number;
    protocol?: 'http' | 'https';
    /**
     * When truthy AND `enabled` is truthy, the `auth.username` +
     * `auth.password` are added to the CONNECT request. When falsy (default),
     * auth fields are IGNORED even if present in the file — a safety net for
     * proxies that reject unnecessary credentials, and a way to keep test
     * usernames in the file without accidentally sending them.
     */
    authRequired?: TruthyFlag;
    auth?: {
        username?: string;
        /** May be plain or `ENCRYPTED:...`. */
        password?: string;
    };
    /** Hostname patterns to skip the proxy for (substring match). */
    bypassList?: string[];
}

/**
 * True when `value` looks like a truthy flag. See TruthyFlag for the
 * accepted lenient forms.
 */
export function parseTruthyFlag(value: TruthyFlag | undefined | null): boolean {
    if (value === undefined || value === null) return false;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    const normalized = String(value).trim().toLowerCase();
    return normalized === 'true' || normalized === 'yes' || normalized === '1' || normalized === 'on' || normalized === 'y';
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class CSMcpConfigError extends Error {
    public readonly hint: string;
    public readonly filePath: string | undefined;

    constructor(message: string, opts: { hint: string; filePath?: string }) {
        super(message);
        this.name = 'CSMcpConfigError';
        this.hint = opts.hint;
        this.filePath = opts.filePath;
    }
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export interface LoadCSMcpConfigOptions {
    /** Repo root — used to find `<root>/cs-ai-auto-assist.config.json`. */
    projectRoot?: string;
    /** Explicit path override. Wins over env + discovery. */
    explicitPath?: string;
    /** Env bag (defaults to process.env). Tests inject their own. */
    env?: Record<string, string | undefined>;
    /** File-system shim (defaults to real fs). Tests inject their own. */
    fs?: Pick<typeof fs, 'existsSync' | 'readFileSync'>;
    /** Decryptor used on ENCRYPTED: values. Defaults to CSEncryptionUtil. */
    decryptor?: (value: string) => string;
    /** Home-dir override. Defaults to os.homedir(). */
    homeDir?: string;
}

export interface LoadedCSMcpConfig {
    /** Parsed + decrypted config. */
    config: CSMcpConfig;
    /** Where it was loaded from. Useful for `mcp-config show` output. */
    sourcePath: string;
}

/**
 * Load and decrypt the config file. Returns null when no file is found —
 * caller must handle absence (usually by falling back to env-only wiring).
 */
export function loadCSMcpConfig(opts: LoadCSMcpConfigOptions = {}): LoadedCSMcpConfig | null {
    const env = opts.env ?? process.env;
    const fsMod = opts.fs ?? fs;
    const homeDir = opts.homeDir ?? os.homedir();
    const projectRoot = opts.projectRoot ?? process.cwd();
    const decryptor = opts.decryptor ?? defaultDecryptor;

    const sourcePath = resolveConfigPath({
        explicitPath: opts.explicitPath,
        env,
        projectRoot,
        homeDir,
        fs: fsMod,
    });
    if (!sourcePath) return null;

    let raw: string;
    try {
        raw = fsMod.readFileSync(sourcePath, 'utf8');
    } catch (e) {
        throw new CSMcpConfigError(
            `Cannot read MCP config file at ${sourcePath}: ${(e as Error).message}`,
            {
                hint: 'Check file permissions. On Linux/Mac, `chmod 600 cs-ai-auto-assist.config.json`.',
                filePath: sourcePath,
            },
        );
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw new CSMcpConfigError(
            `Invalid JSON in ${sourcePath}: ${(e as Error).message}`,
            {
                hint: 'Run `cs-playwright-mcp mcp-config init --force` to regenerate a valid skeleton, or fix the JSON syntax.',
                filePath: sourcePath,
            },
        );
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CSMcpConfigError(
            `Top-level JSON value in ${sourcePath} must be an object.`,
            { hint: 'The file should start with `{` and end with `}`.', filePath: sourcePath },
        );
    }

    const config = parsed as CSMcpConfig;
    const version = (config as { version?: unknown }).version;
    if (typeof version !== 'string') {
        throw new CSMcpConfigError(
            `Missing or non-string \`version\` field in ${sourcePath}.`,
            { hint: 'Set `"version": "1"` at the top level.', filePath: sourcePath },
        );
    }
    if (version !== '1') {
        throw new CSMcpConfigError(
            `Unsupported config version "${version}" in ${sourcePath}. This build understands version "1".`,
            {
                hint: 'Upgrade the framework, or migrate the config back to v1 by removing forward-incompatible keys.',
                filePath: sourcePath,
            },
        );
    }

    const decrypted = deepDecrypt(config, decryptor);
    return { config: decrypted, sourcePath };
}

/**
 * Resolve which file the loader should read, honouring the search chain.
 * Exposed for tests + `mcp-config show`.
 */
export function resolveConfigPath(opts: {
    explicitPath?: string;
    env: Record<string, string | undefined>;
    projectRoot: string;
    homeDir: string;
    fs: Pick<typeof fs, 'existsSync'>;
}): string | undefined {
    const { explicitPath, env, projectRoot, homeDir, fs: fsMod } = opts;
    if (explicitPath && fsMod.existsSync(explicitPath)) return path.resolve(explicitPath);

    const envPath = env.CS_AI_AUTO_ASSIST_CONFIG;
    if (envPath && envPath.trim() && fsMod.existsSync(envPath)) return path.resolve(envPath);

    const repoPath = path.join(projectRoot, 'cs-ai-auto-assist.config.json');
    if (fsMod.existsSync(repoPath)) return repoPath;

    const homePath = path.join(homeDir, '.cs-ai-auto-assist', 'config.json');
    if (fsMod.existsSync(homePath)) return homePath;

    return undefined;
}

// ---------------------------------------------------------------------------
// Compose config + env vars into effective settings for CSAdoAdapter
// ---------------------------------------------------------------------------

export interface EffectiveAdoConfig {
    organization: string;
    project: string;
    personalAccessToken: string;
    baseUrl: string;
    proxy?: {
        enabled: boolean;
        host: string;
        port: number;
        protocol?: 'http' | 'https';
        auth?: { username: string; password: string };
    };
}

/**
 * Combine JSON config + env vars into a fully-resolved ADO config.
 * `process.env` wins over JSON. Throws CSMcpConfigError when a required
 * field is missing from BOTH sources — the error names exactly what's
 * missing and where to put it, so the LLM (or the user reading MCP
 * server logs) can act without guessing.
 *
 * The proxy field is optional; when both sources are silent about proxy,
 * the returned config has no `proxy` and the adapter falls back to its own
 * env sniffing (HTTPS_PROXY / ADO_PROXY_URL / ADO_PROXY_HOST+PORT).
 */
export function composeAdoConfig(
    fileConfig: CSMcpConfig | null,
    env: Record<string, string | undefined> = process.env,
): EffectiveAdoConfig {
    const ado = fileConfig?.ado ?? {};
    const organization = env.ADO_ORGANIZATION?.trim() || ado.organization || '';
    const project = env.ADO_PROJECT?.trim() || ado.project || '';
    const personalAccessToken = env.ADO_PAT?.trim() || ado.personalAccessToken || '';
    const baseUrl = env.ADO_ORGANIZATION_URL?.trim() || ado.baseUrl || 'https://dev.azure.com';

    const missing: string[] = [];
    if (!organization) missing.push('ado.organization (or ADO_ORGANIZATION env)');
    if (!project) missing.push('ado.project (or ADO_PROJECT env)');
    if (!personalAccessToken) missing.push('ado.personalAccessToken (or ADO_PAT env)');
    if (missing.length > 0) {
        throw new CSMcpConfigError(
            `Missing required ADO configuration: ${missing.join(', ')}.`,
            {
                hint:
                    'Either set these env vars, or add them to cs-ai-auto-assist.config.json ' +
                    '(run `cs-playwright-mcp mcp-config init` to scaffold, then ' +
                    '`cs-playwright-mcp encrypt <your-pat>` to obtain an ENCRYPTED: value).',
            },
        );
    }

    const proxy = composeProxyConfig(ado.proxy, env);
    return { organization, project, personalAccessToken, baseUrl, proxy };
}

function composeProxyConfig(
    fileProxy: CSMcpProxyConfig | undefined,
    env: Record<string, string | undefined>,
): EffectiveAdoConfig['proxy'] {
    const envHost = env.ADO_PROXY_HOST?.trim();
    const envPortStr = env.ADO_PROXY_PORT?.trim();
    const envPort = envPortStr && /^\d+$/.test(envPortStr) ? Number(envPortStr) : undefined;
    const envUser = env.ADO_PROXY_USERNAME?.trim();
    const envPass = env.ADO_PROXY_PASSWORD?.trim();
    const envEnabledRaw = env.ADO_PROXY_ENABLED?.trim();
    const envAuthReqRaw = env.ADO_PROXY_AUTH_REQUIRED?.trim();

    // Determine whether the proxy is enabled. Precedence: env wins if it's SET
    // (any value, truthy or falsy); otherwise honour the file's `enabled`. An
    // absent env var means "no opinion, defer to the file". A file with no
    // `enabled` field defaults to false — the user must opt in explicitly by
    // setting `enabled: true` (or any truthy form).
    let enabled: boolean;
    if (envEnabledRaw !== undefined && envEnabledRaw !== '') {
        enabled = parseTruthyFlag(envEnabledRaw);
    } else if (fileProxy?.enabled !== undefined) {
        enabled = parseTruthyFlag(fileProxy.enabled);
    } else {
        enabled = false;
    }
    if (!enabled) return undefined;

    const host = envHost || fileProxy?.host;
    const port = envPort ?? fileProxy?.port;
    // Enabled but no host/port is a configuration mistake worth surfacing —
    // silently dropping to direct would let the user think the proxy was
    // engaged. Emit a hint via CSMcpConfigError so the ADO wire-up captures
    // it as the adoReason.
    if (!host || !port) {
        throw new CSMcpConfigError(
            'ADO proxy is enabled but host/port is missing.',
            {
                hint: 'Either set `ado.proxy.host` + `ado.proxy.port` in cs-ai-auto-assist.config.json, ' +
                    'set the ADO_PROXY_HOST + ADO_PROXY_PORT env vars, or set `ado.proxy.enabled` to false.',
            },
        );
    }

    // Auth gate — separate from `enabled`. Auth fields are IGNORED unless
    // `authRequired` is truthy. Same precedence: env wins if set, else file.
    let authRequired: boolean;
    if (envAuthReqRaw !== undefined && envAuthReqRaw !== '') {
        authRequired = parseTruthyFlag(envAuthReqRaw);
    } else if (fileProxy?.authRequired !== undefined) {
        authRequired = parseTruthyFlag(fileProxy.authRequired);
    } else {
        authRequired = false;
    }

    let auth: { username: string; password: string } | undefined;
    if (authRequired) {
        const username = envUser || fileProxy?.auth?.username;
        const password = envPass || fileProxy?.auth?.password;
        if (!username || !password) {
            throw new CSMcpConfigError(
                'ADO proxy authRequired is true but username/password is missing.',
                {
                    hint: 'Set `ado.proxy.auth.username` + `ado.proxy.auth.password` in the config ' +
                        '(encrypt the password with `cs-playwright-mcp encrypt <pw>`), ' +
                        'or set the ADO_PROXY_USERNAME + ADO_PROXY_PASSWORD env vars, ' +
                        'or set `ado.proxy.authRequired` to false if the proxy is open.',
                },
            );
        }
        auth = { username, password };
    }

    const protocolCandidate = env.ADO_PROXY_PROTOCOL?.trim() || fileProxy?.protocol;
    const protocol = protocolCandidate === 'https' ? 'https' : protocolCandidate === 'http' ? 'http' : undefined;

    return { enabled: true, host, port, protocol, auth };
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/**
 * Deep-clone `config` with any field whose key looks like a secret replaced
 * by `***REDACTED***`. Applied recursively to nested objects and arrays.
 * The masking is by KEY NAME, not by value — a value that happens to look
 * like a token won't be redacted unless it lives under a secret-shaped key,
 * and a plain-text value under a secret key gets the same treatment as an
 * ENCRYPTED: one.
 */
export function redactSecrets<T>(config: T): T {
    return redactValue(config, false) as T;
}

const SECRET_KEY_PATTERNS = [
    /^personalaccesstoken$/i,
    /^pat$/i,
    /password/i,
    /token/i,
    /secret/i,
    /apikey$/i,
    /apiKey$/,
];

function isSecretKey(key: string): boolean {
    return SECRET_KEY_PATTERNS.some((rx) => rx.test(key));
}

function redactValue(value: unknown, parentIsSecret: boolean): unknown {
    if (parentIsSecret) {
        if (value === undefined || value === null || value === '') return value;
        return '***REDACTED***';
    }
    if (Array.isArray(value)) return value.map((v) => redactValue(v, false));
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = redactValue(v, isSecretKey(k));
        }
        return out;
    }
    return value;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const ENCRYPTED_PREFIX = 'ENCRYPTED:';

function deepDecrypt<T>(value: T, decryptor: (v: string) => string): T {
    if (typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX)) {
        const plain = decryptor(value);
        // Decryption can return '' on failure (matches CSEncryptionUtil contract).
        // We keep the empty string rather than the ENCRYPTED: original so callers
        // hit the same "missing required field" error path they would with a
        // blank value in the config — otherwise a broken ENCRYPTED: string
        // would silently masquerade as a real PAT and reach the ADO API.
        return plain as unknown as T;
    }
    if (Array.isArray(value)) {
        return value.map((v) => deepDecrypt(v, decryptor)) as unknown as T;
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = deepDecrypt(v, decryptor);
        }
        return out as unknown as T;
    }
    return value;
}

let cachedDefaultDecryptor: ((v: string) => string) | undefined;

function defaultDecryptor(value: string): string {
    if (!cachedDefaultDecryptor) {
        try {
            // Lazy-load so this module remains importable in isolated tests
            // that don't need the real encryption util.
            const { CSEncryptionUtil } = require('../../../utils/CSEncryptionUtil');
            const util = CSEncryptionUtil.getInstance();
            cachedDefaultDecryptor = (v: string) => util.decrypt(v);
        } catch {
            // In extreme test environments where the util isn't reachable,
            // return the value unchanged sans prefix. Production ships with
            // the util, so this branch is a safety net.
            cachedDefaultDecryptor = (v: string) => (v.startsWith(ENCRYPTED_PREFIX) ? v.slice(ENCRYPTED_PREFIX.length) : v);
        }
    }
    return cachedDefaultDecryptor!(value);
}

// ---------------------------------------------------------------------------
// Templates (for `mcp-config init` and docs)
// ---------------------------------------------------------------------------

/**
 * A commented starter config. JSON strictly doesn't support comments, but
 * VS Code + most editors treat `//` and `/* * /` as errors, so we ship a
 * pure-JSON template — the field names carry enough intent on their own.
 * Users run `cs-playwright-mcp encrypt <value>` to obtain the ENCRYPTED:
 * strings for the PAT and any proxy password.
 */
export function starterConfigTemplate(): CSMcpConfig {
    return {
        version: '1',
        ado: {
            organization: '',
            project: '',
            baseUrl: 'https://dev.azure.com',
            personalAccessToken: 'ENCRYPTED:paste-output-of-cs-playwright-mcp-encrypt-here',
            apiVersion: '7.1',
            proxy: {
                // Set to true / "yes" / "1" to route ADO requests through host:port.
                enabled: false,
                host: '',
                port: 8080,
                protocol: 'http',
                // Set to true / "yes" / "1" ONLY when the proxy needs credentials.
                // When false, the auth block below is IGNORED (username/password
                // can stay filled in without being sent).
                authRequired: false,
                auth: { username: '', password: 'ENCRYPTED:paste-output-of-cs-playwright-mcp-encrypt-here' },
                bypassList: [],
            },
        },
        session: { dir: '.work/mcp-sessions' },
        logging: { level: 'info' },
    };
}
