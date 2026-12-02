// src/database/auth/CSSqlServerConfig.ts
//
// Turns the DB_<ALIAS>_* settings (and a SQL Server connection string, if given) into the sign-in the
// SQL Server adapter uses. Nothing changes for existing SQL-login and Windows set-ups that don't use the new settings.

import {
    EntraSettings, ParsedSqlServerConnectionString, SqlServerAuthType,
    normalizeAuthType, parseSqlServerConnectionString, readEntraSettings
} from './CSSqlServerAuth';

const SQLSERVER_TYPES = new Set(['sqlserver', 'mssql', 'azuresql', 'azure-sql', 'azure_sql']);

export interface SqlServerSignIn {
    authType: SqlServerAuthType;
    parsed?: ParsedSqlServerConnectionString;
    entra?: EntraSettings;
}

/**
 * The sign-in for a SQL Server alias, or undefined when the alias is not SQL Server or uses none of the new settings
 * (no DB_<ALIAS>_AUTH_TYPE and no SQL Server connection string) - then the old behaviour applies unchanged.
 */
export function sqlServerSignInFor(alias: string, dbType: string, get: (key: string) => string | undefined): SqlServerSignIn | undefined {
    if (!SQLSERVER_TYPES.has(String(dbType || 'sqlserver').toLowerCase())) return undefined;
    const A = `DB_${alias.toUpperCase()}_`;
    const value = (k: string) => { const v = get(A + k); return v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim(); };
    const parsed = parseSqlServerConnectionString(value('CONNECTION_STRING'));
    const explicit = normalizeAuthType(value('AUTH_TYPE') ?? value('AUTHENTICATION'));
    if (!explicit && !parsed) return undefined;
    const authType: SqlServerAuthType = explicit ?? parsed?.authType ?? (value('TRUSTED_CONNECTION') === 'true' ? 'windows' : 'sql');
    const entra = readEntraSettings(alias, get, parsed);
    return { authType, parsed, entra };
}

/**
 * Puts the sign-in into the adapter's additionalOptions. With Microsoft Entra, encryption is on and the server
 * certificate is checked unless DB_<ALIAS>_ENCRYPT / DB_<ALIAS>_TRUST_SERVER_CERTIFICATE say otherwise: Azure SQL
 * requires both.
 */
export function applySqlServerSignIn(opts: Record<string, any>, signIn: SqlServerSignIn, alias: string, encryptExplicit: boolean, trustExplicit: boolean): void {
    const p = signIn.parsed;
    if (p) {
        if (!encryptExplicit && p.encrypt !== undefined) opts['encrypt'] = p.encrypt;
        if (!trustExplicit && p.trustServerCertificate !== undefined) opts['trustServerCertificate'] = p.trustServerCertificate;
        if (p.instanceName) opts['instanceName'] = p.instanceName;
    }
    if (signIn.authType === 'windows') opts['trustedConnection'] = true;
    if (signIn.entra) {
        opts['entra'] = signIn.entra;
        opts['alias'] = alias;
        if (!encryptExplicit && p?.encrypt === undefined) opts['encrypt'] = true;
        if (!trustExplicit && p?.trustServerCertificate === undefined) opts['trustServerCertificate'] = false;
        delete opts['trustedConnection'];
    }
}
