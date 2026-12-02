// src/database/auth/CSEntraTokenProvider.ts
//
// Gets Microsoft Entra access tokens for Azure SQL / SQL Server and keeps them fresh.
// - The credential comes from @azure/identity (installed with the SQL Server driver).
// - Browser and device-code sign-ins are cached in a file in the user's home folder (owner-only permissions)
//   so parallel workers and later runs don't ask again until the token expires. One worker signs in; the
//   others wait for it.
// - Tokens are registered with the secret masker, so they never appear in logs or reports.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EntraSettings } from './CSSqlServerAuth';

export const DEFAULT_SQL_SCOPE = 'https://database.windows.net/.default';
/** Refresh when less than this is left, so a connection opened late in a step still has a valid token. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const LOCK_WAIT_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;

export interface EntraToken {
    token: string;
    expiresOnTimestamp: number;
}

/** Who the token belongs to, read from its claims (no signature check: for messages only). */
export interface TokenIdentity {
    account?: string;
    kind: 'user' | 'app' | 'unknown';
    tenantId?: string;
    audience?: string;
    expiresOn?: Date;
}

export function decodeJwtClaims(token: string): Record<string, any> | undefined {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return undefined;
    try {
        const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        return JSON.parse(json);
    } catch {
        return undefined;
    }
}

export function tokenIdentity(token: string): TokenIdentity {
    const c = decodeJwtClaims(token);
    if (!c) return { kind: 'unknown' };
    const account = c.upn || c.unique_name || c.preferred_username || c.email || c.app_displayname || c.appid || c.azp || c.oid;
    const kind: TokenIdentity['kind'] = c.upn || c.unique_name || c.preferred_username ? 'user' : (c.appid || c.azp || c.idtyp === 'app' ? 'app' : 'unknown');
    return {
        account: account ? String(account) : undefined,
        kind,
        tenantId: c.tid,
        audience: Array.isArray(c.aud) ? c.aud.join(',') : c.aud,
        expiresOn: typeof c.exp === 'number' ? new Date(c.exp * 1000) : undefined,
    };
}

/** "a***@contoso.com" style: enough to recognise the account, not enough to harvest it from a shared report. */
export function maskAccount(account: string | undefined): string {
    if (!account) return 'unknown identity';
    const at = account.indexOf('@');
    if (at > 1) return `${account[0]}***${account.slice(at)}`;
    if (/^[0-9a-f-]{36}$/i.test(account)) return `${account.slice(0, 8)}…`;
    return account;
}

/** The SQL audience must be database.windows.net (or a sovereign-cloud equivalent); an ARM or Graph token won't work. */
export function checkSqlAudience(token: string): string | undefined {
    const aud = tokenIdentity(token).audience;
    if (!aud) return undefined;
    if (/database\.(windows|chinacloudapi|usgovcloudapi|cloudapi)\.(net|de|cn)|database\.fabric\.microsoft\.com|^022907d3-0f1b-48f7-badc-1ba6abab6d66$/i.test(aud)) return undefined;
    return `The access token is for "${aud}", not for Azure SQL. Get it with: az account get-access-token --resource https://database.windows.net/`;
}

function loadIdentityModule(): any {
    try {
        return require('@azure/identity'); // eslint-disable-line @typescript-eslint/no-var-requires
    } catch {
        // @azure/identity comes with the SQL Server driver (tedious); resolve it from there when it isn't hoisted.
        try {
            const tediousDir = path.dirname(require.resolve('tedious/package.json'));
            const p = require.resolve('@azure/identity', { paths: [tediousDir] });
            return require(p); // eslint-disable-line @typescript-eslint/no-var-requires
        } catch {
            throw new Error('Microsoft Entra sign-in needs the @azure/identity package. It is installed with the SQL Server driver; run "npm install mssql" (or "npm install @azure/identity").');
        }
    }
}

export interface ProviderDeps {
    /** The @azure/identity module (tests pass a fake). */
    identity?: any;
    now?: () => number;
    cacheDir?: string;
    /** Shows the device-code message (default: console). */
    prompt?: (message: string) => void;
    /** Called with each new token so it can be masked in logs. */
    onToken?: (token: string) => void;
}

export class CSEntraTokenProvider {
    private static readonly shared = new Map<string, CSEntraTokenProvider>();

    private credential: any;
    private cached: EntraToken | undefined;
    private inFlight: Promise<EntraToken> | undefined;
    private readonly now: () => number;

    constructor(readonly settings: EntraSettings, readonly alias: string, private readonly deps: ProviderDeps = {}) {
        this.now = deps.now ?? (() => Date.now());
    }

    /** One provider per distinct sign-in, shared by all connections and pools of this process. */
    static forSettings(settings: EntraSettings, alias: string, deps?: ProviderDeps): CSEntraTokenProvider {
        const key = CSEntraTokenProvider.cacheKey(settings);
        let p = CSEntraTokenProvider.shared.get(key);
        if (!p) {
            p = new CSEntraTokenProvider(settings, alias, deps);
            CSEntraTokenProvider.shared.set(key, p);
        }
        return p;
    }

    static clearShared(): void {
        CSEntraTokenProvider.shared.clear();
    }

    static cacheKey(s: EntraSettings): string {
        return [s.type, s.tenantId || '', s.clientId || '', (s.loginHint || '').toLowerCase(), s.scope || DEFAULT_SQL_SCOPE,
            s.type === 'entra-access-token' ? crypto.createHash('sha256').update(s.accessToken || '').digest('hex').slice(0, 16) : ''].join('|');
    }

    get scope(): string {
        return this.settings.scope || DEFAULT_SQL_SCOPE;
    }

    /** The current token (synchronous; call ensureFresh() first). */
    current(): string {
        if (!this.cached) throw new Error('No Microsoft Entra token yet: call getToken() first.');
        return this.cached.token;
    }

    /** Who signed in, for the log: "user j***@contoso.com, token valid until 14:05". */
    describe(): string {
        if (!this.cached) return `${this.settings.type} (not signed in yet)`;
        const id = tokenIdentity(this.cached.token);
        const until = new Date(this.cached.expiresOnTimestamp).toLocaleTimeString();
        return `${this.settings.type} as ${id.kind === 'app' ? 'app' : 'user'} ${maskAccount(id.account)}, token valid until ${until}`;
    }

    /** Makes sure the token is valid for at least five more minutes. */
    async ensureFresh(): Promise<void> {
        await this.getToken();
    }

    async getToken(): Promise<EntraToken> {
        if (this.cached && this.cached.expiresOnTimestamp - this.now() > REFRESH_MARGIN_MS) return this.cached;
        if (this.inFlight) return this.inFlight;
        this.inFlight = this.fetchToken().finally(() => { this.inFlight = undefined; });
        return this.inFlight;
    }

    private remember(t: EntraToken): EntraToken {
        this.cached = t;
        try { this.deps.onToken?.(t.token); } catch { /* masking is best effort */ }
        return t;
    }

    private async fetchToken(): Promise<EntraToken> {
        const s = this.settings;
        if (s.type === 'entra-access-token') {
            const token = String(s.accessToken || '').replace(/^Bearer\s+/i, '').trim();
            const wrongAudience = checkSqlAudience(token);
            if (wrongAudience) throw new Error(`Database "${this.alias}": ${wrongAudience}`);
            const exp = tokenIdentity(token).expiresOn?.getTime();
            if (exp !== undefined && exp <= this.now()) {
                throw new Error(`Database "${this.alias}": the access token in DB_${this.alias.toUpperCase()}_ACCESS_TOKEN expired at ${new Date(exp).toISOString()}. Get a new one (tokens last about an hour).`);
            }
            return this.remember({ token, expiresOnTimestamp: exp ?? this.now() + 30 * 60 * 1000 });
        }
        const fileCache = this.usesFileCache();
        if (fileCache) {
            const fromFile = this.readFileCache();
            if (fromFile) return this.remember(fromFile);
            return this.remember(await this.withSignInLock(async () => {
                const again = this.readFileCache(); // another worker may have signed in while we waited
                if (again) return again;
                const t = await this.requestToken();
                this.writeFileCache(t);
                return t;
            }));
        }
        return this.remember(await this.requestToken());
    }

    private async requestToken(): Promise<EntraToken> {
        const credential = this.getCredential();
        const result = await credential.getToken(this.scope);
        if (!result || !result.token) {
            throw new Error(`Microsoft Entra sign-in (${this.settings.type}) returned no token.`);
        }
        return { token: result.token, expiresOnTimestamp: result.expiresOnTimestamp ?? (tokenIdentity(result.token).expiresOn?.getTime() ?? this.now() + 30 * 60 * 1000) };
    }

    /** The @azure/identity credential for the sign-in type. */
    getCredential(): any {
        if (this.credential) return this.credential;
        const id = this.deps.identity ?? loadIdentityModule();
        const s = this.settings;
        const tenantId = s.tenantId;
        switch (s.type) {
            case 'entra-interactive':
                this.credential = new id.InteractiveBrowserCredential({
                    ...(tenantId ? { tenantId } : {}),
                    ...(s.clientId ? { clientId: s.clientId } : {}),
                    ...(s.loginHint ? { loginHint: s.loginHint } : {}),
                });
                break;
            case 'entra-device-code': {
                const prompt = this.deps.prompt ?? ((m: string) => console.log(`\n[Database ${this.alias}] ${m}\n`));
                this.credential = new id.DeviceCodeCredential({
                    ...(tenantId ? { tenantId } : {}),
                    ...(s.clientId ? { clientId: s.clientId } : {}),
                    userPromptCallback: (info: any) => prompt(info?.message || `Open ${info?.verificationUri} and enter ${info?.userCode}`),
                });
                break;
            }
            case 'entra-cli':
                this.credential = new id.AzureCliCredential({ ...(tenantId ? { tenantId } : {}) });
                break;
            case 'entra-default':
                this.credential = new id.DefaultAzureCredential({
                    ...(tenantId ? { tenantId } : {}),
                    ...(s.clientId ? { managedIdentityClientId: s.clientId, workloadIdentityClientId: s.clientId } : {}),
                });
                break;
            case 'entra-service-principal':
                this.credential = s.certificatePath
                    ? new id.ClientCertificateCredential(tenantId, s.clientId, s.certificatePath)
                    : new id.ClientSecretCredential(tenantId, s.clientId, s.clientSecret);
                break;
            case 'entra-managed-identity':
                this.credential = s.clientId ? new id.ManagedIdentityCredential({ clientId: s.clientId }) : new id.ManagedIdentityCredential();
                break;
            case 'entra-azure-pipelines':
                if (!id.AzurePipelinesCredential) throw new Error('This @azure/identity version has no AzurePipelinesCredential; update @azure/identity, or use an AzureCLI step with entra-cli.');
                this.credential = new id.AzurePipelinesCredential(tenantId, s.clientId, s.serviceConnectionId, s.systemAccessToken);
                break;
            default:
                throw new Error(`Not a Microsoft Entra sign-in type: ${s.type}`);
        }
        return this.credential;
    }

    // --- file cache (browser / device-code sign-ins only) -------------------------------------------------------

    private usesFileCache(): boolean {
        return this.settings.tokenCache !== false && (this.settings.type === 'entra-interactive' || this.settings.type === 'entra-device-code');
    }

    private cacheDir(): string {
        return this.deps.cacheDir ?? process.env.CS_ENTRA_TOKEN_CACHE_DIR ?? path.join(os.homedir(), '.cs-framework', 'entra-tokens');
    }

    private cacheFile(): string {
        const name = crypto.createHash('sha256').update(CSEntraTokenProvider.cacheKey(this.settings)).digest('hex').slice(0, 32);
        return path.join(this.cacheDir(), `${name}.json`);
    }

    private readFileCache(): EntraToken | undefined {
        try {
            const raw = JSON.parse(fs.readFileSync(this.cacheFile(), 'utf8'));
            if (typeof raw?.token === 'string' && typeof raw?.expiresOnTimestamp === 'number' && raw.expiresOnTimestamp - this.now() > REFRESH_MARGIN_MS) {
                return { token: raw.token, expiresOnTimestamp: raw.expiresOnTimestamp };
            }
        } catch { /* no cache yet */ }
        return undefined;
    }

    private writeFileCache(t: EntraToken): void {
        try {
            fs.mkdirSync(this.cacheDir(), { recursive: true, mode: 0o700 });
            const file = this.cacheFile();
            const tmp = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(t), { mode: 0o600 });
            fs.renameSync(tmp, file);
        } catch { /* a cache we can't write just means signing in again next run */ }
    }

    /** Only one process signs in at a time; the others wait and then read the cached token. */
    private async withSignInLock<T>(fn: () => Promise<T>): Promise<T> {
        let fd: number | undefined;
        const lock = `${this.cacheFile()}.lock`;
        try { fs.mkdirSync(this.cacheDir(), { recursive: true, mode: 0o700 }); } catch { /* checked below */ }
        const started = this.now();
        while (fd === undefined) {
            try {
                fd = fs.openSync(lock, 'wx', 0o600);
            } catch (e: any) {
                if (e?.code !== 'EEXIST') return fn(); // can't lock (read-only home): sign in without one
                try {
                    if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue; }
                } catch { continue; }
                const waiting = this.readFileCache();
                if (waiting) return waiting as unknown as T;
                if (this.now() - started > LOCK_WAIT_MS) throw new Error(`Database "${this.alias}": timed out waiting for another worker's Microsoft Entra sign-in. Delete ${lock} if no sign-in window is open.`);
                await new Promise((r) => setTimeout(r, 500));
            }
        }
        try {
            return await fn();
        } finally {
            try { fs.closeSync(fd); } catch { /* ignore */ }
            try { fs.unlinkSync(lock); } catch { /* ignore */ }
        }
    }

    /** Removes cached browser/device-code tokens (for "sign out" or switching accounts). */
    static clearFileCache(cacheDir?: string): number {
        const dir = cacheDir ?? process.env.CS_ENTRA_TOKEN_CACHE_DIR ?? path.join(os.homedir(), '.cs-framework', 'entra-tokens');
        let n = 0;
        try {
            for (const f of fs.readdirSync(dir)) {
                if (f.endsWith('.json')) { fs.unlinkSync(path.join(dir, f)); n++; }
            }
        } catch { /* nothing cached */ }
        return n;
    }
}
