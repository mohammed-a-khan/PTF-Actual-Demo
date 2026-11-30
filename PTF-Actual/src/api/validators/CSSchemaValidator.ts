import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { CSResponse, CSValidationResult, CSValidationError } from '../types/CSApiTypes';
import { CSReporter } from '../../reporter/CSReporter';

/**
 * JSON Schema validation with Ajv: draft-07 by default, 2019-09 / 2020-12 when the schema's $schema (or
 * config.version) says so; every keyword ($ref, oneOf/anyOf/allOf, if/then/else, formats such as date-time, email,
 * uuid); all errors reported. The Studio checks with the same engine and options, so both give the same verdict.
 */
type AnyAjv = Ajv | Ajv2019 | Ajv2020;
const engines = new Map<string, AnyAjv>();
const compiled = new Map<string, ReturnType<AnyAjv['compile']>>();
function engineFor(schema: any, version?: string, formats = true): AnyAjv {
    const id = `${version ?? ''} ${schema && typeof schema === 'object' ? String(schema.$schema ?? '') : ''}`;
    const kind = /2020-12/.test(id) ? '2020' : /2019-09/.test(id) ? '2019' : '7';
    const key = `${kind}:${formats}`;
    let a = engines.get(key);
    if (!a) {
        const opts = { allErrors: true, strict: false, validateFormats: formats } as const;
        a = kind === '2020' ? new Ajv2020(opts) : kind === '2019' ? new Ajv2019(opts) : new Ajv(opts);
        addFormats(a as Ajv);
        engines.set(key, a);
    }
    return a;
}

export interface CSSchemaValidationConfig {
    schema: any; // JSON Schema object
    version?: 'draft-04' | 'draft-06' | 'draft-07' | '2019-09' | '2020-12';
    strict?: boolean;
    coerceTypes?: boolean;
    additionalProperties?: boolean;
    removeAdditional?: boolean;
    useDefaults?: boolean;
    validateFormats?: boolean;
    custom?: (data: any, schema: any) => boolean | string;
    type?: string;
    metadata?: Record<string, any>;
}

export class CSSchemaValidator {
    private schemaCache: Map<string, any> = new Map();

    public validate(response: CSResponse, config: CSSchemaValidationConfig): CSValidationResult {
        const errors: CSValidationError[] = [];
        const warnings: string[] = [];
        const startTime = Date.now();

        CSReporter.debug(`Validating response against schema`);

        const data = response.body;

        if (!config.schema) {
            errors.push({
                path: 'schema',
                expected: 'schema definition',
                actual: 'undefined',
                message: 'No schema provided for validation',
                type: 'schema'
            });
            return {
                valid: false,
                errors,
                duration: Date.now() - startTime
            };
        }

        // A text body that is JSON is checked as JSON.
        let value = data;
        if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* checked as text */ } }
        const ajvKey = `${config.version ?? ''}|${config.validateFormats !== false}|${JSON.stringify(config.schema)}`;
        let validateFn = compiled.get(ajvKey);
        if (!validateFn) {
            try { validateFn = engineFor(config.schema, config.version, config.validateFormats !== false).compile(config.schema); }
            catch (e) {
                errors.push({ path: 'schema', expected: 'a valid JSON schema', actual: 'invalid', message: `The schema is not valid: ${(e as Error).message}`, type: 'schema' });
                return { valid: false, errors, duration: Date.now() - startTime };
            }
            if (compiled.size > 500) compiled.clear();
            compiled.set(ajvKey, validateFn);
        }
        const validationResult = validateFn(value) as boolean;
        for (const e of validateFn.errors ?? []) {
            const at = '$' + e.instancePath.replace(/\/(\d+)(?=\/|$)/g, '[$1]').replace(/\//g, '.');
            const extra = e.keyword === 'additionalProperties' ? ` (${(e.params as any).additionalProperty})` : e.keyword === 'enum' ? ` (${JSON.stringify((e.params as any).allowedValues)})` : '';
            errors.push({ path: at, expected: e.keyword, actual: JSON.stringify(e.params), message: `${at}: ${e.message ?? e.keyword}${extra}`, type: 'schema' });
        }

        // Custom validation
        if (config.custom && validationResult) {
            const result = config.custom(data, config.schema);
            if (result !== true) {
                errors.push({
                    path: 'schema',
                    expected: 'custom validation to pass',
                    actual: 'failed',
                    message: typeof result === 'string' ? result : 'Custom schema validation failed',
                    type: 'schema'
                });
            }
        }

        const duration = Date.now() - startTime;

        return {
            valid: errors.length === 0,
            ...(errors.length ? { message: errors.slice(0, 10).map((e) => e.message).join('; ') + (errors.length > 10 ? `; … (${errors.length} in all)` : '') } : {}),
            errors,
            warnings: warnings.length > 0 ? warnings : undefined,
            duration,
            metadata: {
                schemaVersion: config.version || 'draft-07',
                dataType: Array.isArray(data) ? 'array' : typeof data
            }
        };
    }

    public cacheSchema(id: string, schema: any): void {
        this.schemaCache.set(id, schema);
    }

    public getCachedSchema(id: string): any | undefined {
        return this.schemaCache.get(id);
    }

    public clearCache(): void {
        this.schemaCache.clear();
    }
}

export const schemaValidator = new CSSchemaValidator();