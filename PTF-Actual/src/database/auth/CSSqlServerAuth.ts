// src/database/auth/CSSqlServerAuth.ts
//
// How a SQL Server / Azure SQL connection signs in, read from the DB_<ALIAS>_* settings or from a
// connection string (JDBC, ADO.NET or ODBC style), and plain-language explanations of connection errors.

/** The ways a SQL Server connection can sign in. */
export type SqlServerAuthType =
    | 'sql'                       // SQL login: user name + password
    | 'windows'                   // Windows integrated (Trusted_Connection) or NTLM with DOMAIN\user
    | 'entra-interactive'         // Microsoft Entra: browser sign-in (MFA works); for people on their own machine
    | 'entra-device-code'         // Microsoft Entra: a code to enter on https://microsoft.com/devicelogin
    | 'entra-cli'                 // Microsoft Entra: the account signed in to the Azure CLI (az login)
    | 'entra-default'             // Microsoft Entra: DefaultAzureCredential chain (environment, workload identity, managed identity, CLI, ...)
    | 'entra-service-principal'   // Microsoft Entra: an app registration with a client secret or certificate
    | 'entra-managed-identity'    // Microsoft Entra: the managed identity of the Azure resource the tests run on
    | 'entra-azure-pipelines'     // Microsoft Entra: an Azure DevOps service connection with workload identity federation
    | 'entra-access-token';       // Microsoft Entra: an access token obtained elsewhere (for example by an AzureCLI pipeline step)

export const ENTRA_AUTH_TYPES: SqlServerAuthType[] = [
    'entra-interactive', 'entra-device-code', 'entra-cli', 'entra-default', 'entra-service-principal',
    'entra-managed-identity', 'entra-azure-pipelines', 'entra-access-token'
];

export function isEntraAuth(type: SqlServerAuthType | undefined): boolean {
    return !!type && type.startsWith('entra-');
}

/** Microsoft Entra sign-in settings for one connection. Secrets stay in memory only. */
export interface EntraSettings {
    type: SqlServerAuthType;
    tenantId?: string;
    /** App (client) id: of the service principal, the user-assigned managed identity, or the public client used for browser sign-in. */
    clientId?: string;
    clientSecret?: string;
    certificatePath?: string;
    /** A ready-made access token (entra-access-token). */
    accessToken?: string;
    /** The account to suggest at browser sign-in. */
    loginHint?: string;
    /** Azure DevOps service connection id (entra-azure-pipelines). */
    serviceConnectionId?: string;
    /** Azure DevOps System.AccessToken (entra-azure-pipelines). */
    systemAccessToken?: string;
    /** Keep tokens from browser or device-code sign-in in a file so parallel workers and later runs don't ask again. Default true. */
    tokenCache?: boolean;
    /** Token scope; defaults to https://database.windows.net/.default (Azure public cloud). */
    scope?: string;
}

const ALIASES: Record<string, SqlServerAuthType> = {
    // our names
    sql: 'sql', sqlpassword: 'sql', password: 'sql', sqlserver: 'sql', default: 'sql',
    windows: 'windows', integrated: 'windows', trusted: 'windows', ntlm: 'windows', windowsintegrated: 'windows',
    entrainteractive: 'entra-interactive', entradevicecode: 'entra-device-code', entracli: 'entra-cli',
    entradefault: 'entra-default', entraserviceprincipal: 'entra-service-principal',
    entramanagedidentity: 'entra-managed-identity', entraazurepipelines: 'entra-azure-pipelines',
    entraaccesstoken: 'entra-access-token',
    // JDBC / ODBC / ADO.NET names ("ActiveDirectoryX" and "Active Directory X")
    activedirectoryinteractive: 'entra-interactive',
    activedirectorydevicecodeflow: 'entra-device-code', activedirectorydevicecode: 'entra-device-code',
    activedirectoryazcli: 'entra-cli', activedirectoryazurecli: 'entra-cli',
    activedirectorydefault: 'entra-default',
    activedirectoryserviceprincipal: 'entra-service-principal', activedirectoryserviceprincipalcertificate: 'entra-service-principal',
    activedirectorymanagedidentity: 'entra-managed-identity', activedirectorymsi: 'entra-managed-identity',
    activedirectoryworkloadidentity: 'entra-default',
    activedirectoryaccesstoken: 'entra-access-token', accesstoken: 'entra-access-token',
    // short forms people type
    interactive: 'entra-interactive', mfa: 'entra-interactive', devicecode: 'entra-device-code', azcli: 'entra-cli', cli: 'entra-cli',
    serviceprincipal: 'entra-service-principal', spn: 'entra-service-principal', managedidentity: 'entra-managed-identity', msi: 'entra-managed-identity',
    azurepipelines: 'entra-azure-pipelines', workloadidentity: 'entra-default', token: 'entra-access-token'
};

/**
 * The sign-in type for a setting value such as "entra-interactive", "ActiveDirectoryManagedIdentity" or
 * "Active Directory Default". Throws with the accepted values when the value is not known.
 */
export function normalizeAuthType(value: string | undefined | null): SqlServerAuthType | undefined {
    if (value === undefined || value === null || String(value).trim() === '') return undefined;
    const key = String(value).toLowerCase().replace(/[\s_\-]/g, '');
    const found = ALIASES[key];
    if (found) return found;
    if (key === 'activedirectorypassword') {
        throw new Error('Sign-in type "ActiveDirectoryPassword" (Entra user name + password) is not supported: it fails with MFA and Microsoft is retiring it. Use entra-interactive on your own machine, or entra-service-principal / entra-access-token in pipelines.');
    }
    if (key === 'activedirectoryintegrated') {
        throw new Error('Sign-in type "ActiveDirectoryIntegrated" is not available in Node.js. Use entra-interactive (browser sign-in, single sign-on usually applies) or entra-cli.');
    }
    throw new Error(`Unknown SQL Server sign-in type "${value}". Use one of: sql, windows, ${ENTRA_AUTH_TYPES.join(', ')}.`);
}

/** The parts of a SQL Server connection string the framework uses. */
export interface ParsedSqlServerConnectionString {
    host?: string;
    instanceName?: string;
    port?: number;
    database?: string;
    username?: string;
    password?: string;
    authType?: SqlServerAuthType;
    clientId?: string;
    clientSecret?: string;
    tenantId?: string;
    encrypt?: boolean;
    trustServerCertificate?: boolean;
    hostNameInCertificate?: string;
    connectTimeoutMs?: number;
    /** Settings that were in the string but are not used (shown in the log so nobody wonders). */
    ignored: string[];
}

function bool(v: string | undefined): boolean | undefined {
    if (v === undefined) return undefined;
    const s = v.trim().toLowerCase();
    if (['true', 'yes', '1', 'mandatory', 'strict'].includes(s)) return true;
    if (['false', 'no', '0', 'optional', 'disable'].includes(s)) return false;
    return undefined;
}

/** Splits "a=1;b={x;y};c=3" into pairs, honouring {braces} (JDBC/ODBC) and "quotes" (ADO.NET). */
function splitPairs(s: string): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    let i = 0;
    while (i < s.length) {
        while (i < s.length && (s[i] === ';' || s[i] === ' ')) i++;
        const eq = s.indexOf('=', i);
        if (eq < 0) break;
        const key = s.slice(i, eq).trim();
        i = eq + 1;
        let value = '';
        const open = s[i];
        if (open === '{' || open === '"' || open === "'") {
            const close = open === '{' ? '}' : open;
            i++;
            while (i < s.length) {
                if (s[i] === close) {
                    if (s[i + 1] === close) { value += close; i += 2; continue; } // doubled close = literal
                    i++;
                    break;
                }
                value += s[i++];
            }
            while (i < s.length && s[i] !== ';') i++;
        } else {
            const semi = s.indexOf(';', i);
            value = (semi < 0 ? s.slice(i) : s.slice(i, semi)).trim();
            i = semi < 0 ? s.length : semi;
        }
        if (key) out.push([key, value]);
    }
    return out;
}

function hostPortInstance(raw: string): { host?: string; port?: number; instanceName?: string } {
    let s = raw.trim().replace(/^tcp:/i, '');
    let port: number | undefined;
    const comma = s.lastIndexOf(',');
    if (comma > 0 && /^\d+$/.test(s.slice(comma + 1).trim())) { port = Number(s.slice(comma + 1).trim()); s = s.slice(0, comma); }
    let instanceName: string | undefined;
    const slash = s.indexOf('\\');
    if (slash > 0) { instanceName = s.slice(slash + 1); s = s.slice(0, slash); }
    return { host: s || undefined, port, instanceName };
}

/**
 * Reads a SQL Server connection string in any of the common forms:
 * - JDBC:    jdbc:sqlserver://host[\instance][:port];databaseName=db;authentication=ActiveDirectoryManagedIdentity;msiClientId=...
 * - ADO.NET: Server=tcp:host,1433;Initial Catalog=db;Authentication=Active Directory Default;User Id=<client id>;Encrypt=True
 * - ODBC:    Driver={ODBC Driver 18 for SQL Server};Server=tcp:host,1433;Database=db;Authentication=ActiveDirectoryInteractive
 * Returns undefined for strings that are not SQL Server ones (mysql://, postgres://, ...).
 */
export function parseSqlServerConnectionString(input: string | undefined | null): ParsedSqlServerConnectionString | undefined {
    if (!input || !String(input).trim()) return undefined;
    const s = String(input).trim();
    if (/^(mysql|postgres|postgresql|mongodb(\+srv)?|redis|rediss|oracle):/i.test(s)) return undefined;
    const r: ParsedSqlServerConnectionString = { ignored: [] };
    let rest = s;
    const jdbc = /^jdbc:sqlserver:\/\/([^;]*)(;.*)?$/i.exec(s);
    if (jdbc) {
        let hostPart = jdbc[1];
        rest = jdbc[2] || '';
        const colon = hostPart.lastIndexOf(':');
        if (colon > 0 && /^\d+$/.test(hostPart.slice(colon + 1))) { r.port = Number(hostPart.slice(colon + 1)); hostPart = hostPart.slice(0, colon); }
        const hp = hostPortInstance(hostPart);
        r.host = hp.host; r.instanceName = hp.instanceName;
    } else if (!/=/.test(s)) {
        return undefined;
    }
    let msiClientId: string | undefined;
    let userId: string | undefined;
    for (const [k, v] of splitPairs(rest)) {
        const key = k.toLowerCase().replace(/\s+/g, '');
        switch (key) {
            case 'server': case 'datasource': case 'address': case 'addr': case 'networkaddress': case 'servername': {
                const hp = hostPortInstance(v);
                r.host = hp.host ?? r.host; r.port = hp.port ?? r.port; r.instanceName = hp.instanceName ?? r.instanceName;
                break;
            }
            case 'port': case 'portnumber': if (/^\d+$/.test(v)) r.port = Number(v); break;
            case 'instancename': r.instanceName = v; break;
            case 'database': case 'databasename': case 'initialcatalog': r.database = v; break;
            case 'user': case 'userid': case 'uid': case 'username': userId = v; break;
            case 'password': case 'pwd': r.password = v; break;
            case 'authentication': r.authType = normalizeAuthType(v); break;
            case 'msiclientid': msiClientId = v; break;
            case 'aadsecureprincipalid': r.clientId = v; break;
            case 'aadsecureprincipalsecret': r.clientSecret = v; break;
            case 'tenantid': r.tenantId = v; break;
            case 'encrypt': { const b = bool(v); if (b !== undefined) r.encrypt = b; break; }
            case 'trustservercertificate': { const b = bool(v); if (b !== undefined) r.trustServerCertificate = b; break; }
            case 'hostnameincertificate': r.hostNameInCertificate = v; break;
            case 'logintimeout': case 'connecttimeout': case 'connectiontimeout': case 'timeout':
                if (/^\d+$/.test(v)) r.connectTimeoutMs = Number(v) * 1000; break;
            case 'integratedsecurity': case 'trustedconnection': { const b = bool(v) ?? /^sspi$/i.test(v); if (b) r.authType = r.authType ?? 'windows'; break; }
            case 'driver': case 'multipleactiveresultsets': case 'applicationname': case 'applicationintent': case 'persistsecurityinfo':
                r.ignored.push(k); break;
            default: r.ignored.push(k);
        }
    }
    // The user id means different things per sign-in type: a SQL login, the managed identity's client id, or the service principal's app id.
    if (r.authType === 'entra-managed-identity' || r.authType === 'entra-default') {
        r.clientId = msiClientId || r.clientId || userId;
    } else if (r.authType === 'entra-service-principal') {
        r.clientId = r.clientId || userId;
        r.clientSecret = r.clientSecret || r.password;
        r.password = undefined;
    } else if (r.authType === 'entra-interactive') {
        if (userId) r.username = userId; // login hint
    } else if (userId) {
        r.username = userId;
    }
    if (msiClientId && !r.clientId) r.clientId = msiClientId;
    if (!r.host) return undefined;
    return r;
}

/** Reads a setting; values like ${ENV_NAME} are already resolved by the configuration manager. */
type Getter = (key: string) => string | undefined;

/**
 * The Microsoft Entra settings for a connection alias, from DB_<ALIAS>_AUTH_TYPE and friends, falling back to what the
 * connection string said. Returns undefined when the connection does not use Entra.
 */
export function readEntraSettings(alias: string, get: Getter, parsed?: ParsedSqlServerConnectionString): EntraSettings | undefined {
    const A = `DB_${alias.toUpperCase()}_`;
    const val = (k: string) => {
        const v = get(A + k);
        return v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim();
    };
    const type = normalizeAuthType(val('AUTH_TYPE') ?? val('AUTHENTICATION')) ?? parsed?.authType;
    if (!type || !isEntraAuth(type)) return undefined;
    const envFallback = (name: string) => (process.env[name] && process.env[name]!.trim()) || undefined;
    const settings: EntraSettings = {
        type,
        tenantId: val('TENANT_ID') ?? parsed?.tenantId ?? (type === 'entra-service-principal' || type === 'entra-azure-pipelines' ? envFallback('AZURE_TENANT_ID') : undefined),
        clientId: val('CLIENT_ID') ?? parsed?.clientId ?? (type === 'entra-service-principal' || type === 'entra-azure-pipelines' ? envFallback('AZURE_CLIENT_ID') : undefined),
        clientSecret: val('CLIENT_SECRET') ?? parsed?.clientSecret ?? (type === 'entra-service-principal' ? envFallback('AZURE_CLIENT_SECRET') : undefined),
        certificatePath: val('CLIENT_CERTIFICATE_PATH') ?? (type === 'entra-service-principal' ? envFallback('AZURE_CLIENT_CERTIFICATE_PATH') : undefined),
        accessToken: val('ACCESS_TOKEN'),
        loginHint: val('LOGIN_HINT') ?? parsed?.username,
        serviceConnectionId: val('SERVICE_CONNECTION_ID') ?? envFallback('AZURESUBSCRIPTION_SERVICE_CONNECTION_ID'),
        systemAccessToken: val('SYSTEM_ACCESS_TOKEN') ?? envFallback('SYSTEM_ACCESSTOKEN'),
        scope: val('TOKEN_SCOPE'),
    };
    const cache = val('TOKEN_CACHE');
    settings.tokenCache = cache === undefined ? true : !/^(false|no|0|off)$/i.test(cache);
    validateEntraSettings(alias, settings);
    return settings;
}

/** Throws a clear message when a setting the chosen sign-in type needs is missing. */
export function validateEntraSettings(alias: string, s: EntraSettings): void {
    const A = `DB_${alias.toUpperCase()}_`;
    const need = (cond: boolean, msg: string) => { if (!cond) throw new Error(`Database "${alias}" (${s.type}): ${msg}`); };
    switch (s.type) {
        case 'entra-service-principal':
            need(!!s.tenantId, `set ${A}TENANT_ID (the directory id).`);
            need(!!s.clientId, `set ${A}CLIENT_ID (the app registration's application id).`);
            need(!!(s.clientSecret || s.certificatePath), `set ${A}CLIENT_SECRET (keep it encrypted or in a pipeline secret) or ${A}CLIENT_CERTIFICATE_PATH.`);
            break;
        case 'entra-access-token':
            need(!!s.accessToken, `set ${A}ACCESS_TOKEN, for example ${A}ACCESS_TOKEN=\${SQL_ACCESS_TOKEN} with the token from "az account get-access-token --resource https://database.windows.net/".`);
            break;
        case 'entra-azure-pipelines':
            need(!!s.tenantId && !!s.clientId && !!s.serviceConnectionId, `set ${A}TENANT_ID, ${A}CLIENT_ID and ${A}SERVICE_CONNECTION_ID (the Azure DevOps service connection's id) - or use an AzureCLI step with entra-cli.`);
            need(!!s.systemAccessToken, `the pipeline must pass System.AccessToken: add "env: SYSTEM_ACCESSTOKEN: $(System.AccessToken)" to the step.`);
            break;
        default:
            break;
    }
}

/** A connection error explained: what went wrong and what to do. */
export interface ExplainedConnectionError {
    kind: 'dns' | 'network' | 'firewall' | 'no-database-user' | 'sign-in' | 'certificate' | 'database' | 'login' | 'other';
    message: string;
}

/**
 * Turns a driver or sign-in error into a sentence a tester can act on. `host`/`port` name what was tried;
 * `entra` says whether Microsoft Entra sign-in was used.
 */
export function explainSqlServerConnectionError(error: any, ctx: { host?: string; port?: number; database?: string; entra?: boolean; authType?: string }): ExplainedConnectionError | undefined {
    const parts: string[] = [];
    const collect = (e: any, depth = 0) => {
        if (!e || depth > 4) return;
        if (e.message) parts.push(String(e.message));
        if (e.code) parts.push(String(e.code));
        if (e.number) parts.push(`#${e.number}`);
        if (Array.isArray(e.errors)) e.errors.forEach((x: any) => collect(x, depth + 1));
        if (e.originalError) collect(e.originalError, depth + 1);
        if (e.cause) collect(e.cause, depth + 1);
    };
    collect(error);
    const all = parts.join(' | ');
    const where = `${ctx.host || 'the server'}${ctx.port ? `:${ctx.port}` : ''}`;
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(all)) {
        return { kind: 'dns', message: `The server name ${ctx.host} could not be found (DNS). Check the host name; for an Azure SQL private endpoint this machine needs the private DNS zone (privatelink.database.windows.net) to resolve it.` };
    }
    if (/Client with IP address .* is not allowed|#40615|\b40615\b/i.test(all)) {
        return { kind: 'firewall', message: `The Azure SQL server's firewall refused this machine's IP address. Ask for a firewall rule, or connect through the server's private endpoint.` };
    }
    if (/Deny Public Network Access|#47073|\b47073\b/i.test(all)) {
        return { kind: 'firewall', message: `The Azure SQL server only accepts private connections ("Deny public network access"). This machine reached its public address: it needs the private endpoint (private DNS + network route).` };
    }
    if (/ETIMEOUT|ETIMEDOUT|ESOCKET|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|Failed to connect to .* in \d+ms|Could not connect \(sequence\)/i.test(all)) {
        return { kind: 'network', message: `Could not open a network connection to ${where}. The name resolved, but the port is blocked or nothing is listening. For Azure SQL, port 1433 must be open from this machine to the server (or its private endpoint); check with "Test-NetConnection ${ctx.host || '<server>'} -Port ${ctx.port || 1433}".` };
    }
    if (/self[- ]signed|unable to verify|certificate|CERT_|hostname\/IP does not match/i.test(all)) {
        return { kind: 'certificate', message: `The server's TLS certificate was not accepted (${(all.match(/[^|]*(certificate|CERT_|self[- ]signed|unable to verify)[^|]*/i) || [''])[0].trim()}). For Azure SQL keep TRUST_SERVER_CERTIFICATE=false and use the server's real name (*.database.windows.net), not an IP address.` };
    }
    if (/AADSTS\d+|CredentialUnavailableError|AuthenticationRequiredError|AuthenticationError|EFEDAUTH|Security token could not be authenticated|az login|Azure CLI could not be found|ManagedIdentityCredential|AzurePipelinesCredential|interactive|device code/i.test(all) && ctx.entra) {
        const aad = (all.match(/AADSTS\d+[^|]*/) || [''])[0].trim();
        const hint = aad.startsWith('AADSTS50076') || aad.startsWith('AADSTS50079') ? ' Multi-factor sign-in is required: use entra-interactive or entra-device-code.'
            : aad.startsWith('AADSTS700016') ? ' The client id is not known in this tenant: check DB_*_CLIENT_ID and DB_*_TENANT_ID.'
            : aad.startsWith('AADSTS7000215') ? ' The client secret is wrong or expired.'
            : aad.startsWith('AADSTS53003') ? ' A Conditional Access policy blocked this sign-in (device or location). Try from a compliant machine or ask your identity team.'
            : /Azure CLI could not be found|az login/i.test(all) ? ' The Azure CLI is not installed or not signed in: run "az login", or use entra-interactive.'
            : /ManagedIdentityCredential/i.test(all) ? ' A managed identity only exists on Azure resources (VM, Container App, App Service); on a laptop or VDI use entra-interactive.'
            : /AzurePipelinesCredential/i.test(all) ? ' entra-azure-pipelines only works inside an Azure DevOps pipeline job; locally use entra-interactive.'
            : '';
        return { kind: 'sign-in', message: `Microsoft Entra sign-in (${ctx.authType}) did not give a token${aad ? `: ${aad}` : ''}.${hint}` };
    }
    if (/token-identified principal|Login failed for user '<token-identified principal>'/i.test(all) || (ctx.entra && /Login failed|#18456|\b18456\b/i.test(all))) {
        return { kind: 'no-database-user', message: `Microsoft Entra sign-in worked, but the database has no user for this identity (login failed for the token-identified principal). Ask the database's Entra admin to run: CREATE USER [<your group or identity>] FROM EXTERNAL PROVIDER; ALTER ROLE db_datareader ADD MEMBER [<same>];` };
    }
    if (/Cannot open database|#4060|\b4060\b/i.test(all)) {
        return { kind: 'database', message: `Signed in, but the database "${ctx.database}" can't be opened: check the name, or the identity has no user in that database.` };
    }
    if (/Login failed|#18456|\b18456\b|ELOGIN/i.test(all)) {
        return { kind: 'login', message: `The server refused the login for ${where}. Check the user name and password${ctx.authType === 'windows' ? ' (Windows sign-in: the account must be allowed on the server)' : ''}.` };
    }
    return undefined;
}
