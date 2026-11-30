/**
 * Azure DevOps Test Results Publisher
 * Publishes test results to Azure DevOps after test execution
 * Supports both parallel and sequential execution modes
 */

import { CSADOClient } from './CSADOClient';

interface ADOTestRun {
    id: number;
    name: string;
    state?: string;
}

interface ADOAttachment {
    url: string;
    attachmentType?: string;
}
import { CSADOConfiguration } from './CSADOConfiguration';
import { CSADOTagExtractor, ADOMetadata } from './CSADOTagExtractor';
import { CSReporter } from '../reporter/CSReporter';
import { CSConfigurationManager } from '../core/CSConfigurationManager';
import { ParsedScenario, ParsedFeature } from '../bdd/CSBDDEngine';
import * as fs from 'fs';
import * as path from 'path';

export interface ScenarioResult {
    scenario: ParsedScenario;
    feature: ParsedFeature;
    status: 'passed' | 'failed' | 'skipped';
    duration: number;
    errorMessage?: string;
    stackTrace?: string;
    iteration?: number;  // For data-driven scenarios
    iterationData?: any; // Data for the current iteration
    comment?: string;    // Custom comment for aggregated results
    artifacts?: {
        screenshots?: string[];
        videos?: string[];
        har?: string[];
        traces?: string[];
        logs?: string[];
    };
}

export class CSADOPublisher {
    private static instance: CSADOPublisher;
    private client: CSADOClient;
    private config: CSADOConfiguration;
    private tagExtractor: CSADOTagExtractor;
    private testRunsByPlan: Map<number, ADOTestRun> = new Map(); // Multiple test runs for different plans
    private currentTestRun?: ADOTestRun; // Keep for backward compatibility
    private scenarioResults: Map<string, ScenarioResult> = new Map();
    private iterationResults: Map<string, ScenarioResult[]> = new Map(); // Track iterations for data-driven scenarios
    private isPublishing: boolean = false;
    private testRunStarted: boolean = false; // Track if test run has been created
    private collectedTestPoints: Set<number> = new Set(); // Collect test points before creating run
    /** Results published to each test case of each run (several scenarios can publish to one test case). */
    private caseResults: Map<string, Array<{ scenario: string; outcome: string; errorMessage?: string; stackTrace?: string; duration: number }>> = new Map();
    private debuggedTestPoint: boolean = false; // Flag to avoid logging test point structure multiple times
    private testPlanId?: number; // Track plan ID for test run creation
    private planTestPointsMap: Map<number, Set<number>> = new Map(); // Map plan IDs to their test points
    private allScenarios: Array<{scenario: ParsedScenario, feature: ParsedFeature}> = []; // Store all scenarios for feature name extraction
    private publishedResultsCount: number = 0; // Track number of results published (for sequential mode)

    private constructor() {
        this.client = CSADOClient.getInstance();
        this.config = CSADOConfiguration.getInstance();
        this.tagExtractor = CSADOTagExtractor.getInstance();
    }

    public static getInstance(): CSADOPublisher {
        if (!CSADOPublisher.instance) {
            CSADOPublisher.instance = new CSADOPublisher();
        }
        return CSADOPublisher.instance;
    }

    /**
     * Initialize ADO publisher
     */
    public async initialize(): Promise<void> {
        try {
            this.config.initialize();

            if (!this.config.isEnabled()) {
                // CSReporter.info('Azure DevOps integration is disabled');
                return;
            }

            // CSReporter.info('Azure DevOps Publisher initialized');
        } catch (error) {
            CSReporter.error(`Failed to initialize ADO Publisher: ${error}`);
            // Don't throw - ADO failure shouldn't block test execution
        }
    }

    /**
     * Collect test points from all scenarios that will be executed
     */
    public async collectTestPoints(scenarios: Array<{scenario: ParsedScenario, feature: ParsedFeature}>): Promise<void> {
        if (!this.config.isEnabled()) {
            return;
        }

        // Store scenarios for later use (e.g., feature name extraction)
        this.allScenarios = scenarios;

        // Group scenarios by plan and suite to minimize API calls
        const planSuiteMap = new Map<string, {planId: number, suiteId: number}>();

        for (const {scenario, feature} of scenarios) {
            const metadata = this.tagExtractor.extractMetadata(scenario, feature);

            // Only collect test points if we have complete ADO mapping
            if (metadata.testCaseIds.length > 0 &&
                metadata.testPlanId &&
                metadata.testSuiteId) {

                const key = `${metadata.testPlanId}-${metadata.testSuiteId}`;
                if (!planSuiteMap.has(key)) {
                    planSuiteMap.set(key, {
                        planId: metadata.testPlanId,
                        suiteId: metadata.testSuiteId
                    });
                }
            }
        }

        // Fetch test points for each unique plan/suite combination
        for (const {planId, suiteId} of planSuiteMap.values()) {
            try {
                await this.client.fetchTestPoints(planId, suiteId);
            } catch (error) {
                CSReporter.warn(`Failed to fetch test points for plan ${planId}, suite ${suiteId}: ${error}`);
            }
        }

        // Now collect test points for each scenario
        for (const {scenario, feature} of scenarios) {
            const metadata = this.tagExtractor.extractMetadata(scenario, feature);

            if (metadata.testCaseIds.length > 0 &&
                metadata.testPlanId &&
                metadata.testSuiteId) {

                // Get cached test points
                const testPoints = this.client.getTestPoints(
                    metadata.testPlanId,
                    metadata.testSuiteId
                );

                // Find test point for each test case
                for (const testCaseId of metadata.testCaseIds) {
                    // Azure DevOps test points may have testCase.id, testCaseReference.id, or be under a different property
                    const matching = testPoints.filter((tp: any) => {
                        // Try various possible locations for test case ID
                        const possibleIds = [
                            tp.testCase?.id,
                            tp.testCaseReference?.id,
                            tp.testCaseId,
                            tp.workItem?.id,
                            tp.testMethod?.testCase?.id,
                            tp.testCaseTitle?.id // Some configurations use testCaseTitle
                        ];

                        // Check if any of these match our test case ID (as number or string)
                        const matched = possibleIds.some(id =>
                            id && (id === testCaseId || id === String(testCaseId) || String(id) === String(testCaseId))
                        );

                        if (!matched && !this.debuggedTestPoint) {
                            CSReporter.debug(`Test point ${tp.id} structure: ${JSON.stringify(tp, null, 2)}`);
                        }

                        return matched;
                    });

                    // One test point per configuration of the suite: those of ADO_TEST_CONFIGURATION (names or
                    // ids, comma-separated), else the first (as before).
                    const chosen = this.pointsForConfiguration(matching, testCaseId, metadata.testSuiteId);
                    for (const testPoint of chosen) {
                        this.collectedTestPoints.add(testPoint.id);

                        // Track test points by plan ID
                        if (metadata.testPlanId) {
                            if (!this.planTestPointsMap.has(metadata.testPlanId)) {
                                this.planTestPointsMap.set(metadata.testPlanId, new Set());
                            }
                            this.planTestPointsMap.get(metadata.testPlanId)!.add(testPoint.id);

                            // Store the first plan ID we encounter
                            if (!this.testPlanId) {
                                this.testPlanId = metadata.testPlanId;
                            }
                        }

                        CSReporter.info(`[ADO] ✓ Collected test point ${testPoint.id} for test case ${testCaseId} (Plan ${metadata.testPlanId}${testPoint.configuration?.name ? `, ${testPoint.configuration.name}` : ''})`);
                    }
                    if (!matching.length) {
                        CSReporter.warn(`[ADO] No test point found for test case ${testCaseId} in plan ${metadata.testPlanId}, suite ${metadata.testSuiteId}`);
                        // Log structure of first test point for debugging
                        if (testPoints.length > 0 && !this.debuggedTestPoint) {
                            CSReporter.debug(`Available test points (first 3): ${JSON.stringify(testPoints.slice(0, 3), null, 2)}`);
                            this.debuggedTestPoint = true; // Only log once
                        }
                    }
                }
            }
        }

        // CSReporter.info(`Collected ${this.collectedTestPoints.size} test points for ADO test run`);
    }

    /**
     * Start test runs for all collected test plans
     */
    public async startTestRun(name?: string): Promise<void> {
        if (!this.config.isEnabled() || this.testRunStarted) {
            return;
        }

        try {
            // Get environment from config
            const environment = this.config.getEnvironment() || 'QA';
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);

            // Get feature name from the first scenario's feature
            let featureName = 'TestRun';
            if (this.allScenarios && this.allScenarios.length > 0) {
                // Get the feature name from collected scenarios
                const firstFeature = this.allScenarios[0]?.feature;
                CSReporter.debug(`Extracting feature name from scenarios: ${this.allScenarios.length} scenarios available`);
                if (firstFeature && firstFeature.name) {
                    CSReporter.debug(`Found feature name: ${firstFeature.name}`);
                    // Clean the feature name for use in test run name
                    featureName = firstFeature.name.replace(/[^a-zA-Z0-9\s-]/g, '').trim();
                    // Limit length to avoid overly long names
                    if (featureName.length > 50) {
                        featureName = featureName.substring(0, 50).trim();
                    }
                } else {
                    CSReporter.debug(`No feature name found in first scenario`);
                }
            } else {
                CSReporter.debug(`allScenarios not populated: ${this.allScenarios ? this.allScenarios.length : 'null'}`);
            }

            // Format: FeatureName - Environment - TestRun - Timestamp
            const baseRunName = name || `${featureName} - ${environment} - TestRun - ${timestamp}`;

            // Log what we have before creating test runs
            CSReporter.info(`[ADO] Creating test runs for ${this.planTestPointsMap.size} plan(s)`);
            for (const [planId, testPoints] of this.planTestPointsMap.entries()) {
                CSReporter.info(`[ADO] Plan ${planId}: ${testPoints.size} test point(s)`);
            }

            // Create a test run for each plan that has test points
            for (const [planId, testPoints] of this.planTestPointsMap.entries()) {
                if (testPoints.size === 0) {
                    CSReporter.warn(`[ADO] Skipping plan ${planId} - no test points`);
                    continue;
                }

                const planSpecificPoints = Array.from(testPoints);
                const runName = this.planTestPointsMap.size > 1
                    ? `${baseRunName} (Plan ${planId})`
                    : baseRunName;

                CSReporter.info(`[ADO] Creating test run for plan ${planId} with ${planSpecificPoints.length} test point(s): [${planSpecificPoints.join(', ')}]`);

                try {
                    const testRunId = await this.client.createTestRun(
                        runName,
                        planSpecificPoints,
                        planId
                    );

                    const testRun: ADOTestRun = {
                        id: testRunId,
                        name: runName
                    };

                    this.testRunsByPlan.set(planId, testRun);
                    CSReporter.info(`[ADO] ✅ Test Run ${testRunId} created for plan ${planId}`);

                    // Set as current run if it's the primary plan
                    if (planId === this.testPlanId) {
                        this.currentTestRun = testRun;
                    }
                } catch (error) {
                    CSReporter.error(`[ADO] Failed to create test run for plan ${planId}: ${error}`);
                }
            }

            if (this.testRunsByPlan.size > 0) {
                this.testRunStarted = true;
                // CSReporter.info(`Created ${this.testRunsByPlan.size} test run(s) for ${this.planTestPointsMap.size} plan(s)`);
            } else if (this.collectedTestPoints.size > 0) {
                CSReporter.error('Cannot create test runs: Test points collected but no valid plan IDs');
            } else {
                CSReporter.info('No ADO test points found - skipping test run creation');
            }
        } catch (error) {
            CSReporter.error(`Failed to start ADO test runs: ${error}`);
        }
    }

    /**
     * Add scenario result for publishing
     */
    public addScenarioResult(result: ScenarioResult): void {
        if (!this.config.isEnabled()) {
            return;
        }

        const key = this.getScenarioKey(result.scenario, result.feature);

        // Check if this is an iteration of a data-driven scenario
        // Treat any scenario with iteration number as data-driven
        if (result.iteration !== undefined) {
            // Store iterations separately
            if (!this.iterationResults.has(key)) {
                this.iterationResults.set(key, []);
            }
            this.iterationResults.get(key)!.push(result);
            // CSReporter.info(`DEBUG: Added iteration ${result.iteration} for ADO: ${key}`);
        } else {
            // IMPORTANT: If this is an aggregated result (has comment from orchestrator),
            // clear any stored iterations to prevent double publishing
            if (result.comment && result.comment.includes('Data-Driven Test Results')) {
                const hadIterations = this.iterationResults.has(key);
                if (hadIterations) {
                    const iterationCount = this.iterationResults.get(key)!.length;
                    this.iterationResults.delete(key);
                    CSReporter.debug(`[ADO] Cleared ${iterationCount} iteration(s) for ${key} - aggregated result already published by orchestrator`);
                }
            }
            this.scenarioResults.set(key, result);
            // CSReporter.info(`DEBUG: Added scenario result for ADO: ${key}`);
        }
    }

    /**
     * Clear iteration results for a specific scenario (called after aggregated publish)
     */
    public clearIterations(scenario: ParsedScenario, feature: ParsedFeature): void {
        const key = this.getScenarioKey(scenario, feature);
        if (this.iterationResults.has(key)) {
            const count = this.iterationResults.get(key)!.length;
            this.iterationResults.delete(key);
            CSReporter.debug(`[ADO] Cleared ${count} iteration(s) for ${key}`);
        }
    }

    /**
     * Publish scenario result immediately (for sequential execution)
     */
    public async publishScenarioResult(result: ScenarioResult): Promise<void> {
        if (!this.config.isEnabled() || this.testRunsByPlan.size === 0) {
            return;
        }

        // For data-driven tests, accumulate iterations
        if (result.iteration !== undefined) {
            const key = this.getScenarioKey(result.scenario, result.feature);
            if (!this.iterationResults.has(key)) {
                this.iterationResults.set(key, []);
            }
            this.iterationResults.get(key)!.push(result);
            // CSReporter.info(`DEBUG: Accumulated iteration ${result.iteration} for sequential execution: ${key}`);

            // Don't publish yet - wait for all iterations to complete
            // The final publish will happen when called with no iteration (or in afterAllTests)
            return;
        }

        // For non-data-driven tests or when all iterations are done, publish immediately
        try {
            await this.publishSingleResult(result);
            this.publishedResultsCount++;  // Track published results for hasTestResults()
        } catch (error) {
            CSReporter.error(`Failed to publish result for scenario: ${result.scenario.name} - ${error}`);
            // Don't throw - continue with other scenarios
        }
    }

    /**
     * Publish data-driven test results after all iterations are complete
     */
    public async publishDataDrivenResults(scenario: ParsedScenario, feature: ParsedFeature): Promise<void> {
        if (!this.config.isEnabled() || this.testRunsByPlan.size === 0) {
            return;
        }

        const key = this.getScenarioKey(scenario, feature);
        const iterations = this.iterationResults.get(key);

        if (!iterations || iterations.length === 0) {
            CSReporter.warn(`[ADO] No iterations found for data-driven test: ${key}`);
            return;
        }

        CSReporter.info(`[ADO] Publishing aggregated results for ${iterations.length} iterations of: ${scenario.name}`);

        // CRITICAL FIX: Clear iterations BEFORE calling publishSingleResult
        // Otherwise publishSingleResult will see iterations and try to aggregate again!
        this.iterationResults.delete(key);

        // Create aggregated result from iterations
        const aggregatedResult = this.aggregateIterations(scenario, feature, iterations);

        try {
            await this.publishSingleResult(aggregatedResult);
            this.publishedResultsCount++;  // Track published results for hasTestResults()
        } catch (error) {
            CSReporter.error(`[ADO] Failed to publish data-driven results: ${error}`);
        }
    }

    /**
     * Aggregate iteration results into a single result with subResults
     */
    private aggregateIterations(scenario: ParsedScenario, feature: ParsedFeature, iterations: ScenarioResult[]): ScenarioResult {
        // Determine overall status
        const hasFailure = iterations.some(iter => iter.status === 'failed');
        const status = hasFailure ? 'failed' : 'passed';
        const overallOutcome = hasFailure ? 'Failed' : 'Passed';

        // Aggregate durations
        const totalDuration = iterations.reduce((sum, iter) => sum + iter.duration, 0);

        // Build detailed iteration summaries for comment
        const iterationSummaries: string[] = [];
        const failedIterations: string[] = [];

        for (const [idx, iter] of iterations.entries()) {
            const iterationNum = iter.iteration || idx + 1;

            // Build iteration summary with parameters
            let iterSummary = `Iteration ${iterationNum}`;
            if (iter.iterationData) {
                const params = Object.entries(iter.iterationData)
                    .slice(0, 3) // Limit to first 3 params for readability
                    .map(([key, value]) => `${key}:${value}`)
                    .join(', ');
                iterSummary += ` [${params}]`;
            }
            iterSummary += `: ${iter.status === 'passed' ? '✅ Passed' : '❌ Failed'}`;

            iterationSummaries.push(iterSummary);

            if (iter.status === 'failed' && iter.errorMessage) {
                failedIterations.push(`  - ${iterSummary}\n    Error: ${iter.errorMessage}`);
            }
        }

        // Build comprehensive comment
        const comment = `Data-Driven Test Results (${iterations.length} iterations)\n` +
                       `Overall Status: ${overallOutcome}\n\n` +
                       `Iteration Results:\n${iterationSummaries.join('\n')}` +
                       (failedIterations.length > 0 ? `\n\nFailed Iterations Details:\n${failedIterations.join('\n')}` : '');

        // Create aggregated error message if there are failures
        const errorMessage = failedIterations.length > 0 ?
            `${failedIterations.length} of ${iterations.length} iterations failed. See comment for details.` :
            undefined;

        return {
            scenario,
            feature,
            status,
            duration: totalDuration,
            errorMessage,
            comment,  // Include the detailed comment
            // Don't include iteration data in the main result - it will be in subResults
            iteration: undefined,
            iterationData: undefined,
            artifacts: iterations[0]?.artifacts  // Use artifacts from first iteration
        };
    }

    /**
     * Publish all accumulated results (for parallel execution)
     * NOTE: In parallel mode, data-driven tests are already aggregated and published
     * by the orchestrator, so we skip iteration results here to avoid duplicates
     */
    public async publishAllResults(): Promise<void> {
        if (!this.config.isEnabled() || this.testRunsByPlan.size === 0 || this.isPublishing) {
            return;
        }

        this.isPublishing = true;

        try {
            // Count only non-iteration results
            const nonIterationCount = this.scenarioResults.size;

            CSReporter.info(`[ADO] Publishing ${nonIterationCount} non-iteration test results to Azure DevOps...`);

            // Publish regular (non-iteration) results
            for (const [key, result] of this.scenarioResults) {
                await this.publishSingleResult(result);
                this.publishedResultsCount++;
            }

            // Clear scenarioResults after publishing to prevent double publishing
            this.scenarioResults.clear();

            // IMPORTANT: Do NOT publish iteration results here!
            // In parallel mode, iterations are already aggregated and published by ParallelOrchestrator
            // We only clear them to prevent memory leaks
            if (this.iterationResults.size > 0) {
                CSReporter.debug(`[ADO] Skipping ${this.iterationResults.size} data-driven test(s) - already published by orchestrator`);
                this.iterationResults.clear();
            }

            CSReporter.info('[ADO] All test results published to Azure DevOps');
        } catch (error) {
            CSReporter.error(`[ADO] Failed to publish results to Azure DevOps: ${error}`);
        } finally {
            this.isPublishing = false;
        }
    }

    /**
     * Publish a single scenario result (handles iterations for data-driven scenarios)
     */
    private async publishSingleResult(result: ScenarioResult): Promise<void> {
        CSReporter.info(`[ADO] Publishing test result for scenario: ${result.scenario.name} (status: ${result.status})`);
        const metadata = this.tagExtractor.extractMetadata(result.scenario, result.feature);

        // Skip if no ADO mapping
        if (!metadata.testCaseIds.length && !metadata.testPlanId && !metadata.testSuiteId) {
            CSReporter.info(`[ADO] Skipping publish - no ADO mapping for scenario: ${result.scenario.name}`);
            return;
        }

        // Use metadata test IDs or fall back to config
        const testCaseIds = metadata.testCaseIds.length > 0 ?
            metadata.testCaseIds :
            (metadata.testCaseId ? [metadata.testCaseId] : []);

        if (testCaseIds.length === 0) {
            CSReporter.warn(`[ADO] No test case IDs found for scenario: ${result.scenario.name}`);
            return;
        }

        CSReporter.info(`[ADO] Publishing result for test case(s): ${testCaseIds.join(', ')}`);

        // Find the correct test run for this scenario's plan
        const testRun = metadata.testPlanId ? this.testRunsByPlan.get(metadata.testPlanId) : this.currentTestRun;

        if (!testRun) {
            CSReporter.warn(`[ADO] No test run found for plan ${metadata.testPlanId} - skipping result update`);
            return;
        }

        // Check if there are iterations for this scenario (data-driven)
        const key = this.getScenarioKey(result.scenario, result.feature);
        const iterations = this.iterationResults.get(key) || [];

        let finalOutcome: string;
        let aggregatedErrorMessage: string | undefined;
        let totalDuration = result.duration;
        let subResults: any[] | undefined;
        const resultIds: number[] = [];

        if (iterations.length > 0) {
            // For data-driven tests with iterations
            // CSReporter.info(`📊 Publishing ${iterations.length} iterations for data-driven scenario: ${result.scenario.name}`);

            // WORKAROUND: Since Azure DevOps doesn't properly support iterationDetails,
            // we aggregate all iterations into a single test result with detailed comments
            // CSReporter.info(`🔄 Using workaround: Aggregating ${iterations.length} iterations into single test result`);

            // Determine overall outcome
            const hasFailure = iterations.some(iter => iter.status === 'failed');
            const overallOutcome = hasFailure ? 'Failed' : 'Passed';

            // Build detailed summary for all iterations
            const iterationSummaries: string[] = [];
            const failedIterations: string[] = [];
            let totalDuration = 0;

            for (const [idx, iter] of iterations.entries()) {
                const iterationNum = iter.iteration || idx + 1;
                totalDuration += iter.duration || 0;

                // Build iteration summary with parameters
                let iterSummary = `Iteration ${iterationNum}`;
                if (iter.iterationData) {
                    const params = Object.entries(iter.iterationData)
                        .slice(0, 3) // Limit to first 3 params for readability
                        .map(([key, value]) => `${key}:${value}`)
                        .join(', ');
                    iterSummary += ` [${params}]`;
                }
                iterSummary += `: ${iter.status === 'passed' ? '✅ Passed' : '❌ Failed'}`;

                iterationSummaries.push(iterSummary);

                if (iter.status === 'failed' && iter.errorMessage) {
                    failedIterations.push(`  - ${iterSummary}\n    Error: ${iter.errorMessage}`);
                }
            }

            // Build comprehensive comment
            const comment = `Data-Driven Test Results (${iterations.length} iterations)\n` +
                           `Overall Status: ${overallOutcome}\n\n` +
                           `Iteration Results:\n${iterationSummaries.join('\n')}` +
                           (failedIterations.length > 0 ? `\n\nFailed Iterations Details:\n${failedIterations.join('\n')}` : '');

            // Create aggregated error message if there are failures
            const aggregatedError = failedIterations.length > 0 ?
                `${failedIterations.length} of ${iterations.length} iterations failed. See comment for details.` :
                undefined;

            for (const testCaseId of testCaseIds) {
                const aggregatedResult: any = {
                    testCaseId,
                    testCaseTitle: `${result.scenario.name} (${iterations.length} iterations)`,
                    outcome: overallOutcome,
                    errorMessage: aggregatedError,
                    duration: totalDuration,
                    comment: comment
                };

                // CSReporter.info(`📝 Updating test result with aggregated data from ${iterations.length} iterations`);
                resultIds.push(...await this.client.updateTestResult(this.combinedResult(aggregatedResult, testRun.id, result.scenario.name), testRun.id));
            }

            // Calculate aggregated values for summary (already calculated above)
            finalOutcome = overallOutcome;
            totalDuration = iterations.reduce((sum, iter) => sum + iter.duration, 0);

            // CSReporter.info(`✅ Created ${iterations.length} separate test results for data-driven scenario`);
            return; // Exit early since we've handled iterations separately
        } else {
            // Single execution (non-data-driven)
            finalOutcome = result.status === 'passed' ? 'Passed' :
                          result.status === 'failed' ? 'Failed' :
                          result.status === 'skipped' ? 'NotApplicable' :
                          'NotExecuted';
            aggregatedErrorMessage = result.errorMessage;

            // Add test results for all mapped test cases
            for (const testCaseId of testCaseIds) {
                const testResult: any = {
                    testCaseId,
                    outcome: finalOutcome as any,
                    errorMessage: aggregatedErrorMessage,
                    duration: totalDuration,
                    stackTrace: result.stackTrace,
                    comment: result.comment  // Pass custom comment if provided
                };

                // The run's result ids (not the test case ids): the evidence is attached to them.
                resultIds.push(...await this.client.updateTestResult(this.combinedResult(testResult, testRun.id, result.scenario.name), testRun.id));
                CSReporter.info(`[ADO] ✅ Successfully updated test result for test case ${testCaseId} in test run ${testRun.id}`);
            }
        }

        CSReporter.info(`[ADO] Updated ${resultIds.length} test result(s) with outcome: ${finalOutcome}`);

        // Upload attachments if configured
        if (resultIds.length > 0 && result.artifacts) {
            await this.uploadArtifacts(testRun.id, resultIds, result.artifacts);
        }

        // Create bug on failure if configured
        if (finalOutcome === 'Failed' && this.config.shouldCreateBugsOnFailure()) {
            await this.createBugForFailure(result, metadata);
        }
    }

    /**
     * The test points of a test case to publish to: with several configurations in the suite, the ones named
     * in ADO_TEST_CONFIGURATION (names or ids, comma-separated); without it, the first one listed.
     */
    private pointsForConfiguration(points: any[], testCaseId: number, suiteId?: number): any[] {
        if (points.length <= 1) return points.filter((p) => p?.id);
        const wanted = String(CSConfigurationManager.getInstance().get('ADO_TEST_CONFIGURATION', '') || '')
            .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
        const configs = points.map((p) => p.configuration?.name ?? p.configuration?.id).filter(Boolean).join(', ');
        if (!wanted.length) {
            CSReporter.warn(`[ADO] Test case ${testCaseId} has ${points.length} configurations in suite ${suiteId} (${configs}): publishing to the first only. Set ADO_TEST_CONFIGURATION to choose.`);
            return [points[0]];
        }
        const chosen = points.filter((p) => wanted.includes(String(p.configuration?.name ?? '').toLowerCase()) || wanted.includes(String(p.configuration?.id ?? '')));
        if (!chosen.length) CSReporter.warn(`[ADO] Test case ${testCaseId}: none of its configurations in suite ${suiteId} (${configs}) is in ADO_TEST_CONFIGURATION; nothing is published for it.`);
        return chosen;
    }

    /**
     * The result of a test case in a run, combined over every scenario that published to it: the worst outcome
     * (a failure is never replaced by a later pass), the errors of the failed ones, and each scenario's outcome
     * in the comment. With one scenario, its result as it is.
     */
    private combinedResult(result: any, runId: number, scenario: string): any {
        const key = `${runId}:${result.testCaseId}`;
        const list = this.caseResults.get(key) ?? [];
        list.push({ scenario, outcome: result.outcome, errorMessage: result.errorMessage, stackTrace: result.stackTrace, duration: result.duration || 0 });
        this.caseResults.set(key, list);
        if (list.length === 1) return result;
        const rank = (o: string) => ({ Failed: 5, Aborted: 4, Error: 4, Timeout: 4, Blocked: 3, NotExecuted: 2, Passed: 1, NotApplicable: 0 } as Record<string, number>)[o] ?? 2;
        const worst = list.reduce((a, b) => (rank(b.outcome) > rank(a.outcome) ? b : a));
        const failed = list.filter((x) => rank(x.outcome) >= 3);
        CSReporter.info(`[ADO] Test case ${result.testCaseId}: ${list.length} scenarios published to it in this run; its result is ${worst.outcome}`);
        return {
            ...result,
            outcome: worst.outcome,
            duration: list.reduce((t, x) => t + x.duration, 0),
            errorMessage: failed.length ? failed.map((x) => `${x.scenario}: ${x.errorMessage ?? x.outcome}`).join('\n').slice(0, 4000) : undefined,
            stackTrace: failed.find((x) => x.stackTrace)?.stackTrace,
            comment: `${list.length} scenarios published to this test case:\n${list.map((x) => `- ${x.scenario}: ${x.outcome}`).join('\n')}${result.comment ? `\n\n${result.comment}` : ''}`.slice(0, 8000),
        };
    }

    /**
     * Attach the scenario's evidence to its test results (ADO_UPLOAD_SCREENSHOTS, _VIDEOS, _HAR, _TRACES, _LOGS).
     * Before, the files were never uploaded (the upload was a stub).
     */
    private async uploadArtifacts(
        runId: number,
        resultIds: number[],
        artifacts: ScenarioResult['artifacts']
    ): Promise<void> {
        const files: Array<{ file: string; type: ADOAttachment['attachmentType'] }> = [];
        const add = (on: boolean, list: string[] | undefined, type: ADOAttachment['attachmentType']) => { if (on) for (const f of list ?? []) files.push({ file: f, type }); };
        // Azure DevOps has no "Screenshot" or "Video" attachment type (it refuses them: "Invalid AttachmentType
        // specified"): images and videos are general attachments, logs are console logs.
        add(this.config.shouldUploadScreenshots(), artifacts?.screenshots, 'GeneralAttachment');
        add(this.config.shouldUploadVideos(), artifacts?.videos, 'GeneralAttachment');
        add(this.config.shouldUploadHar(), artifacts?.har, 'GeneralAttachment');
        add(this.config.shouldUploadTraces(), artifacts?.traces, 'GeneralAttachment');
        add(this.config.shouldUploadLogs(), artifacts?.logs, 'ConsoleLog');
        let uploaded = 0;
        for (const { file, type } of files) {
            if (await this.uploadFile(runId, resultIds, file, type)) uploaded++;
        }
        if (uploaded) CSReporter.debug(`[ADO] Attached ${uploaded} file(s) to ${resultIds.length} test result(s) of run ${runId}`);
    }

    /** Attach one file to the test results (each result gets it). False when it could not be attached. */
    private async uploadFile(
        runId: number,
        resultIds: number[],
        filePath: string,
        attachmentType: ADOAttachment['attachmentType']
    ): Promise<boolean> {
        if (!fs.existsSync(filePath)) {
            CSReporter.warn(`File not found for upload: ${filePath}`);
            return false;
        }
        const max = CSConfigurationManager.getInstance().getNumber('ADO_ATTACHMENT_MAX_MB', 50) * 1024 * 1024;
        const size = fs.statSync(filePath).size;
        if (size > max) {
            CSReporter.warn(`[ADO] ${path.basename(filePath)} (${Math.round(size / 1048576)} MB) is larger than ADO_ATTACHMENT_MAX_MB: not attached`);
            return false;
        }
        try {
            const content = fs.readFileSync(filePath);
            for (const resultId of resultIds) {
                await this.client.addTestResultAttachment(runId, resultId, path.basename(filePath), content, attachmentType ?? 'GeneralAttachment');
            }
            return true;
        } catch (error) {
            CSReporter.warn(`Failed to upload file ${filePath}: ${error}`);
            return false;
        }
    }

    /** Bugs filed (or found) in this run, by failure signature tag: a failure seen again comments on it. */
    private bugsThisRun = new Map<string, number>();

    /**
     * File a bug for a failed test, or, when an open bug already carries the failure's signature tag (filed by
     * an earlier run, this run, or CS Test Studio's triage), add a comment to it instead of filing a duplicate
     * (ADO_BUG_DEDUPLICATE, default true). The bug has the repro (HTML), the template's severity, priority,
     * assignee, area, iteration and tags, the failure's screenshots attached, and a link to the test cases.
     */
    private async createBugForFailure(
        result: ScenarioResult,
        metadata: ADOMetadata
    ): Promise<void> {
        try {
            const { failureSignature, signatureTag } = require('../clustering/CSFailureSignature');
            const signature: string = failureSignature(result.errorMessage || `${result.scenario.name} failed`);
            const tag: string = signatureTag(signature);
            const dedupe = CSConfigurationManager.getInstance().getBoolean('ADO_BUG_DEDUPLICATE', true);

            if (dedupe) {
                const existing = this.bugsThisRun.get(tag) ?? await this.client.findOpenBugWithTag(tag).catch((e: Error) => { CSReporter.warn(`[ADO] Could not look for an open bug of this failure: ${e.message}`); return null; });
                if (existing) {
                    this.bugsThisRun.set(tag, existing);
                    await this.client.addWorkItemComment(existing, this.bugComment(result));
                    CSReporter.info(`[ADO] Failure already reported as bug ${existing}: comment added (${result.scenario.name})`);
                    return;
                }
            }

            const template = this.config.getBugTemplate();
            const screenshots = (result.artifacts?.screenshots ?? []).filter((f) => fs.existsSync(f)).slice(0, 3);
            const id = await this.client.createBug({
                title: this.config.formatBugTitle(result.scenario.name, (result.errorMessage ?? '').split('\n')[0]),
                reproSteps: this.formatBugDescription(result, metadata, signature),
                severity: template.severity || '3 - Medium',
                priority: template.priority || 2,
                assignedTo: template.assignedTo,
                areaPath: template.areaPath,
                iterationPath: template.iterationPath,
                tags: [...(template.tags ?? []), tag],
                attachments: screenshots.map((f) => ({ fileName: path.basename(f), content: fs.readFileSync(f) })),
                testCaseIds: metadata.testCaseIds,
            });
            if (id) {
                this.bugsThisRun.set(tag, id);
                CSReporter.info(`[ADO] Bug ${id} filed for: ${result.scenario.name}`);
            }
        } catch (error) {
            CSReporter.error(`Failed to create bug for test failure: ${error}`);
        }
    }

    /** "Failed again" comment for a bug the failure was already reported in. */
    private bugComment(result: ScenarioResult): string {
        const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return `<p>Failed again on ${esc(new Date().toISOString())}: <b>${esc(result.scenario.name)}</b> (${esc(result.feature.name)})</p>`
            + (result.errorMessage ? `<pre>${esc(result.errorMessage.split('\n').slice(0, 6).join('\n'))}</pre>` : '');
    }

    /** The bug's repro steps (HTML: Azure DevOps shows the field as HTML). */
    private formatBugDescription(
        result: ScenarioResult,
        metadata: ADOMetadata,
        signature?: string
    ): string {
        const esc = (t: string) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const parts: string[] = [
            `<p><b>Scenario:</b> ${esc(result.scenario.name)}<br><b>Feature:</b> ${esc(result.feature.name)}<br><b>Status:</b> ${esc(result.status)}<br><b>Duration:</b> ${result.duration} ms</p>`,
        ];
        if (metadata.testCaseIds.length > 0) parts.push(`<p><b>Test cases:</b> ${metadata.testCaseIds.join(', ')}</p>`);
        if (result.scenario.steps && result.scenario.steps.length > 0) {
            parts.push(`<p><b>Steps</b></p><ol>${result.scenario.steps.map((s) => `<li>${esc(`${s.keyword} ${s.text}`)}</li>`).join('')}</ol>`);
        }
        if (result.errorMessage) parts.push(`<p><b>Error</b></p><pre>${esc(result.errorMessage)}</pre>`);
        if (result.stackTrace) parts.push(`<p><b>Stack trace</b></p><pre>${esc(result.stackTrace.split('\n').slice(0, 30).join('\n'))}</pre>`);
        if (signature) parts.push(`<p><small>Failure signature: ${esc(signature)}</small></p>`);
        return parts.join('\n');
    }

    /**
     * Complete all test runs and attach zipped results
     */
    public async completeTestRun(testResultsPath?: string): Promise<void> {
        CSReporter.info(`[ADO] completeTestRun called with zipPath: ${testResultsPath || 'none'}`);

        if (!this.config.isEnabled() || this.testRunsByPlan.size === 0) {
            CSReporter.warn(`[ADO] Cannot complete test run - enabled=${this.config.isEnabled()}, runs=${this.testRunsByPlan.size}`);
            return;
        }

        // Save the test run count before clearing (for tracking completion)
        const testRunCount = this.testRunsByPlan.size;

        try {
            // Publish any remaining results
            if (this.scenarioResults.size > 0) {
                CSReporter.info(`[ADO] Publishing ${this.scenarioResults.size} remaining queued results...`);
                await this.publishAllResults();
            }

            CSReporter.info(`[ADO] Completing ${testRunCount} test run(s)...`);

            // Complete each test run and attach zipped results
            for (const [planId, testRun] of this.testRunsByPlan.entries()) {
                try {
                    // Attach zipped test results if available
                    if (testResultsPath) {
                        // Check if it's a zip file
                        if (testResultsPath.endsWith('.zip')) {
                            CSReporter.info(`[ADO] Uploading zip attachment to test run ${testRun.id} (Plan ${planId}): ${testResultsPath}`);
                            await this.client.uploadTestRunAttachment(testRun.id, testResultsPath);
                            CSReporter.info(`[ADO] ✅ Successfully uploaded zip attachment to test run ${testRun.id}`);
                        } else {
                            // If not a zip, check if we need to zip it
                            const zipPath = `${testResultsPath}.zip`;
                            if (fs.existsSync(zipPath)) {
                                CSReporter.info(`[ADO] Uploading zip attachment to test run ${testRun.id} (Plan ${planId}): ${zipPath}`);
                                await this.client.uploadTestRunAttachment(testRun.id, zipPath);
                                CSReporter.info(`[ADO] ✅ Successfully uploaded zip attachment to test run ${testRun.id}`);
                            } else {
                                CSReporter.warn(`[ADO] No zipped results found at ${zipPath}`);
                            }
                        }
                    } else {
                        CSReporter.warn(`[ADO] No test results zip path provided - skipping attachment upload`);
                    }

                    // Complete the test run
                    CSReporter.info(`[ADO] Completing test run ${testRun.id}...`);
                    await this.client.completeTestRun(testRun.id);
                    CSReporter.info(`[ADO] ✅ Test Run completed successfully: ${testRun.name} (ID: ${testRun.id})`);
                } catch (error) {
                    CSReporter.error(`[ADO] Failed to complete test run ${testRun.id} for plan ${planId}: ${error}`);
                    // Continue with other test runs
                }
            }

            // Clear state AFTER completion so hasTestResults() still works correctly during cleanup
            this.currentTestRun = undefined;
            this.scenarioResults.clear();
            this.iterationResults.clear();
            this.collectedTestPoints.clear();
            this.planTestPointsMap.clear();
            // Clear test runs LAST - this is checked by hasTestResults()
            this.testRunsByPlan.clear();
            // Mark that test run is no longer started
            this.testRunStarted = false;

            // Delete the zip file after successful upload to all test runs
            if (testResultsPath && testResultsPath.endsWith('.zip')) {
                try {
                    if (fs.existsSync(testResultsPath)) {
                        fs.unlinkSync(testResultsPath);
                        // CSReporter.info(`🗑️ Deleted zip file after ADO upload: ${testResultsPath}`);
                    }
                } catch (deleteError) {
                    CSReporter.warn(`Failed to delete zip file: ${deleteError}`);
                    // Don't throw - this is not critical
                }
            }
        } catch (error) {
            CSReporter.error(`Failed to complete ADO test runs: ${error}`);
        }
    }

    /**
     * Get unique scenario key
     */
    private getScenarioKey(scenario: ParsedScenario, feature: ParsedFeature): string {
        return `${feature.name}::${scenario.name}`;
    }

    /**
     * Check if ADO publishing is enabled
     */
    public isEnabled(): boolean {
        return this.config.isEnabled();
    }

    /**
     * Check if we have any test results to publish
     * Returns true only if test runs were actually started (not just config enabled)
     */
    public hasTestResults(): boolean {
        // Only return true if we have both:
        // 1. Active test runs (validation passed and test runs were started)
        // 2. Scenario results to publish (either queued or already published)
        const hasRuns = this.testRunsByPlan.size > 0;
        const hasQueued = this.scenarioResults.size > 0;
        const hasIterations = this.iterationResults.size > 0;
        const hasPublished = this.publishedResultsCount > 0;

        CSReporter.debug(`[ADO] hasTestResults check: runs=${hasRuns}, queued=${hasQueued}, iterations=${hasIterations}, published=${hasPublished}`);

        return hasRuns && (hasQueued || hasIterations || hasPublished);
    }

    /**
     * Get current test run
     */
    public getCurrentTestRun(): ADOTestRun | undefined {
        return this.currentTestRun;
    }
}