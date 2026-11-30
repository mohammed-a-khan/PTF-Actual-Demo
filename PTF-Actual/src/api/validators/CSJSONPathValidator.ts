import { CSResponse, CSValidationResult, CSValidationError } from '../types/CSApiTypes';
import { CSReporter } from '../../reporter/CSReporter';
import { CSJsonPath } from '../utils/CSJsonPath';

export interface CSJSONPathValidationConfig {
    path: string;
    value?: any;
    exists?: boolean;
    notExists?: boolean;
    contains?: string | string[];
    pattern?: string | RegExp;
    length?: { min?: number; max?: number; exact?: number };
    count?: { min?: number; max?: number; exact?: number };
    type?: string | string[];
    custom?: (value: any) => boolean | string;
    multiple?: CSJSONPathValidationConfig[];
    arrayLength?: number;
    metadata?: Record<string, any>;
}

export class CSJSONPathValidator {
    public validate(response: CSResponse, config: CSJSONPathValidationConfig): CSValidationResult {
        const errors: CSValidationError[] = [];
        const warnings: string[] = [];
        const startTime = Date.now();

        CSReporter.debug(`Validating JSONPath: ${config.path}`);

        // Get the response body - should already be parsed properly by CSHttpClient
        let data = response.body;

        // Debug log the body type and content
        CSReporter.debug(`Response body type: ${typeof data}`);
        if (typeof data === 'object' && data !== null) {
            CSReporter.debug(`Response body keys: ${Object.keys(data).slice(0, 10).join(', ')}`);
        }

        // If the body is still a string and looks like it should be JSON, parse it
        if (typeof data === 'string') {
            try {
                // Try to parse if it looks like JSON
                if (data.trim().startsWith('{') || data.trim().startsWith('[')) {
                    data = JSON.parse(data);
                }
            } catch (e) {
                // Not JSON, use as is
            }
        }

        // Multiple path validations
        if (config.multiple) {
            for (const pathConfig of config.multiple) {
                const result = this.validate(response, pathConfig);
                if (result.errors) {
                    errors.push(...result.errors);
                }
                if (result.warnings) {
                    warnings.push(...result.warnings);
                }
            }
        } else {
            // Single path validation
            this.validateSinglePath(data, config, errors, warnings);
        }

        const duration = Date.now() - startTime;

        return {
            valid: errors.length === 0,
            errors,
            warnings: warnings.length > 0 ? warnings : undefined,
            duration,
            metadata: {
                pathsValidated: config.multiple ? config.multiple.length : 1
            }
        };
    }

    private validateSinglePath(
        data: any,
        config: CSJSONPathValidationConfig,
        errors: CSValidationError[],
        warnings: string[]
    ): void {
        const all = this.extractPath(data, config.path);
        // A path that can select several values ([*], .., a filter): one match is checked as that value
        // ($.items[?(@.sku=='B2')].qty should be 5); several stay a list (counts, lengths, contains).
        const multi = CSJsonPath.query(data, config.path).multi;
        const extracted = multi && Array.isArray(all) && all.length === 1 && !Array.isArray(config.value) ? all[0] : all;

        // Exists validation
        if (config.exists === true) {
            if (extracted === undefined) {
                errors.push({
                    path: config.path,
                    expected: 'value to exist',
                    actual: 'undefined',
                    message: `Expected value at path '${config.path}' to exist`,
                    type: 'jsonpath'
                });
                return;
            }
        }

        // Not exists validation
        if (config.notExists === true) {
            if (extracted !== undefined) {
                errors.push({
                    path: config.path,
                    expected: 'value not to exist',
                    actual: extracted,
                    message: `Expected value at path '${config.path}' not to exist`,
                    type: 'jsonpath'
                });
                return;
            }
        }

        // If value doesn't exist and we're not checking for non-existence, skip other validations
        if (extracted === undefined && config.notExists !== true) {
            if (config.value !== undefined || config.contains || config.pattern || config.type) {
                errors.push({
                    path: config.path,
                    expected: 'value to exist',
                    actual: 'undefined',
                    message: `Cannot validate undefined value at path '${config.path}'`,
                    type: 'jsonpath'
                });
            }
            return;
        }

        // Value validation
        if (config.value !== undefined) {
            const matches = this.deepEquals(extracted, config.value);
            if (!matches) {
                errors.push({
                    path: config.path,
                    expected: config.value,
                    actual: extracted,
                    message: `Expected value at path '${config.path}' to equal ${JSON.stringify(config.value)}`,
                    type: 'jsonpath'
                });
            }
        }

        // Contains validation (for strings and arrays)
        if (config.contains) {
            const searchTerms = Array.isArray(config.contains) ? config.contains : [config.contains];
            const valueString = typeof extracted === 'string' ? extracted : JSON.stringify(extracted);

            for (const term of searchTerms) {
                if (!valueString.includes(term)) {
                    errors.push({
                        path: config.path,
                        expected: `contain '${term}'`,
                        actual: extracted,
                        message: `Expected value at path '${config.path}' to contain '${term}'`,
                        type: 'jsonpath'
                    });
                }
            }
        }

        // Pattern validation
        if (config.pattern) {
            const regex = typeof config.pattern === 'string'
                ? new RegExp(config.pattern)
                : config.pattern;

            const valueString = typeof extracted === 'string' ? extracted : JSON.stringify(extracted);

            if (!regex.test(valueString)) {
                errors.push({
                    path: config.path,
                    expected: `match pattern ${regex}`,
                    actual: extracted,
                    message: `Expected value at path '${config.path}' to match pattern ${regex}`,
                    type: 'jsonpath'
                });
            }
        }

        // Length validation (for strings and arrays)
        if (config.length) {
            const listed = multi ? (all ?? []) : extracted;
            const length = Array.isArray(listed)
                ? listed.length
                : typeof listed === 'string'
                    ? listed.length
                    : 0;

            this.validateRange(length, config.length, 'length', config.path, errors);
        }

        // Count validation (for arrays)
        const counted = multi ? (all ?? []) : extracted;
        if (config.count && Array.isArray(counted)) {
            this.validateRange(counted.length, config.count, 'count', config.path, errors);
        }

        // Type validation
        if (config.type) {
            const actualType = this.getType(extracted);
            const expectedTypes = Array.isArray(config.type) ? config.type : [config.type];

            if (!expectedTypes.includes(actualType)) {
                errors.push({
                    path: config.path,
                    expected: expectedTypes.length === 1 ? expectedTypes[0] : `one of [${expectedTypes.join(', ')}]`,
                    actual: actualType,
                    message: `Expected type at path '${config.path}' to be ${expectedTypes.join(' or ')}`,
                    type: 'jsonpath'
                });
            }
        }

        // Custom validation
        if (config.custom && extracted !== undefined) {
            const result = config.custom(extracted);
            if (result !== true) {
                errors.push({
                    path: config.path,
                    expected: 'custom validation to pass',
                    actual: extracted,
                    message: typeof result === 'string' ? result : `Custom validation failed for path '${config.path}'`,
                    type: 'jsonpath'
                });
            }
        }
    }

    private extractPath(data: any, path: string): any {
        try {
            return CSJsonPath.value(data, path);
        } catch (e) {
            CSReporter.debug(`JSON path ${path}: ${(e as Error).message}`);
            throw e;
        }
    }

    private validateRange(
        value: number,
        range: { min?: number; max?: number; exact?: number },
        type: string,
        path: string,
        errors: CSValidationError[]
    ): void {
        if (range.exact !== undefined && value !== range.exact) {
            errors.push({
                path,
                expected: range.exact,
                actual: value,
                message: `Expected ${type} at path '${path}' to be ${range.exact}, but got ${value}`,
                type: 'jsonpath'
            });
        }

        if (range.min !== undefined && value < range.min) {
            errors.push({
                path,
                expected: `>= ${range.min}`,
                actual: value,
                message: `Expected ${type} at path '${path}' to be at least ${range.min}, but got ${value}`,
                type: 'jsonpath'
            });
        }

        if (range.max !== undefined && value > range.max) {
            errors.push({
                path,
                expected: `<= ${range.max}`,
                actual: value,
                message: `Expected ${type} at path '${path}' to be at most ${range.max}, but got ${value}`,
                type: 'jsonpath'
            });
        }
    }

    private deepEquals(a: any, b: any): boolean {
        if (a === b) return true;

        if (a === null || b === null) return false;
        if (a === undefined || b === undefined) return false;

        // Special handling for number/string comparison
        // This allows "200" to equal 200 when comparing query params
        if ((typeof a === 'string' && typeof b === 'number') ||
            (typeof a === 'number' && typeof b === 'string')) {
            return String(a) === String(b);
        }

        if (typeof a !== typeof b) return false;

        if (typeof a === 'object') {
            if (Array.isArray(a) !== Array.isArray(b)) return false;

            if (Array.isArray(a)) {
                if (a.length !== b.length) return false;
                for (let i = 0; i < a.length; i++) {
                    if (!this.deepEquals(a[i], b[i])) return false;
                }
                return true;
            } else {
                const keysA = Object.keys(a);
                const keysB = Object.keys(b);

                if (keysA.length !== keysB.length) return false;

                for (const key of keysA) {
                    if (!this.deepEquals(a[key], b[key])) return false;
                }
                return true;
            }
        }

        return false;
    }

    private getType(value: any): string {
        if (value === null) return 'null';
        if (value === undefined) return 'undefined';
        if (Array.isArray(value)) return 'array';
        if (value instanceof Date) return 'date';
        return typeof value;
    }

    public expectPath(path: string, value?: any): CSJSONPathValidationConfig {
        return value === undefined ? { path, exists: true } : { path, value };
    }

    public expectPathNotExists(path: string): CSJSONPathValidationConfig {
        return { path, notExists: true };
    }

    public expectPathType(path: string, type: string | string[]): CSJSONPathValidationConfig {
        return { path, type };
    }

    public expectPathPattern(path: string, pattern: string | RegExp): CSJSONPathValidationConfig {
        return { path, pattern };
    }

    public expectPathContains(path: string, contains: string | string[]): CSJSONPathValidationConfig {
        return { path, contains };
    }

    public expectArrayLength(path: string, length: { min?: number; max?: number; exact?: number }): CSJSONPathValidationConfig {
        return { path, length };
    }
}

export const jsonPathValidator = new CSJSONPathValidator();