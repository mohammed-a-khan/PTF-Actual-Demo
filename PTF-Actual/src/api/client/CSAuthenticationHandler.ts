import { signJwt, sigv4 } from '../auth/CSHttpChallengeAuth';
import { asapToken, edgegridHeader, hawkHeader, oauth1Header } from '../auth/CSRequestSigning';
import * as crypto from 'crypto';
import { CSRequestOptions, CSAuthConfig, CSAuthType, CSOAuth2Token } from '../types/CSApiTypes';
import { CSReporter } from '../../reporter/CSReporter';
import { CSConfigurationManager } from '../../core/CSConfigurationManager';
import { CSPingAuthHandler } from '../auth/CSPingAuthHandler';

export class CSAuthenticationHandler {
    private tokenCache: Map<string, CSOAuth2Token>;
    private configManager: CSConfigurationManager;

    constructor() {
        this.tokenCache = new Map();
        this.configManager = CSConfigurationManager.getInstance();
    }

    public async authenticate(request: CSRequestOptions, auth: CSAuthConfig): Promise<CSRequestOptions> {
        if (!auth || !auth.type) {
            return request;
        }

        const authenticatedRequest = { ...request };
        authenticatedRequest.headers = authenticatedRequest.headers || {};

        try {
            switch (auth.type) {
                case 'basic':
                    return this.applyBasicAuth(authenticatedRequest, auth);

                case 'bearer':
                    return this.applyBearerAuth(authenticatedRequest, auth);

                case 'apikey':
                    return this.applyApiKeyAuth(authenticatedRequest, auth);

                case 'oauth2':
                    return await this.applyOAuth2Auth(authenticatedRequest, auth);

                case 'digest':
                case 'ntlm':
                case 'negotiate':
                    // Challenge-response: CSHttpClient answers the server's challenge (auth/CSHttpChallengeAuth).
                    return authenticatedRequest;

                case 'jwt':
                    return this.applyJwtAuth(authenticatedRequest, auth);

                case 'aws':
                    return this.applyAwsAuth(authenticatedRequest, auth);

                case 'hawk':
                    return this.applyHawkAuth(authenticatedRequest, auth);

                case 'custom':
                    return await this.applyCustomAuth(authenticatedRequest, auth);

                case 'certificate':
                    return this.applyCertificateAuth(authenticatedRequest, auth);

                case 'ping':
                    return await this.applyPingAuth(authenticatedRequest, auth);

                case 'oauth1':
                case 'edgegrid':
                case 'asap':
                    return this.applySignature(authenticatedRequest, auth);

                default:
                    CSReporter.warn(`Unsupported authentication type: ${auth.type}`);
                    return authenticatedRequest;
            }
        } catch (error) {
            CSReporter.error(`Authentication failed: ${(error as Error).message}`);
            throw error;
        }
    }

    private applyBasicAuth(request: CSRequestOptions, auth: CSAuthConfig): CSRequestOptions {
        const { username, password } = auth.credentials || {};

        if (!username || !password) {
            throw new Error('Basic auth requires username and password');
        }

        const credentials = Buffer.from(`${username}:${password}`).toString('base64');
        request.headers!['Authorization'] = `Basic ${credentials}`;

        CSReporter.debug('Applied Basic authentication');
        return request;
    }

    private applyBearerAuth(request: CSRequestOptions, auth: CSAuthConfig): CSRequestOptions {
        const { token } = auth.credentials || {};

        if (!token) {
            throw new Error('Bearer auth requires token');
        }

        const scheme = auth.options?.scheme || 'Bearer';
        request.headers!['Authorization'] = `${scheme} ${token}`;

        CSReporter.debug('Applied Bearer authentication');
        return request;
    }

    private applyApiKeyAuth(request: CSRequestOptions, auth: CSAuthConfig): CSRequestOptions {
        const { apiKey } = auth.credentials || {};
        const { headerName, parameterName } = auth.options || {};

        if (!apiKey) {
            throw new Error('API key auth requires apiKey');
        }

        if (headerName) {
            request.headers![headerName] = apiKey;
        } else if (parameterName) {
            request.query = request.query || {};
            request.query[parameterName] = apiKey;
        } else {
            request.headers!['X-API-Key'] = apiKey;
        }

        CSReporter.debug('Applied API Key authentication');
        return request;
    }

    private async applyOAuth2Auth(request: CSRequestOptions, auth: CSAuthConfig): Promise<CSRequestOptions> {
        const token = await this.getOAuth2Token(auth);

        if (!token) {
            throw new Error('Failed to obtain OAuth2 token');
        }

        request.headers!['Authorization'] = `${token.token_type || 'Bearer'} ${token.access_token}`;

        CSReporter.debug('Applied OAuth2 authentication');
        return request;
    }

    private async getOAuth2Token(auth: CSAuthConfig): Promise<CSOAuth2Token | null> {
        const cacheKey = this.getOAuth2CacheKey(auth);
        const cachedToken = this.tokenCache.get(cacheKey);

        if (cachedToken && this.isTokenValid(cachedToken)) {
            return cachedToken;
        }

        const { grantType } = auth.options || {};

        switch (grantType) {
            case 'client_credentials':
                return await this.getClientCredentialsToken(auth);

            case 'password':
                return await this.getPasswordToken(auth);

            case 'refresh_token':
                return await this.refreshToken(auth);

            default:
                CSReporter.warn(`Unsupported OAuth2 grant type: ${grantType}`);
                return null;
        }
    }

    private async getClientCredentialsToken(auth: CSAuthConfig): Promise<CSOAuth2Token> {
        const { clientId, clientSecret } = auth.credentials || {};
        const { tokenUrl, scope } = auth.options || {};

        if (!clientId || !clientSecret || !tokenUrl) {
            throw new Error('Client credentials grant requires clientId, clientSecret, and tokenUrl');
        }

        const params = new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret
        });

        if (scope) {
            params.append('scope', Array.isArray(scope) ? scope.join(' ') : scope);
        }

        const response = await this.makeTokenRequest(tokenUrl, params);
        const token = await response.json();

        if (token.expires_in) {
            token.expires_at = Date.now() + (token.expires_in * 1000);
        }

        const cacheKey = this.getOAuth2CacheKey(auth);
        this.tokenCache.set(cacheKey, token);

        return token;
    }

    private async getPasswordToken(auth: CSAuthConfig): Promise<CSOAuth2Token> {
        const { username, password, clientId, clientSecret } = auth.credentials || {};
        const { tokenUrl, scope } = auth.options || {};

        if (!username || !password || !tokenUrl) {
            throw new Error('Password grant requires username, password, and tokenUrl');
        }

        const params = new URLSearchParams({
            grant_type: 'password',
            username,
            password
        });

        if (clientId) params.append('client_id', clientId);
        if (clientSecret) params.append('client_secret', clientSecret);
        if (scope) params.append('scope', Array.isArray(scope) ? scope.join(' ') : scope);

        const response = await this.makeTokenRequest(tokenUrl, params);
        const token = await response.json();

        if (token.expires_in) {
            token.expires_at = Date.now() + (token.expires_in * 1000);
        }

        const cacheKey = this.getOAuth2CacheKey(auth);
        this.tokenCache.set(cacheKey, token);

        return token;
    }

    private async refreshToken(auth: CSAuthConfig): Promise<CSOAuth2Token> {
        const { refreshToken, clientId, clientSecret } = auth.credentials || {};
        const { tokenUrl } = auth.options || {};

        if (!refreshToken || !tokenUrl) {
            throw new Error('Refresh token grant requires refreshToken and tokenUrl');
        }

        const params = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken
        });

        if (clientId) params.append('client_id', clientId);
        if (clientSecret) params.append('client_secret', clientSecret);

        const response = await this.makeTokenRequest(tokenUrl, params);
        const token = await response.json();

        if (token.expires_in) {
            token.expires_at = Date.now() + (token.expires_in * 1000);
        }

        const cacheKey = this.getOAuth2CacheKey(auth);
        this.tokenCache.set(cacheKey, token);

        return token;
    }

    private async makeTokenRequest(url: string, params: URLSearchParams): Promise<any> {
        const https = url.startsWith('https') ? require('https') : require('http');
        const urlObj = new URL(url);

        return new Promise((resolve, reject) => {
            const options = {
                hostname: urlObj.hostname,
                port: urlObj.port,
                path: urlObj.pathname,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Content-Length': Buffer.byteLength(params.toString())
                }
            };

            const req = https.request(options, (res: any) => {
                let data = '';
                res.on('data', (chunk: any) => data += chunk);
                res.on('end', () => {
                    try {
                        resolve({ json: () => JSON.parse(data) });
                    } catch (error) {
                        reject(error);
                    }
                });
            });

            req.on('error', reject);
            req.write(params.toString());
            req.end();
        });
    }


    private applyJwtAuth(request: CSRequestOptions, auth: CSAuthConfig): CSRequestOptions {
        const { privateKey, token } = auth.credentials || {};

        if (token) {
            request.headers!['Authorization'] = `Bearer ${token}`;
        } else if (privateKey) {
            const jwt = this.generateJWT(auth);
            request.headers!['Authorization'] = `Bearer ${jwt}`;
        } else {
            throw new Error('JWT auth requires token or privateKey');
        }

        CSReporter.debug('Applied JWT authentication');
        return request;
    }

    /** A signed JWT: the algorithm the header names (HS*, RS*, PS*, ES*), see auth/CSHttpChallengeAuth.signJwt. */
    private generateJWT(auth: CSAuthConfig): string {
        const { privateKey } = auth.credentials || {};
        const { algorithm, issuer, audience, subject, expiration } = auth.options || {};
        const now = Math.floor(Date.now() / 1000);
        const claims: Record<string, unknown> = { iat: now, exp: expiration || now + 3600, ...((auth.options as any)?.claims ?? {}) };
        if (issuer) claims.iss = issuer;
        if (subject) claims.sub = subject;
        if (audience) claims.aud = audience;
        return signJwt(algorithm || 'HS256', privateKey as string | Buffer, claims);
    }

    /** AWS Signature Version 4 (see auth/CSHttpChallengeAuth.sigv4: canonical path and query, signed headers, payload hash). */
    private applyAwsAuth(request: CSRequestOptions, auth: CSAuthConfig): CSRequestOptions {
        const { accessKey, secretKey, sessionToken } = auth.credentials || {};
        const { region, service } = auth.options || {};
        if (!accessKey || !secretKey) {
            throw new Error('AWS auth requires accessKey and secretKey');
        }
        const body = request.body === undefined || request.body === null ? undefined
            : typeof request.body === 'string' || Buffer.isBuffer(request.body) ? request.body : JSON.stringify(request.body);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(request.headers || {})) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(',') : String(v);
        const added = sigv4({ method: request.method || 'GET', url: request.url, headers, body, accessKeyId: accessKey, secretAccessKey: secretKey, sessionToken, region: region || 'us-east-1', service: service || 'execute-api' });
        Object.assign(request.headers!, added);
        CSReporter.debug('Applied AWS Signature V4 authentication');
        return request;
    }




    /** The body as it is sent (a string, or JSON for objects), for signatures that cover the body. */
    private bodyText(request: CSRequestOptions): string | Buffer | undefined {
        const b = (request as any).body ?? (request as any).data;
        if (b === undefined || b === null) return undefined;
        return typeof b === 'string' || Buffer.isBuffer(b) ? b : JSON.stringify(b);
    }

    /** Hawk (hawk.1.header, see auth/CSRequestSigning): ext and, when asked (options.hawkPayloadHash), the body hash. */
    private applyHawkAuth(request: CSRequestOptions, auth: CSAuthConfig): CSRequestOptions {
        const { hawkId, hawkKey } = auth.credentials || {};
        const { hawkAlgorithm, hawkExt } = (auth.options || {}) as any;
        if (!hawkId || !hawkKey) throw new Error('Hawk auth requires hawkId and hawkKey');
        const ct = Object.entries(request.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
        request.headers!['Authorization'] = hawkHeader({ method: request.method || 'GET', url: request.url, id: hawkId, key: hawkKey, algorithm: hawkAlgorithm || 'sha256', ext: hawkExt, ...((auth.options as any)?.hawkPayloadHash ? { payload: this.bodyText(request) ?? '', contentType: String(ct ?? '') } : {}) });
        CSReporter.debug('Applied Hawk authentication');
        return request;
    }

    /** OAuth 1.0a, Akamai EdgeGrid, Atlassian ASAP (see auth/CSRequestSigning), over the final URL and body. */
    private applySignature(request: CSRequestOptions, auth: CSAuthConfig): CSRequestOptions {
        const c: any = auth.credentials || {};
        const o: any = auth.options || {};
        const method = request.method || 'GET';
        if (auth.type === 'oauth1') {
            const ct = String(Object.entries(request.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '');
            const body = this.bodyText(request);
            const form = typeof body === 'string' && /x-www-form-urlencoded/i.test(ct) ? [...new URLSearchParams(body).entries()] : undefined;
            request.headers!['Authorization'] = oauth1Header({ method, url: request.url, consumerKey: c.consumerKey, consumerSecret: c.consumerSecret ?? '', token: c.token, tokenSecret: c.tokenSecret, signatureMethod: o.signatureMethod, privateKey: c.privateKey, realm: o.realm, form });
        } else if (auth.type === 'edgegrid') {
            request.headers!['Authorization'] = edgegridHeader({ method, url: request.url, clientToken: c.clientToken, clientSecret: c.clientSecret, accessToken: c.accessToken, body: this.bodyText(request) });
        } else {
            request.headers!['Authorization'] = `Bearer ${asapToken({ issuer: o.issuer, audience: o.audience, keyId: o.keyId, privateKey: String(c.privateKey ?? ''), subject: o.subject, expiresIn: o.expiresIn })}`;
        }
        CSReporter.debug(`Applied ${auth.type} authentication`);
        return request;
    }

    private applyCertificateAuth(request: CSRequestOptions, auth: CSAuthConfig): CSRequestOptions {
        const { certificate, privateKey, password } = auth.credentials || {};
        const fs = require('fs');
        const path = require('path');

        if (!certificate) {
            throw new Error('Certificate auth requires certificate path');
        }

        try {
            // Check if this is a PFX/P12 file
            const certPath = typeof certificate === 'string' ? certificate : '';
            const isPfx = certPath.toLowerCase().endsWith('.pfx') || certPath.toLowerCase().endsWith('.p12');

            if (isPfx) {
                // Handle PFX/PKCS12 certificate
                if (typeof certificate === 'string' && fs.existsSync(certificate)) {
                    // Read PFX file as binary
                    request.pfx = fs.readFileSync(certificate);
                    if (password) {
                        request.passphrase = password;
                    }
                    CSReporter.debug('Applied PFX certificate authentication');
                } else {
                    throw new Error('PFX certificate file not found');
                }
            } else {
                // Handle PEM certificate
                let certData: string;
                if (typeof certificate === 'string' && fs.existsSync(certificate)) {
                    certData = fs.readFileSync(certificate, 'utf8');
                } else {
                    certData = certificate.toString(); // Already a Buffer or string content
                }

                // Clean the certificate data to extract just the certificate part
                request.cert = this.extractCertificateFromPEM(certData);

                if (privateKey) {
                    let keyData: string;
                    if (typeof privateKey === 'string' && fs.existsSync(privateKey)) {
                        keyData = fs.readFileSync(privateKey, 'utf8');
                    } else {
                        keyData = privateKey.toString(); // Already a Buffer or string content
                    }
                    request.key = this.extractPrivateKeyFromPEM(keyData);
                } else {
                    // Extract private key from the same certificate file if privateKey not specified
                    request.key = this.extractPrivateKeyFromPEM(certData);
                }

                if (password) {
                    request.passphrase = password;
                }

                CSReporter.debug('Applied PEM certificate authentication');
            }
        } catch (error) {
            throw new Error(`Failed to load certificate: ${(error as Error).message}`);
        }

        return request;
    }

    private extractCertificateFromPEM(pemData: string): string {
        // Extract certificate from PEM data, removing any bag attributes or metadata
        const certMatch = pemData.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
        if (!certMatch) {
            throw new Error('No certificate found in PEM data');
        }
        return certMatch[0];
    }

    private extractPrivateKeyFromPEM(pemData: string): string {
        // Extract private key from PEM data, supporting both encrypted and unencrypted keys
        const keyPatterns = [
            /-----BEGIN ENCRYPTED PRIVATE KEY-----[\s\S]*?-----END ENCRYPTED PRIVATE KEY-----/,
            /-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/,
            /-----BEGIN RSA PRIVATE KEY-----[\s\S]*?-----END RSA PRIVATE KEY-----/
        ];

        for (const pattern of keyPatterns) {
            const keyMatch = pemData.match(pattern);
            if (keyMatch) {
                return keyMatch[0];
            }
        }

        throw new Error('No private key found in PEM data');
    }


    private async applyPingAuth(request: CSRequestOptions, auth: CSAuthConfig): Promise<CSRequestOptions> {
        const { clientId, clientSecret, username, password } = auth.credentials || {};
        const options = auth.options || {};

        if (!clientId) {
            throw new Error('Ping auth requires clientId in credentials');
        }

        // Build Ping-specific config from CSAuthConfig
        const pingConfig = {
            baseUrl: options.pingIssuerUrl || options.tokenUrl?.replace(/\/oauth2\/token.*$/, '') || '',
            clientId,
            clientSecret,
            username,
            password,
            productType: options.pingProvider,
            environmentId: options.pingEnvironmentId,
            grantType: this.mapGrantType(options.grantType),
            tokenAuthMethod: options.pingClientAuthMethod,
            scope: options.scope,
            redirectUri: options.redirectUri,
            pkce: options.pingUsePkce,
            codeChallengeMethod: options.codeChallengeMethod,
            tokenEndpoint: options.tokenUrl,
            authorizationEndpoint: options.authorizationUrl,
            introspectionEndpoint: options.pingIntrospectionEndpoint,
            revocationEndpoint: options.pingRevocationEndpoint,
            additionalParams: options.pingAdditionalParams,
            skipSslVerification: !request.rejectUnauthorized
        };

        const pingHandler = new CSPingAuthHandler(pingConfig as any);
        const authenticatedRequest = await pingHandler.authenticate(request, auth);

        CSReporter.debug('Applied Ping Identity authentication');
        return authenticatedRequest;
    }

    private mapGrantType(grantType?: string): string | undefined {
        if (!grantType) return undefined;
        // Map standard OAuth2 grant types to Ping grant types
        const mapping: Record<string, string> = {
            'authorization_code': 'authorization_code',
            'client_credentials': 'client_credentials',
            'password': 'password',
            'refresh_token': 'refresh_token',
            'urn:ietf:params:oauth:grant-type:jwt-bearer': 'jwt_bearer',
            'urn:ietf:params:oauth:grant-type:saml2-bearer': 'saml2_bearer'
        };
        return mapping[grantType] || grantType;
    }

    private async applyCustomAuth(request: CSRequestOptions, auth: CSAuthConfig): Promise<CSRequestOptions> {
        const { customAuth } = auth.credentials || {};

        if (!customAuth || typeof customAuth !== 'function') {
            throw new Error('Custom auth requires customAuth function');
        }

        const authenticatedRequest = await customAuth(request);

        CSReporter.debug('Applied Custom authentication');
        return authenticatedRequest;
    }

    private getOAuth2CacheKey(auth: CSAuthConfig): string {
        const { clientId, username } = auth.credentials || {};
        const { tokenUrl } = auth.options || {};
        return `${tokenUrl}:${clientId || username || 'default'}`;
    }

    private isTokenValid(token: CSOAuth2Token): boolean {
        if (!token.expires_at) {
            return true;
        }

        const bufferTime = 60000;
        return Date.now() < (token.expires_at - bufferTime);
    }

    private md5(data: string): string {
        return crypto.createHash('md5').update(data).digest('hex');
    }

    public clearTokenCache(): void {
        this.tokenCache.clear();
        CSReporter.debug('OAuth2 token cache cleared');
    }

    public getCachedTokens(): Map<string, CSOAuth2Token> {
        return new Map(this.tokenCache);
    }

    public setAuthentication(authConfig: CSAuthConfig): void {
        // Store the auth configuration for use in authenticate method
        this.currentAuthConfig = authConfig;
    }

    public clearAuthentication(): void {
        this.currentAuthConfig = undefined;
        this.clearTokenCache();
    }

    private currentAuthConfig?: CSAuthConfig;
}