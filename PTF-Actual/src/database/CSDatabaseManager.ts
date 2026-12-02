// src/database/CSDatabaseManager.ts

import { CSDatabase } from './client/CSDatabase';
import { DatabaseConfig } from './types/database.types';
import { CSConfigurationManager } from '../core/CSConfigurationManager';
import { CSReporter } from '../reporter/CSReporter';
import { applySqlServerSignIn, sqlServerSignInFor } from './auth/CSSqlServerConfig';

export class CSDatabaseManager {
    private static instance: CSDatabaseManager;
    private databases: Map<string, CSDatabase> = new Map();
    private configManager: CSConfigurationManager;

    private constructor() {
        this.configManager = CSConfigurationManager.getInstance();
    }

    static getInstance(): CSDatabaseManager {
        if (!CSDatabaseManager.instance) {
            CSDatabaseManager.instance = new CSDatabaseManager();
        }
        return CSDatabaseManager.instance;
    }

    async createConnection(alias: string, config?: DatabaseConfig): Promise<CSDatabase> {
        try {
            const database = await CSDatabase.create(config || this.getDefaultConfig(alias), alias);
            this.databases.set(alias, database);
            CSReporter.info(`Database connection created: ${alias}`);
            return database;
        } catch (error) {
            CSReporter.error(`Failed to create database connection ${alias}: ${(error as Error).message}`);
            throw error;
        }
    }

    /**
     * A connection of another environment of the project (DB_<ALIAS>_* as that environment's configuration has
     * them): kept as "<ALIAS>@<environment>" and closed with the others. The run's own environment: the usual one.
     */
    async connectionFor(alias: string, environment: string): Promise<CSDatabase> {
        const cfg = await CSConfigurationManager.forEnvironment(environment);
        if (cfg === this.configManager) {
            try { return this.getConnection(alias); } catch { return this.createConnection(alias); }
        }
        const key = `${alias.toUpperCase()}@${environment}`;
        const had = this.databases.get(key);
        if (had) return had;
        return this.createConnection(key, this.getDefaultConfig(alias, cfg));
    }

    getConnection(alias: string): CSDatabase {
        const database = this.databases.get(alias);
        if (!database) {
            throw new Error(`Database connection '${alias}' not found`);
        }
        return database;
    }

    async closeConnection(alias: string): Promise<void> {
        const database = this.databases.get(alias);
        if (database) {
            await database.disconnect();
            this.databases.delete(alias);
            CSReporter.info(`Database connection closed: ${alias}`);
        }
    }

    async closeAllConnections(): Promise<void> {
        const aliases = Array.from(this.databases.keys());
        for (const alias of aliases) {
            await this.closeConnection(alias);
        }
    }

    async beginTransaction(alias?: string): Promise<void> {
        const database = alias ? this.getConnection(alias) : this.getDefaultConnection();
        await database.beginTransaction();
    }

    async rollbackTransaction(alias?: string): Promise<void> {
        const database = alias ? this.getConnection(alias) : this.getDefaultConnection();
        await database.rollbackTransaction();
    }

    private getDefaultConnection(): CSDatabase {
        if (this.databases.size === 0) {
            throw new Error('No database connections available');
        }
        return Array.from(this.databases.values())[0];
    }

    private getDefaultConfig(alias: string, configManager: CSConfigurationManager = this.configManager): DatabaseConfig {
        const upperAlias = alias.toUpperCase();

        // Redis: the database number is optional (0) and so are credentials; MongoDB: credentials only when the server asks.
        const dbType = String(configManager.get(`DB_${upperAlias}_TYPE`, 'sqlserver') || 'sqlserver').toLowerCase();
        const noSql = dbType === 'redis' || dbType === 'mongodb';
        // SQL Server / Azure SQL: how it signs in (SQL login, Windows, Microsoft Entra), and what a connection string says.
        const signIn = sqlServerSignInFor(alias, dbType, (k) => configManager.get(k));
        const parsed = signIn?.parsed;

        // Check if Windows Authentication is enabled
        const trustedConnection = configManager.get(`DB_${upperAlias}_TRUSTED_CONNECTION`);
        const useTrustedConnection = String(trustedConnection) === 'true' || signIn?.authType === 'windows';
        const useEntra = !!signIn?.entra;

        const config: DatabaseConfig = {
            type: configManager.get(`DB_${upperAlias}_TYPE`, 'sqlserver') as any,
            host: configManager.get(`DB_${upperAlias}_HOST`) || parsed?.host || (() => { throw new Error(`Required configuration DB_${upperAlias}_HOST is missing (or set DB_${upperAlias}_CONNECTION_STRING)`); })(),
            port: configManager.getNumber(`DB_${upperAlias}_PORT`) || parsed?.port,
            database: configManager.get(`DB_${upperAlias}_DATABASE`) || parsed?.database || (dbType === 'redis' ? '0' : (() => { throw new Error(`Required configuration DB_${upperAlias}_DATABASE is missing`); })()),
            connectionTimeout: configManager.getNumber(`DB_${upperAlias}_CONNECTION_TIMEOUT`, 60000),
            queryTimeout: configManager.getNumber(`DB_${upperAlias}_REQUEST_TIMEOUT`, 15000),
            poolMax: configManager.getNumber(`DB_${upperAlias}_POOL_MAX`, 10),
            poolMin: configManager.getNumber(`DB_${upperAlias}_POOL_MIN`, 0),
            poolIdleTimeout: configManager.getNumber(`DB_${upperAlias}_POOL_IDLE_TIMEOUT`, 30000)
        };

        // Username and password are only required when NOT using Windows Authentication
        if (useEntra) {
            // Microsoft Entra: no user name or password; the token comes from the sign-in (see DB_<ALIAS>_AUTH_TYPE).
        } else if (noSql) {
            const username = configManager.get(`DB_${upperAlias}_USERNAME`);
            const password = configManager.get(`DB_${upperAlias}_PASSWORD`);
            if (username) config.username = username;
            if (password) config.password = password;
        } else if (!useTrustedConnection) {
            config.username = configManager.get(`DB_${upperAlias}_USERNAME`) || parsed?.username || (() => { throw new Error(`Required configuration DB_${upperAlias}_USERNAME is missing (for Azure SQL with Microsoft Entra, set DB_${upperAlias}_AUTH_TYPE=entra-interactive instead)`); })();
            config.password = configManager.get(`DB_${upperAlias}_PASSWORD`) || parsed?.password || (() => { throw new Error(`Required configuration DB_${upperAlias}_PASSWORD is missing`); })();
        } else {
            // For Windows Integrated Authentication:
            // - If USERNAME/PASSWORD are provided → use NTLM auth with domain credentials
            // - If USERNAME/PASSWORD are NOT provided → use Trusted_Connection (current Windows user)
            const username = configManager.get(`DB_${upperAlias}_USERNAME`);
            const password = configManager.get(`DB_${upperAlias}_PASSWORD`);

            if (username) {
                config.username = username;
            }
            if (password) {
                config.password = password;
            }
            // Note: Leave username/password undefined if not provided for true Windows auth
        }

        // Add SQL Server-specific options if present
        const additionalOptions: Record<string, any> = {};
        const encrypt = configManager.get(`DB_${upperAlias}_ENCRYPT`);
        const trustServerCert = configManager.get(`DB_${upperAlias}_TRUST_SERVER_CERTIFICATE`);

        if (encrypt !== undefined) {
            additionalOptions.encrypt = String(encrypt) === 'true';
        }
        if (trustServerCert !== undefined) {
            additionalOptions.trustServerCertificate = String(trustServerCert) === 'true';
        }
        if (useTrustedConnection) {
            additionalOptions.trustedConnection = true;
        }

        if (signIn) applySqlServerSignIn(additionalOptions, signIn, alias, !!encrypt, !!trustServerCert);

        if (Object.keys(additionalOptions).length > 0) {
            config.additionalOptions = additionalOptions;
        }

        return config;
    }
}