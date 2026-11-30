/**
 * cs-playwright-mcp.config.json — file-based configuration for the v3 MCP server.
 *
 * A single JSON file at the consumer repo root that carries ADO connection,
 * proxy settings, upload flags, bug-template defaults, legacy source paths,
 * MCP tuning knobs, and OTel wiring. Any string value prefixed with
 * `ENCRYPTED:` is decrypted on load via the framework's CSEncryptionUtil.
 *
 * Discovery order (first hit wins):
 *   1. explicit CLI arg `--config-file <path>`
 *   2. CS_QA_CONFIG env var (absolute path)
 *   3. <cwd>/cs-playwright-mcp.config.json
 *   4. <workspaceRoot>/cs-playwright-mcp.config.json
 *   5. <cwd>/cs-ai-auto-assist.config.json           (backward compat)
 *   6. <workspaceRoot>/cs-ai-auto-assist.config.json (backward compat)
 *
 * Composition priority (highest first):
 *   1. process.env
 *   2. this file
 *   3. defaults baked into loadEnv()
 *
 * Returns null when no file is present — callers fall back to env-only wiring.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { typedError } from '../types/typed-errors';

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const TruthyFlagSchema = z.union([z.boolean(), z.string(), z.number()]).optional();

const AdoProxyAuthSchema = z.object({
    username: z.string().optional(),
    password: z.string().optional(),
}).partial();

const AdoProxySchema = z.object({
    enabled: TruthyFlagSchema,
    host: z.string().optional(),
    port: z.number().int().positive().optional(),
    protocol: z.enum(['http', 'https']).optional(),
    authRequired: TruthyFlagSchema,
    auth: AdoProxyAuthSchema.optional(),
    bypassList: z.array(z.string()).optional(),
}).partial();

// Optional numeric ID that also accepts an empty string as "unset" — the
// starter config template uses "" as a visible placeholder so users can see
// the field exists without erroring on load until they fill it in.
const OptionalNumericId = z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.number().int().positive().optional(),
);

const AdoDefaultsSchema = z.object({
    testPlanId: OptionalNumericId,
    testSuiteId: OptionalNumericId,
    testCaseId: OptionalNumericId,
    workItemId: OptionalNumericId,
    buildId: OptionalNumericId,
    releaseId: z.string().optional(),
    projectId: z.string().optional(),
    environment: z.string().optional(),
    runName: z.string().optional(),
    areaPath: z.string().optional(),
    iterationPath: z.string().optional(),
    /** Application under test URL — surfaced in test-case Preconditions. */
    appUrl: z.string().optional(),
}).partial();

const AdoUploadSchema = z.object({
    attachments: z.boolean().optional(),
    screenshots: z.boolean().optional(),
    videos: z.boolean().optional(),
    logs: z.boolean().optional(),
    har: z.boolean().optional(),
    traces: z.boolean().optional(),
}).partial();

const AdoBugTemplateSchema = z.object({
    areaPath: z.string().optional(),
    iterationPath: z.string().optional(),
    assignedTo: z.string().optional(),
    priority: z.number().int().min(1).max(4).optional(),
    severity: z.string().optional(),
    tags: z.array(z.string()).optional(),
    reproSteps: z.string().optional(),
    systemInfo: z.string().optional(),
    customFields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
}).partial();

const AdoSchema = z.object({
    organization: z.string().optional(),
    project: z.string().optional(),
    baseUrl: z.string().optional(),
    /** Personal Access Token. May be plain or ENCRYPTED:... */
    personalAccessToken: z.string().optional(),
    apiVersion: z.string().optional(),
    defaults: AdoDefaultsSchema.optional(),
    proxy: AdoProxySchema.optional(),
    upload: AdoUploadSchema.optional(),
    bug: AdoBugTemplateSchema.optional(),
}).partial();

const LegacySchema = z.object({
    /** Array of local paths that contain legacy test sources (Selenium/Java, etc). */
    sourcePaths: z.array(z.string()).optional(),
    /** Optional restriction of which legacy frameworks to detect. Empty = all. */
    frameworks: z.array(z.enum([
        'selenium-java', 'selenium-csharp', 'cucumber-jvm',
        'python-playwright', 'js-playwright', 'uft-vbscript',
    ])).optional(),
}).partial();

const McpSchema = z.object({
    /** Comma-list of ADO domain slugs (`work-items,test-plans,...`). Empty = all. */
    adoDomains: z.array(z.string()).optional(),
    strictMode: z.boolean().optional(),
    /** Cache TTL for LRU + TTL indexers (ms). */
    cacheTtlMs: z.number().int().min(0).optional(),
    journalDir: z.string().optional(),
    /** HMAC secret for HITL preview+confirm tokens. May be plain or ENCRYPTED:... */
    hmacSecret: z.string().optional(),
}).partial();

const FrameworkSchema = z.object({
    /** Runner subcommand for cs_qa_run_test + cs_qa_heal_loop. Default: 'test'. */
    runCommand: z.string().optional(),
    /** Optional npm/yarn/pnpm; default: 'npm'. */
    packageManager: z.enum(['npm', 'yarn', 'pnpm']).optional(),
}).partial();

const OtelSchema = z.object({
    exporterOtlpEndpoint: z.string().optional(),
}).partial();

export const CSMcpV3ConfigSchema = z.object({
    version: z.literal('1'),
    ado: AdoSchema.optional(),
    legacy: LegacySchema.optional(),
    mcp: McpSchema.optional(),
    otel: OtelSchema.optional(),
    framework: FrameworkSchema.optional(),
    nodeExtraCaCerts: z.string().optional(),
    logging: z.object({ level: z.enum(['debug', 'info', 'warn', 'error']).optional() }).partial().optional(),
}).strict();

export type CSMcpV3Config = z.infer<typeof CSMcpV3ConfigSchema>;

// ---------------------------------------------------------------------------
// Discovery + load
// ---------------------------------------------------------------------------

export const CONFIG_FILENAME = 'cs-playwright-mcp.config.json';
export const LEGACY_CONFIG_FILENAME = 'cs-ai-auto-assist.config.json';
const ENCRYPTED_PREFIX = 'ENCRYPTED:';

export interface LoadConfigFileOptions {
    /** Explicit path from CLI. Wins over env + discovery when set. */
    explicitPath?: string;
    /** Env bag (default: process.env). */
    env?: NodeJS.ProcessEnv;
    /** Workspace root — used for discovery fallback. Default: process.cwd(). */
    workspaceRoot?: string;
    /** Decryptor for ENCRYPTED: values. Default: CSEncryptionUtil singleton. */
    decryptor?: (value: string) => string;
    /** FS shim for tests. */
    fs?: Pick<typeof fs, 'existsSync' | 'readFileSync'>;
}

export interface LoadedConfigFile {
    config: CSMcpV3Config;
    sourcePath: string;
}

export function loadConfigFile(opts: LoadConfigFileOptions = {}): LoadedConfigFile | null {
    const fsMod = opts.fs ?? fs;
    const env = opts.env ?? process.env;
    const workspaceRoot = opts.workspaceRoot ?? process.cwd();
    const decrypt = opts.decryptor ?? defaultDecryptor;

    const sourcePath = resolveConfigFilePath({
        explicitPath: opts.explicitPath,
        env,
        workspaceRoot,
        fs: fsMod,
    });
    if (!sourcePath) return null;

    let raw: string;
    try {
        raw = fsMod.readFileSync(sourcePath, 'utf-8');
    } catch (e) {
        throw typedError('config-invalid',
            `Cannot read config file at ${sourcePath}: ${(e as Error).message}. On Linux/Mac, try 'chmod 600 ${path.basename(sourcePath)}'.`,
            'configFile',
            { sourcePath });
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        throw typedError('config-invalid',
            `Invalid JSON in ${sourcePath}: ${(e as Error).message}. Run 'npx cs-playwright-mcp init-config --force' to regenerate.`,
            'configFile',
            { sourcePath });
    }

    const validation = CSMcpV3ConfigSchema.safeParse(parsed);
    if (!validation.success) {
        const issues = validation.error.issues.slice(0, 5).map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ');
        throw typedError('config-invalid',
            `Schema violation in ${sourcePath}: ${issues}`,
            'configFile',
            { sourcePath, issues: validation.error.issues });
    }

    const decrypted = deepDecrypt(validation.data, decrypt) as CSMcpV3Config;
    return { config: decrypted, sourcePath };
}

export function resolveConfigFilePath(opts: {
    explicitPath?: string;
    env: NodeJS.ProcessEnv;
    workspaceRoot: string;
    fs: Pick<typeof fs, 'existsSync'>;
}): string | undefined {
    const { explicitPath, env, workspaceRoot, fs: fsMod } = opts;
    if (explicitPath && fsMod.existsSync(explicitPath)) return path.resolve(explicitPath);

    const envPath = env.CS_QA_CONFIG;
    if (envPath && envPath.trim() && fsMod.existsSync(envPath)) return path.resolve(envPath);

    const cwd = process.cwd();
    const candidates = [
        path.join(cwd, CONFIG_FILENAME),
        path.join(workspaceRoot, CONFIG_FILENAME),
        path.join(cwd, LEGACY_CONFIG_FILENAME),
        path.join(workspaceRoot, LEGACY_CONFIG_FILENAME),
    ];
    for (const c of candidates) {
        if (fsMod.existsSync(c)) return c;
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Decryption helper
// ---------------------------------------------------------------------------

function deepDecrypt<T>(value: T, decrypt: (v: string) => string): T {
    if (typeof value === 'string' && value.startsWith(ENCRYPTED_PREFIX)) {
        return decrypt(value) as unknown as T;
    }
    if (Array.isArray(value)) {
        return value.map(v => deepDecrypt(v, decrypt)) as unknown as T;
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = deepDecrypt(v, decrypt);
        return out as unknown as T;
    }
    return value;
}

let cachedDecryptor: ((v: string) => string) | undefined;

function defaultDecryptor(value: string): string {
    if (!cachedDecryptor) {
        try {
            const { CSEncryptionUtil } = require('../../../utils/CSEncryptionUtil');
            const util = CSEncryptionUtil.getInstance();
            cachedDecryptor = (v: string) => util.decrypt(v);
        } catch {
            cachedDecryptor = (v: string) => (v.startsWith(ENCRYPTED_PREFIX) ? v.slice(ENCRYPTED_PREFIX.length) : v);
        }
    }
    return cachedDecryptor!(value);
}

// ---------------------------------------------------------------------------
// Truthy-flag helper (JSON hand-edits often use "true"/"yes"/1)
// ---------------------------------------------------------------------------

export function parseTruthyFlag(value: unknown): boolean {
    if (value === undefined || value === null) return false;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    const normalized = String(value).trim().toLowerCase();
    return normalized === 'true' || normalized === 'yes' || normalized === '1' || normalized === 'on' || normalized === 'y';
}

// ---------------------------------------------------------------------------
// Redaction (used by init-config --show + any diagnostic surface)
// ---------------------------------------------------------------------------

const SECRET_KEY_PATTERNS = [
    /^personalaccesstoken$/i, /^pat$/i,
    /password/i, /token/i, /secret/i,
    /apikey$/i, /api[_-]?key$/i,
];

function isSecretKey(key: string): boolean {
    return SECRET_KEY_PATTERNS.some(rx => rx.test(key));
}

export function redactSecrets<T>(config: T): T {
    return redactValue(config, false) as T;
}

function redactValue(value: unknown, parentIsSecret: boolean): unknown {
    if (parentIsSecret) {
        if (value === undefined || value === null || value === '') return value;
        return '***REDACTED***';
    }
    if (Array.isArray(value)) return value.map(v => redactValue(v, false));
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, isSecretKey(k));
        return out;
    }
    return value;
}

// ---------------------------------------------------------------------------
// Starter template — written by `init-config` and `init-agents`
// ---------------------------------------------------------------------------

export function starterConfigTemplate(): CSMcpV3Config {
    return {
        version: '1',
        ado: {
            organization: '',
            project: '',
            baseUrl: 'https://dev.azure.com',
            personalAccessToken: 'ENCRYPTED:paste-output-of-cs-playwright-mcp-encrypt-here',
            apiVersion: '7.1',
            defaults: {
                // Numeric IDs are visible placeholders — empty string means "unset".
                // Set to a positive integer to activate the corresponding default.
                testPlanId: '' as unknown as number,
                testSuiteId: '' as unknown as number,
                testCaseId: '' as unknown as number,
                workItemId: '' as unknown as number,
                buildId: '' as unknown as number,
                environment: '',
                runName: 'CS Automated Run - {date} {time}',
                areaPath: '',
                iterationPath: '',
                appUrl: '',
            },
            proxy: {
                enabled: false,
                host: '',
                port: 8080,
                protocol: 'http',
                authRequired: false,
                auth: { username: '', password: 'ENCRYPTED:paste-output-of-cs-playwright-mcp-encrypt-here' },
                bypassList: [],
            },
            upload: {
                attachments: true,
                screenshots: true,
                videos: false,
                logs: true,
                har: false,
                traces: false,
            },
            bug: {
                areaPath: '',
                iterationPath: '',
                assignedTo: '',
                priority: 2,
                severity: '3 - Medium',
                tags: [],
            },
        },
        legacy: {
            sourcePaths: [],
            frameworks: [],
        },
        mcp: {
            adoDomains: ['work-items'],
            strictMode: false,
            cacheTtlMs: 300000,
            journalDir: '.cct-qa',
            hmacSecret: 'ENCRYPTED:paste-output-of-cs-playwright-mcp-encrypt-here',
        },
        otel: {
            exporterOtlpEndpoint: '',
        },
        nodeExtraCaCerts: '',
        logging: { level: 'info' },
    };
}
