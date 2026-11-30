import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { CSEncryptionUtil } from '../utils/CSEncryptionUtil';
// Removed CSReporter import for performance - will use console.log instead

// Lightweight log level checker for direct console.log calls
// This avoids importing CSReporter during startup for performance
const LOG_LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const;
type LogLevel = typeof LOG_LEVELS[number];

function shouldLog(level: LogLevel): boolean {
    const configuredLevel = (process.env.LOG_LEVEL || 'DEBUG').toUpperCase() as LogLevel;
    const currentLevelIndex = LOG_LEVELS.indexOf(level);
    const configuredLevelIndex = LOG_LEVELS.indexOf(configuredLevel);

    // If level not found in hierarchy, default to showing it
    if (currentLevelIndex === -1 || configuredLevelIndex === -1) {
        return true;
    }

    return currentLevelIndex >= configuredLevelIndex;
}

/**
 * CS Configuration Manager - 8-level hierarchy.
 *
 * Priority (highest first). A level overrides every level below it; the files are loaded from the bottom up, so
 * the last value written wins:
 * 1. Command line arguments (--key=value)
 * 2. Environment variables (every variable of the process)
 * 3. config/{project}/environments/{environment}.env (the highest file)
 * 4. config/{project}/*.env (other .env files directly in the project folder, alphabetically)
 * 5. config/{project}/common/common.env, then the other config/{project}/common/*.env files (alphabetically)
 * 6. config/common/environments/{environment}.env
 * 7. config/common/common.env, then the other config/common/*.env files (alphabetically)
 * 8. config/global.env (defaults)
 *
 * PROJECT and ENVIRONMENT are then set from the run (--project / --env, else the PROJECT / ENVIRONMENT
 * variables, else "common" / "dev"). After that, ${...} references are interpolated, and ENCRYPTED: values are
 * decrypted last.
 */
export class CSConfigurationManager {
    private static instance: CSConfigurationManager;
    private config: Map<string, string> = new Map();
    private encryptionUtil: CSEncryptionUtil;
    private loadStartTime: number = Date.now();

    private constructor() {
        this.encryptionUtil = CSEncryptionUtil.getInstance();
    }

    public static getInstance(): CSConfigurationManager {
        // Use global singleton to handle cross-module resolution (e.g., globally
        // installed CLI + locally installed package resolve to different module files,
        // but should share the same configuration instance)
        const globalKey = '__csConfigurationManagerInstance';
        if ((global as any)[globalKey]) {
            CSConfigurationManager.instance = (global as any)[globalKey];
            return CSConfigurationManager.instance;
        }

        if (!CSConfigurationManager.instance) {
            CSConfigurationManager.instance = new CSConfigurationManager();
            (global as any)[globalKey] = CSConfigurationManager.instance;
        }
        return CSConfigurationManager.instance;
    }

    private initialized = false;

    /** Configurations of other environments of the run's project (see forEnvironment), by project|environment. */
    private static others = new Map<string, Promise<CSConfigurationManager>>();

    /**
     * The configuration of another environment of the project (e.g. to compare its data with the run's): the same
     * files, in the same order, as a run with --env=<environment> loads, decrypted; kept for the run. The run's own
     * environment is the run's configuration. Environment variables apply to every environment, as in a run.
     */
    public static forEnvironment(environment: string, project?: string): Promise<CSConfigurationManager> {
        const run = CSConfigurationManager.getInstance();
        const env = environment.trim();
        if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(env)) return Promise.reject(new Error(`Not an environment name: "${environment}"`));
        const proj = project ?? run.get('PROJECT', 'common');
        if (env === run.get('ENVIRONMENT') && proj === run.get('PROJECT', 'common')) return Promise.resolve(run);
        const key = `${proj}|${env}`;
        let p = CSConfigurationManager.others.get(key);
        if (!p) {
            const file = path.join(process.cwd(), 'config', proj, 'environments', `${env}.env`);
            if (!fs.existsSync(file) && !fs.existsSync(path.join(process.cwd(), 'config', 'common', 'environments', `${env}.env`))) {
                return Promise.reject(new Error(`The project ${proj} has no environment "${env}" (config/${proj}/environments/${env}.env).`));
            }
            const m = new CSConfigurationManager();
            p = m.initialize({ project: proj, env }).then(() => m);
            CSConfigurationManager.others.set(key, p);
            p.catch(() => CSConfigurationManager.others.delete(key));
        }
        return p;
    }

    public async initialize(args: any = {}): Promise<void> {
        // Skip if already initialized - prevents .env files from overwriting CLI args
        if (this.initialized) {
            return;
        }
        this.initialized = true;

        const startTime = Date.now();

        // Determine project and environment early
        const project = args.project || process.env.PROJECT || 'common';
        const environment = args.env || args.environment || process.env.ENVIRONMENT || 'dev';

        // The 8 levels (see the class comment), loaded from the lowest priority up: a later value wins.

        // Level 8 (lowest): global defaults
        await this.loadConfig('config/global.env', 'Global defaults');

        // Level 7: config/common/common.env, then the other .env files of config/common
        await this.loadConfig('config/common/common.env', 'Common config');
        await this.loadAllEnvFilesFromDirectory('config/common', 'Common configs');

        // Level 6: the environment's common file
        await this.loadConfig(`config/common/environments/${environment}.env`, 'Common environment');

        // Level 5: config/{project}/common/common.env, then the other .env files of that folder
        await this.loadConfig(`config/${project}/common/common.env`, 'Project common');
        await this.loadAllEnvFilesFromDirectory(`config/${project}/common`, 'Project common configs');

        // Level 4: the other .env files directly in config/{project} (before the environment's file)
        await this.loadAllEnvFilesFromDirectory(`config/${project}`, 'Project configs', true);

        // Level 3: the project's environment file (the highest file: loaded last)
        await this.loadConfig(`config/${project}/environments/${environment}.env`, 'Project environment');

        // Level 2: Environment variables (override all files)
        this.loadEnvironmentVariables();

        // Level 1 (Highest Priority): Command line arguments (override everything)
        this.loadCommandLineArgs(args);

        // Set computed values
        this.config.set('PROJECT', project);
        this.config.set('ENVIRONMENT', environment);

        // Perform advanced interpolation
        this.performAdvancedInterpolation();

        // Decrypt encrypted values
        this.decryptValues();

        // Secrets kept in a vault ({kv:VAULT/NAME}, {vault:PATH#FIELD}, {awssm:NAME#FIELD}): read now (see utils/CSSecretVault)
        await this.resolveVaultReferences();

        // The values of secrets are masked wherever they would be written (logs, reports).
        this.registerSecretValues();

        const loadTime = Date.now() - startTime;
        if (loadTime > 100) {
            console.warn(`⚠️ Configuration loading took ${loadTime}ms (target: <100ms)`);
        }
    }

    private async loadConfig(filePath: string, description: string): Promise<void> {
        const fullPath = path.join(process.cwd(), filePath);

        // Only load .env files (no JSON support)
        if (fs.existsSync(fullPath)) {
            const config = dotenv.parse(fs.readFileSync(fullPath));
            Object.entries(config).forEach(([key, value]) => {
                this.config.set(key, value);
                // Set LOG_LEVEL to process.env so it's available immediately for CSReporter
                if (key === 'LOG_LEVEL') {
                    process.env.LOG_LEVEL = value;
                }
            });
            // Use console.log instead of CSReporter for performance
            if (shouldLog('DEBUG')) {
                console.log(`[DEBUG] ✓ Loaded ENV ${description}: ${filePath}`);
            }
        }
    }

    private async loadAllEnvFilesFromDirectory(dirPath: string, description: string, excludeSubdirs: boolean = false): Promise<void> {
        const fullPath = path.join(process.cwd(), dirPath);

        if (!fs.existsSync(fullPath)) {
            return;
        }

        try {
            const files = fs.readdirSync(fullPath);
            const envFiles = files.filter(file => {
                const filePath = path.join(fullPath, file);
                const stat = fs.statSync(filePath);

                // Skip subdirectories if excludeSubdirs is true
                if (stat.isDirectory()) {
                    if (excludeSubdirs && (file === 'common' || file === 'environments')) {
                        return false;
                    }
                    return false;
                }

                // Load only .env files, but skip common.env as it's already loaded
                return file.endsWith('.env') && file !== 'common.env';
            });

            // Sort files for consistent loading order
            envFiles.sort();

            for (const file of envFiles) {
                await this.loadConfig(path.join(dirPath, file), `${description} - ${file}`);
            }
        } catch (error) {
            // Use console.log instead of CSReporter for performance
            if (shouldLog('DEBUG')) {
                console.log(`[DEBUG] Could not load additional env files from ${dirPath}: ${error}`);
            }
        }
    }

    private loadEnvironmentVariables(): void {
        Object.entries(process.env).forEach(([key, value]) => {
            if (value !== undefined) {
                this.config.set(key, value);
            }
        });
    }

    private loadCommandLineArgs(args: any): void {
        // --ado=false / --no-ado / --ado=true: Azure DevOps reporting on or off for this run only,
        // whatever ADO_INTEGRATION_ENABLED says in the configuration files.
        if (args && args.ado !== undefined && args.ado !== '') {
            const on = /^(true|1|yes|on)$/i.test(String(args.ado));
            this.config.set('ADO_INTEGRATION_ENABLED', String(on));
        }
        Object.entries(args).forEach(([key, value]) => {
            if (key === 'ado') return;
            if (value !== undefined) {
                // Convert CLI args to uppercase config keys
                const configKey = key.toUpperCase().replace(/-/g, '_');
                this.config.set(configKey, String(value));
                
                // Also set original case for compatibility
                this.config.set(key, String(value));
            }
        });
    }

    private performAdvancedInterpolation(): void {
        const maxIterations = 10;
        let iteration = 0;
        let hasChanges = true;
        
        while (hasChanges && iteration < maxIterations) {
            hasChanges = false;
            iteration++;
            
            this.config.forEach((value, key) => {
                const interpolated = this.interpolateAdvanced(value);
                if (interpolated !== value) {
                    this.config.set(key, interpolated);
                    hasChanges = true;
                }
            });
        }
    }

    private interpolateAdvanced(str: string, contextMap?: Map<string, any>): string {
        if (typeof str !== 'string') return str;

        // Handle {VARIABLE} syntax for config variables
        str = str.replace(/{([^}]+)}/g, (match, variable) => {
            // Handle nested/computed variables
            if (variable.includes(':')) {
                return this.handleComplexVariable(variable, contextMap);
            }

            // Simple variable lookup
            return this.config.get(variable) || this.config.get(variable.toUpperCase()) || match;
        });

        // Handle ${ENV_VAR} syntax for environment variables and config references
        str = str.replace(/\${([^}]+)}/g, (match, envVar) => {
            const [varName, defaultValue] = envVar.split(':-');

            // First check if it's a config key
            const configValue = this.config.get(varName) || this.config.get(varName.toUpperCase());
            if (configValue) {
                return configValue;
            }

            // Then check environment variables
            return process.env[varName] || defaultValue || match;
        });

        // Handle <placeholder> syntax for dynamic values
        // IMPORTANT: Only match valid placeholder patterns like <random>, <uuid>, <date:FORMAT>, <env:VAR>, <generate:TYPE>
        // NOT SQL relational operators like < 0.5 or >= which would be incorrectly captured by /<([^>]+)>/g
        // Pattern: <word> or <word:value> where word starts with letter and contains only alphanumeric/underscore
        str = str.replace(/<([a-zA-Z][a-zA-Z0-9_]*(?::[^>]+)?)>/g, (match, placeholder) => {
            return this.handleDynamicPlaceholder(placeholder) || match;
        });

        return str;
    }

    /**
     * Public interpolation method with context variable support
     * Supports all CSConfigurationManager syntax PLUS runtime context variables
     *
     * Syntax supported:
     * - {VAR} - Config variable
     * - ${VAR} or ${VAR:-default} - Config THEN environment variable with optional default
     * - {env:VAR} - Explicit environment variable
     * - {config:KEY} - Explicit config variable
     * - {context:VAR} - Runtime context variable (from contextMap parameter)
     * - {{VAR}} - Runtime context variable (shorthand, for backward compatibility)
     * - {currentRow} - Current iteration data row from Examples/DataProvider (auto-serialized as JSON)
     * - {testData} - Deprecated: Use {currentRow} instead (kept for backward compatibility)
     * - <field> - Individual field from Examples table (e.g., <email>, <employee_id>)
     * - {ternary:COND?TRUE:FALSE} - Conditional interpolation
     * - {concat:VAR1+VAR2} - Concatenation
     * - {upper:VAR} - Uppercase transformation
     * - {lower:VAR} - Lowercase transformation
     * - <random>, <timestamp>, <uuid>, <date>, <generate:TYPE> - Dynamic values
     *
     * @param value - String value to interpolate
     * @param contextMap - Optional Map of runtime context variables (e.g., from step execution)
     * @returns Interpolated string
     */
    public interpolate(value: string, contextMap?: Map<string, any>): string {
        if (typeof value !== 'string') return value;

        let result = value;

        // 1. Handle {{VAR}} syntax for context variables (shorthand, backward compatible)
        if (contextMap) {
            result = result.replace(/\{\{([^}]+)\}\}/g, (match, varName) => {
                const contextValue = contextMap.get(varName);
                return contextValue !== undefined ? String(contextValue) : match;
            });
        }

        // 2. Handle standard CSConfigurationManager interpolation (now with context support)
        result = this.interpolateAdvanced(result, contextMap);

        return result;
    }

    private handleComplexVariable(variable: string, contextMap?: Map<string, any>): string {
        const parts = variable.split(':');
        const type = parts[0];

        switch (type) {
            case 'env':
                // {env:VARIABLE_NAME}
                return process.env[parts[1]] || '';

            case 'config':
                // {config:KEY}
                return this.config.get(parts[1]) || '';

            case 'context':
                // {context:VAR} or {context:VAR:json} - Runtime context variable
                if (contextMap) {
                    const varName = parts[1];
                    const modifier = parts[2]; // Optional modifier like 'json'
                    const contextValue = contextMap.get(varName);

                    if (contextValue === undefined) return '';

                    // Handle JSON serialization for objects
                    if (modifier === 'json' && typeof contextValue === 'object') {
                        return JSON.stringify(contextValue);
                    }

                    // For objects without json modifier, serialize anyway
                    if (typeof contextValue === 'object') {
                        return JSON.stringify(contextValue);
                    }

                    return String(contextValue);
                }
                return '';

            case 'ternary':
                // {ternary:condition?true_value:false_value}
                const [condition, values] = parts[1].split('?');
                const [trueValue, falseValue] = values.split(':');
                return this.config.get(condition) ? trueValue : falseValue;

            case 'concat':
                // {concat:VAR1+VAR2+VAR3}
                return parts[1].split('+')
                    .map(v => this.config.get(v) || '')
                    .join('');

            case 'upper':
                // {upper:variable}
                return (this.config.get(parts[1]) || '').toUpperCase();

            case 'lower':
                // {lower:variable}
                return (this.config.get(parts[1]) || '').toLowerCase();

            case 'currentRow':
                // {currentRow} - Current iteration data row from Examples/DataProvider
                // Returns complete row data as JSON string
                if (contextMap) {
                    const currentRow = contextMap.get('currentRow');
                    if (currentRow && typeof currentRow === 'object') {
                        return JSON.stringify(currentRow);
                    }
                    return currentRow !== undefined ? String(currentRow) : '';
                }
                return '';

            case 'testData':
                // {testData} - Deprecated: Use {currentRow} instead
                // Kept for backward compatibility
                if (contextMap) {
                    const testData = contextMap.get('testData');
                    if (testData && typeof testData === 'object') {
                        return JSON.stringify(testData);
                    }
                    return testData !== undefined ? String(testData) : '';
                }
                return '';

            default:
                return `{${variable}}`;
        }
    }

    private handleDynamicPlaceholder(placeholder: string): string {
        const parts = placeholder.split(':');
        const type = parts[0];
        
        switch (type) {
            case 'random':
                return Math.random().toString(36).substring(7);
                
            case 'timestamp':
                return Date.now().toString();
                
            case 'uuid':
                return this.generateUUID();
                
            case 'date':
                // <date:YYYY-MM-DD>
                return this.formatDate(new Date(), parts[1] || 'YYYY-MM-DD');
                
            case 'env':
                // <env:VARIABLE>
                return process.env[parts[1]] || '';
                
            case 'generate':
                // <generate:TYPE>
                return this.generateValue(parts[1]);
                
            default:
                // Not a dynamic value (an XML tag such as <Order>, an Examples column): left exactly as written.
                return '';
        }
    }

    private generateUUID(): string {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = Math.random() * 16 | 0;
            const v = c === 'x' ? r : (r & 0x3 | 0x8);
            return v.toString(16);
        });
    }

    private formatDate(date: Date, format: string): string {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        const seconds = String(date.getSeconds()).padStart(2, '0');
        
        return format
            .replace('YYYY', String(year))
            .replace('MM', month)
            .replace('DD', day)
            .replace('HH', hours)
            .replace('mm', minutes)
            .replace('ss', seconds);
    }

    private generateValue(type: string): string {
        switch (type) {
            case 'email':
                return `test_${Date.now()}@example.com`;
            case 'phone':
                return `+1${Math.floor(Math.random() * 9000000000 + 1000000000)}`;
            case 'username':
                return `user_${Math.random().toString(36).substring(7)}`;
            case 'password':
                return this.generatePassword();
            default:
                return '';
        }
    }

    private generatePassword(): string {
        const length = 12;
        const charset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*';
        let password = '';
        for (let i = 0; i < length; i++) {
            password += charset.charAt(Math.floor(Math.random() * charset.length));
        }
        return password;
    }

    /** Values that are vault references, replaced by the secret; one that cannot be read keeps its text, with a warning. */
    private async resolveVaultReferences(): Promise<void> {
        const refs = [...this.config.entries()].filter(([, v]) => typeof v === 'string' && /\{(kv|vault|awssm):[^{}]+\}/.test(v));
        if (!refs.length) return;
        const { SecretVault } = require('../utils/CSSecretVault');
        const env: Record<string, string> = { ...(process.env as Record<string, string>) };
        // The vault sign-in may itself be in the configuration (an encrypted AZURE_CLIENT_SECRET, say).
        for (const k of ['AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_TENANT_ID', 'AZURE_AUTHORITY_HOST', 'AZURE_USE_MANAGED_IDENTITY', 'VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_ROLE_ID', 'VAULT_SECRET_ID', 'VAULT_NAMESPACE', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) {
            const v = this.config.get(k);
            if (typeof v === 'string' && v && !env[k] && !/\{(kv|vault|awssm):/.test(v)) env[k] = v;
        }
        const vault = new SecretVault(env);
        await Promise.all(refs.map(async ([key, value]) => {
            try { this.config.set(key, await vault.resolveText(value)); }
            catch (e) { console.warn(`⚠️ ${key} could not be read from the vault: ${(e as Error).message}`); }
        }));
    }

    /**
     * Register the values of secret settings with the masker: those decrypted from ENCRYPTED:, and those of
     * settings named like secrets (PASSWORD, TOKEN, API_KEY…; often read from the environment: {env:NAME}).
     */
    private registerSecretValues(): void {
        try {
            const masker = require('../utils/CSSecretMasker').CSSecretMasker.getInstance(); // eslint-disable-line @typescript-eslint/no-var-requires
            for (const v of this.decryptedSecrets) masker.registerDecryptedValue(v);
            this.config.forEach((value, key) => {
                if (typeof value !== 'string' || value.length < 4 || /^(true|false|yes|no|none|null|undefined)$/i.test(value) || /^\{.*\}$/.test(value) || value.startsWith('ENCRYPTED:')) return;
                // A setting that is a switch or a name about the secret (…_PASSWORD_FIELD, …_ENABLED, …_KEY_FILE): not a secret value.
                if (/(_ENABLED|_FIELD|_SELECTOR|_LOCATOR|_FILE|_PATH|_DIR|_URL|_TIMEOUT|_MODE|_TYPE|_NAME|_HEADER)$/i.test(key)) return;
                if (masker.isSensitiveFieldName(key)) masker.registerDecryptedValue(value);
            });
        } catch { /* masking is best effort: it never stops a run */ }
    }
    private readonly decryptedSecrets = new Set<string>();

    private decryptValues(): void {
        this.config.forEach((value, key) => {
            if (typeof value === 'string' && value.startsWith('ENCRYPTED:')) {
                const decrypted = this.encryptionUtil.decrypt(value);
                if (decrypted) {
                    this.config.set(key, decrypted);
                    this.decryptedSecrets.add(decrypted);
                    // Use console.log instead of CSReporter for performance
                    if (shouldLog('DEBUG')) {
                        console.log(`[DEBUG] Decrypted ${key} successfully`);
                    }
                } else {
                    // Kept as written (ENCRYPTED:...); say why, once per setting.
                    console.warn(`⚠️ ${key} could not be decrypted: ${this.encryptionUtil.decryptProblem(value) ?? 'unknown reason'}.`);
                }
            }
        });
    }

    // Public API Methods
    public get(key: string, defaultValue: string = ''): string {
        return this.config.get(key) || this.config.get(key.toUpperCase()) || defaultValue;
    }

    public set(key: string, value: string): void {
        this.config.set(key, value);
        this.config.set(key.toUpperCase(), value);
    }

    public getNumber(key: string, defaultValue: number = 0): number {
        const value = this.get(key);
        return value ? parseInt(value, 10) : defaultValue;
    }

    public getBoolean(key: string, defaultValue: boolean = false): boolean {
        const value = this.get(key);
        if (!value) return defaultValue;
        return value.toLowerCase() === 'true' || value === '1' || value === 'yes';
    }

    public getArray(key: string, delimiter: string = ';'): string[] {
        const value = this.get(key);
        return value ? value.split(delimiter).map(s => s.trim()) : [];
    }
    
    public getList(key: string, delimiter: string = ';'): string[] {
        return this.getArray(key, delimiter);
    }

    public getJSON(key: string, defaultValue: any = {}): any {
        const value = this.get(key);
        if (!value) return defaultValue;
        try {
            return JSON.parse(value);
        } catch {
            return defaultValue;
        }
    }

    public has(key: string): boolean {
        return this.config.has(key) || this.config.has(key.toUpperCase());
    }

    public getAll(): Map<string, string> {
        return new Map(this.config);
    }

    public validate(schema: {
        required?: string[];
        types?: Record<string, 'string' | 'number' | 'boolean' | 'array' | 'json'>;
        validators?: Record<string, (value: any) => boolean>;
    }): void {
        // Validate required fields
        if (schema.required) {
            for (const field of schema.required) {
                if (!this.has(field)) {
                    throw new Error(`Required configuration '${field}' is missing`);
                }
            }
        }

        // Validate types
        if (schema.types) {
            for (const [field, type] of Object.entries(schema.types)) {
                const value = this.get(field);
                if (value) {
                    switch (type) {
                        case 'number':
                            if (isNaN(parseInt(value, 10))) {
                                throw new Error(`Configuration '${field}' must be a number`);
                            }
                            break;
                        case 'boolean':
                            if (!['true', 'false', '1', '0', 'yes', 'no'].includes(value.toLowerCase())) {
                                throw new Error(`Configuration '${field}' must be a boolean`);
                            }
                            break;
                        case 'array':
                            // Arrays are always valid as strings that can be split
                            break;
                        case 'json':
                            try {
                                JSON.parse(value);
                            } catch {
                                throw new Error(`Configuration '${field}' must be valid JSON`);
                            }
                            break;
                    }
                }
            }
        }

        // Custom validators
        if (schema.validators) {
            for (const [field, validator] of Object.entries(schema.validators)) {
                const value = this.get(field);
                if (value && !validator(value)) {
                    throw new Error(`Configuration '${field}' failed validation`);
                }
            }
        }
    }

    // Encryption helper
    public encrypt(value: string): string {
        return this.encryptionUtil.encrypt(value);
    }

    // Debug helper
    public debug(): void {
        console.log('\n=== Configuration Debug ===');
        console.log('Total configs loaded:', this.config.size);
        console.log('\nKey configurations:');
        ['PROJECT', 'ENVIRONMENT', 'BASE_URL', 'BROWSER', 'HEADLESS', 'PARALLEL'].forEach(key => {
            console.log(`  ${key}: ${this.get(key) || '(not set)'}`);
        });
    }
}