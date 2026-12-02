/**
 * The project's database connections, read the way the framework reads them for its database steps
 * (CSDatabaseManager.getDefaultConfig): DB_<ALIAS>_TYPE, _HOST, _PORT, _DATABASE, _USERNAME, _PASSWORD,
 * _TRUSTED_CONNECTION, _ENCRYPT, _TRUST_SERVER_CERTIFICATE, _CONNECTION_TIMEOUT, _REQUEST_TIMEOUT, and for SQL Server
 * _AUTH_TYPE (sql, windows, entra-interactive, entra-device-code, entra-cli, entra-default, entra-service-principal,
 * entra-managed-identity, entra-azure-pipelines, entra-access-token) and _CONNECTION_STRING (JDBC, ADO.NET or ODBC).
 * Aliases are the keys DB_<ALIAS>_TYPE, plus the names listed in DATABASE_CONNECTIONS.
 * Passwords are never returned: only whether one is set.
 */

export type DbType = 'sqlserver' | 'mysql' | 'postgresql' | 'oracle' | 'mongodb' | 'redis';
export const DB_TYPES: DbType[] = ['sqlserver', 'mysql', 'postgresql', 'oracle', 'mongodb', 'redis'];

/** The npm driver each type needs in the project (the framework loads it from there). */
export const DRIVER: Record<DbType, string> = { sqlserver: 'mssql', mysql: 'mysql2', postgresql: 'pg', oracle: 'oracledb', mongodb: 'mongodb', redis: 'redis' };
const DEFAULT_PORT: Record<DbType, number> = { sqlserver: 1433, mysql: 3306, postgresql: 5432, oracle: 1521, mongodb: 27017, redis: 6379 };

export interface DbConnectionInfo {
    alias: string;
    type: DbType | string;
    host: string;
    port: number;
    database: string;
    username: string;
    passwordSet: boolean;
    trusted: boolean;
    /** Things that stop the framework from connecting (missing keys, unknown type). */
    problems: string[];
    /** Changes are never allowed from the Studio for this connection (DB_<ALIAS>_STUDIO_READONLY=true). */
    readOnlyByConfig: boolean;
    queryTimeoutMs: number;
    /** How it signs in, in words: "SQL login", "Windows login", "Microsoft Entra (browser sign-in)", ... */
    signIn: string;
}

const ENTRA_LABEL: Record<string, string> = {
    'entra-interactive': 'browser sign-in', 'entra-device-code': 'device code', 'entra-cli': 'Azure CLI account',
    'entra-default': 'default Azure credential', 'entra-service-principal': 'service principal', 'entra-managed-identity': 'managed identity',
    'entra-azure-pipelines': 'pipeline service connection', 'entra-access-token': 'access token',
};
const AUTH_ALIASES: Record<string, string> = {
    sql: 'sql', sqlpassword: 'sql', password: 'sql', default: 'sql', windows: 'windows', integrated: 'windows', trusted: 'windows', ntlm: 'windows',
    entrainteractive: 'entra-interactive', entradevicecode: 'entra-device-code', entracli: 'entra-cli', entradefault: 'entra-default',
    entraserviceprincipal: 'entra-service-principal', entramanagedidentity: 'entra-managed-identity', entraazurepipelines: 'entra-azure-pipelines',
    entraaccesstoken: 'entra-access-token',
    activedirectoryinteractive: 'entra-interactive', activedirectorydevicecodeflow: 'entra-device-code', activedirectoryazcli: 'entra-cli',
    activedirectorydefault: 'entra-default', activedirectoryserviceprincipal: 'entra-service-principal', activedirectorymanagedidentity: 'entra-managed-identity',
    activedirectorymsi: 'entra-managed-identity', activedirectoryaccesstoken: 'entra-access-token',
    interactive: 'entra-interactive', mfa: 'entra-interactive', devicecode: 'entra-device-code', azcli: 'entra-cli', managedidentity: 'entra-managed-identity',
    serviceprincipal: 'entra-service-principal', accesstoken: 'entra-access-token',
};

/** The sign-in type the framework will use (same names and aliases as the framework's CSSqlServerAuth); '' when not set. */
export function sqlServerAuthOf(authType: string, connectionString: string): string {
    const norm = (v: string) => { const key = v.toLowerCase().replace(/[\s_-]/g, ''); return AUTH_ALIASES[key] ?? key; };
    if (authType.trim()) return norm(authType);
    const m = /(?:^|;)\s*authentication\s*=\s*\{?([^;}]+)/i.exec(connectionString);
    return m ? norm(m[1]) : '';
}

/** Host, port and database from a SQL Server connection string (JDBC, ADO.NET or ODBC); the framework reads it the same way. */
export function connectionStringParts(s: string): { host: string; port: number; database: string } {
    const out = { host: '', port: 0, database: '' };
    const jdbc = /^jdbc:sqlserver:\/\/([^;:\\]+)(?:\\[^;:]*)?(?::(\d+))?/i.exec(s.trim());
    if (jdbc) { out.host = jdbc[1]; out.port = Number(jdbc[2] || 0); }
    const server = /(?:^|;)\s*(?:server|data source|address)\s*=\s*(?:tcp:)?([^;,\\]+)(?:\\[^;,]*)?(?:,(\d+))?/i.exec(s);
    if (server && !out.host) { out.host = server[1].trim(); out.port = Number(server[2] || 0); }
    const db = /(?:^|;)\s*(?:databasename|database|initial catalog)\s*=\s*\{?([^;}]+)/i.exec(s);
    if (db) out.database = db[1].trim();
    return out;
}

export function listConnections(values: Record<string, string>): DbConnectionInfo[] {
    const get = (k: string) => values[k] ?? values[k.toUpperCase()] ?? '';
    const aliases = new Set<string>();
    // DB_<ALIAS>_TYPE; not DB_QUERY_<NAME> (the framework's named queries: a query named …_TYPE is not a connection),
    // and only alias-like names (a value's text never becomes a connection).
    for (const k of Object.keys(values)) { const m = /^DB_([A-Za-z0-9]\w{0,63})_TYPE$/i.exec(k); if (m && !/^QUERY(_|$)/i.test(m[1])) aliases.add(m[1].toUpperCase()); }
    for (const a of get('DATABASE_CONNECTIONS').split(',').map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z0-9]\w{0,63}$/.test(x) && !/^QUERY(_|$)/.test(x))) aliases.add(a);
    return [...aliases].sort().map((U) => {
        const k = (name: string) => get(`DB_${U}_${name}`);
        const problems: string[] = [];
        const type = (k('TYPE') || 'sqlserver').toLowerCase();
        if (!DB_TYPES.includes(type as DbType)) problems.push(`DB_${U}_TYPE is "${type}"; the framework knows ${DB_TYPES.join(', ')}.`);
        const sqlServer = type === 'sqlserver';
        const auth = sqlServer ? sqlServerAuthOf(k('AUTH_TYPE') || k('AUTHENTICATION'), k('CONNECTION_STRING')) : '';
        const entra = auth.startsWith('entra-');
        const fromString = sqlServer && k('CONNECTION_STRING') ? connectionStringParts(k('CONNECTION_STRING')) : { host: '', port: 0, database: '' };
        const trusted = String(k('TRUSTED_CONNECTION')) === 'true' || auth === 'windows';
        const host = k('HOST') || fromString.host;
        const database = k('DATABASE') || fromString.database;
        if (sqlServer && auth && auth !== 'sql' && auth !== 'windows' && !ENTRA_LABEL[auth]) problems.push(`DB_${U}_AUTH_TYPE "${k('AUTH_TYPE') || auth}" is not a sign-in type the framework knows (sql, windows, ${Object.keys(ENTRA_LABEL).join(', ')}).`);
        if (!host) problems.push(`DB_${U}_HOST is missing.`);
        // Redis: a database number and credentials are optional (many servers have none); MongoDB: a database, and
        // credentials when the server asks for them. Microsoft Entra sign-in has no user name or password.
        const noSql = type === 'redis' || type === 'mongodb';
        if (!database && type !== 'redis') problems.push(`DB_${U}_DATABASE is missing.`);
        if (!trusted && !noSql && !entra && !k('USERNAME') && !/(?:^|;)\s*(?:user|user ?id|uid)\s*=/i.test(k('CONNECTION_STRING'))) problems.push(`DB_${U}_USERNAME is missing${sqlServer ? ` (for Azure SQL with Microsoft Entra, set DB_${U}_AUTH_TYPE=entra-interactive instead)` : ''}.`);
        if (!trusted && !noSql && !entra && !k('PASSWORD') && !/(?:^|;)\s*(?:password|pwd)\s*=/i.test(k('CONNECTION_STRING'))) problems.push(`DB_${U}_PASSWORD is missing (or DB_${U}_TRUSTED_CONNECTION=true for Windows authentication).`);
        if (auth === 'entra-access-token' && !k('ACCESS_TOKEN')) problems.push(`DB_${U}_ACCESS_TOKEN is missing (the token from "az account get-access-token --resource https://database.windows.net/").`);
        if (auth === 'entra-service-principal' && !(k('TENANT_ID') && k('CLIENT_ID') && (k('CLIENT_SECRET') || k('CLIENT_CERTIFICATE_PATH')))) problems.push(`A service principal needs DB_${U}_TENANT_ID, DB_${U}_CLIENT_ID and DB_${U}_CLIENT_SECRET (or _CLIENT_CERTIFICATE_PATH).`);
        const port = parseInt(k('PORT'), 10) || fromString.port;
        const timeout = parseInt(k('REQUEST_TIMEOUT'), 10);
        return {
            alias: U, type, host, port: Number.isFinite(port) && port > 0 ? port : DEFAULT_PORT[type as DbType] ?? 0,
            database, username: entra ? '' : k('USERNAME'), passwordSet: !!k('PASSWORD'), trusted, problems,
            signIn: entra ? `Microsoft Entra (${ENTRA_LABEL[auth]})` : trusted ? 'Windows login' : noSql ? (k('USERNAME') ? 'user name and password' : 'no sign-in') : 'SQL login',
            readOnlyByConfig: /^(true|1|yes)$/i.test(k('STUDIO_READONLY')),
            queryTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 15000,
        };
    });
}

/**
 * Environments where the Studio never runs changes (whatever the connection says): names that look
 * like production, and projects/environments with STUDIO_DB_READONLY=true.
 */
export function protectedEnvironment(environment: string, values: Record<string, string>): string | null {
    if (/(^|[-_.])(prod|prd|production|live)([-_.]|\d|$)/i.test(environment)) return `"${environment}" looks like a production environment`;
    if (/^(true|1|yes)$/i.test(values.STUDIO_DB_READONLY ?? '')) return `STUDIO_DB_READONLY=true for ${environment}`;
    return null;
}
