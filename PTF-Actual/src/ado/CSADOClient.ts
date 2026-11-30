import * as https from 'https';
import * as http from 'http';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { CSConfigurationManager } from '../core/CSConfigurationManager';
import { CSReporter } from '../reporter/CSReporter';
import * as fs from 'fs';
import * as path from 'path';

export interface ADOConfig {
    organization: string;
    project: string;
    pat: string;
    apiVersion?: string;
    proxy?: ProxyConfig;
}

export interface ProxyConfig {
    enabled: boolean;
    protocol: 'http' | 'https' | 'socks5';
    host: string;
    port: number;
    auth?: {
        required: boolean;
        username?: string;
        password?: string;
    };
    bypassList?: string[];
}

export interface TestCase {
    id: number;
    name: string;
    state: string;
    priority: number;
    automationStatus: string;
    steps?: TestStep[];
}

export interface TestStep {
    action: string;
    expectedResult: string;
}

export interface TestResult {
    testCaseId: number;
    outcome: 'Passed' | 'Failed' | 'Blocked' | 'NotApplicable';
    errorMessage?: string;
    stackTrace?: string;
    attachments?: string[];
    duration?: number;
    iterationDetails?: TestIterationDetails[];  // For manual data-driven tests
    subResults?: any[];  // For automated data-driven tests (proper way for automated tests)
    testCaseTitle?: string;  // Custom title for test result (used for iteration naming)
    comment?: string;  // Comment for test result
}

export interface TestIterationDetails {
    id: number;
    outcome: 'Passed' | 'Failed' | 'Blocked' | 'NotApplicable';
    parameters?: TestParameter[];
    errorMessage?: string;
    durationInMs?: number;
    startedDate?: string;
    completedDate?: string;
}

export interface TestParameter {
    parameterName: string;
    value: string;
}

export interface Bug {
    title: string;
    /** HTML (System.Description); a bug's main text is reproSteps. */
    description?: string;
    severity?: string;
    priority?: number;
    assignedTo?: string;
    attachments?: Attachment[];
    /** HTML (Microsoft.VSTS.TCM.ReproSteps). */
    reproSteps?: string;
    areaPath?: string;
    iterationPath?: string;
    tags?: string[];
    /** Test cases the bug is linked to ("Tested By"). */
    testCaseIds?: number[];
}

export interface Attachment {
    fileName: string;
    content: Buffer | string;
    comment?: string;
}

export class CSADOClient {
    private static instance: CSADOClient;
    private config: CSConfigurationManager;
    private adoConfig: ADOConfig;
    private proxyAgent?: HttpsProxyAgent<string> | SocksProxyAgent;
    private baseUrl: string;
    private headers: any;
    private testPointsCache: Map<string, any[]> = new Map();  // Cache for test points
    
    private constructor() {
        this.config = CSConfigurationManager.getInstance();
        this.adoConfig = this.loadADOConfig();

        // Debug logging to verify correct values
        // CSReporter.debug(`ADO Organization: ${this.adoConfig.organization}`);
        // CSReporter.debug(`ADO Project: ${this.adoConfig.project}`);

        this.baseUrl = `${this.orgUrl()}/${encodeURIComponent(this.adoConfig.project)}/_apis`;
        // CSReporter.info(`ADO Base URL: ${this.baseUrl}`);

        this.headers = {
            'Content-Type': 'application/json',
            'Authorization': `Basic ${Buffer.from(`:${this.adoConfig.pat}`).toString('base64')}`
        };
        
        if (this.adoConfig.proxy?.enabled) {
            this.setupProxy(this.adoConfig.proxy);
        }
    }
    
    public static getInstance(): CSADOClient {
        if (!CSADOClient.instance) {
            CSADOClient.instance = new CSADOClient();
        }
        return CSADOClient.instance;
    }

    /**
     * Reset the singleton instance to allow re-initialization with new config.
     *
     * NOTE: This method is NOT needed for normal execution flow. The framework
     * always initializes ADO AFTER all configuration files are loaded (global.env,
     * common.env, environment.env, etc.). This method is provided for edge cases:
     * - Manual testing scenarios where config needs to change mid-execution
     * - Dynamic configuration changes at runtime
     * - Recovery from misconfiguration without restarting the process
     *
     * Usage: CSADOClient.resetInstance();
     *        const client = CSADOClient.getInstance(); // Creates fresh instance
     */
    public static resetInstance(): void {
        CSADOClient.instance = undefined as any;
        CSReporter.debug('ADO Client instance reset - will reinitialize on next getInstance()');
    }

    /**
     * Reinitialize the client with current configuration.
     *
     * NOTE: This method is NOT needed for normal execution flow. It's provided
     * for edge cases where configuration changes after initial instantiation
     * and you want to reload settings without destroying the singleton instance.
     *
     * Normal flow: Config files are fully loaded before ADO client is created,
     * so the client always has the correct configuration from the start.
     *
     * Usage: CSADOClient.getInstance().reinitialize();
     */
    public reinitialize(): void {
        this.adoConfig = this.loadADOConfig();
        this.baseUrl = `${this.orgUrl()}/${encodeURIComponent(this.adoConfig.project)}/_apis`;
        this.headers = {
            'Content-Type': 'application/json',
            'Authorization': `Basic ${Buffer.from(`:${this.adoConfig.pat}`).toString('base64')}`
        };

        // Reset and reconfigure proxy based on current config
        this.proxyAgent = undefined;
        if (this.adoConfig.proxy?.enabled) {
            this.setupProxy(this.adoConfig.proxy);
        }

        // Clear test points cache as it may be stale
        this.testPointsCache.clear();

        CSReporter.debug('ADO Client reinitialized with current configuration');
    }
    
    /** A token still marked ENCRYPTED: (not decrypted by the configuration) is decrypted with the team key. */
    static plainToken(v: string | undefined): string {
        const t = (v ?? '').trim();
        if (!t.startsWith('ENCRYPTED:')) return t;
        const { CSEncryptionUtil } = require('../utils/CSEncryptionUtil');
        const enc = CSEncryptionUtil.getInstance();
        // Not decryptable here (no key on this computer): no token, and a warning (the configuration already
        // warned too). Never stop the run: the client is created even when Azure DevOps is not used.
        const problem = enc.decryptProblem(t);
        if (problem) { CSReporter.warn(`ADO_PAT ${problem}: Azure DevOps calls will not be signed in.`); return ''; }
        return enc.decrypt(t);
    }

    /**
     * The organization (Azure DevOps Services) or collection (Azure DevOps Server, e.g. https://tfs.bank.local/tfs/DefaultCollection):
     * ADO_ORGANIZATION_URL when set, else https://dev.azure.com/<ADO_ORGANIZATION>.
     */
    private orgUrl(): string {
        const url = this.config.get('ADO_ORGANIZATION_URL', '').trim().replace(/\/+$/, '');
        return url || `https://dev.azure.com/${encodeURIComponent(this.adoConfig.organization)}`;
    }

    private loadADOConfig(): ADOConfig {
        return {
            organization: this.config.get('ADO_ORGANIZATION'),
            project: this.config.get('ADO_PROJECT'),
            pat: CSADOClient.plainToken(this.config.get('ADO_PAT')),
            apiVersion: this.config.get('ADO_API_VERSION', '7.0'),
            proxy: {
                // On when ADO_PROXY_ENABLED says so; when it is not set, on only if a proxy host is configured.
                // Turned on without a host: no proxy (see CSADOConfiguration, which warns).
                enabled: this.config.getBoolean('ADO_PROXY_ENABLED', !!this.config.get('ADO_PROXY_HOST', '').trim()) && !!this.config.get('ADO_PROXY_HOST', '').trim(),
                protocol: this.config.get('ADO_PROXY_PROTOCOL', 'http') as any,
                host: this.config.get('ADO_PROXY_HOST', '').trim(),
                port: this.config.getNumber('ADO_PROXY_PORT', 8080),
                auth: {
                    required: this.config.getBoolean('ADO_PROXY_AUTH_REQUIRED', false),
                    username: this.config.get('ADO_PROXY_USERNAME'),
                    password: this.config.get('ADO_PROXY_PASSWORD')
                },
                bypassList: this.config.getList('ADO_PROXY_BYPASS_LIST')
            }
        };
    }
    
    private setupProxy(proxyConfig: ProxyConfig): void {
        let proxyUrl = `${proxyConfig.protocol}://`;
        
        if (proxyConfig.auth?.required && proxyConfig.auth.username && proxyConfig.auth.password) {
            const password = this.decryptIfNeeded(proxyConfig.auth.password);
            proxyUrl += `${proxyConfig.auth.username}:${password}@`;
        }
        
        proxyUrl += `${proxyConfig.host}:${proxyConfig.port}`;
        
        if (proxyConfig.protocol === 'socks5') {
            this.proxyAgent = new SocksProxyAgent(proxyUrl);
        } else {
            this.proxyAgent = new HttpsProxyAgent(proxyUrl);
        }
        
        // CSReporter.info(`ADO proxy configured: ${proxyConfig.protocol}://${proxyConfig.host}:${proxyConfig.port}`);
    }
    
    private decryptIfNeeded(value: string): string {
        if (value.startsWith('ENCRYPTED:')) {
            return this.config.get(value.replace('ENCRYPTED:', ''));
        }
        return value;
    }
    
    private shouldBypassProxy(url: string): boolean {
        if (!this.adoConfig.proxy?.bypassList) {
            return false;
        }
        
        return this.adoConfig.proxy.bypassList.some(pattern => url.includes(pattern));
    }
    
    /**
     * once: a request that creates something (a bug, a comment) is sent once: a retry after a timeout could create
     * it twice. Other requests are retried, except on a client error (4xx: the same request fails the same way).
     */
    /** Set when Azure DevOps could not be reached in this run (the reason). */
    private unreachable: string | undefined;

    /** A failure to reach the server (timeout, refused, name not found, proxy), not an answer from it. */
    static isNetworkFailure(error: any): boolean {
        const m = String(error?.message ?? error ?? '');
        if (/^ADO API error: \d{3} /.test(m)) return false;
        return /Request timeout|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|tunneling socket|proxy/i.test(m)
            || ['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(error?.code);
    }

    private async makeRequest(method: string, endpoint: string, data?: any, opts: { contentType?: string; apiVersion?: string; once?: boolean } = {}): Promise<any> {
        const url = `${this.baseUrl}${endpoint}${endpoint.includes('?') ? '&' : '?'}api-version=${opts.apiVersion ?? this.adoConfig.apiVersion}`;
        
        if (this.shouldBypassProxy(url)) {
            // CSReporter.debug(`Bypassing proxy for: ${url}`);
        }
        
        const timeout = this.config.getNumber('ADO_API_TIMEOUT', 30000);
        const retryCount = opts.once ? 1 : this.config.getNumber('ADO_API_RETRY_COUNT', 3);
        const retryDelay = this.config.getNumber('ADO_API_RETRY_DELAY', 2000);
        
        // Azure DevOps could not be reached earlier in this run: fail at once instead of waiting
        // (timeout × retries) on every call, which made runs minutes slower off the network.
        if (this.unreachable) throw new Error(`Azure DevOps is not reachable (${this.unreachable}); not tried again in this run`);

        let lastError: any;
        
        for (let attempt = 1; attempt <= retryCount; attempt++) {
            try {
                const response = await this.executeRequest(method, url, data, timeout, opts.contentType);
                return response;
            } catch (error: any) {
                lastError = error;
                CSReporter.warn(`ADO API request failed (attempt ${attempt}/${retryCount}): ${error.message}`);
                if (/^ADO API error: 4\d\d /.test(String(error?.message)) && !/^ADO API error: 429 /.test(String(error?.message))) break;
                
                if (attempt < retryCount) {
                    await new Promise(resolve => setTimeout(resolve, retryDelay * attempt));
                }
            }
        }
        
        // Not reachable: every try of a request failed to get through. A request sent only once (creating a bug)
        // that timed out says less (the server may just be slow): it does not stop the rest of the run.
        if (!opts.once && retryCount > 1 && CSADOClient.isNetworkFailure(lastError)) {
            this.unreachable = String(lastError?.message ?? lastError);
            CSReporter.warn(`Azure DevOps is not reachable (${this.unreachable}). Results are not sent to Azure DevOps for the rest of this run. ` +
                'Run with --ado=false (or ADO_INTEGRATION_ENABLED=false) to skip Azure DevOps when you are off its network.');
        }
        throw lastError;
    }
    
    private executeRequest(method: string, url: string, data: any, timeout: number, contentType?: string): Promise<any> {
        return new Promise((resolve, reject) => {
            // Debug log the actual URL being used
            // CSReporter.debug(`Making ADO request to: ${url}`);

            const urlObj = new URL(url);

            const options: any = {
                protocol: urlObj.protocol,
                hostname: urlObj.hostname,
                ...(urlObj.port ? { port: Number(urlObj.port) } : {}),
                path: urlObj.pathname + urlObj.search,
                method: method,
                // Work items take JSON Patch; attachments their bytes.
                headers: contentType ? { ...this.headers, 'Content-Type': contentType } : this.headers,
                timeout: timeout
            };
            
            if (this.proxyAgent && !this.shouldBypassProxy(url)) {
                options.agent = this.proxyAgent;
            }
            
            // Azure DevOps Server can be on plain http inside the network.
            const req = (urlObj.protocol === 'http:' ? http : https).request(options, (res) => {
                let responseData = '';
                
                res.on('data', (chunk) => {
                    responseData += chunk;
                });
                
                res.on('end', () => {
                    if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                        try {
                            resolve(JSON.parse(responseData));
                        } catch {
                            resolve(responseData);
                        }
                    } else {
                        reject(new Error(`ADO API error: ${res.statusCode} - ${responseData}`));
                    }
                });
            });
            
            req.on('error', reject);
            req.on('timeout', () => {
                req.destroy();
                reject(new Error('Request timeout'));
            });
            
            if (data) {
                req.write(Buffer.isBuffer(data) ? data : JSON.stringify(data));
            }
            
            req.end();
        });
    }
    
    /** A test case work item with its steps (Microsoft.VSTS.TCM.Steps). */
    public async getTestCase(testCaseId: number): Promise<TestCase> {
        const response = await this.makeRequest('GET', `/wit/workitems/${testCaseId}?fields=System.Title,System.State,Microsoft.VSTS.Common.Priority,Microsoft.VSTS.TCM.AutomationStatus,Microsoft.VSTS.TCM.Steps`);
        return {
            id: response.id,
            name: response.fields['System.Title'],
            state: response.fields['System.State'],
            priority: response.fields['Microsoft.VSTS.Common.Priority'],
            automationStatus: response.fields['Microsoft.VSTS.TCM.AutomationStatus'],
            steps: CSADOClient.parseTestSteps(response.fields['Microsoft.VSTS.TCM.Steps'])
        };
    }

    /**
     * Test case steps as ADO stores them: <steps><step type="ActionStep"><parameterizedString>action</…>
     * <parameterizedString>expected</…></step>…</steps>. The text is HTML, escaped inside the XML: unescaped, tags
     * removed (line breaks kept). Shared steps (<compref ref="…">) are kept as a step naming the shared steps item.
     */
    static parseTestSteps(stepsXml: string | undefined): TestStep[] {
        if (!stepsXml) return [];
        const unxml = (t: string) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
        const text = (t: string) => unxml(unxml(t).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/\u00a0/g, ' ').replace(/\n{2,}/g, '\n').trim();
        const steps: TestStep[] = [];
        for (const m of stepsXml.matchAll(/<step\b[^>]*>([\s\S]*?)<\/step>|<compref\b[^>]*\bref="(\d+)"[^>]*\/?>/g)) {
            if (m[2]) { steps.push({ action: `Shared steps ${m[2]}`, expectedResult: '' }); continue; }
            const ps = [...m[1].matchAll(/<parameterizedString\b[^>]*>([\s\S]*?)<\/parameterizedString>|<parameterizedString\b[^>]*\/>/g)].map((x) => text(x[1] ?? ''));
            steps.push({ action: ps[0] ?? '', expectedResult: ps[1] ?? '' });
        }
        return steps;
    }

    /**
     * Add a new test result to a test run (for data-driven iterations)
     */
    public async addTestResult(result: TestResult, runId: number): Promise<void> {
        // Note: ADO_INTEGRATION_ENABLED is the master switch checked by publisher.isEnabled()
        // No need for additional checks here

        // CSReporter.info(`Adding new test result for test case: ${result.testCaseId} in run: ${runId}`);

        try {
            // Create a new test result for this iteration
            const data = [{
                testCase: { id: result.testCaseId },
                testCaseTitle: result.testCaseTitle || `Test Case ${result.testCaseId}`,
                outcome: result.outcome,
                errorMessage: result.errorMessage,
                stackTrace: result.stackTrace,
                durationInMs: result.duration,
                state: 'Completed',
                completedDate: new Date().toISOString(),
                startedDate: new Date(Date.now() - (result.duration || 0)).toISOString(),
                comment: result.comment || `Automated test execution - ${new Date().toISOString()}`
            }];

            // CSReporter.debug(`Adding new test result with data: ${JSON.stringify(data, null, 2)}`);

            const response = await this.makeRequest('POST', `/test/runs/${runId}/results`, data);

            if (response && response.value && response.value.length > 0) {
                CSReporter.info(`✅ New test result added for test case ${result.testCaseId}: ${result.outcome}`);
            } else {
                CSReporter.warn(`Failed to add new test result for test case ${result.testCaseId}`);
            }
        } catch (error) {
            CSReporter.error(`Failed to add test result for test case ${result.testCaseId}: ${error}`);
        }
    }

    /** Update the test case's results in the run (one per test point); the ids of the results updated. */
    public async updateTestResult(result: TestResult, runId?: number): Promise<number[]> {
        // Note: ADO_INTEGRATION_ENABLED is the master switch checked by publisher.isEnabled()
        // No need for additional checks here

        // Require runId to be provided
        if (!runId) {
            CSReporter.error('Cannot update test result: No test run ID provided');
            return [];
        }

        // CSReporter.info(`Updating test result for test case: ${result.testCaseId} in run: ${runId}`);

        let updated: number[] = [];
        try {
            // First, get the test results from the run to find the correct result ID
            const runResults = await this.makeRequest('GET', `/test/runs/${runId}/results`);

            if (!runResults.value || runResults.value.length === 0) {
                CSReporter.error(`No test results found in test run ${runId}`);
                return [];
            }

            // Debug log first result structure (commented out to reduce verbosity)
            // CSReporter.debug(`Sample test result structure: ${JSON.stringify(runResults.value[0], null, 2)}`);

            // Test results in ADO may have test case ID in different locations
            // When created from test points, the test case is under testCase.id
            const testCaseIdStr = String(result.testCaseId);
            // Every result of the test case in the run (one per test point: a configuration each)
            const matches = runResults.value.filter((r: any) => {
                // Check all possible locations for test case ID
                const tcId = r.testCase?.id || r.testCaseReference?.id || r.testCaseId || r.workItem?.id;
                return String(tcId) === testCaseIdStr;
            });
            const testResult = matches[0];

            if (!testResult) {
                CSReporter.warn(`No test result found for test case ${result.testCaseId} in run ${runId}`);
                // Commented out detailed debug logging to reduce verbosity
                // CSReporter.debug(`Looking for test case ID: ${testCaseIdStr}`);
                // CSReporter.debug(`Available test results in run: ${JSON.stringify(runResults.value?.map((r: any) => ({
                //     resultId: r.id,
                //     testCaseId: r.testCase?.id || r.testCaseReference?.id || r.testCaseId || 'unknown',
                //     testCaseName: r.testCase?.name || r.testCaseReference?.name || r.testCaseTitle || 'unknown',
                //     state: r.state,
                //     outcome: r.outcome
                // })), null, 2)}`);
                return [];
            }

            // CSReporter.debug(`Found test result ${testResult.id} for test case ${result.testCaseId}`);

            // Update the specific test result
            const data: any = matches.map((m: any) => ({
                id: m.id,
                outcome: result.outcome,
                errorMessage: result.errorMessage,
                stackTrace: result.stackTrace,
                durationInMs: result.duration,
                state: 'Completed',
                completedDate: new Date().toISOString(),
                comment: result.comment || `Automated test execution - ${new Date().toISOString()}`
            }));

            // Add test case title if provided (for iteration naming)
            if (result.testCaseTitle) {
                for (const d of data) d.testCaseTitle = result.testCaseTitle;
            }

            // For data-driven tests, pass iterationDetails directly
            if (result.iterationDetails && result.iterationDetails.length > 0) {
                const details = result.iterationDetails.map(iteration => ({
                    id: iteration.id,
                    outcome: iteration.outcome,
                    errorMessage: iteration.errorMessage,
                    durationInMs: iteration.durationInMs,
                    startedDate: iteration.startedDate || new Date().toISOString(),
                    completedDate: iteration.completedDate || new Date().toISOString(),
                    parameters: iteration.parameters || []
                }));
                for (const d of data) d.iterationDetails = details;
                // CSReporter.info(`✅ Sending ${result.iterationDetails.length} iterations to ADO`);
                // CSReporter.info(`📋 Iteration 1 details: ID=${data[0].iterationDetails[0].id}, Outcome=${data[0].iterationDetails[0].outcome}, Params=${JSON.stringify(data[0].iterationDetails[0].parameters)}`);
            }

            // Enable detailed debug logging to diagnose 500 error
            // CSReporter.debug(`Updating test result with data: ${JSON.stringify(data, null, 2)}`);

            const updateResponse = await this.makeRequest('PATCH', `/test/runs/${runId}/results`, data);

            if (updateResponse && updateResponse.value && updateResponse.value.length > 0) {
                updated = matches.map((m: any) => Number(m.id)).filter((x: number) => Number.isInteger(x) && x > 0);
                // CSReporter.info(`✅ Test result updated for test case ${result.testCaseId}: ${result.outcome} (${result.duration}ms)`);
            } else {
                CSReporter.warn(`Test result update may have failed for test case ${result.testCaseId}`);
            }
        } catch (error) {
            CSReporter.error(`Failed to update test result for test case ${result.testCaseId}: ${error}`);
        }
        
        // The result's evidence (screenshots, logs…): attached to the test result(s) just written.
        if (runId && updated.length && result.attachments?.length) {
            for (const file of result.attachments) {
                if (!fs.existsSync(file)) { CSReporter.warn(`[ADO] Attachment not found: ${file}`); continue; }
                for (const rid of updated) {
                    await this.addTestResultAttachment(runId, rid, path.basename(file), fs.readFileSync(file), 'GeneralAttachment')
                        .catch((e: Error) => CSReporter.warn(`[ADO] Could not attach ${path.basename(file)} to result ${rid}: ${e.message}`));
                }
            }
        }
        
        // CSReporter.info(`✅ Test result updated for test case ${result.testCaseId}: ${result.outcome}`);
        return updated;
    }
    
    public async createBug(bug: Bug): Promise<number> {
        if (!this.config.getBoolean('ADO_CREATE_BUGS_ON_FAILURE', false)) {
            return 0;
        }

        // Fields without a value are left out (an "add" with no value is refused).
        const field = (name: string, value: unknown) => (value === undefined || value === null || value === '' ? [] : [{ op: 'add', path: `/fields/${name}`, value }]);
        const relations: Array<{ rel: string; url: string; attributes?: Record<string, string> }> = [];
        for (const attachment of bug.attachments ?? []) {
            const url = await this.uploadAttachmentFile(attachment).catch((e: Error) => { CSReporter.warn(`[ADO] Could not attach ${attachment.fileName} to the bug: ${e.message}`); return null; });
            if (url) relations.push({ rel: 'AttachedFile', url, attributes: { comment: 'Test evidence' } });
        }
        const orgUrl = this.orgUrl();
        for (const id of [...new Set(bug.testCaseIds ?? [])]) relations.push({ rel: 'Microsoft.VSTS.Common.TestedBy-Forward', url: `${orgUrl}/_apis/wit/workItems/${id}` });
        const data = [
            ...field('System.Title', bug.title.slice(0, 255)),
            ...field('Microsoft.VSTS.TCM.ReproSteps', bug.reproSteps),
            ...field('System.Description', bug.description),
            ...field('Microsoft.VSTS.Common.Severity', bug.severity),
            ...field('Microsoft.VSTS.Common.Priority', bug.priority),
            ...field('System.AssignedTo', bug.assignedTo || this.config.get('DEFAULT_BUG_ASSIGNEE')),
            ...field('System.AreaPath', bug.areaPath),
            ...field('System.IterationPath', bug.iterationPath),
            ...field('System.Tags', (bug.tags ?? []).filter(Boolean).join('; ')),
            ...relations.map((value) => ({ op: 'add', path: '/relations/-', value })),
        ];

        const send = (body: unknown[]) => this.makeRequest('POST', '/wit/workitems/$Bug', body, { contentType: 'application/json-patch+json', once: true });
        try {
            return (await send(data)).id;
        } catch (e) {
            // A test case that is gone (or not visible to this account) refuses the whole bug: filed without the links.
            const tested = data.filter((d: any) => d.path === '/relations/-' && d.value?.rel === 'Microsoft.VSTS.Common.TestedBy-Forward');
            if (!tested.length || !/^ADO API error: 400 /.test(String((e as Error).message))) throw e;
            CSReporter.warn(`[ADO] The bug was refused with its test case links (${(e as Error).message.slice(0, 200)}): filed without them.`);
            return (await send(data.filter((d: any) => !tested.includes(d)))).id;
        }
    }

    /** Upload a file to the work item attachment store; its URL (for an AttachedFile relation). */
    private async uploadAttachmentFile(attachment: Attachment): Promise<string> {
        const content = Buffer.isBuffer(attachment.content) ? attachment.content : Buffer.from(String(attachment.content));
        const r = await this.makeRequest('POST', `/wit/attachments?fileName=${encodeURIComponent(attachment.fileName)}`, content, { contentType: 'application/octet-stream' });
        if (!r?.url) throw new Error('no attachment URL returned');
        return r.url;
    }

    /** Attach a file to a test result (its evidence: screenshot, video, log…). */
    public async addTestResultAttachment(runId: number, resultId: number, fileName: string, content: Buffer, attachmentType: string): Promise<void> {
        await this.makeRequest('POST', `/test/Runs/${runId}/Results/${resultId}/attachments`, {
            stream: content.toString('base64'), fileName, comment: 'Test evidence', attachmentType,
        }, { apiVersion: '7.1-preview.1' });
    }

    /** An open bug (not resolved, closed, done or removed) carrying the tag, if any. */
    public async findOpenBugWithTag(tag: string): Promise<number | null> {
        if (!/^[A-Za-z0-9._-]+$/.test(tag)) return null;
        const query = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Bug' AND [System.Tags] CONTAINS '${tag}' AND [System.State] NOT IN ('Resolved', 'Closed', 'Done', 'Removed') ORDER BY [System.ChangedDate] DESC`;
        const r = await this.makeRequest('POST', '/wit/wiql?$top=1', { query });
        const id = r?.workItems?.[0]?.id;
        return typeof id === 'number' ? id : null;
    }

    /** Add a comment (HTML) to a work item. */
    public async addWorkItemComment(id: number, html: string): Promise<void> {
        await this.makeRequest('POST', `/wit/workItems/${id}/comments`, { text: html }, { apiVersion: '7.1-preview.4', once: true });
    }
    
    /** Attach a file to a work item (a test case, a bug): the file's bytes are uploaded, then linked as AttachedFile. */
    public async attachFileToWorkItem(workItemId: number, filePath: string, comment = 'Test execution evidence'): Promise<string> {
        const url = await this.uploadAttachmentFile({ fileName: path.basename(filePath), content: fs.readFileSync(filePath) } as Attachment);
        await this.makeRequest('PATCH', `/wit/workitems/${workItemId}`, [{ op: 'add', path: '/relations/-', value: { rel: 'AttachedFile', url, attributes: { comment } } }], { contentType: 'application/json-patch+json', once: true });
        return url;
    }

    public async getTestPlan(planId: number): Promise<any> {
        // CSReporter.info(`Fetching test plan: ${planId}`);
        return await this.makeRequest('GET', `/test/plans/${planId}`);
    }
    
    public async getTestSuite(planId: number, suiteId: number): Promise<any> {
        // CSReporter.info(`Fetching test suite: ${suiteId}`);
        return await this.makeRequest('GET', `/test/plans/${planId}/suites/${suiteId}`);
    }

    public getTestPoints(planId: number, suiteId: number): any[] {
        // The points fetchTestPoints read for this suite (the publisher fetches them first; synchronous for it).
        const cacheKey = `testpoints-${planId}-${suiteId}`;
        if (this.testPointsCache.has(cacheKey)) {
            return this.testPointsCache.get(cacheKey)!;
        }

        // Return empty array if not cached
        // The async version (fetchTestPoints) should be called first to populate cache
        return [];
    }

    public async fetchTestPoints(planId: number, suiteId: number): Promise<any[]> {
        // CSReporter.info(`Fetching test points for plan ${planId}, suite ${suiteId}`);
        // Match Java framework: Use 'points' not 'testpoints'
        const response = await this.makeRequest('GET', `/test/plans/${planId}/suites/${suiteId}/points`);

        const testPoints = response.value || [];

        // Log test case IDs found in test points for debugging
        if (testPoints.length > 0) {
            const testCaseIds = testPoints.map((tp: any) => {
                // Try to find test case ID in various possible locations
                return tp.testCase?.id || tp.testCaseReference?.id || tp.testCaseId || tp.workItem?.id || 'unknown';
            });
            // CSReporter.info(`Test points contain test case IDs: ${testCaseIds.join(', ')}`);
        }

        // Cache the test points
        const cacheKey = `testpoints-${planId}-${suiteId}`;
        this.testPointsCache.set(cacheKey, testPoints);

        // CSReporter.info(`Fetched ${testPoints.length} test points`);
        return testPoints;
    }
    
    public async createTestRun(name: string, testPoints: number[], planId?: number): Promise<number> {
        CSReporter.info(`Creating test run in ADO: ${name}`);

        const data: any = {
            name: name,
            automated: true,
            state: 'InProgress',
            startedDate: new Date().toISOString()
        };
        // In a pipeline: the run belongs to the build (its Tests tab, Test Analytics) and the release stage.
        const buildId = Number(process.env.BUILD_BUILDID);
        if (Number.isInteger(buildId) && buildId > 0) data.build = { id: String(buildId) };
        if (process.env.RELEASE_RELEASEURI) data.releaseUri = process.env.RELEASE_RELEASEURI;
        if (process.env.RELEASE_ENVIRONMENTURI) data.releaseEnvironmentUri = process.env.RELEASE_ENVIRONMENTURI;

        // If we have test points, we need to specify the plan ID
        // Azure DevOps requires plan.id when creating a run with test points
        if (testPoints && testPoints.length > 0) {
            data.pointIds = testPoints;
            // Plan ID is required when using test points
            if (planId) {
                data.plan = { id: planId };
                // CSReporter.info(`Creating test run with ${testPoints.length} test points from plan ${planId}`);
            } else {
                // Try to get plan ID from configuration as fallback
                const configPlanId = this.config.getNumber('ADO_TEST_PLAN_ID');
                if (configPlanId) {
                    data.plan = { id: configPlanId };
                    // CSReporter.info(`Creating test run with ${testPoints.length} test points from plan ${configPlanId} (from config)`);
                } else {
                    // This will fail in ADO, but log for debugging
                    CSReporter.error(`Cannot create test run: Test points specified but no plan ID available`);
                    throw new Error('Plan ID is required when creating a test run with test points');
                }
            }
        }

        // CSReporter.debug(`Test run creation payload: ${JSON.stringify(data, null, 2)}`);

        const response = await this.makeRequest('POST', '/test/runs', data);
        CSReporter.info(`✅ Created test run in ADO - Test Run ID: ${response.id}`);
        return response.id;
    }
    
    public async completeTestRun(runId: number): Promise<void> {
        // CSReporter.info(`Completing test run: ${runId}`);

        const data = {
            state: 'Completed',
            completedDate: new Date().toISOString()
        };

        await this.makeRequest('PATCH', `/test/runs/${runId}`, data);
        CSReporter.info(`✅ Test run completed in ADO - Run ID: ${runId}`);
    }

    public async uploadTestRunAttachment(runId: number, filePath: string, attachmentType: string = 'GeneralAttachment'): Promise<void> {
        // CSReporter.info(`Uploading attachment to test run ${runId}: ${path.basename(filePath)}`);

        if (!fs.existsSync(filePath)) {
            CSReporter.error(`Attachment file not found: ${filePath}`);
            return;
        }

        try {
            // Read the file
            const fileContent = fs.readFileSync(filePath);
            const fileName = path.basename(filePath);
            const fileStats = fs.statSync(filePath);

            // CSReporter.debug(`Uploading file: ${fileName} (${fileStats.size} bytes)`);

            // Azure DevOps Test Run Attachments API
            // First, we need to upload the file content as a stream
            const attachmentData = {
                stream: fileContent.toString('base64'),
                fileName: fileName,
                comment: `Test execution results - ${new Date().toISOString()}`,
                attachmentType: attachmentType
            };

            // Upload directly to test run attachments endpoint
            const response = await this.makeRequest('POST', `/test/runs/${runId}/attachments`, attachmentData);

            if (response && response.id) {
                // CSReporter.info(`✅ Attachment uploaded successfully to test run ${runId}: ${fileName} (ID: ${response.id}`);
            } else {
                CSReporter.warn(`Attachment upload completed but no ID returned for: ${fileName}`);
            }
        } catch (error) {
            CSReporter.error(`Failed to upload attachment: ${error}`);
        }
    }
}