import { CSReporter } from '../../reporter/CSReporter';
import * as crypto from 'crypto';
import { URL } from 'url';
import { OutgoingHttpHeaders } from 'http';
import * as http from 'http';
import * as https from 'https';
import { sigv4 } from './CSHttpChallengeAuth';

export interface CSAWSCredentials {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    region?: string;
}

export interface CSAWSSignatureConfig {
    credentials: CSAWSCredentials;
    service: string;
    region: string;
    signatureVersion?: 'v4' | 'v2';
    signHeaders?: boolean;
    signQuery?: boolean;
    doubleEncode?: boolean;
    expires?: number;
}

export interface CSAWSSignedRequest {
    method: string;
    url: string;
    headers: OutgoingHttpHeaders;
    body?: string | Buffer;
}

export class CSAWSSignatureHandler {
    private config: CSAWSSignatureConfig;
    private readonly algorithm = 'AWS4-HMAC-SHA256';
    private readonly dateFormat = 'YYYYMMDDTHHmmssZ';
    private readonly shortDateFormat = 'YYYYMMDD';

    constructor(config: CSAWSSignatureConfig) {
        this.config = {
            signatureVersion: 'v4',
            signHeaders: true,
            signQuery: false,
            doubleEncode: true,
            ...config
        };
    }

    public sign(request: CSAWSSignedRequest): CSAWSSignedRequest {
        if (this.config.signatureVersion === 'v2') {
            return this.signV2(request);
        }
        return this.signV4(request);
    }

    /** SigV4 with the shared implementation (auth/CSHttpChallengeAuth.sigv4, checked against the AWS test suite). */
    private signV4(request: CSAWSSignedRequest): CSAWSSignedRequest {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(request.headers || {})) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(',') : String(v);
        const added = sigv4({ method: request.method, url: request.url, headers, body: request.body, accessKeyId: this.config.credentials.accessKeyId, secretAccessKey: this.config.credentials.secretAccessKey, sessionToken: this.config.credentials.sessionToken, region: this.config.region, service: this.config.service });
        CSReporter.debug(`AWS Signature V4 generated for ${request.method} ${new URL(request.url).pathname}`);
        return { ...request, headers: { ...request.headers, ...added } };
    }

    private signV2(request: CSAWSSignedRequest): CSAWSSignedRequest {
        const url = new URL(request.url);
        const headers: OutgoingHttpHeaders = { ...request.headers };

        // Build string to sign
        const stringToSign = [
            request.method,
            url.hostname,
            url.pathname || '/',
            this.buildCanonicalQueryStringV2(url.searchParams)
        ].join('\n');

        // Calculate signature
        const signature = this.hmac(
            this.config.credentials.secretAccessKey,
            stringToSign,
            'base64'
        );

        // Add authorization header
        headers['Authorization'] = `AWS ${this.config.credentials.accessKeyId}:${signature}`;

        if (this.config.credentials.sessionToken) {
            headers['X-Amz-Security-Token'] = this.config.credentials.sessionToken;
        }

        CSReporter.debug(`AWS Signature V2 generated for ${request.method} ${url.pathname}`);

        return {
            ...request,
            headers
        };
    }

    private buildCanonicalRequest(
        method: string,
        url: URL,
        headers: OutgoingHttpHeaders,
        payloadHash: string
    ): string {
        const canonicalUri = this.encodeUri(url.pathname || '/');
        const canonicalQuery = this.buildCanonicalQueryString(url.searchParams);
        const canonicalHeaders = this.buildCanonicalHeaders(headers);
        const signedHeaders = this.getSignedHeadersString(headers);

        return [
            method.toUpperCase(),
            canonicalUri,
            canonicalQuery,
            canonicalHeaders,
            signedHeaders,
            payloadHash
        ].join('\n');
    }

    private buildCanonicalQueryString(params: URLSearchParams): string {
        const sorted: string[] = [];

        // Sort parameters by key
        const sortedKeys = Array.from(params.keys()).sort();

        for (const key of sortedKeys) {
            const values = params.getAll(key);
            for (const value of values) {
                const encodedKey = this.encodeComponent(key);
                const encodedValue = this.encodeComponent(value);
                sorted.push(`${encodedKey}=${encodedValue}`);
            }
        }

        return sorted.join('&');
    }

    private buildCanonicalQueryStringV2(params: URLSearchParams): string {
        const sorted: string[] = [];
        const sortedKeys = Array.from(params.keys()).sort();

        for (const key of sortedKeys) {
            const value = params.get(key) || '';
            sorted.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
        }

        return sorted.join('&');
    }

    private buildCanonicalHeaders(headers: OutgoingHttpHeaders): string {
        const canonical: string[] = [];
        const sortedKeys = Object.keys(headers).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

        for (const key of sortedKeys) {
            const lowerKey = key.toLowerCase();
            const value = headers[key];

            if (value !== undefined) {
                const normalizedValue = Array.isArray(value)
                    ? value.map(v => this.normalizeHeaderValue(v)).join(',')
                    : this.normalizeHeaderValue(String(value));

                canonical.push(`${lowerKey}:${normalizedValue}`);
            }
        }

        return canonical.join('\n') + '\n';
    }

    private normalizeHeaderValue(value: string): string {
        // Remove excess spaces and trim
        return value.replace(/\s+/g, ' ').trim();
    }

    private getSignedHeadersString(headers: OutgoingHttpHeaders): string {
        return Object.keys(headers)
            .map(k => k.toLowerCase())
            .sort()
            .join(';');
    }

    private buildStringToSign(datetime: string, scope: string, canonicalRequest: string): string {
        const hashedRequest = this.hash(canonicalRequest);

        return [
            this.algorithm,
            datetime,
            scope,
            hashedRequest
        ].join('\n');
    }

    private calculateSignature(date: string, stringToSign: string): string {
        const kDate = this.hmac(`AWS4${this.config.credentials.secretAccessKey}`, date);
        const kRegion = this.hmac(kDate, this.config.region);
        const kService = this.hmac(kRegion, this.config.service);
        const kSigning = this.hmac(kService, 'aws4_request');

        return this.hmac(kSigning, stringToSign, 'hex');
    }

    private buildAuthorizationHeader(scope: string, signedHeaders: string, signature: string): string {
        return `${this.algorithm} Credential=${this.config.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    }

    private hashPayload(payload?: string | Buffer): string {
        if (!payload) {
            return this.hash('');
        }

        if (typeof payload === 'string') {
            return this.hash(payload);
        }

        return this.hash(payload);
    }

    private hash(data: string | Buffer): string {
        return crypto.createHash('sha256').update(data).digest('hex');
    }

    private hmac(key: string | Buffer, data: string, encoding: 'hex' | 'base64' = 'hex'): any {
        return crypto.createHmac('sha256', key).update(data).digest(encoding);
    }

    private encodeUri(uri: string): string {
        return uri.split('/').map(segment => this.encodeComponent(segment)).join('/');
    }

    private encodeComponent(component: string): string {
        if (!this.config.doubleEncode) {
            return encodeURIComponent(component);
        }

        // AWS requires specific encoding
        return encodeURIComponent(component).replace(/[!'()*]/g, (c) => {
            return '%' + c.charCodeAt(0).toString(16).toUpperCase();
        });
    }

    private getDateTime(): string {
        const now = new Date();
        return now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    }

    public presignUrl(request: CSAWSSignedRequest, expires: number = 3600): string {
        const url = new URL(request.url);
        const datetime = this.getDateTime();
        const date = datetime.substring(0, 8);

        // Add required query parameters
        url.searchParams.set('X-Amz-Algorithm', this.algorithm);
        url.searchParams.set('X-Amz-Credential', `${this.config.credentials.accessKeyId}/${date}/${this.config.region}/${this.config.service}/aws4_request`);
        url.searchParams.set('X-Amz-Date', datetime);
        url.searchParams.set('X-Amz-Expires', String(expires));

        if (this.config.credentials.sessionToken) {
            url.searchParams.set('X-Amz-Security-Token', this.config.credentials.sessionToken);
        }

        // Build canonical request for presigned URL
        const headers: OutgoingHttpHeaders = { host: url.host };
        const signedHeaders = 'host';
        url.searchParams.set('X-Amz-SignedHeaders', signedHeaders);

        const canonicalRequest = this.buildCanonicalRequestForPresigning(
            request.method,
            url,
            headers,
            'UNSIGNED-PAYLOAD'
        );

        // Build string to sign
        const credentialScope = `${date}/${this.config.region}/${this.config.service}/aws4_request`;
        const stringToSign = this.buildStringToSign(datetime, credentialScope, canonicalRequest);

        // Calculate signature
        const signature = this.calculateSignature(date, stringToSign);
        url.searchParams.set('X-Amz-Signature', signature);

        CSReporter.debug(`AWS presigned URL generated with ${expires}s expiry`);

        return url.toString();
    }

    private buildCanonicalRequestForPresigning(
        method: string,
        url: URL,
        headers: OutgoingHttpHeaders,
        payloadHash: string
    ): string {
        const canonicalUri = this.encodeUri(url.pathname || '/');
        const canonicalQuery = this.buildCanonicalQueryString(url.searchParams);
        const canonicalHeaders = this.buildCanonicalHeaders(headers);
        const signedHeaders = 'host';

        return [
            method.toUpperCase(),
            canonicalUri,
            canonicalQuery,
            canonicalHeaders,
            signedHeaders,
            payloadHash
        ].join('\n');
    }

    /**
     * STS AssumeRole: temporary credentials for a role, signed with these credentials (SigV4). endpoint: the STS
     * address (default https://sts.amazonaws.com, or https://sts.<region>.amazonaws.com when regional). The new
     * credentials are returned (and not stored: pass them to updateCredentials to sign with them).
     */
    public async assumeRole(roleArn: string, sessionName: string, duration?: number, endpoint?: string): Promise<CSAWSCredentials> {
        const url = endpoint || 'https://sts.amazonaws.com/';
        const body = new URLSearchParams({ Action: 'AssumeRole', Version: '2011-06-15', RoleArn: roleArn, RoleSessionName: sessionName, ...(duration ? { DurationSeconds: String(duration) } : {}) }).toString();
        const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' };
        Object.assign(headers, sigv4({ method: 'POST', url, headers, body, accessKeyId: this.config.credentials.accessKeyId, secretAccessKey: this.config.credentials.secretAccessKey, sessionToken: this.config.credentials.sessionToken, region: /sts\.([a-z0-9-]+)\.amazonaws/.exec(url)?.[1] || 'us-east-1', service: 'sts' }));
        const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
            const u = new URL(url);
            const req = (u.protocol === 'http:' ? http : https).request(u, { method: 'POST', headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) } }, (r) => {
                const chunks: Buffer[] = [];
                r.on('data', (c) => chunks.push(c));
                r.on('end', () => resolve({ status: r.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('error', reject);
            req.end(body);
        });
        const tag = (n: string) => new RegExp(`<${n}>([^<]*)</${n}>`).exec(res.text)?.[1];
        if (res.status !== 200 || !tag('AccessKeyId')) {
            throw new Error(`AssumeRole ${roleArn} failed (HTTP ${res.status}): ${tag('Message') || res.text.slice(0, 300)}`);
        }
        CSReporter.debug(`AssumeRole ${roleArn}: temporary credentials until ${tag('Expiration')}`);
        return { accessKeyId: tag('AccessKeyId')!, secretAccessKey: tag('SecretAccessKey')!, sessionToken: tag('SessionToken'), region: this.config.region };
    }

    public updateCredentials(credentials: Partial<CSAWSCredentials>): void {
        this.config.credentials = { ...this.config.credentials, ...credentials };
        CSReporter.debug('AWS credentials updated');
    }

    public getConfig(): CSAWSSignatureConfig {
        return { ...this.config };
    }
}

export class CSAWSSignatureManager {
    private static instance: CSAWSSignatureManager;
    private handlers: Map<string, CSAWSSignatureHandler>;
    private defaultRegion: string = 'us-east-1';

    private constructor() {
        this.handlers = new Map();
    }

    public static getInstance(): CSAWSSignatureManager {
        if (!CSAWSSignatureManager.instance) {
            CSAWSSignatureManager.instance = new CSAWSSignatureManager();
        }
        return CSAWSSignatureManager.instance;
    }

    public createHandler(name: string, config: CSAWSSignatureConfig): CSAWSSignatureHandler {
        const handler = new CSAWSSignatureHandler(config);
        this.handlers.set(name, handler);
        CSReporter.info(`AWS Signature handler registered: ${name}`);
        return handler;
    }

    public getHandler(name: string): CSAWSSignatureHandler | undefined {
        return this.handlers.get(name);
    }

    public removeHandler(name: string): boolean {
        return this.handlers.delete(name);
    }

    public setDefaultRegion(region: string): void {
        this.defaultRegion = region;
    }

    public getDefaultRegion(): string {
        return this.defaultRegion;
    }

    public clearAll(): void {
        this.handlers.clear();
    }
}

export const awsSignatureManager = CSAWSSignatureManager.getInstance();