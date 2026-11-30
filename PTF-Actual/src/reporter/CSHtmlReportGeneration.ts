import * as fs from 'fs';
import { wantsJUnit, writeJUnitReport } from './CSJUnitReportGenerator';
import * as path from 'path';
import { CSConfigurationManager } from '../core/CSConfigurationManager';
import { CSReporter } from './CSReporter';
import { htmlEscape, attrEscape, jsEscape } from './utils/HtmlSanitizer';
import { CSSecretMasker } from '../utils/CSSecretMasker';
// Lazy load heavy report generators to improve startup performance (saves 35+ seconds)
// CSExcelReportGenerator imports ExcelJS (22+ seconds)
// CSPdfReportGenerator imports PDFKit (15+ seconds)
let CSExcelReportGenerator: any = null;
let CSPdfReportGenerator: any = null;
import { CSAIReportAggregator } from './CSAIReportAggregator';
import { collectFlakyData, generateFlakyCSS, generateFlakyNavItem, generateFlakySection } from './CSFlakyReportSection';
import { CSReportTheme, generateRootCSS } from './theme';
import {
    // v1.43.0 replaced generateAttentionHero / generateQuarantineBanner /
    // generateClusterPreview with renderDashboard() in CSReportDashboard.
    // The functions still exist in CSDashboardHero.ts (unused) — left in
    // place so the old hero can be reinstated if needed. Imports removed
    // here because they had zero callers (audit 2026-06-03).
    generateDashboardHeroCSS,
    renderScenarioHealthBadge,
} from './CSDashboardHero';
import {
    renderStatusBadge,
    generateA11yCSS,
    generateModalA11yJS,
    modalA11yAttrs,
} from './CSReportA11y';
import {
    renderFailureSplitPane,
    generateFailureSplitPaneCSS,
} from './CSFailureSplitPane';
import {
    renderChartFallbackTable,
    generateKbdNavCSS,
    generateKeyboardNavJS,
} from './CSReportKbdNav';
import {
    generateDarkModeCSS,
    renderThemeToggleButton,
    generateThemeToggleJS,
} from './CSDarkMode';
import {
    renderHamburgerButton,
    generateMobileCSS,
    generateHamburgerJS,
} from './CSReportMobile';
import {
    generateVirtualScrollCSS,
    generateVirtualScrollJS,
} from './CSReportVirtualScroll';
// v1.43.0 Phase A — design system foundation. Tokens + primitives
// emitted onto :root and made available report-wide. Surfaces are
// NOT refactored in Phase A (intentional: zero visible change);
// Phase B+ will opt existing renderers into the new primitives.
import { generateDesignTokensCSS } from './CSReportDesign';
import { generatePrimitivesCSS } from './CSReportPrimitives';
import { renderDashboard, generateDashboardCSS } from './CSReportDashboard';
import {
    collectFailureClusters,
    generateFailureClusterCSS,
    generateFailureClusterNavItem,
    generateFailureClusterSection,
} from './CSFailureClusterSection';

// Test result types
interface TestStep {
    name: string;
    status: 'passed' | 'failed' | 'skipped';
    duration?: number;
    error?: string;
    logs?: string[];
    screenshot?: string;
    actions?: Array<{
        name: string;
        status: string;
        duration?: number;
        timestamp?: string;
        details?: any;
    }>;
    // v1.43.4 — uploads & downloads captured during this step.
    attachments?: Array<{
        type: 'screenshot' | 'upload' | 'download' | string;
        path: string;          // filename relative to its category dir (uploads/<x> or downloads/<x>)
        title?: string;        // display name
        sizeBytes?: number;
        timestamp?: string;
    }>;
}

interface TestScenario {
    name: string;
    status: 'passed' | 'failed' | 'skipped';
    feature?: string;
    tags?: string[];
    steps: TestStep[];
    duration?: number;
    startTime?: Date;
    endTime?: Date;
    /** Failed attempts before the final one (the framework's retry). */
    retries?: number;
    /** Passed only after a retry. */
    flaky?: boolean;
}

interface TestSuite {
    name: string;
    scenarios: TestScenario[];
    startTime: Date;
    endTime: Date;
    duration?: number;
    totalScenarios?: number;
    passedScenarios?: number;
    failedScenarios?: number;
    skippedScenarios?: number;
    /** Test format: 'spec' for describe/it format, 'bdd' for Cucumber/Gherkin format */
    testFormat?: 'spec' | 'bdd';
}

/**
 * Terminology mapping for different test formats
 */
interface TestTerminology {
    feature: string;
    features: string;
    scenario: string;
    scenarios: string;
    step: string;
    steps: string;
    featurePerformance: string;
    testCoverage: string;
    featureDistribution: string;
}

interface Artifact {
    name: string;
    path: string;
    size: number;
    /** When the file was last written (videos are matched to scenarios by it). */
    mtimeMs?: number;
}

interface Artifacts {
    screenshots: Artifact[];
    videos: Artifact[];
    har: Artifact[];
    traces: Artifact[];
    consoleLogs: Artifact[];
}

interface ExecutionHistory {
    date: string;
    timestamp?: string;  // Added for unique identification
    totalScenarios: number;
    passedScenarios: number;
    failedScenarios: number;
    skippedScenarios: number;
    duration: number;
    passRate: number;
}

export class CSHtmlReportGenerator {
    // Brand colours are now driven by the report-theme singleton
    // (`src/reporter/theme/`). Defaults align with the perf-app
    // primary family (#4d004d). Consumers can override at run time
    // via `CSReportTheme.getInstance().override({ brandColor: '…' })`.
    // The three static getters below stay for any internal call site
    // that still reads them directly — they always reflect the live
    // theme, so an override updates them too.
    private static get brandColor(): string { return CSReportTheme.getInstance().get().brandColor; }
    private static get brandColorLight(): string { return CSReportTheme.getInstance().get().brandColorLight; }
    private static get brandColorDark(): string { return CSReportTheme.getInstance().get().brandColorDark; }
    private static config = CSConfigurationManager.getInstance();

    /**
     * Get terminology based on test format
     */
    private static getTerminology(testFormat?: 'spec' | 'bdd'): TestTerminology {
        if (testFormat === 'spec') {
            return {
                feature: 'Test Suite',
                features: 'Test Suites',
                scenario: 'Test Case',
                scenarios: 'Test Cases',
                step: 'Action',
                steps: 'Actions',
                featurePerformance: 'Test Suite Performance',
                testCoverage: 'Test Coverage',
                featureDistribution: 'Test Suite Distribution'
            };
        }
        // Default BDD terminology
        return {
            feature: 'Feature',
            features: 'Features',
            scenario: 'Scenario',
            scenarios: 'Scenarios',
            step: 'Step',
            steps: 'Steps',
            featurePerformance: 'Feature Performance',
            testCoverage: 'Test Coverage',
            featureDistribution: 'Feature Distribution'
        };
    }

    /**
     * Detect test format from suite data
     */
    private static detectTestFormat(suite: TestSuite): 'spec' | 'bdd' {
        // Check explicit testFormat property
        if (suite.testFormat) {
            return suite.testFormat;
        }
        // Default to BDD
        return 'bdd';
    }

    public static async generateReport(suite: TestSuite, outputDir: string): Promise<void> {
        try {
            // One run duration everywhere (header, dashboard, history): the wall-clock time from the first start
            // to the last end, of the run and of its scenarios (a scenario's browser may start before the run's
            // clock and end after it; the sum of step times leaves out hooks, browser start and waits).
            suite.duration = this.runDuration(suite);
            // Ensure output directory exists
            if (!fs.existsSync(outputDir)) {
                fs.mkdirSync(outputDir, { recursive: true });
            }

            // JUnit XML next to the HTML report (REPORT_TYPES includes junit): for PublishTestResults in a pipeline.
            if (wantsJUnit(this.config.get('REPORT_TYPES', 'html'))) {
                const file = writeJUnitReport(suite, outputDir);
                CSReporter.info(`JUnit report generated: ${file}`);
            }

            // Save console logs to file
            this.saveConsoleLogs(suite, outputDir);

            // Collect artifacts
            const artifacts = this.collectArtifacts(outputDir);
            this.attachVideosByTime(suite, artifacts);

            // Load and update execution history
            const history = this.loadAndUpdateHistory(suite, outputDir);

            // Read logo and convert to base64 for embedding
            const logoSourcePath = path.join(process.cwd(), 'logo.png');
            let logoBase64 = '';
            if (fs.existsSync(logoSourcePath)) {
                const logoBuffer = fs.readFileSync(logoSourcePath);
                logoBase64 = `data:image/png;base64,${logoBuffer.toString('base64')}`;
                CSReporter.debug(`Logo embedded as base64`);
            }

            // Generate the complete HTML report with embedded logo
            const htmlContent = this.generateCompleteHTML(suite, artifacts, history, logoBase64);

            // Write the report
            const reportPath = path.join(outputDir, 'index.html');
            fs.writeFileSync(reportPath, htmlContent, 'utf8');

            // Generate supporting JSON data
            this.generateSupportingFiles(suite, artifacts, history, outputDir);

            CSReporter.info(`✨ HTML report generated: ${reportPath}`);

            // Auto-open HTML report in browser IMMEDIATELY after generation
            // Conditions to skip auto-open:
            // 1. In suite mode (CS_SUITE_MODE=true) - consolidated report handles it
            // 2. In CI/Pipeline environment - never auto-open in CI
            // 3. AUTO_OPEN_REPORT config is false
            const isSuiteMode = process.env.CS_SUITE_MODE === 'true';
            const isCI = !!(process.env.CI || process.env.TF_BUILD ||
                           process.env.SYSTEM_TEAMFOUNDATIONCOLLECTIONURI ||
                           process.env.BUILD_BUILDID || process.env.GITHUB_ACTIONS ||
                           process.env.JENKINS_URL || process.env.GITLAB_CI);
            const autoOpenReport = this.config.get('AUTO_OPEN_REPORT', 'true').toLowerCase() === 'true';

            if (autoOpenReport && !isSuiteMode && !isCI) {
                this.openReportInBrowser(reportPath);
            } else if (isCI) {
                CSReporter.debug('Auto-open skipped: CI environment detected');
            }

            // Check configuration for report formats
            const generateExcel = this.config.get('GENERATE_EXCEL_REPORT', 'true').toLowerCase() === 'true';
            const generatePdf = this.config.get('GENERATE_PDF_REPORT', 'true').toLowerCase() === 'true';

            // Generate Excel report
            if (generateExcel) {
                try {
                    // Lazy load CSExcelReportGenerator (saves 22+ seconds at startup)
                    if (!CSExcelReportGenerator) {
                        CSExcelReportGenerator = require('./CSExcelReportGenerator').CSExcelReportGenerator;
                    }
                    await CSExcelReportGenerator.generateReport(suite, outputDir);
                } catch (error) {
                    CSReporter.warn(`Excel report generation failed: ${error}`);
                }
            }

            // Generate PDF report
            if (generatePdf) {
                try {
                    // Lazy load CSPdfReportGenerator (saves 15+ seconds at startup)
                    if (!CSPdfReportGenerator) {
                        CSPdfReportGenerator = require('./CSPdfReportGenerator').CSPdfReportGenerator;
                    }
                    await CSPdfReportGenerator.generateReport(reportPath, outputDir);
                } catch (error) {
                    CSReporter.warn(`PDF report generation failed: ${error}`);
                }
            }

            CSReporter.info(`✅ All reports generated successfully`);

        } catch (error) {
            CSReporter.error(`Failed to generate reports: ${error}`);
            throw error;
        }
    }

    /**
     * Open report in default browser (Windows, macOS, Linux)
     */
    private static openReportInBrowser(reportPath: string): void {
        try {
            const { spawn } = require('child_process');
            const normalizedPath = path.resolve(reportPath);

            CSReporter.info(`Opening report in browser: ${normalizedPath}`);

            if (process.platform === 'win32') {
                // Windows: use 'start' command - quote path for spaces
                spawn('cmd.exe', ['/c', 'start', '""', `"${normalizedPath}"`], {
                    detached: true,
                    stdio: 'ignore',
                    shell: true
                }).on('error', () => { /* no program to open it with: the report is still written */ }).unref();
            } else if (process.platform === 'darwin') {
                // macOS
                spawn('open', [normalizedPath], { detached: true, stdio: 'ignore' }).on('error', () => { /* no program to open it with: the report is still written */ }).unref();
            } else {
                // Linux
                spawn('xdg-open', [normalizedPath], { detached: true, stdio: 'ignore' }).on('error', () => { /* no program to open it with: the report is still written */ }).unref();
            }
        } catch (error: any) {
            CSReporter.warn(`Could not auto-open report: ${error.message}`);
        }
    }

    /**
     * Load execution history and update with current run
     */
    private static loadAndUpdateHistory(suite: TestSuite, outputDir: string): ExecutionHistory[] {
        // Get the configured reports base directory from environment/properties
        const reportsBaseDir = this.config.get('REPORTS_BASE_DIR', './reports');
        const historyFile = path.join(reportsBaseDir, 'execution-history.json');
        let history: ExecutionHistory[] = [];

        CSReporter.debug(`Loading execution history from: ${historyFile}`);

        // Load existing history
        try {
            if (fs.existsSync(historyFile)) {
                const data = fs.readFileSync(historyFile, 'utf8');
                history = JSON.parse(data);
                CSReporter.debug(`Loaded ${history.length} history entries`);
            } else {
                CSReporter.debug('No existing history file found, starting fresh');
            }
        } catch (error) {
            CSReporter.warn('Failed to load execution history, starting fresh');
        }

        // Add current execution with timestamp for uniqueness
        const stats = this.calculateStatistics(suite);
        const currentEntry: ExecutionHistory = {
            date: new Date().toISOString().split('T')[0],
            timestamp: new Date().toISOString(),
            totalScenarios: stats.totalScenarios,
            passedScenarios: stats.passedScenarios,
            failedScenarios: stats.failedScenarios,
            skippedScenarios: stats.skippedScenarios,
            duration: suite.duration || 0,
            passRate: parseFloat(stats.passRate)
        };

        // APPEND entry - don't remove existing entries
        history.push(currentEntry);

        // Keep only last 100 entries (for trend analysis)
        history = history.slice(-100);

        // Save updated history
        try {
            // Ensure reports base directory exists
            if (!fs.existsSync(reportsBaseDir)) {
                fs.mkdirSync(reportsBaseDir, { recursive: true });
            }
            fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));
            CSReporter.debug(`Saved ${history.length} history entries to: ${historyFile}`);
        } catch (error) {
            CSReporter.warn('Failed to save execution history');
        }

        return history;
    }

    /**
     * Save console logs to a file
     */
    private static saveConsoleLogs(suite: TestSuite, outputDir: string): void {
        const baseDir = path.dirname(outputDir);
        const consoleLogsDir = path.join(baseDir, 'console-logs');

        // Create console-logs directory if it doesn't exist
        if (!fs.existsSync(consoleLogsDir)) {
            fs.mkdirSync(consoleLogsDir, { recursive: true });
        }

        // Collect all logs from scenarios and steps
        let allLogs: string[] = [];
        const timestamp = new Date().toISOString().replace(/[:]/g, '-').split('.')[0];

        suite.scenarios.forEach((scenario, scenarioIndex) => {
            allLogs.push(`\n${'='.repeat(80)}`);
            allLogs.push(`SCENARIO ${scenarioIndex + 1}: ${scenario.name}`);
            allLogs.push(`Status: ${scenario.status}`);
            allLogs.push(`Feature: ${scenario.feature || 'Unknown'}`);
            allLogs.push(`Start Time: ${scenario.startTime || 'N/A'}`);
            allLogs.push(`Duration: ${scenario.duration || 0}ms`);
            allLogs.push(`${'='.repeat(80)}\n`);

            scenario.steps?.forEach((step, stepIndex) => {
                allLogs.push(`  STEP ${stepIndex + 1}: ${step.name}`);
                allLogs.push(`  Status: ${step.status}`);

                if (step.error) {
                    allLogs.push(`  ERROR: ${step.error}`);
                }

                if (step.logs && step.logs.length > 0) {
                    allLogs.push(`  Console Output:`);
                    step.logs.forEach(log => {
                        // Clean ANSI codes
                        const cleanLog = log.replace(/\x1b\[[0-9;]*m/g, '');
                        allLogs.push(`    ${cleanLog}`);
                    });
                }

                if (step.actions && step.actions.length > 0) {
                    allLogs.push(`  Actions:`);
                    step.actions.forEach((action: any) => {
                        allLogs.push(`    - ${action.name} (${action.status})`);
                    });
                }

                allLogs.push('');
            });
        });

        // Add summary at the end
        allLogs.push(`\n${'='.repeat(80)}`);
        allLogs.push('SUMMARY');
        allLogs.push(`${'='.repeat(80)}`);
        allLogs.push(`Total Scenarios: ${suite.scenarios.length}`);
        allLogs.push(`Passed: ${suite.scenarios.filter(s => s.status === 'passed').length}`);
        allLogs.push(`Failed: ${suite.scenarios.filter(s => s.status === 'failed').length}`);
        allLogs.push(`Skipped: ${suite.scenarios.filter(s => s.status === 'skipped').length}`);
        allLogs.push(`Total Duration: ${suite.duration || 0}ms`);
        allLogs.push(`Generated at: ${new Date().toISOString()}`);

        // Save to file
        const logFileName = `console-logs-${timestamp}.txt`;
        const logFilePath = path.join(consoleLogsDir, logFileName);

        fs.writeFileSync(logFilePath, allLogs.join('\n'));
        CSReporter.info(`Console logs saved to: ${logFilePath}`);
    }

    /**
     * Collect artifacts from the output directory
     *
     * Each artifact category has a whitelist of file extensions so that
     * sidecar files written into the same folder don't get mis-classified.
     * Notable: the videos/ folder also contains .vtt step-timeline files
     * (sibling captions for the .webm), and without an extension filter
     * those .vtt files would surface in the report's "Videos" artifact
     * card as standalone clickable links — exactly the screencast bug
     * users have been reporting.
     */
    /**
     * A scenario's video is written when its page closes, after the scenario's report data was
     * made, so scenarios usually have no video of their own. Give each such scenario the videos
     * written while it ran (from its start until the next scenario starts), so the report shows
     * the player with the scenario and not only as a file in Artifacts.
     */
    private static attachVideosByTime(suite: TestSuite, artifacts: Artifacts): void {
        const scenarios = ((suite as any).scenarios ?? []) as any[];
        const time = (v: unknown) => (v ? new Date(v as string).getTime() : NaN);
        const starts = scenarios.map((sc) => time(sc.startTime)).filter((t) => !Number.isNaN(t)).sort((a, b) => a - b);
        for (const sc of scenarios) {
            if (sc.artifacts?.videos?.length) continue;
            const start = time(sc.startTime);
            if (Number.isNaN(start)) continue;
            const end = Number.isNaN(time(sc.endTime)) ? start : time(sc.endTime);
            const next = starts.find((t) => t > end);
            const mine = artifacts.videos.filter((v) => v.mtimeMs !== undefined && v.mtimeMs >= start && (next === undefined || v.mtimeMs < next));
            if (mine.length) sc.artifacts = { ...(sc.artifacts ?? {}), videos: mine.map((v) => v.path) };
        }
    }

    /**
     * Page load, response and network latency times the run measured (a scenario's or step's
     * `performance` / `metrics` data). Empty lists when nothing was measured.
     */
    public static measuredTimings(suite: TestSuite): { pageLoad: number[]; response: number[]; latency: number[] } {
        const out = { pageLoad: [] as number[], response: [] as number[], latency: [] as number[] };
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
        const take = (m: any) => {
            if (!m || typeof m !== 'object') return;
            const p = num(m.pageLoadTime ?? m.pageLoad ?? m.loadTime), r = num(m.responseTime ?? m.response), l = num(m.networkLatency ?? m.latency);
            if (p !== undefined) out.pageLoad.push(p);
            if (r !== undefined) out.response.push(r);
            if (l !== undefined) out.latency.push(l);
        };
        for (const sc of (suite.scenarios ?? []) as any[]) {
            take(sc.performance); take(sc.metrics);
            for (const st of (sc.steps ?? []) as any[]) { take(st.performance); take(st.metrics); }
        }
        return out;
    }

    /** Wall-clock duration of a run in ms: first start to last end of the run and its scenarios. */
    public static runDuration(suite: TestSuite): number {
        const t = (v: unknown) => (v ? new Date(v as string).getTime() : NaN);
        const scenarios = ((suite as any).scenarios ?? []) as any[];
        const starts = [t((suite as any).startTime), ...scenarios.map((sc) => t(sc.startTime))].filter((x) => !Number.isNaN(x));
        const ends = [t((suite as any).endTime), ...scenarios.map((sc) => {
            const e = t(sc.endTime);
            return !Number.isNaN(e) ? e : (!Number.isNaN(t(sc.startTime)) && typeof sc.duration === 'number' ? t(sc.startTime) + sc.duration : NaN);
        })].filter((x) => !Number.isNaN(x));
        const wall = starts.length && ends.length ? Math.max(...ends) - Math.min(...starts) : NaN;
        const longest = Math.max(0, ...scenarios.map((sc) => (typeof sc.duration === 'number' ? sc.duration : 0)));
        const given = typeof suite.duration === 'number' ? suite.duration : 0;
        // Never shorter than the longest scenario (sequential runs) and never less than what the run measured.
        return Math.max(Number.isFinite(wall) && wall > 0 ? wall : 0, given, longest);
    }

    private static collectArtifacts(outputDir: string): Artifacts {
        const artifacts: Artifacts = {
            screenshots: [],
            videos: [],
            har: [],
            traces: [],
            consoleLogs: []
        };

        const baseDir = path.dirname(outputDir);

        // Define artifact directories
        const artifactDirs = {
            screenshots: path.join(baseDir, 'screenshots'),
            videos: path.join(baseDir, 'videos'),
            har: path.join(baseDir, 'har'),
            traces: path.join(baseDir, 'traces'),
            consoleLogs: path.join(baseDir, 'console-logs')
        };

        // Per-category extension whitelist (lowercase). `.vtt` is
        // intentionally NOT in the videos list — it's a caption sidecar,
        // not a playable video. The annotated player wires it as a
        // <track> on the matching <video> element.
        const allowedExtensions: Record<string, string[]> = {
            screenshots: ['.png', '.jpg', '.jpeg', '.webp', '.gif'],
            videos: ['.webm', '.mp4', '.ogg', '.ogv', '.mov'],
            har: ['.har', '.json'],
            traces: ['.zip', '.trace'],
            consoleLogs: ['.log', '.txt'],
        };

        // Debug logging
        CSReporter.debug(`Collecting artifacts from baseDir: ${baseDir}`);
        CSReporter.debug(`OutputDir: ${outputDir}`);

        // Collect each type of artifact
        Object.entries(artifactDirs).forEach(([type, dir]) => {
            if (fs.existsSync(dir)) {
                try {
                    const files = fs.readdirSync(dir);
                    CSReporter.debug(`Found ${files.length} ${type} files in ${dir}`);
                    const allowList = allowedExtensions[type] || [];
                    files.forEach(file => {
                        const ext = path.extname(file).toLowerCase();
                        if (allowList.length > 0 && !allowList.includes(ext)) {
                            // Sidecar / metadata file — skip silently
                            return;
                        }
                        const filePath = path.join(dir, file);
                        const stats = fs.statSync(filePath);
                        const relativePath = path.relative(outputDir, filePath);

                        artifacts[type as keyof Artifacts].push({
                            name: file,
                            path: relativePath.split(path.sep).join('/'),
                            size: stats.size,
                            mtimeMs: stats.mtimeMs
                        });
                        CSReporter.debug(`Added ${type} artifact: ${file} with path: ${relativePath}`);
                    });
                } catch (error) {
                    CSReporter.warn(`Failed to collect ${type} artifacts from ${dir}: ${error}`);
                }
            } else {
                CSReporter.debug(`${type} directory does not exist: ${dir}`);
            }
        });

        return artifacts;
    }

    /**
     * Calculate comprehensive statistics
     */
    private static calculateStatistics(suite: TestSuite): any {
        let totalSteps = 0;
        let passedSteps = 0;
        let failedSteps = 0;
        let skippedSteps = 0;
        let stepTime = 0;      // the sum of the step times
        let scenarioTime = 0;  // the sum of the scenarios' own times (hooks, waits and retries included)
        let totalFeatures = 0;
        
        const featureStats = new Map<string, any>();
        const tagStats = new Map<string, number>();
        const performanceMetrics = {
            fastest: [] as any[],
            slowest: [] as any[],
            allScenarios: [] as any[],  // For Speedboard feature (Playwright 1.57 inspired)
            pageLoadTimes: [] as number[],
            responsesTimes: [] as number[]
        };

        const statusDistribution = { passed: 0, failed: 0, skipped: 0 };
        const failureReasons = new Map<string, number>();

        suite.scenarios.forEach(scenario => {
            // Update status distribution
            if (scenario.status === 'passed') statusDistribution.passed++;
            else if (scenario.status === 'failed') statusDistribution.failed++;
            else statusDistribution.skipped++;

            // Track performance
            if (scenario.duration) {
                performanceMetrics.fastest.push({
                    name: scenario.name,
                    duration: scenario.duration
                });
                performanceMetrics.slowest.push({
                    name: scenario.name,
                    duration: scenario.duration
                });
                // Add to allScenarios for Speedboard (Playwright 1.57 inspired)
                performanceMetrics.allScenarios.push({
                    name: scenario.name,
                    duration: scenario.duration,
                    status: scenario.status,
                    feature: scenario.feature || 'Unknown Feature'
                });
            }

            // Analyze failures
            if (scenario.status === 'failed') {
                scenario.steps.forEach(step => {
                    if (step.error) {
                        const reason = this.categorizeFailure(step.error);
                        failureReasons.set(reason, (failureReasons.get(reason) || 0) + 1);
                    }
                });
            }

            // Calculate step statistics
            let ownSteps = 0;
            scenario.steps.forEach(step => {
                totalSteps++;
                if (step.status === 'passed') passedSteps++;
                else if (step.status === 'failed') failedSteps++;
                else skippedSteps++;
                ownSteps += step.duration || 0;
            });
            stepTime += ownSteps;
            scenarioTime += typeof scenario.duration === 'number' && scenario.duration > 0 ? scenario.duration : ownSteps;

            // Track feature statistics
            const featureName = scenario.feature || 'Unknown Feature';
            if (!featureStats.has(featureName)) {
                featureStats.set(featureName, {
                    name: featureName,
                    passed: 0,
                    failed: 0,
                    skipped: 0,
                    total: 0,
                    duration: 0
                });
                totalFeatures++;
            }
            const fStats = featureStats.get(featureName);
            fStats.total++;
            if (scenario.status === 'passed') fStats.passed++;
            else if (scenario.status === 'failed') fStats.failed++;
            else fStats.skipped++;
            fStats.duration += scenario.duration || 0;

            // Track tag statistics (excluding internal and ADO tags)
            scenario.tags?.filter(tag => !this.shouldExcludeTag(tag)).forEach(tag => {
                tagStats.set(tag, (tagStats.get(tag) || 0) + 1);
            });
        });

        // Sort performance arrays
        performanceMetrics.fastest.sort((a, b) => a.duration - b.duration);
        performanceMetrics.slowest.sort((a, b) => b.duration - a.duration);

        // Calculate metrics with safe division
        // The run's time is its wall clock (set from runDuration() before the report is made), never the
        // sum of the step times (which leaves out hooks, browser start and waits between steps).
        const runTime = typeof suite.duration === 'number' && suite.duration > 0 ? suite.duration : CSHtmlReportGenerator.runDuration(suite);
        const totalDuration = runTime;
        const avgScenarioTime = suite.scenarios.length > 0 ? scenarioTime / suite.scenarios.length : 0;
        const avgStepTime = totalSteps > 0 ? stepTime / totalSteps : 0;
        const stepsPerSecond = runTime > 0 ? totalSteps / (runTime / 1000) : 0;
        const scenarioCount = suite.scenarios.length || 1; // Prevent division by zero

        return {
            totalScenarios: suite.scenarios.length,
            passedScenarios: statusDistribution.passed,
            failedScenarios: statusDistribution.failed,
            skippedScenarios: statusDistribution.skipped,
            totalSteps,
            passedSteps,
            failedSteps,
            skippedSteps,
            totalFeatures,
            totalDuration,
            /** Wall-clock time of the run (first start to last end), as shown in the header. */
            runDuration: runTime,
            /** The sum of the scenarios' own times, and of the step times. */
            scenarioTime,
            stepTime,
            avgScenarioTime,
            avgStepTime,
            stepsPerSecond,
            averageDuration: avgScenarioTime,
            passRate: ((statusDistribution.passed / scenarioCount) * 100).toFixed(2),
            stabilityScore: ((statusDistribution.passed / scenarioCount) * 100).toFixed(1),
            featureStats: Array.from(featureStats.entries()).map(([name, stats]) => ({ name, ...stats })),
            tagStats: Array.from(tagStats.entries()).map(([tag, count]) => ({ tag, count })),
            statusDistribution,
            performanceMetrics,
            failureReasons: Array.from(failureReasons.entries()).map(([reason, count]) => ({ reason, count }))
        };
    }

    /**
     * Check if a tag should be excluded from charts and statistics
     */
    private static shouldExcludeTag(tag: string): boolean {
        // Exclude internal data configuration tags
        if (tag.startsWith('@data-config:')) return true;

        // Exclude ADO integration tags from charts
        const adoTags = ['@TestPlanId:', '@TestSuiteId:', '@TestCaseId:', '@BuildId:', '@ReleaseId:'];
        if (adoTags.some(adoTag => tag.startsWith(adoTag))) return true;

        // Exclude @DataProvider tag
        if (tag === '@DataProvider') return true;

        // Exclude @enabled tags (internal execution control)
        if (tag.startsWith('@enabled:')) return true;

        return false;
    }

    /**
     * Categorize failure reasons for analysis
     */
    private static categorizeFailure(error: string | Error | any): string {
        // Convert error to string if needed
        const errorStr = typeof error === 'string' ? error :
                         (error?.message || error?.toString?.() || String(error));
        const errorLower = errorStr.toLowerCase();
        
        if (errorLower.includes('timeout') || errorLower.includes('timed out')) {
            return 'Timeout Issues';
        } else if (errorLower.includes('element') || errorLower.includes('locator') || errorLower.includes('not found')) {
            return 'Element Not Found';
        } else if (errorLower.includes('network') || errorLower.includes('connection')) {
            return 'Network Issues';
        } else if (errorLower.includes('assertion') || errorLower.includes('expected')) {
            return 'Assertion Failures';
        } else if (errorLower.includes('permission') || errorLower.includes('access')) {
            return 'Permission Issues';
        } else if (errorLower.includes('javascript') || errorLower.includes('script')) {
            return 'JavaScript Errors';
        } else if (errorLower.includes('page') || errorLower.includes('navigation')) {
            return 'Page Load Issues';
        }
        
        return 'Other Issues';
    }

    /**
     * Get comprehensive environment information
     */
    private static getEnvironmentInfo(suite?: TestSuite): any {
        const os = require('os');
        // Parallel or not, and how many workers: from the scenarios' workers (as the Timeline shows them),
        // not from a flag that sequential runs can carry too.
        const workerCount = new Set(((suite as any)?.scenarios || []).map((sc: any) => sc.workerId || 1)).size;
        
        return {
            system: {
                os: `${os.type()} ${os.release()}`,
                osVersion: os.release(),
                platform: process.platform,
                arch: process.arch,
                cpuModel: os.cpus()[0]?.model || 'Unknown',
                cpuCores: os.cpus().length,
                totalMemory: `${Math.round(os.totalmem() / 1024 / 1024 / 1024)} GB`,
                freeMemory: `${Math.round(os.freemem() / 1024 / 1024 / 1024)} GB`,
                hostname: os.hostname(),
                user: os.userInfo().username,
                homeDir: os.homedir()
            },
            test: {
                environment: this.config.get('ENVIRONMENT', 'dev'),
                baseUrl: this.config.get('BASE_URL', 'Not configured'),
                apiBaseUrl: this.config.get('API_BASE_URL', 'Not configured'),
                browser: this.config.get('BROWSER', 'chromium'),
                browserVersion: process.env.BROWSER_VERSION || 'Chromium 120+',
                headless: this.config.getBoolean('HEADLESS', true) ? 'Yes' : 'No',
                screenshotMode: this.config.get('SCREENSHOT_CAPTURE_MODE', 'on-failure'),
                videoRecording: this.config.get('BROWSER_VIDEO', 'off') !== 'off' ? 'Enabled' : 'Disabled'
            },
            execution: {
                // Use suite's parallel metadata if available, otherwise fall back to config
                parallel: workerCount > 1 ? 'Yes' : workerCount === 1 ? 'No' : ((suite as any)?.parallel || this.config.getBoolean('PARALLEL', false) ? 'Yes' : 'No'),
                maxWorkers: workerCount || (suite as any)?.workers || this.config.get('WORKERS', '1'),
                timeout: this.config.get('TIMEOUT', '30000') + 'ms',
                networkRecording: this.config.get('HAR_CAPTURE_MODE', 'never') !== 'never' ? 'Enabled' : 'Disabled'
            },
            runtime: {
                nodeVersion: process.version,
                playwrightVersion: require('@playwright/test/package.json').version || '1.40+',
                reportGenerated: new Date().toLocaleString(),
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
            }
        };
    }

    /**
     * Generate the complete HTML report with all enhanced features
     */
    private static generateCompleteHTML(suite: TestSuite, artifacts: Artifacts, history: ExecutionHistory[], logoBase64: string = ''): string {
        const stats = this.calculateStatistics(suite);
        const environment = this.getEnvironmentInfo(suite);
        const testFormat = this.detectTestFormat(suite);
        const terms = this.getTerminology(testFormat);

        // Collect flaky test data — filtered to only tests from THIS run
        let flakyReportData: any = null;
        try {
            const currentTestNames: string[] = [];
            const outcomes: Array<{ name: string; status?: string; flaky?: boolean; retries?: number }> = [];
            const seen = new Set<any>();
            const note = (sc: any) => { if (sc?.name && !seen.has(sc)) { seen.add(sc); outcomes.push({ name: sc.name, status: sc.status, flaky: sc.flaky, retries: sc.retries }); } };
            // TestSuite has scenarios directly, OR features[].scenarios (professional report format)
            if (suite.scenarios && suite.scenarios.length > 0) {
                for (const scenario of suite.scenarios) {
                    if (scenario.name) currentTestNames.push(scenario.name);
                    note(scenario);
                }
            }
            if ((suite as any).features) {
                for (const feature of (suite as any).features) {
                    for (const scenario of (feature.scenarios || [])) {
                        if (scenario.name) currentTestNames.push(scenario.name);
                        note(scenario);
                    }
                }
            }
            flakyReportData = collectFlakyData(currentTestNames, outcomes);
        } catch (e) { /* flaky module not available */ }

        // Collect failure-cluster data (gated by FAILURE_CLUSTERING_ENABLED).
        // When the clusterer is disabled or there are no failures, this
        // returns null and the section render is a no-op.
        let failureClusterData: any = null;
        try {
            failureClusterData = collectFailureClusters();
        } catch (e) { /* failure cluster module not available */ }

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>CS Playwright Test Automation Report</title>

    <!-- External Libraries -->
    <!-- Custom Chart Library (embedded). It is compiled as a CommonJS module (the framework also
         exports CSChart), so it needs an 'exports' object to run in the browser. -->
    <script>var exports = {};</script>
    <script>
${fs.readFileSync(path.join(__dirname, 'CSCustomChartsEmbedded.js'), 'utf8')}
    </script>
    <!-- v1.40.0: dayjs CDN scripts removed. The library was loaded for
         two plugin-registration calls that nobody actually invoked.
         Reports now render fully offline / behind firewalls. -->

    <style>
        ${this.generateEnhancedCSS()}
    </style>
</head>
<body>
    <div id="app">
        ${this.generateEnhancedHeader(suite, stats, logoBase64, terms)}
        ${this.generateNavigation(terms, failureClusterData)}

        <main class="main-content">
            <!-- Dashboard View -->
            <div id="dashboard-view" class="view active">
                ${this.generateEnhancedDashboard(stats, environment, artifacts, history, terms, flakyReportData, failureClusterData)}
            </div>

            <!-- Tests View -->
            <div id="tests-view" class="view">
                ${this.generateEnhancedTestsView(suite, stats, terms, flakyReportData)}
            </div>

            <!-- Timeline View -->
            <div id="timeline-view" class="view">
                ${this.generateTimelineView(suite, stats, terms)}
            </div>

            <!-- Failure Analysis View -->
            <div id="failure-analysis-view" class="view">
                ${this.generateFailureAnalysisView(suite, stats, terms)}
            </div>

            <!-- Categories View -->
            <div id="categories-view" class="view">
                ${this.generateEnhancedCategoriesView(suite, stats, terms)}
            </div>

            <!-- Environment View -->
            <div id="environment-view" class="view">
                ${this.generateEnhancedEnvironmentView(environment)}
            </div>

            <!-- Artifacts View -->
            <div id="artifacts-view" class="view">
                ${this.generateEnhancedArtifactsView(artifacts)}
            </div>

            ${generateFlakySection(flakyReportData)}
            ${generateFailureClusterSection(failureClusterData)}
        </main>

        ${this.generateFooter()}
    </div>

    <!-- Test Details Modal -->
    <div id="test-modal" class="modal" ${modalA11yAttrs('test-modal', 'test-modal-label')}>
        <div class="modal-content">
            <h2 id="test-modal-label" class="sr-only">Test details</h2>
            <button type="button" class="modal-close" aria-label="Close test details dialog">&times;</button>
            <div id="modal-body"></div>
        </div>
    </div>

    <!-- Screenshot Viewer Modal -->
    <div id="screenshot-modal" class="modal" ${modalA11yAttrs('screenshot-modal', 'screenshot-modal-label')}>
        <div class="modal-content modal-large">
            <h2 id="screenshot-modal-label" class="sr-only">Screenshot viewer</h2>
            <button type="button" class="modal-close" aria-label="Close screenshot dialog">&times;</button>
            <img id="screenshot-img" src="" alt="Screenshot" loading="lazy">
        </div>
    </div>

    <script>
        ${this.generateEnhancedJavaScript(suite, stats, artifacts, history, terms)}
    </script>
</body>
</html>`;
    }

    /**
     * Generate enhanced CSS styling
     */
    private static generateEnhancedCSS(): string {
        // v1.40.0: the `:root` token block is generated from the
        // CSReportTheme singleton so consumers can override brand /
        // status colours at run time without forking source. The
        // variable names emitted here are unchanged from the previous
        // hardcoded block, so every `var(--brand-color)` / `var(--success-color)`
        // rule below continues to work without per-rule edits.
        const themeRoot = generateRootCSS(CSReportTheme.getInstance().get());
        return `
        ${themeRoot}

        /* ── Semantic surface/brand tokens (light defaults) ──────────────
           These give the many hardcoded 'white' / '#f8f9fa' / brand-as-text
           colours a single variable to flip in dark mode. Light values here
           are IDENTICAL to the previous hardcoded colours, so light mode is
           unchanged; CSDarkMode overrides them for dark. */
        :root {
            --card-bg: #ffffff;          /* was: background: var(--card-bg) */
            --subtle-bg: #f8f9fa;        /* was: #f8f9fa side panels  */
            --code-bg: #f9fafb;          /* was: #f9fafb code / <pre> */
            --subtle-border: var(--subtle-border);    /* was: #dee2e6 / #e5e7eb     */
            --muted-text: #6b7280;       /* was: #6b7280 / #495057     */
            --brand-text: var(--brand-color);  /* brand as TEXT (readable in both modes) */
            --body-gradient: linear-gradient(135deg, #f5f7fa 0%, #c3cfe2 100%);
            /* Light defaults for the dark-only helpers (see CSDarkMode):
               in light mode cards keep their existing borderless look, and
               charts keep the brand colour — so light mode is unchanged. */
            --card-border: var(--subtle-border);
            --chart-bar: var(--brand-color);
        }

        ${generateDesignTokensCSS()}
        ${generatePrimitivesCSS()}
        ${generateDashboardCSS()}

        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }

        body {
            font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
            background: var(--body-gradient);
            color: var(--text-primary);
            line-height: 1.6;
            min-height: 100vh;
            font-size: 14px;
        }

        /* Readable text selection in both themes (was unstyled → brand-on-dark
           selection was illegible). */
        ::selection { background: var(--brand-color); color: #ffffff; }
        ::-moz-selection { background: var(--brand-color); color: #ffffff; }

        #app {
            min-height: 100vh;
            display: flex;
            flex-direction: column;
        }

        /* Enhanced Header Styles */
        .header {
            background: linear-gradient(135deg, var(--brand-color) 0%, var(--brand-color-dark) 100%);
            color: white;
            padding: 0.75rem 2rem;
            box-shadow: 0 4px 20px var(--shadow-lg);
            /* At least 80px; taller rather than cutting the run's start time at the top. */
            min-height: 80px;
            display: flex;
            align-items: center;
        }

        .header-content {
            max-width: 1400px;
            margin: 0 auto;
            width: 100%;
            display: grid;
            grid-template-columns: 200px 1fr minmax(200px, auto);
            column-gap: 16px;
            align-items: center;
        }

        .header-logo {
            justify-self: start;
        }

        .header-title {
            justify-self: center;
            text-align: center;
        }

        /* "Executed by" sits directly under the report title, centered. */
        .header-executed-by {
            margin-top: 6px;
            font-size: 0.85rem;
            opacity: 0.9;
        }

        .header-info {
            justify-self: end;
            text-align: right;
            white-space: nowrap;  /* "Started: <date>, <time>" on one line */
        }

        .header h1 {
            font-size: 1.75rem;
            font-weight: 700;
            margin: 0;
        }

        /* Logo now embedded directly in h1 for better visibility */

        .execution-info {
            font-size: 0.85rem;
            opacity: 0.9;
            line-height: 1.4;
        }

        /* Navigation Styles */
        .nav {
            background: var(--card-bg);
            box-shadow: 0 2px 10px var(--shadow);
            position: sticky;
            top: 0;
            z-index: 100;
        }

        .nav-container {
            max-width: 1400px;
            margin: 0 auto;
            display: flex;
            overflow-x: auto;
        }

        .nav-item {
            padding: 1rem 1.5rem;
            cursor: pointer;
            border-bottom: 3px solid transparent;
            font-weight: 500;
            white-space: nowrap;
            transition: all 0.3s ease;
            display: flex;
            align-items: center;
            gap: 0.5rem;
        }

        .nav-item:hover {
            background: var(--surface-hover);
            color: var(--brand-text);
        }

        .nav-item.active {
            border-bottom-color: var(--brand-color);
            color: var(--brand-text);
            background: var(--surface);
        }

        /* Main Content */
        .main-content {
            flex: 1;
            max-width: 1400px;
            margin: 0 auto;
            padding: 2rem;
            width: 100%;
        }

        .view {
            display: none;
            animation: fadeIn 0.3s ease;
        }

        .view.active {
            display: block;
        }

        @keyframes fadeIn {
            from { opacity: 0; transform: translateY(10px); }
            to { opacity: 1; transform: translateY(0); }
        }

        /* Dashboard Grid */
        .dashboard-grid {
            display: grid;
            gap: 1.5rem;
            margin-bottom: 2rem;
        }

        .dashboard-title {
            font-size: 2rem;
            font-weight: 700;
            margin-bottom: 2rem;
            color: var(--text-primary);
        }

        .stats-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
            gap: 1.5rem;
            margin-bottom: 2rem;
        }

        /* Enhanced Stat Cards */
        .stat-card {
            background: var(--card-bg);
            border-radius: 12px;
            padding: 1.5rem;
            box-shadow: 0 4px 15px var(--shadow);
            transition: transform 0.3s ease, box-shadow 0.3s ease;
            border-left: 4px solid var(--border);
        }

        .stat-card:hover {
            transform: translateY(-2px);
            box-shadow: 0 8px 25px var(--shadow-lg);
        }

        .stat-card.total { border-left-color: var(--info-color); }
        .stat-card.passed { border-left-color: var(--success-color); }
        .stat-card.failed { border-left-color: var(--danger-color); }
        .stat-card.skipped { border-left-color: var(--warning-color); }
        .stat-card.features { border-left-color: #8b5cf6; }
        .stat-card.scenarios { border-left-color: #06b6d4; }
        .stat-card.steps { border-left-color: #ec4899; }
        .stat-card.time { border-left-color: #14b8a6; }
        .stat-card.stability { border-left-color: #22c55e; }

        .stat-value {
            font-size: 2.5rem;
            font-weight: 700;
            line-height: 1;
        }

        .stat-card.total .stat-value { color: var(--info-color); }
        .stat-card.passed .stat-value { color: var(--success-color); }
        .stat-card.failed .stat-value { color: var(--danger-color); }
        .stat-card.skipped .stat-value { color: var(--warning-color); }
        .stat-card.features .stat-value { color: #8b5cf6; }
        .stat-card.scenarios .stat-value { color: #06b6d4; }
        .stat-card.steps .stat-value { color: #ec4899; }
        .stat-card.time .stat-value { color: #14b8a6; }
        .stat-card.stability .stat-value { color: #22c55e; }
        /* On a light background the bright 500 shades read too faintly (about 2:1): use the 700 shades there. */
        [data-theme="light"] .stat-card.total .stat-value, [data-theme="light"] .text-info { color: #0369a1; }
        [data-theme="light"] .stat-card.scenarios .stat-value { color: #0e7490; }
        [data-theme="light"] .stat-card.time .stat-value { color: #0f766e; }
        [data-theme="light"] .stat-card.stability .stat-value { color: #15803d; }
        [data-theme="light"] .stat-card.passed .stat-value { color: #047857; }
        [data-theme="light"] .stat-card.skipped .stat-value { color: #b45309; }

        .stat-label {
            font-size: 0.9rem;
            color: var(--text-secondary);
            font-weight: 500;
            margin-top: 0.5rem;
        }

        /* Charts Grid */
        .charts-grid {
            display: grid;
            grid-template-columns: repeat(2, 1fr);
            gap: 1.5rem;
            margin-bottom: 2rem;
        }

        .chart-container {
            background: var(--card-bg);
            border-radius: 12px;
            padding: 1.5rem;
            box-shadow: 0 4px 15px var(--shadow);
            display: flex;
            flex-direction: column;
        }

        .chart-title {
            font-size: 1.2rem;
            font-weight: 600;
            margin-bottom: 1rem;
            color: var(--text-primary);
        }

        .chart-canvas {
            height: 300px !important;
        }

        /* Card Styles */
        .card {
            background: var(--card-bg);
            border-radius: 12px;
            box-shadow: 0 4px 15px var(--shadow);
            overflow: hidden;
            transition: transform 0.3s ease;
        }

        .card:hover {
            transform: translateY(-2px);
            box-shadow: 0 8px 25px var(--shadow-lg);
        }

        .card-header {
            background: var(--surface);
            padding: 1.5rem;
            border-bottom: 1px solid var(--border);
            display: flex;
            justify-content: space-between;
            align-items: center;
        }

        .card-title {
            font-size: 1.2rem;
            font-weight: 600;
            color: var(--text-primary);
        }

        .card-content {
            padding: 1.5rem;
        }

        /* Hierarchical Test View */
        .feature-item {
            background: var(--card-bg);
            border-radius: 12px;
            margin-bottom: 1.5rem;
            box-shadow: 0 4px 15px var(--shadow);
            overflow: hidden;
        }

        .feature-header {
            background: var(--card-bg);
            color: var(--text-primary);
            border: 1px solid var(--subtle-border);
            padding: 1rem 1.5rem;
            cursor: pointer;
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-weight: 600;
        }

        .feature-scenarios {
            display: none;
            padding: 0;
        }

        .feature-scenarios.expanded {
            display: block;
        }

        .scenario-item {
            border: 1px solid var(--border);
            border-radius: 8px;
            margin-bottom: 1.5rem;
            background: var(--surface);
            box-shadow: 0 2px 8px var(--shadow);
            overflow: hidden;
        }

        .scenario-header {
            padding: 1rem 1.5rem;
            cursor: pointer;
            background: var(--surface);
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-weight: 500;
        }

        .scenario-header:hover {
            background: var(--surface-hover);
        }

        .scenario-steps {
            display: none;
            background: var(--card-bg);
            padding: 12px 16px 12px 24px;
        }

        .scenario-steps.expanded {
            display: block;
        }

        .step-item {
            border-left: 4px solid var(--border);
            margin: 0.5rem 1.5rem;
            background: var(--subtle-bg);
            border-radius: 8px;
            overflow: hidden;
        }

        .step-header {
            padding: 1rem;
            cursor: pointer;
            display: flex;
            justify-content: space-between;
            align-items: center;
            font-size: 0.9rem;
        }

        .step-item.passed { border-left-color: var(--success-color); }
        .step-item.failed { border-left-color: var(--danger-color); }
        .step-item.skipped { border-left-color: var(--warning-color); }

        .step-details {
            display: none;
            background: var(--card-bg);
            border-top: 1px solid var(--border);
        }

        .step-details.expanded {
            display: block;
        }

        .step-tabs {
            display: flex;
            background: var(--surface);
            border-bottom: 1px solid var(--border);
        }

        .step-tab {
            padding: 0.5rem 1rem;
            cursor: pointer;
            border-bottom: 2px solid transparent;
            font-size: 0.8rem;
            font-weight: 500;
        }

        .step-tab:hover {
            background: var(--surface-hover);
        }

        .step-tab.active {
            border-bottom-color: var(--brand-text);
            color: var(--brand-text);
        }

        .step-tab-content {
            padding: 1rem;
        }

        .step-tab-pane {
            display: none;
        }

        .step-tab-pane.active {
            display: block;
        }

        /* Status Badges */
        .status-badge {
            padding: 0.25rem 0.5rem;
            border-radius: 4px;
            font-size: 0.75rem;
            font-weight: 500;
        }

        .status-badge.passed {
            background: #dcfce7;
            color: #166534;
        }

        .status-badge.failed {
            background: #fecaca;
            color: #991b1b;
        }

        .status-badge.skipped {
            background: #fef3c7;
            color: #92400e;
        }

        /* Actions List */
        .actions-list {
            space-y: 0.5rem;
        }

        .action-item {
            display: flex;
            align-items: center;
            gap: 0.5rem;
            padding: 0.5rem;
            background: var(--surface);
            border-radius: 6px;
            font-size: 0.85rem;
        }

        .action-status {
            width: 8px;
            height: 8px;
            border-radius: 50%;
        }

        .action-status.pass { background: var(--success-color); }
        .action-status.fail { background: var(--danger-color); }
        .action-status.info { background: var(--info-color); }
        .action-status.warn { background: var(--warning-color); }

        /* Logs Styles */
        .logs-container {
            background: #1f2937;
            color: #f9fafb;
            padding: 1rem;
            border-radius: 8px;
            font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
            font-size: 0.8rem;
            max-height: 300px;
            overflow-y: auto;
        }

        .log-entry {
            margin-bottom: 0.25rem;
            padding: 0.25rem;
            border-radius: 4px;
        }

        .log-entry.error {
            background: rgba(239, 68, 68, 0.2);
            border-left: 3px solid #ef4444;
            padding-left: 0.5rem;
        }

        /* Performance Metrics */
        .performance-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
            gap: 1.5rem;
            margin-bottom: 2rem;
        }

        .metric-card {
            background: var(--card-bg);
            padding: 1.5rem;
            border-radius: 12px;
            box-shadow: 0 4px 15px var(--shadow);
        }

        .metric-value {
            font-size: 2rem;
            font-weight: 700;
            color: var(--brand-text);
        }

        .metric-label {
            font-size: 0.9rem;
            color: var(--text-secondary);
            margin-top: 0.5rem;
        }

        .metric-target {
            font-size: 0.8rem;
            color: var(--text-secondary);
            font-style: italic;
        }

        /* Tables */
        .data-table {
            width: 100%;
            border-collapse: collapse;
            margin-top: 1rem;
        }

        .data-table th,
        .data-table td {
            padding: 0.75rem;
            text-align: left;
            border-bottom: 1px solid var(--border);
        }

        .data-table th {
            background: var(--surface);
            font-weight: 600;
            font-size: 0.9rem;
        }

        .data-table tr:hover {
            background: var(--surface);
        }

        /* Environment Sections */
        .env-section {
            background: var(--card-bg);
            border-radius: 12px;
            padding: 1.5rem;
            margin-bottom: 1.5rem;
            box-shadow: 0 4px 15px var(--shadow);
        }

        .env-section-title {
            font-size: 1.3rem;
            font-weight: 600;
            margin-bottom: 1rem;
            color: var(--text-primary);
            display: flex;
            align-items: center;
            gap: 0.5rem;
        }

        .env-table {
            width: 100%;
        }

        .env-table tr {
            border-bottom: 1px solid var(--border);
        }

        .env-table tr:last-child {
            border-bottom: none;
        }

        .env-table th {
            text-align: left;
            padding: 0.75rem 0;
            font-weight: 600;
            color: var(--text-secondary);
            width: 40%;
        }

        .env-table td {
            padding: 0.75rem 0;
            color: var(--text-primary);
        }

        /* Artifacts */
        .artifacts-grid {
            display: grid;
            grid-template-columns: repeat(2, 1fr);
            gap: 1.5rem;
        }

        .artifact-list {
            max-height: 300px;
            overflow-y: auto;
        }

        .artifact-item {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 0.75rem;
            border-bottom: 1px solid var(--border);
            transition: background-color 0.2s;
        }

        .artifact-item:hover {
            background: var(--surface);
        }

        .artifact-item:last-child {
            border-bottom: none;
        }

        .artifact-name {
            font-weight: 500;
            color: var(--brand-text);
            text-decoration: none;
            word-break: break-all;
        }

        .artifact-name:hover {
            text-decoration: underline;
        }

        .artifact-size {
            font-size: 0.8rem;
            color: var(--text-secondary);
            margin-left: 1rem;
            white-space: nowrap;
        }

        /* Failure Analysis */
        .failure-grid {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 2rem;
            margin-bottom: 2rem;
        }

        .failure-chart {
            background: var(--card-bg);
            padding: 1.5rem;
            border-radius: 12px;
            box-shadow: 0 4px 15px var(--shadow);
        }

        .failure-reasons {
            list-style: none;
        }

        .failure-reason {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 0.5rem 0;
            border-bottom: 1px solid var(--border);
        }

        .failure-reason:last-child {
            border-bottom: none;
        }

        .reason-count {
            background: var(--danger-color);
            color: white;
            padding: 0.25rem 0.5rem;
            border-radius: 12px;
            font-size: 0.8rem;
            font-weight: 600;
        }

        /* Speedboard Styles - Playwright 1.57 inspired */
        .speedboard-card {
            margin-top: 2rem;
            margin-bottom: 2rem;
        }

        .speedboard-card .card-subtitle {
            font-size: 0.85rem;
            color: var(--text-muted);
            margin-top: 0.25rem;
        }

        .speedboard-stats {
            display: flex;
            gap: 2rem;
            margin-bottom: 1rem;
            flex-wrap: wrap;
        }

        .speedboard-stat {
            display: flex;
            flex-direction: column;
            align-items: center;
        }

        .speedboard-stat .stat-label {
            font-size: 0.75rem;
            color: var(--text-muted);
            text-transform: uppercase;
        }

        .speedboard-stat .stat-value {
            font-size: 1.25rem;
            font-weight: 600;
            color: var(--primary-color);
        }

        .speedboard-legend {
            display: flex;
            gap: 1.5rem;
            margin-bottom: 1rem;
            font-size: 0.85rem;
        }

        .legend-item {
            display: flex;
            align-items: center;
            gap: 0.5rem;
        }

        .legend-color {
            width: 12px;
            height: 12px;
            border-radius: 2px;
        }

        .legend-color.speedboard-fast {
            background: var(--success-color);
        }

        .legend-color.speedboard-medium {
            background: var(--warning-color);
        }

        .legend-color.speedboard-slow {
            background: var(--danger-color);
        }

        .speedboard-table {
            width: 100%;
            table-layout: fixed;
        }

        .speedboard-table th {
            text-align: left;
            padding: 0.75rem 0.5rem;
            border-bottom: 2px solid var(--border);
            font-size: 0.85rem;
            font-weight: 600;
        }

        .speedboard-table td {
            padding: 0.5rem;
            border-bottom: 1px solid var(--border);
        }

        .speedboard-rank, .speedboard-rank-header {
            width: 40px;
            min-width: 40px;
            text-align: center;
            font-weight: 600;
            color: var(--text-muted);
        }

        .speedboard-status, .speedboard-status-header {
            width: 50px;
            min-width: 50px;
            text-align: center;
        }

        .speedboard-name, .speedboard-name-header {
            width: auto;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .speedboard-duration, .speedboard-duration-header {
            width: 180px;
            min-width: 180px;
        }

        .speedboard-indicator, .speedboard-indicator-header {
            width: 50px;
            min-width: 50px;
            text-align: center;
        }

        .speedboard-bar-container {
            position: relative;
            height: 24px;
            background: var(--bg-color);
            border-radius: 4px;
            overflow: hidden;
        }

        .speedboard-bar {
            position: absolute;
            left: 0;
            top: 0;
            height: 100%;
            border-radius: 4px;
            transition: width 0.3s ease;
        }

        .speedboard-bar.speedboard-fast {
            background: linear-gradient(90deg, var(--success-color), #5cb85c);
        }

        .speedboard-bar.speedboard-medium {
            background: linear-gradient(90deg, var(--warning-color), #f0ad4e);
        }

        .speedboard-bar.speedboard-slow {
            background: linear-gradient(90deg, var(--danger-color), #d9534f);
        }

        .speedboard-time {
            position: absolute;
            right: 8px;
            top: 50%;
            transform: translateY(-50%);
            font-size: 0.8rem;
            font-weight: 600;
            color: var(--text-color);
        }

        .speedboard-more {
            text-align: center;
            padding: 1rem;
            color: var(--text-muted);
            font-size: 0.85rem;
        }

        tr.speedboard-slow {
            background: rgba(217, 83, 79, 0.05);
        }

        tr.speedboard-medium {
            background: rgba(240, 173, 78, 0.05);
        }

        /* Modal Styles */
        .modal {
            display: none;
            position: fixed;
            z-index: 1000;
            left: 0;
            top: 0;
            width: 100%;
            height: 100%;
            background-color: rgba(0, 0, 0, 0.5);
            backdrop-filter: blur(4px);
        }

        .modal-content {
            background: var(--card-bg);
            margin: 5% auto;
            padding: 2rem;
            border-radius: 12px;
            width: 80%;
            max-width: 800px;
            max-height: 80vh;
            overflow-y: auto;
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
        }

        .modal-large {
            max-width: 90%;
        }

        .modal-close {
            color: var(--text-secondary);
            float: right;
            font-size: 2rem;
            font-weight: bold;
            cursor: pointer;
            line-height: 1;
        }

        .modal-close:hover {
            color: var(--text-primary);
        }

        /* Footer */
        .footer {
            background: var(--surface);
            border-top: 1px solid var(--border);
            padding: 1.5rem 2rem;
            text-align: center;
            color: var(--text-secondary);
            font-size: 0.9rem;
        }

        /* Responsive Design */
        @media (max-width: 768px) {
            .charts-grid {
                grid-template-columns: 1fr;
            }

            .stats-grid {
                grid-template-columns: repeat(2, 1fr);
            }

            .performance-grid {
                grid-template-columns: 1fr;
            }

            .failure-grid {
                grid-template-columns: 1fr;
            }

            .artifacts-grid {
                grid-template-columns: 1fr;
            }

            .main-content {
                padding: 1rem;
            }

            .header {
                padding: 0.5rem 1rem;
                height: auto;
            }

            .header-content {
                grid-template-columns: 1fr;
                gap: 0.5rem;
            }

            .header-logo {
                justify-self: center;
            }

            .header h1 {
                font-size: 1.25rem;
            }

            .header-info {
                display: none;
            }
            
            h1 {
                font-size: 1.5rem !important;
            }
        }

        /* Utility Classes */
        .text-center { text-align: center; }
        .text-right { text-align: right; }
        .text-success { color: var(--success-color); }
        .text-danger { color: var(--danger-color); }
        .text-warning { color: var(--warning-color); }
        .text-info { color: var(--info-color); }
        .text-muted { color: var(--text-secondary); }
        .font-weight-bold { font-weight: 600; }
        .mb-1 { margin-bottom: 0.5rem; }
        .mb-2 { margin-bottom: 1rem; }
        .mb-3 { margin-bottom: 1.5rem; }
        .mb-4 { margin-bottom: 2rem; }

        /* Toggle Icons */
        .toggle-icon {
            transition: transform 0.3s ease;
        }

        .toggle-icon.expanded {
            transform: rotate(90deg);
        }

        /* AI Operations Styles */
        .ai-operations-section {
            margin-bottom: 2rem;
        }

        .ai-stats-container {
            background: var(--card-bg);
            border-radius: 12px;
            padding: 2rem;
            box-shadow: 0 4px 15px var(--shadow);
            margin-bottom: 2rem;
        }

        .ai-stats-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
            gap: 1.5rem;
            margin-top: 1.5rem;
        }

        .ai-stat-card {
            background: linear-gradient(135deg, #4f46e5 0%, #6d28d9 100%);
            color: white;
            border-radius: 12px;
            padding: 1.5rem;
            box-shadow: 0 4px 15px rgba(102, 126, 234, 0.3);
            transition: transform 0.3s ease, box-shadow 0.3s ease;
        }

        .ai-stat-card:hover {
            transform: translateY(-4px);
            box-shadow: 0 8px 25px rgba(102, 126, 234, 0.4);
        }

        .ai-stat-card.success {
            background: linear-gradient(135deg, #047857 0%, #065f46 100%);
            box-shadow: 0 4px 15px rgba(16, 185, 129, 0.3);
        }

        .ai-stat-card.warning {
            background: linear-gradient(135deg, #b45309 0%, #92400e 100%);
            box-shadow: 0 4px 15px rgba(245, 158, 11, 0.3);
        }

        .ai-stat-card.danger {
            background: linear-gradient(135deg, #b91c1c 0%, #991b1b 100%);
            box-shadow: 0 4px 15px rgba(239, 68, 68, 0.3);
        }

        .ai-stat-value {
            font-size: 2.5rem;
            font-weight: 700;
            margin-bottom: 0.5rem;
        }

        .ai-stat-label {
            font-size: 0.9rem;
            opacity: 0.95;
            font-weight: 500;
        }

        .ai-stat-detail {
            font-size: 0.75rem;
            opacity: 0.8;
            margin-top: 0.25rem;
        }

        .ai-section {
            background: var(--card-bg);
            border-radius: 12px;
            padding: 1.5rem;
            box-shadow: 0 2px 10px var(--shadow);
            margin-bottom: 1.5rem;
        }

        .ai-section h3 {
            margin-bottom: 1rem;
            color: var(--brand-text);
        }

        /* AI Strategy Tables */
        .ai-strategy-table,
        .ai-fragile-table,
        .ai-timeline-table {
            width: 100%;
            border-collapse: collapse;
            margin-top: 1rem;
        }

        .ai-strategy-table th,
        .ai-strategy-table td,
        .ai-fragile-table th,
        .ai-fragile-table td,
        .ai-timeline-table th,
        .ai-timeline-table td {
            padding: 0.75rem 1rem;
            text-align: left;
            border-bottom: 1px solid var(--subtle-border);
        }

        .ai-strategy-table th,
        .ai-fragile-table th,
        .ai-timeline-table th {
            background-color: #f9fafb;
            font-weight: 600;
            color: #374151;
            border-bottom: 2px solid #d1d5db;
        }

        .ai-strategy-table tr:hover,
        .ai-fragile-table tr:hover,
        .ai-timeline-table tr:hover {
            background-color: #f9fafb;
        }

        .ai-strategy-table td:nth-child(2),
        .ai-strategy-table td:nth-child(3),
        .ai-strategy-table td:nth-child(4),
        .ai-strategy-table td:nth-child(5),
        .ai-fragile-table td:nth-child(3),
        .ai-fragile-table td:nth-child(4) {
            text-align: center;
        }

        .ai-strategy-table th:nth-child(2),
        .ai-strategy-table th:nth-child(3),
        .ai-strategy-table th:nth-child(4),
        .ai-strategy-table th:nth-child(5),
        .ai-fragile-table th:nth-child(3),
        .ai-fragile-table th:nth-child(4) {
            text-align: center;
        }

        ${generateFlakyCSS()}
        ${generateFailureClusterCSS()}
        ${generateDashboardHeroCSS()}
        ${generateA11yCSS()}
        ${generateFailureSplitPaneCSS()}
        ${generateKbdNavCSS()}
        ${generateDarkModeCSS()}
        ${generateMobileCSS()}
        ${generateVirtualScrollCSS()}
        ${CSHtmlReportGenerator.generateCardBorderDarkCSS()}
        `;
    }

    /**
     * Dark-mode-only card/section borders. In light mode these containers rely
     * on a drop-shadow for elevation — but shadows are invisible on a dark
     * canvas, so the cards looked like scattered numbers. Here every card and
     * section gets a bright, clearly-visible neutral outline (var(--card-border),
     * NOT the brand colour) in dark mode only. Light mode is untouched.
     */
    private static generateCardBorderDarkCSS(): string {
        const cards = [
            '.stat-card', '.chart-container', '.card', '.feature-item',
            '.metric-card', '.env-section', '.modal-content', '.ai-stats-container',
            '.ai-section', '.scenario-steps', '.step-details', '.failure-chart',
            '.timeline-chart-container', '.metric-card-flaky', '.fc-summary-card',
            '.fc-cluster', '.fc-outlier-block', '.attachment-item',
            // Timeline tab cards/sections:
            '.timeline-info', '.timeline-details', '.thread-details',
        ];
        const rule = (scope: string): string =>
            cards.map((c) => `${scope} ${c}`).join(',\n        ') +
            ` {\n            border: 1px solid var(--card-border) !important;\n            box-shadow: 0 2px 8px rgba(0,0,0,0.5);\n        }`;
        // Scenario rows keep their status-coloured LEFT accent, so only the
        // other three edges get the neutral card border.
        const scenarioRule = (scope: string): string =>
            `${scope} .timeline-scenario {
            border-top: 1px solid var(--card-border);
            border-right: 1px solid var(--card-border);
            border-bottom: 1px solid var(--card-border);
        }`;
        return `
        /* v1.44 — visible card/section borders in dark mode only */
        ${rule('[data-theme="dark"]')}
        ${scenarioRule('[data-theme="dark"]')}
        @media (prefers-color-scheme: dark) {
            ${rule(':root:not([data-theme="light"])')}
            ${scenarioRule(':root:not([data-theme="light"])')}
        }
        /* Reinforce the stat-card's left accent so all four edges show. */
        [data-theme="dark"] .stat-card { border-left-width: 4px !important; border-left-color: var(--brand-text) !important; }
        @media (prefers-color-scheme: dark) {
            :root:not([data-theme="light"]) .stat-card { border-left-width: 4px !important; border-left-color: var(--brand-text) !important; }
        }`;
    }

    /**
     * Generate enhanced header without stat cards
     */
    private static generateEnhancedHeader(suite: TestSuite, stats: any, logoBase64: string = '', terms?: TestTerminology): string {
        const duration = this.formatDuration(suite.duration || 0);
        const executedBy = this.resolveExecutedBy();

        return `
        <header class="header">
            <div class="header-content">
                <div class="header-logo">
                    ${logoBase64 ?
                        `<img src="${logoBase64}" alt="" style="width: 180px; height: 60px; object-fit: contain;">` :
                        `<div style="width: 180px; height: 60px; display: flex; align-items: center; justify-content: center; background: var(--brand-color); color: white; font-size: 24px; font-weight: bold; border-radius: 8px;">CS Framework</div>`
                    }
                </div>
                <div class="header-title">
                    <h1>CS Playwright Test Automation Report</h1>
                    ${executedBy ? `<div class="header-executed-by"><strong>Executed by:</strong> ${htmlEscape(executedBy)}</div>` : ''}
                </div>
                <div class="header-info execution-info">
                    <div><strong>Started:</strong> ${new Date(suite.startTime).toLocaleString()}</div>
                    <div><strong>Duration:</strong> ${duration}</div>
                    ${renderThemeToggleButton()}
                    ${renderHamburgerButton()}
                </div>
            </div>
        </header>`;
    }

    /**
     * Resolve the "Executed by" user for the report header. Same value shown
     * in the Environment tab → Runtime Information (os.userInfo().username),
     * but prefers a CI-provided identity when running in a pipeline so the
     * report shows the real person/service that triggered the run.
     */
    private static resolveExecutedBy(): string {
        try {
            const ciUser =
                this.config.get('EXECUTED_BY', '') ||
                process.env.EXECUTED_BY ||              // explicit override
                process.env.BUILD_REQUESTEDFOR ||       // Azure DevOps
                process.env.GITHUB_ACTOR ||             // GitHub Actions
                process.env.GITLAB_USER_NAME ||         // GitLab CI
                '';
            if (ciUser && ciUser.trim().length > 0) return ciUser.trim();
            try {
                const u = require('os').userInfo().username;
                if (u && String(u).trim().length > 0) return String(u).trim();
            } catch { /* os.userInfo can throw in some sandboxes */ }
            return process.env.USER || process.env.USERNAME || '';
        } catch {
            return '';
        }
    }

    /**
     * Generate navigation with enhanced tabs
     */
    private static generateNavigation(terms?: TestTerminology, failureClusterData?: any): string {
        return `
        <nav class="nav">
            <div class="nav-container" id="nav-container">
                <div class="nav-item active" data-view="dashboard">
                    📊 Dashboard
                </div>
                <div class="nav-item" data-view="tests">
                    🧪 Tests
                </div>
                <div class="nav-item" data-view="timeline">
                    ⏱️ Timeline
                </div>
                <div class="nav-item" data-view="failure-analysis">
                    🔍 Failure Analysis
                </div>
                <div class="nav-item" data-view="categories">
                    📂 Categories
                </div>
                <div class="nav-item" data-view="environment">
                    ⚙️ Environment
                </div>
                <div class="nav-item" data-view="artifacts">
                    📎 Artifacts
                </div>
                ${generateFlakyNavItem()}
                ${generateFailureClusterNavItem(failureClusterData)}
            </div>
        </nav>`;
    }

    /**
     * Generate enhanced dashboard with all requested features
     *
     * v1.40.2 — Phase 2 failure-first dashboard. The hero strip,
     * quarantine banner, and cluster preview render *above* the
     * legacy totals/charts so "what broke" is the first thing on
     * screen. Each renderer returns '' when its underlying data is
     * empty, so a clean run still gets a clean dashboard (hero only).
     */
    private static generateEnhancedDashboard(
        stats: any,
        environment: any,
        artifacts: Artifacts,
        history: ExecutionHistory[],
        terms?: TestTerminology,
        flakyReportData?: any,
        failureClusterData?: any,
    ): string {
        // Use default BDD terminology if not provided
        const t = terms || this.getTerminology('bdd');

        // v1.43.0 — replaces v1.42.3's three stacked sections (hero
        // strip + quarantine banner + cluster preview) AND the legacy
        // .stats-grid below them with one cohesive shadcn-style
        // summary block. Same data, displayed once, with hairline
        // borders + soft shadow + tabular nums + micro-hints.
        const dashboardBlock = renderDashboard({
            stats: {
                totalScenarios: stats.totalScenarios || 0,
                passedScenarios: stats.passedScenarios || 0,
                failedScenarios: stats.failedScenarios || 0,
                skippedScenarios: stats.skippedScenarios || 0,
                passRate: String(stats.passRate || '0'),
                // The run's wall-clock time (as in the header), not the sum of step times.
                totalDuration: typeof stats.runDuration === 'number' ? stats.runDuration : (typeof stats.totalDuration === 'number' ? stats.totalDuration : 0),
            },
            flakyReportData,
            failureClusterData,
            history,
        });

        return `
        <div class="dashboard-title">Test Execution Dashboard</div>

        ${dashboardBlock}

        <!-- Charts Grid -->
        <div class="charts-grid">
            <div class="chart-container">
                <div class="chart-title">Test Duration Distribution</div>
                <canvas id="status-chart" class="chart-canvas" aria-describedby="status-chart-fallback"></canvas>
                ${renderChartFallbackTable({
                    caption: `Status distribution — ${stats.totalScenarios} total: ${stats.passedScenarios} passed, ${stats.failedScenarios} failed, ${stats.skippedScenarios} skipped`,
                    headers: ['Status', 'Count'],
                    rows: [
                        ['Passed', stats.passedScenarios || 0],
                        ['Failed', stats.failedScenarios || 0],
                        ['Skipped', stats.skippedScenarios || 0],
                    ],
                }).replace('<table class="sr-only chart-fallback-table">', '<table id="status-chart-fallback" class="sr-only chart-fallback-table">')}
            </div>
            <div class="chart-container">
                <div class="chart-title">Test Execution Summary</div>
                <canvas id="heatmap-chart" class="chart-canvas"></canvas>
            </div>
            <div class="chart-container">
                <div class="chart-title">${t.featurePerformance}</div>
                <canvas id="feature-chart" class="chart-canvas"></canvas>
            </div>
            <div class="chart-container">
                <div class="chart-title">Execution Trend (Last 7 Days)</div>
                <canvas id="trend-chart" class="chart-canvas"></canvas>
            </div>
        </div>

        <!-- Full Width Charts Row -->
        <div class="charts-grid" style="grid-template-columns: 1fr; margin-top: 1.5rem;">
            <div class="chart-container">
                <div class="chart-title">Tag Distribution</div>
                <canvas id="tag-chart" class="chart-canvas"></canvas>
            </div>
        </div>`;
    }

    /**
     * Generate enhanced tests view with hierarchical structure
     *
     * v1.40.3 — when `flakyReportData` is provided, each scenario row
     * gets an inline health pill (Solid/Stable/Shaky/Flaky/Broken/Toxic/New)
     * next to the existing pass/fail/skip status badge. New tests (no
     * history) are deliberately left without a pill so the table stays
     * clean on first-run repos.
     */
    private static generateEnhancedTestsView(suite: TestSuite, stats: any, terms?: TestTerminology, flakyReportData?: any): string {
        // Use default BDD terminology if not provided
        const t = terms || this.getTerminology('bdd');

        // Group scenarios by feature/suite
        const featureGroups = new Map<string, TestScenario[]>();
        suite.scenarios.forEach(scenario => {
            const featureName = scenario.feature || `Unknown ${t.feature}`;
            if (!featureGroups.has(featureName)) {
                featureGroups.set(featureName, []);
            }
            featureGroups.get(featureName)!.push(scenario);
        });

        const testMetrics = `
        <div class="stats-grid">
            <div class="stat-card features">
                <div class="stat-value">${stats.totalFeatures}</div>
                <div class="stat-label">Total ${t.features}</div>
            </div>
            <div class="stat-card scenarios">
                <div class="stat-value">${stats.totalScenarios}</div>
                <div class="stat-label">Total ${t.scenarios}</div>
            </div>
            <div class="stat-card steps">
                <div class="stat-value">${stats.totalSteps}</div>
                <div class="stat-label">Total ${t.steps}</div>
            </div>
            <div class="stat-card time">
                <div class="stat-value">${this.formatDuration(stats.avgScenarioTime)}</div>
                <div class="stat-label">Average Execution Time</div>
            </div>
            <div class="stat-card stability">
                <div class="stat-value">${stats.stabilityScore}%</div>
                <div class="stat-label">Stability Score</div>
            </div>
        </div>`;

        const hierarchicalView = Array.from(featureGroups.entries()).map(([featureName, scenarios]) => {
            const scenarioItems = scenarios.map(scenario => `
                <div class="scenario-item" data-status="${scenario.status}" data-name="${attrEscape(String(scenario.name || '').toLowerCase())}">
                    <div class="scenario-header" onclick="toggleScenario(this)" tabindex="0" role="button" aria-expanded="false" aria-label="${htmlEscape(scenario.name)} — ${scenario.status}, ${scenario.steps.length} ${t.steps.toLowerCase()}, press Enter to toggle">
                        <div>
                            ${renderStatusBadge(scenario.status)}
                            ${renderScenarioHealthBadge(scenario.name, flakyReportData)}
                            <strong>${htmlEscape(scenario.name)}</strong>
                            <span class="text-muted">(${scenario.steps.length} ${t.steps.toLowerCase()})</span>
                        </div>
                        <div>
                            <span class="text-muted">${this.formatDuration(scenario.duration || 0)}</span>
                            <span class="toggle-icon">▶</span>
                        </div>
                    </div>
                    <div class="scenario-steps">
                        ${(scenario as any).testData ? (() => {
                            const td = (scenario as any).testData;
                            const usedColumns = td.usedColumns || [];
                            const hasUnusedColumns = usedColumns.length < td.totalColumns;
                            const scenarioId = `scenario-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

                            // Get indices of used columns
                            const usedIndices = usedColumns.map((col: string) => td.headers.indexOf(col));

                            // Create filtered data for used columns only with secret masking
                            const secretMasker = CSSecretMasker.getInstance();
                            const filteredHeaders = usedIndices.map((i: number) => td.headers[i]);
                            const filteredValues = usedIndices.map((i: number) => {
                                const header = td.headers[i];
                                const value = td.values[i];
                                return secretMasker.maskIfSecret(value, header);
                            });

                            return `
                            <div class="test-data-container" style="padding: 10px 15px; background: var(--subtle-bg); border-left: 3px solid #6c757d; margin: 10px 15px 15px 15px; font-size: 0.9em; border-radius: 4px;">
                                <div style="font-weight: bold; color: var(--muted-text); margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center;">
                                    <div>
                                        📊 Test Data (Iteration ${td.iterationNumber} of ${td.totalIterations})
                                        ${td.source ? `
                                            <span style="font-weight: normal; font-size: 0.9em; color: var(--muted-text); margin-left: 10px;">
                                                ${td.source.type === 'csv' ?
                                                    `📄 CSV: ${htmlEscape(td.source.file || 'inline')}${td.source.delimiter && td.source.delimiter !== ',' ? ` | Delimiter: "${htmlEscape(td.source.delimiter)}"` : ''}${td.source.filter ? ` | Filter: ${htmlEscape(td.source.filter)}` : ''}` :
                                                  td.source.type === 'excel' || td.source.type === 'xlsx' ?
                                                    `📗 Excel: ${htmlEscape(td.source.file)} | Sheet: ${htmlEscape(td.source.sheet || 'Sheet1')}${td.source.filter ? ` | Filter: ${htmlEscape(td.source.filter)}` : ''}` :
                                                  td.source.type === 'json' ?
                                                    `📋 JSON: ${htmlEscape(td.source.file || 'inline')}${td.source.filter ? ` | Filter: ${htmlEscape(td.source.filter)}` : ''}` :
                                                  td.source.type === 'xml' ?
                                                    `📰 XML: ${htmlEscape(td.source.file || 'inline')}${td.source.filter ? ` | Filter: ${htmlEscape(td.source.filter)}` : ''}` :
                                                  td.source.type === 'database' || td.source.type === 'db' ?
                                                    `🗄️ Database: ${htmlEscape(td.source.connection || 'default')}${td.source.query ? ` | Query: ${htmlEscape(td.source.query)}` : ''}${td.source.filter ? ` | Filter: ${htmlEscape(td.source.filter)}` : ''}` :
                                                  '📝 Inline Examples'}
                                            </span>
                                        ` : ''}
                                    </div>
                                    <div style="font-size: 0.85em;">
                                        ${hasUnusedColumns ? `
                                            <span style="color: #007bff; margin-right: 10px;">
                                                ℹ️ Showing ${usedColumns.length} of ${td.totalColumns} columns
                                            </span>
                                            <button onclick="toggleAllColumns('${scenarioId}')" style="background: #007bff; color: white; border: none; padding: 3px 10px; border-radius: 3px; cursor: pointer; font-size: 0.85em;">
                                                <span id="toggle-btn-${scenarioId}">Show All Columns</span>
                                            </button>
                                        ` : `
                                            <span style="color: #28a745;">
                                                ✓ All ${td.totalColumns} columns used
                                            </span>
                                        `}
                                    </div>
                                </div>

                                <!-- Used columns table (always visible) -->
                                <div id="used-columns-${scenarioId}">
                                    <div style="overflow-x: auto; border: 1px solid var(--subtle-border); border-radius: 4px; box-shadow: 0 1px 3px rgba(0,0,0,0.1);">
                                        <table style="width: 100%; border-collapse: collapse;">
                                            <thead>
                                                <tr style="background: var(--subtle-bg);">
                                                    ${filteredHeaders.map((header: string) => `
                                                        <th style="padding: 8px 12px; text-align: left; border: 1px solid var(--subtle-border); font-weight: 600; background: #d1f2eb; color: #155724; white-space: nowrap;">${htmlEscape(header)} ✓</th>
                                                    `).join('')}
                                                </tr>
                                            </thead>
                                            <tbody>
                                                <tr style="background: var(--card-bg);">
                                                    ${filteredValues.map((value: string) => `
                                                        <td style="padding: 8px 12px; border: 1px solid var(--subtle-border); font-family: monospace; font-size: 0.95em; white-space: nowrap;">${htmlEscape(value)}</td>
                                                    `).join('')}
                                                </tr>
                                            </tbody>
                                        </table>
                                    </div>
                                </div>

                                <!-- All columns table (hidden by default) -->
                                ${hasUnusedColumns ? `
                                <div id="all-columns-${scenarioId}" style="display: none; margin-top: 10px;">
                                    <div style="margin-bottom: 5px; font-size: 0.85em; color: var(--muted-text);">
                                        <strong>All Available Columns:</strong> (✓ = used in scenario, ✗ = unused)
                                    </div>
                                    <div style="max-height: 400px; overflow-x: auto; overflow-y: auto; border: 1px solid var(--subtle-border); border-radius: 4px;">
                                        <table style="width: 100%; border-collapse: collapse;">
                                            <thead style="position: sticky; top: 0; background: var(--card-bg); z-index: 10;">
                                                <tr style="background: var(--subtle-bg);">
                                                    ${td.headers.map((header: string, idx: number) => {
                                                        const isUsed = usedColumns.includes(header);
                                                        return `
                                                            <th style="padding: 8px 12px; text-align: left; border: 1px solid var(--subtle-border); font-weight: 600;
                                                                       background: ${isUsed ? '#d1f2eb' : '#f8f9fa'};
                                                                       color: ${isUsed ? '#155724' : '#6c757d'};
                                                                       white-space: nowrap;">
                                                                ${htmlEscape(header)} ${isUsed ? '✓' : '✗'}
                                                            </th>
                                                        `;
                                                    }).join('')}
                                                </tr>
                                            </thead>
                                            <tbody>
                                                <tr style="background: var(--card-bg);">
                                                    ${td.values.map((value: string, idx: number) => {
                                                        const isUsed = usedColumns.includes(td.headers[idx]);
                                                        const header = td.headers[idx];
                                                        const maskedValue = secretMasker.maskIfSecret(value, header);
                                                        return `
                                                            <td style="padding: 8px 12px; border: 1px solid var(--subtle-border);
                                                                       font-family: monospace; font-size: 0.9em;
                                                                       background: ${isUsed ? '#f6ffed' : 'white'};
                                                                       color: ${isUsed ? '#000' : '#6c757d'};
                                                                       white-space: nowrap;">
                                                                ${htmlEscape(maskedValue || '-')}
                                                            </td>
                                                        `;
                                                    }).join('')}
                                                </tr>
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                                ` : ''}
                            </div>
                            `;
                        })() : ''}
                        ${(() => {
                            const scenarioData = scenario as any;

                            // Check if this is a spec runner scenario (use enhanced rendering) or BDD (use original simple rendering)
                            if (!scenarioData.isSpecRunner) {
                                // Original BDD step rendering - simple, clean format
                                const scenarioUniqueId = `bdd-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
                                return scenario.steps.map((step: any, index: number) => `
                                    <div class="step-item ${step.status}">
                                        <div class="step-header" onclick="toggleStep(this)">
                                            <div>
                                                ${renderStatusBadge(step.status)}
                                                <span>${htmlEscape(step.name)}</span>
                                            </div>
                                            <div>
                                                <span class="text-muted">Duration: ${CSHtmlReportGenerator.formatDuration(step.duration || 0)}</span>
                                                <span class="toggle-icon">▶</span>
                                            </div>
                                        </div>
                                        <div class="step-details">
                                            <div class="step-tabs">
                                                <div class="step-tab active" onclick="showStepTab(this, '${scenarioUniqueId}-actions-${index}')">Actions</div>
                                                <div class="step-tab" onclick="showStepTab(this, '${scenarioUniqueId}-screenshots-${index}')">Screenshots</div>
                                                ${(() => {
                                                    const fc = CSHtmlReportGenerator.countStepFiles(step);
                                                    const total = fc.uploads + fc.downloads;
                                                    return total > 0
                                                        ? `<div class="step-tab" onclick="showStepTab(this, '${scenarioUniqueId}-files-${index}')">Files <span class="cs-step-tab-count">${total}</span></div>`
                                                        : '';
                                                })()}
                                                <div class="step-tab" onclick="showStepTab(this, '${scenarioUniqueId}-error-${index}')">Error Details</div>
                                            </div>
                                            <div class="step-tab-content">
                                                <div class="step-tab-pane active" id="${scenarioUniqueId}-actions-${index}">
                                                    <div class="actions-list">
                                                        ${this.generateStepActions(step)}
                                                    </div>
                                                </div>
                                                <div class="step-tab-pane" id="${scenarioUniqueId}-screenshots-${index}">
                                                    ${this.generateStepScreenshots(step)}
                                                </div>
                                                ${(() => {
                                                    const fc = CSHtmlReportGenerator.countStepFiles(step);
                                                    return (fc.uploads + fc.downloads) > 0
                                                        ? `<div class="step-tab-pane" id="${scenarioUniqueId}-files-${index}">${CSHtmlReportGenerator.generateStepFilesTab(step)}</div>`
                                                        : '';
                                                })()}
                                                <div class="step-tab-pane" id="${scenarioUniqueId}-error-${index}">
                                                    <div class="error-details-container">
                                                        ${this.generateStepErrorDetails(step)}
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                `).join('');
                            }

                            // Spec runner enhanced step rendering with hooks and hierarchy
                            // Recursive function to render a step and its children inline
                            const renderStepHierarchy = (step: any, index: number, depth: number = 0): string => {
                                // Skip "Test Actions" fallback - it's just a container, use its children/actions directly
                                if (step.name === 'Test Actions') {
                                    // If it has children, render those instead
                                    if (step.children && step.children.length > 0) {
                                        return step.children.map((child: any, childIdx: number) =>
                                            renderStepHierarchy(child, childIdx, depth)
                                        ).join('');
                                    }
                                    // If it only has actions and no name, skip entirely
                                    if (!step.actions || step.actions.length === 0) {
                                        return '';
                                    }
                                }

                                const indent = depth * 24;
                                const isHookStep = step.isHook || step.hookType;
                                const hookBadge = isHookStep && step.hookType ? `<span style="font-size: 0.65em; padding: 2px 5px; border-radius: 3px; background: #6c757d; color: white; margin-right: 6px; text-transform: uppercase;">${step.hookType}</span>` : '';
                                const stepBorderColor = isHookStep ? '#6c757d' : (step.status === 'passed' ? '#28a745' : (step.status === 'failed' ? '#dc3545' : '#ffc107'));
                                const hasChildren = step.children && step.children.length > 0;
                                const hasActions = step.actions && step.actions.length > 0;

                                // Render children recursively
                                const childrenHtml = hasChildren ? step.children.map((child: any, childIdx: number) =>
                                    renderStepHierarchy(child, childIdx, depth + 1)
                                ).join('') : '';

                                return `
                                    <div class="step-item ${step.status}" style="margin-left: ${indent}px; border-left: 3px solid ${stepBorderColor}; margin-bottom: 8px; border-radius: 4px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.08);">
                                        <div class="step-header" onclick="toggleStep(this)" style="padding: 10px 14px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; background: ${isHookStep ? 'var(--subtle-bg)' : 'linear-gradient(to right, var(--subtle-bg), var(--card-bg))'}; border-bottom: 1px solid var(--subtle-border);">
                                            <div style="display: flex; align-items: center; gap: 10px;">
                                                ${hookBadge}
                                                ${renderStatusBadge(step.status, 'status-badge--compact')}
                                                <span style="font-weight: 600; font-size: 0.95em; ${isHookStep ? 'color: var(--muted-text); font-style: italic;' : 'color: var(--text-primary);'}">${htmlEscape(step.name)}</span>
                                            </div>
                                            <div style="display: flex; align-items: center; gap: 12px;">
                                                <span class="text-muted" style="font-size: 0.8em; background: var(--subtle-bg); padding: 2px 8px; border-radius: 10px;">${CSHtmlReportGenerator.formatDuration(step.duration || 0)}</span>
                                                ${(hasActions || step.error) ? '<span class="toggle-icon" style="font-size: 0.7em; color: var(--muted-text);">▶</span>' : ''}
                                            </div>
                                        </div>
                                        ${(hasActions || step.error || step.screenshot) ? (() => {
                                            const stepUniqueId = `step-${Date.now()}-${Math.random().toString(36).substr(2, 9)}-${stepIndex}`;
                                            // Check for screenshot in multiple places: step.screenshot, step.error.screenshot, action screenshots, or scenario-level screenshots for failed steps
                                            const scenarioScreenshots = scenarioData.artifacts?.screenshots || scenarioData.screenshots || [];
                                            const hasScreenshot = !!(step.screenshot ||
                                                (step.error && (step.error as any).screenshot) ||
                                                (step.actions && step.actions.some((a: any) => a.screenshot)) ||
                                                (step.status === 'failed' && scenarioScreenshots.length > 0));
                                            // For failed steps without direct screenshot, use the scenario's first screenshot
                                            if (!step.screenshot && step.status === 'failed' && scenarioScreenshots.length > 0) {
                                                step.screenshot = scenarioScreenshots[0];
                                            }
                                            const hasError = !!step.error;

                                            // v1.41.1: when a step failed, prepend a "Failure" tab
                                            // that shows error + screenshot in a split-pane and
                                            // becomes the default active tab. Non-failed steps see
                                            // the unchanged Actions → Screenshots → Error Details order.
                                            // v1.41.1: split-pane requires an error payload to be useful;
                                            // screenshot-only failures stay on the existing Actions/Screenshots tabs.
                                            const showFailureView = step.status === 'failed' && hasError;
                                            const failureScreenshotSrc = step.screenshot
                                                || (step.error && (step.error as any).screenshot)
                                                || (step.actions && step.actions.find((a: any) => a.screenshot)?.screenshot)
                                                || null;
                                            const failureTabActive = showFailureView ? ' active' : '';
                                            const actionsTabActive = showFailureView ? '' : ' active';
                                            const actionsBorder = showFailureView ? 'transparent' : '#93186C';
                                            const actionsColor = showFailureView ? '#495057' : '#93186C';
                                            const actionsDisplay = showFailureView ? 'none' : 'block';

                                            return `
                                            <div class="step-details">
                                                <div class="step-tabs" style="display: flex; background: var(--subtle-bg); border-bottom: 1px solid var(--subtle-border);">
                                                    ${showFailureView ? `
                                                    <div class="step-tab active" onclick="showStepTab(this, '${stepUniqueId}-failure')" style="padding: 8px 16px; cursor: pointer; border-bottom: 2px solid #dc3545; font-size: 0.85em; font-weight: 700; color: #dc3545;">
                                                        🔍 <strong>Failure</strong>
                                                    </div>` : ''}
                                                    <div class="step-tab${actionsTabActive}" onclick="showStepTab(this, '${stepUniqueId}-actions')" style="padding: 8px 16px; cursor: pointer; border-bottom: 2px solid ${actionsBorder}; font-size: 0.85em; font-weight: 700; color: ${actionsColor};">
                                                        📋 <strong>Actions</strong>${hasActions ? ` (${step.actions.length})` : ''}
                                                    </div>
                                                    <div class="step-tab" onclick="showStepTab(this, '${stepUniqueId}-screenshots')" style="padding: 8px 16px; cursor: pointer; border-bottom: 2px solid transparent; font-size: 0.85em; font-weight: 700; color: var(--muted-text);">
                                                        📷 <strong>Screenshots</strong>${hasScreenshot ? ' (1)' : ''}
                                                    </div>
                                                    ${(() => {
                                                        const fc = CSHtmlReportGenerator.countStepFiles(step);
                                                        const total = fc.uploads + fc.downloads;
                                                        return total > 0
                                                            ? `<div class="step-tab" onclick="showStepTab(this, '${stepUniqueId}-files')" style="padding: 8px 16px; cursor: pointer; border-bottom: 2px solid transparent; font-size: 0.85em; font-weight: 700; color: var(--muted-text);">📁 <strong>Files</strong> <span class="cs-step-tab-count">${total}</span></div>`
                                                            : '';
                                                    })()}
                                                    <div class="step-tab" onclick="showStepTab(this, '${stepUniqueId}-error')" style="padding: 8px 16px; cursor: pointer; border-bottom: 2px solid transparent; font-size: 0.85em; font-weight: 700; color: ${hasError ? '#dc3545' : '#495057'};">
                                                        ${hasError ? '⚠️' : '✓'} <strong>Error Details</strong>
                                                    </div>
                                                </div>
                                                <div class="step-tab-content" style="padding: 12px;">
                                                    ${showFailureView ? `
                                                    <div id="${stepUniqueId}-failure" class="step-tab-pane${failureTabActive}" style="display: block;">
                                                        ${renderFailureSplitPane(step, failureScreenshotSrc)}
                                                    </div>` : ''}
                                                    <div id="${stepUniqueId}-actions" class="step-tab-pane${actionsTabActive}" style="display: ${actionsDisplay};">
                                                        ${hasActions ? this.generateStepActions(step) : '<div class="text-muted" style="color: var(--muted-text); font-style: italic;">No actions recorded</div>'}
                                                    </div>
                                                    <div id="${stepUniqueId}-screenshots" class="step-tab-pane" style="display: none;">
                                                        ${hasScreenshot ? this.generateStepScreenshots(step) : '<div class="text-muted" style="color: var(--muted-text); font-style: italic;">No screenshots captured</div>'}
                                                    </div>
                                                    ${(() => {
                                                        const fc = CSHtmlReportGenerator.countStepFiles(step);
                                                        return (fc.uploads + fc.downloads) > 0
                                                            ? `<div id="${stepUniqueId}-files" class="step-tab-pane" style="display: none;">${CSHtmlReportGenerator.generateStepFilesTab(step)}</div>`
                                                            : '';
                                                    })()}
                                                    <div id="${stepUniqueId}-error" class="step-tab-pane" style="display: none;">
                                                        ${hasError ? `
                                                        <div style="padding: 12px; background: #fff5f5; border-radius: 4px; border-left: 4px solid #dc3545;">
                                                            <div style="font-weight: 600; color: #dc3545; margin-bottom: 8px;">Error Message:</div>
                                                            <div style="color: #721c24; font-family: monospace; font-size: 0.9em; white-space: pre-wrap;">${htmlEscape(step.error.message || step.error)}</div>
                                                            ${step.error.stack ? `
                                                            <div style="margin-top: 12px;">
                                                                <div style="font-weight: 600; color: #dc3545; margin-bottom: 4px;">Stack Trace:</div>
                                                                <pre style="background: var(--subtle-bg); padding: 8px; border-radius: 4px; font-size: 0.8em; overflow-x: auto; color: #666;">${htmlEscape(step.error.stack)}</pre>
                                                            </div>
                                                            ` : ''}
                                                        </div>
                                                        ` : '<div class="text-muted" style="color: #28a745; font-style: italic;">✓ No errors - step passed successfully</div>'}
                                                    </div>
                                                </div>
                                            </div>
                                            `;
                                        })() : ''}
                                        ${childrenHtml}
                                    </div>
                                `;
                            };

                            // Build step list: hooks as separate sections, then main steps
                            let html = '';
                            let stepIndex = 0;

                            // Hooks section (collapsed by default)
                            const hasHooks = scenarioData.beforeAllSteps?.length > 0 || scenarioData.beforeEachSteps?.length > 0 ||
                                           scenarioData.afterEachSteps?.length > 0 || scenarioData.afterAllSteps?.length > 0;

                            if (hasHooks) {
                                const allHooksPassed = [
                                    ...(scenarioData.beforeAllSteps || []),
                                    ...(scenarioData.beforeEachSteps || []),
                                    ...(scenarioData.afterEachSteps || []),
                                    ...(scenarioData.afterAllSteps || [])
                                ].every((h: any) => h.status === 'passed');

                                html += `
                                    <div class="hooks-section" style="margin-bottom: 12px; border: 1px solid var(--subtle-border); border-radius: 4px; background: var(--subtle-bg);">
                                        <div class="step-header" onclick="toggleStep(this)" style="padding: 8px 12px; cursor: pointer; display: flex; justify-content: space-between; align-items: center;">
                                            <div style="display: flex; align-items: center; gap: 8px;">
                                                <span class="toggle-icon" style="font-size: 0.7em;">▶</span>
                                                <span style="font-weight: 500; color: var(--muted-text);">🔧 Setup & Teardown Hooks</span>
                                                <span style="font-size: 0.75em; padding: 2px 6px; border-radius: 3px; background: ${allHooksPassed ? '#d4edda' : '#f8d7da'}; color: ${allHooksPassed ? '#155724' : '#721c24'};">
                                                    ${allHooksPassed ? 'All Passed' : 'Has Failures'}
                                                </span>
                                            </div>
                                        </div>
                                        <div class="step-details" style="padding: 8px 8px 8px 8px;">
                                            ${scenarioData.beforeAllSteps?.map((s: any) => renderStepHierarchy({...s, hookType: 'beforeAll', isHook: true}, stepIndex++, 0)).join('') || ''}
                                            ${scenarioData.beforeEachSteps?.map((s: any) => renderStepHierarchy({...s, hookType: 'beforeEach', isHook: true}, stepIndex++, 0)).join('') || ''}
                                            ${scenarioData.afterEachSteps?.map((s: any) => renderStepHierarchy({...s, hookType: 'afterEach', isHook: true}, stepIndex++, 0)).join('') || ''}
                                            ${scenarioData.afterAllSteps?.map((s: any) => renderStepHierarchy({...s, hookType: 'afterAll', isHook: true}, stepIndex++, 0)).join('') || ''}
                                        </div>
                                    </div>
                                `;
                            }

                            // Main test steps - filter out "Test Actions" at root level
                            html += `<div class="test-steps">`;
                            for (const step of scenario.steps) {
                                html += renderStepHierarchy(step, stepIndex++, 0);
                            }
                            html += `</div>`;

                            // Attachments section (from test.info().attach())
                            const attachments = scenarioData.attachments || [];
                            if (attachments.length > 0) {
                                html += this.generateAttachmentsSection(attachments);
                            }

                            // Annotations section (from test.info().annotations)
                            const annotations = scenarioData.customAnnotations || scenarioData.annotations || [];
                            if (annotations.length > 0) {
                                html += this.generateAnnotationsSection(annotations);
                            }

                            return html;
                        })()}
                    </div>
                    ${(() => {
                        const sd = scenario as any;
                        const tl = sd.stepTimeline;
                        // Videos are listed under Artifacts; a player in the Tests tab only with REPORT_SCENARIO_VIDEO=true.
                        if (!this.config.getBoolean('REPORT_SCENARIO_VIDEO', false)) return '';
                        const videos = sd.artifacts?.videos || [];
                        if (videos.length === 0) return '';
                        const videoFile = typeof videos[0] === 'string' ? videos[0] : (videos[0].path || videos[0].name || videos[0]);
                        // Derive the matching .vtt sidecar path. CSStepTimeline writes
                        // <scenarioName>-timeline.vtt next to the video; we infer it
                        // from the video path so the <track> element below can attach
                        // the per-step captions to the player itself.
                        const videoDir = videoFile.includes('/') ? videoFile.substring(0, videoFile.lastIndexOf('/')) : '';
                        const vttGuess = (sd.name || '').replace(/[^a-zA-Z0-9]/g, '-').substring(0, 50) + '-timeline.vtt';
                        const vttPath = videoDir ? videoDir + '/' + vttGuess : vttGuess;
                        const hasTimeline = Array.isArray(tl) && tl.length > 0;
                        const totalDur = hasTimeline ? (tl.reduce((sum: number, s: any) => sum + s.durationSec, 0) || 1) : 1;
                        const playerId = 'avp-' + Math.random().toString(36).substr(2, 9);
                        return `
                        <div class="annotated-video-player" id="${playerId}" style="margin: 12px 15px; padding: 12px; background: var(--subtle-bg); border-radius: 6px; border: 1px solid var(--subtle-border);">
                            <div style="font-weight: 600; font-size: 0.9em; color: var(--muted-text); margin-bottom: 8px;">
                                🎬 ${hasTimeline ? 'Annotated Video Playback' : 'Video'}
                                <a href="${attrEscape(videoFile)}" target="_blank" rel="noopener" style="font-weight: normal; margin-left: 8px;">open the file</a>
                            </div>
                            <!-- No crossorigin attribute: with it, a report opened from disk (file://) cannot load the video. -->
                            <video controls preload="metadata" width="100%" style="border-radius: 4px; background: #000; max-height: 480px;">
                                <source src="${attrEscape(videoFile)}" type="${/\.mp4$/i.test(videoFile) ? 'video/mp4' : 'video/webm'}">
                                ${hasTimeline ? `<track kind="captions" src="${attrEscape(vttPath)}" srclang="en" label="Test steps" default>` : ''}
                                Your browser does not support video playback.
                            </video>
                            ${hasTimeline ? `<div class="step-timeline-bar" style="display: flex; height: 28px; border-radius: 4px; overflow: hidden; margin-top: 8px; cursor: pointer;">
                                ${tl.map((s: any) => {
                                    const widthPct = Math.max(2, (s.durationSec / totalDur) * 100);
                                    const bgColor = s.status === 'passed' ? '#22c55e' : s.status === 'failed' ? '#ef4444' : '#94a3b8';
                                    const icon = s.status === 'passed' ? 'P' : s.status === 'failed' ? 'F' : 'S';
                                    return `<div class="tl-step" data-time="${s.startSec}" title="${htmlEscape(s.name)} (${s.durationSec}s)" style="display: flex; align-items: center; justify-content: center; font-size: 11px; min-width: 20px; width: ${widthPct}%; background: ${bgColor}; color: white; transition: opacity 0.2s;" onmouseover="this.style.opacity='0.8'" onmouseout="this.style.opacity='1'"><span style="margin-right: 2px;">${icon}</span><span>${s.index}</span></div>`;
                                }).join('')}
                            </div>` : ''}
                            <div class="step-timeline-detail" style="font-size: 12px; color: var(--muted-text); margin-top: 6px; min-height: 20px;"></div>
                        </div>
                        `;
                    })()}
                </div>
            `).join('');

            // Calculate feature-level statistics
            const passedCount = scenarios.filter(s => s.status === 'passed').length;
            const failedCount = scenarios.filter(s => s.status === 'failed').length;
            const skippedCount = scenarios.filter(s => s.status === 'skipped').length;
            const featureStatus = failedCount > 0 ? 'failed' : (skippedCount === scenarios.length ? 'skipped' : 'passed');
            const featureStatusIcon = featureStatus === 'passed' ? '✅' : (featureStatus === 'failed' ? '❌' : '⏭️');

            return `
                <div class="feature-item">
                    <div class="feature-header" onclick="toggleFeature(this)">
                        <div>
                            <strong>${featureStatusIcon} 📁 ${featureName}</strong>
                            <span class="text-muted" style="margin-left: 1rem;">(${scenarios.length} ${t.scenarios.toLowerCase()})</span>
                            <span style="margin-left: 0.5rem;">
                                ${passedCount > 0 ? `<span style="color: #28a745; font-weight: 500;">${passedCount} passed</span>` : ''}
                                ${failedCount > 0 ? `<span style="color: #dc3545; font-weight: 500; margin-left: 0.5rem;">${failedCount} failed</span>` : ''}
                                ${skippedCount > 0 ? `<span style="color: var(--muted-text); font-weight: 500; margin-left: 0.5rem;">${skippedCount} skipped</span>` : ''}
                            </span>
                        </div>
                        <div>
                            <span class="toggle-icon">▶</span>
                        </div>
                    </div>
                    <div class="feature-scenarios">
                        ${scenarioItems}
                    </div>
                </div>
            `;
        }).join('');

        // v1.43.3 — filter bar above the feature/scenario list
        const passedCount  = stats.passedScenarios  || 0;
        const failedCount  = stats.failedScenarios  || 0;
        const skippedCount = stats.skippedScenarios || 0;
        const totalCount   = stats.totalScenarios   || 0;
        const filterBar = `
        <div class="cs-tests-toolbar" role="toolbar" aria-label="Filter scenarios">
            <div class="cs-tests-filter-group" role="group" aria-label="Filter by status">
                <button type="button" class="cs-tests-chip cs-tests-chip--active" data-filter="all"
                        aria-pressed="true">
                    <span class="cs-tests-chip-label">All</span>
                    <span class="cs-tests-chip-count">${totalCount}</span>
                </button>
                <button type="button" class="cs-tests-chip" data-filter="passed" aria-pressed="false">
                    <span class="cs-tests-chip-dot" data-status="passed" aria-hidden="true"></span>
                    <span class="cs-tests-chip-label">Passed</span>
                    <span class="cs-tests-chip-count">${passedCount}</span>
                </button>
                <button type="button" class="cs-tests-chip" data-filter="failed" aria-pressed="false">
                    <span class="cs-tests-chip-dot" data-status="failed" aria-hidden="true"></span>
                    <span class="cs-tests-chip-label">Failed</span>
                    <span class="cs-tests-chip-count">${failedCount}</span>
                </button>
                <button type="button" class="cs-tests-chip" data-filter="skipped" aria-pressed="false">
                    <span class="cs-tests-chip-dot" data-status="skipped" aria-hidden="true"></span>
                    <span class="cs-tests-chip-label">Skipped</span>
                    <span class="cs-tests-chip-count">${skippedCount}</span>
                </button>
            </div>
            <div class="cs-tests-search-wrap">
                <span class="cs-tests-search-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>
                    </svg>
                </span>
                <input type="search" id="test-search" class="cs-tests-search"
                       placeholder="Search scenarios by name…"
                       aria-label="Search scenarios by name">
                <span id="cs-tests-empty" class="cs-tests-empty" hidden>
                    No scenarios match this filter.
                </span>
            </div>
        </div>`;

        return testMetrics + filterBar + hierarchicalView;
    }

    /**
     * v1.43.4 — count uploaded/downloaded files attached to a step.
     */
    private static countStepFiles(step: TestStep): { uploads: number; downloads: number } {
        const a = step.attachments || [];
        let uploads = 0, downloads = 0;
        for (const f of a) {
            if (!f || !f.type) continue;
            if (f.type === 'upload')   uploads++;
            if (f.type === 'download') downloads++;
        }
        return { uploads, downloads };
    }

    /**
     * v1.43.4 — render the per-step Files tab content. Lists uploaded and
     * downloaded files captured during the step as clickable links into
     * the report's uploads/ and downloads/ folders.
     *
     * Relative paths assume the HTML report lives one level under the
     * test-run base dir (i.e. `<run>/reports/<x>/index.html`). The framework
     * writes files to `<run>/uploads/<name>` and `<run>/downloads/<name>`,
     * so we link with `../../uploads/<name>` and `../../downloads/<name>`.
     */
    private static generateStepFilesTab(step: TestStep): string {
        const items = (step.attachments || []).filter(
            (a: any) => a && (a.type === 'upload' || a.type === 'download')
        );
        if (items.length === 0) {
            return '<div class="text-muted" style="color: var(--muted-text); font-style: italic;">No files were uploaded or downloaded in this step.</div>';
        }
        const rows = items.map((a: any) => {
            const folder = a.type === 'upload' ? 'uploads' : 'downloads';
            const href = `../../${folder}/${encodeURIComponent(a.path)}`;
            const icon = a.type === 'upload' ? '⬆️' : '⬇️';
            const label = a.type === 'upload' ? 'Upload' : 'Download';
            const size = (typeof a.sizeBytes === 'number' && a.sizeBytes > 0)
                ? ` <span class="cs-step-file-size">(${this.formatFileSize(a.sizeBytes)})</span>`
                : '';
            const ts = a.timestamp ? `<span class="cs-step-file-time" title="${attrEscape(a.timestamp)}">${htmlEscape(new Date(a.timestamp).toLocaleTimeString())}</span>` : '';
            const name = htmlEscape(a.title || a.path);
            return `
                <li class="cs-step-file" data-kind="${a.type}">
                    <span class="cs-step-file-icon" aria-hidden="true">${icon}</span>
                    <span class="cs-step-file-kind">${label}</span>
                    <a class="cs-step-file-link" href="${href}" target="_blank" rel="noopener" download>${name}</a>
                    ${size}
                    ${ts}
                </li>`;
        }).join('');
        return `<ul class="cs-step-files">${rows}</ul>`;
    }

    /**
     * Generate step actions for the Actions tab
     */
    private static generateStepActions(step: TestStep): string {
        // Use actions array if available, fallback to logs
        const actions = (step as any).actions || [];
        
        if (actions.length === 0) {
            return '<div class="text-muted">No actions recorded for this step</div>';
        }

        return actions.map((action: any) => {
            const iconMap: any = {
                'click': '🖱️',
                'type': '⌨️',
                'navigate': '🧭',
                'wait': '⏳',
                'assert': '✅',
                'screenshot': '📷'
            };
            
            // Determine action type from the action name
            let actionType = 'info';
            let icon = '▶️';

            const actionName = action.name || action.action || '';
            const lowerAction = actionName.toLowerCase();

            // Check for reporter statement prefixes (✓, ✗, ℹ, ⚠) first
            // These are added by hookReporterActions in spec tests
            const trimmedAction = actionName.trim();
            let isReporterStatement = false;

            if (trimmedAction.startsWith('✓') || trimmedAction.startsWith('✔')) {
                // Pass statement from CSReporter.pass()
                icon = '✅';
                actionType = 'pass';
                isReporterStatement = true;
            } else if (trimmedAction.startsWith('✗') || trimmedAction.startsWith('✘') || trimmedAction.startsWith('❌')) {
                // Fail statement from CSReporter.fail()
                icon = '❌';
                actionType = 'fail';
                isReporterStatement = true;
            } else if (trimmedAction.startsWith('ℹ') || trimmedAction.startsWith('ℹ️')) {
                // Info statement from CSReporter.info()
                icon = 'ℹ️';
                actionType = 'info';
                isReporterStatement = true;
            } else if (trimmedAction.startsWith('⚠') || trimmedAction.startsWith('⚠️')) {
                // Warn statement from CSReporter.warn()
                icon = '⚠️';
                actionType = 'warn';
                isReporterStatement = true;
            } else if (lowerAction.includes('click')) {
                icon = iconMap.click;
            } else if (lowerAction.includes('type') || lowerAction.includes('fill') || lowerAction.includes('enter')) {
                icon = iconMap.type;
            } else if (lowerAction.includes('navigat') || lowerAction.includes('goto')) {
                icon = iconMap.navigate;
            } else if (lowerAction.includes('wait')) {
                icon = iconMap.wait;
            } else if (lowerAction.includes('assert') || lowerAction.includes('expect')) {
                // For assertions, check status first to determine the right icon
                icon = (action.status === 'failed' || action.status === 'fail') ? '❌' : '✅';
            } else if (lowerAction.includes('screenshot')) {
                icon = iconMap.screenshot;
            }

            // Override icon for any failed action (unless already set by reporter prefix)
            if (!isReporterStatement) {
                if (action.status === 'failed' || action.status === 'fail') {
                    actionType = 'fail';
                    // For non-assertion failures, use ❌
                    if (!lowerAction.includes('assert') && !lowerAction.includes('expect')) {
                        icon = '❌';
                    }
                } else if (action.status === 'passed' || action.status === 'pass') {
                    actionType = 'pass';
                }
            }

            // Clean up the action text for better readability
            let displayText = actionName;
            // Remove reporter statement prefix (✓, ✗, ℹ, ⚠) since icon already shows status
            if (isReporterStatement) {
                displayText = displayText.replace(/^[✓✔✗✘❌ℹℹ️⚠⚠️]\s*/, '');
            }
            // Remove ANSI color codes
            displayText = displayText.replace(/\x1b\[[0-9;]*m/g, '');
            // Limit length for better display
            if (displayText.length > 150) {
                displayText = displayText.substring(0, 150) + '...';
            }
            
            return `
                <div class="action-item">
                    <span class="action-icon ${actionType}">${icon}</span>
                    <span>${htmlEscape(displayText)}</span>
                </div>
            `;
        }).join('');
    }

    /**
     * Generate step screenshots for the Screenshots tab
     */
    private static generateStepScreenshots(step: TestStep): string {
        // Check for screenshot in multiple places
        let screenshotPath = step.screenshot;

        // Check error object for screenshot
        if (!screenshotPath && step.error) {
            const errorObj = step.error as any;
            if (errorObj.screenshot) {
                screenshotPath = errorObj.screenshot;
            }
        }

        // Check actions for screenshots
        if (!screenshotPath && (step as any).actions) {
            for (const action of (step as any).actions) {
                if (action.screenshot) {
                    screenshotPath = action.screenshot;
                    break;
                }
            }
        }

        // If no direct screenshot property, try to extract from logs
        if (!screenshotPath && step.logs) {
            for (const log of step.logs) {
                const match = log.match(/Step failure screenshot: (.+\.png)/);
                if (match) {
                    screenshotPath = match[1];
                    break;
                }
            }
        }

        // Try to extract from error message/stack
        if (!screenshotPath && step.error) {
            const errorStr = typeof step.error === 'string' ? step.error :
                ((step.error as any).message || '') + ((step.error as any).stack || '');
            const match = errorStr.match(/screenshot[:\s]+([^\s]+\.png)/i);
            if (match) {
                screenshotPath = match[1];
            }
        }
        
        if (screenshotPath) {
            // Handle different path formats
            if (screenshotPath.startsWith('./')) {
                screenshotPath = screenshotPath.substring(2);
            }
            
            // Fix screenshot path to be relative to report location (reports/test-results-xxx/reports/index.html)
            // Screenshots are in ../screenshots/ relative to the HTML file
            if (screenshotPath.includes('screenshots/')) {
                const screenshotFile = screenshotPath.substring(screenshotPath.lastIndexOf('/') + 1);
                screenshotPath = `../screenshots/${screenshotFile}`;
            } else if (screenshotPath.includes('reports/test-results-')) {
                // Handle full path
                const parts = screenshotPath.split('/');
                const screenshotIndex = parts.indexOf('screenshots');
                if (screenshotIndex >= 0 && screenshotIndex < parts.length - 1) {
                    screenshotPath = `../screenshots/${parts[parts.length - 1]}`;
                }
            } else if (!screenshotPath.startsWith('../')) {
                screenshotPath = `../screenshots/${path.basename(screenshotPath)}`;
            }
            
            return `
                <div class="text-center">
                    <div style="margin-bottom: 0.5rem; color: var(--text-secondary); font-size: 0.9rem;">
                        ${step.status === 'failed' ? '📸 Failure Screenshot' : '📸 Step Screenshot'}
                    </div>
                    <img src="${screenshotPath}" alt="Step Screenshot" loading="lazy"
                         style="max-width: 100%; border-radius: 8px; box-shadow: 0 4px 15px var(--shadow); cursor: pointer;"
                         onclick="showScreenshotModal('${screenshotPath}')"
                         onerror="this.onerror=null; this.src='data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'200\' height=\'150\' viewBox=\'0 0 200 150\'%3E%3Crect width=\'200\' height=\'150\' fill=\'%23f0f0f0\'/%3E%3Ctext x=\'50%25\' y=\'50%25\' text-anchor=\'middle\' dy=\'.3em\' fill=\'%23999\' font-family=\'Arial\' font-size=\'14\'%3EScreenshot not found%3C/text%3E%3C/svg%3E';">
                </div>
            `;
        } else {
            // No screenshot available
            return '<div class="text-muted text-center" style="padding: 2rem; color: #9ca3af;">No screenshot available for this step</div>';
        }
    }

    /**
     * Generate step logs for the Logs tab
     */
    private static generateStepLogs(step: TestStep): string {
        let logs = '';
        
        // Show error with stack trace if available
        if (step.error) {
            // Clean up error message - handle Error objects and strings
            const err = step.error as any;
            let errorMsg = typeof err === 'string' ? err :
                           (err?.message || err?.toString?.() || String(err));
            // Remove ANSI color codes
            errorMsg = errorMsg.replace(/\x1b\[[0-9;]*m/g, '');
            // Escape HTML first to prevent XSS
            errorMsg = htmlEscape(errorMsg);
            // Format multi-line errors better (safe after escaping)
            errorMsg = errorMsg.replace(/\n/g, '<br>');

            logs += `<div class="log-entry error">
                <strong>❌ Error:</strong><br>
                <pre style="white-space: pre-wrap; word-wrap: break-word; margin: 0.5rem 0;">${errorMsg}</pre>
            </div>`;
        }
        
        // Show console logs if available
        if (step.logs && step.logs.length > 0) {
            const filteredLogs = step.logs.filter(log => {
                // Filter out duplicate info that's already in actions
                const lower = log.toLowerCase();
                return !lower.includes('[info] click') && 
                       !lower.includes('[info] type') && 
                       !lower.includes('[info] navigate');
            });
            
            if (filteredLogs.length > 0) {
                logs += '<div style="margin-top: 1rem;"><strong>Console Output:</strong></div>';
                logs += filteredLogs.map(log => {
                    // Clean up log text
                    let cleanLog = log.replace(/\x1b\[[0-9;]*m/g, '');
                    
                    const isError = cleanLog.toLowerCase().includes('[error]');
                    const isWarn = cleanLog.toLowerCase().includes('[warn]');
                    const isInfo = cleanLog.toLowerCase().includes('[info]');
                    
                    let className = '';
                    if (isError) className = 'error';
                    else if (isWarn) className = 'warn';
                    else if (isInfo) className = 'info';
                    
                    return `<div class="log-entry ${className}">${htmlEscape(cleanLog)}</div>`;
                }).join('');
            }
        }

        return logs || '<div class="text-muted">No logs or errors for this step</div>';
    }

    /**
     * Generate error details for the Error Details tab
     */
    private static generateStepErrorDetails(step: TestStep): string {
        // Only show content if the step failed
        if (step.status !== 'failed') {
            return '<div class="text-muted text-center" style="padding: 2rem; color: #9ca3af;">No errors for this step</div>';
        }

        let errorContent = '';

        // Show main error message
        if (step.error) {
            // Clean up error message - handle Error objects and strings
            const err = step.error as any;
            let errorMsg = typeof err === 'string' ? err :
                           (err?.message || err?.toString?.() || String(err));
            // Remove ANSI color codes
            errorMsg = errorMsg.replace(/\x1b\[[0-9;]*m/g, '');

            // Try to parse error for better formatting
            const errorLines = errorMsg.split('\n');
            let mainError = '';
            let stackTrace = '';
            let isStackTrace = false;

            errorLines.forEach((line: string) => {
                if (line.includes('    at ') || line.includes('      at ') || isStackTrace) {
                    isStackTrace = true;
                    stackTrace += line + '\n';
                } else if (line.trim()) {
                    mainError += line + '\n';
                }
            });

            errorContent += `
                <div class="error-details-section">
                    <div class="error-header">
                        <span class="error-icon">❌</span>
                        <span class="error-title">Error Message</span>
                    </div>
                    <div class="error-message">
                        <pre style="white-space: pre-wrap; word-wrap: break-word; margin: 0; padding: 1rem; background: #fef2f2; border: 1px solid #fecaca; border-radius: 4px; color: #991b1b;">${htmlEscape(mainError.trim())}</pre>
                    </div>
                </div>
            `;

            // Show stack trace if available
            if (stackTrace) {
                errorContent += `
                    <div class="error-details-section" style="margin-top: 1rem;">
                        <div class="error-header">
                            <span class="error-icon">📋</span>
                            <span class="error-title">Stack Trace</span>
                        </div>
                        <div class="stack-trace">
                            <pre style="white-space: pre-wrap; word-wrap: break-word; margin: 0; padding: 1rem; background: var(--code-bg); border: 1px solid var(--subtle-border); border-radius: 4px; font-size: 0.85rem; color: #6b7280; max-height: 400px; overflow-y: auto;">${htmlEscape(stackTrace.trim())}</pre>
                        </div>
                    </div>
                `;
            }
        }

        // Extract error-related logs
        if (step.logs && step.logs.length > 0) {
            const errorLogs = step.logs.filter(log => {
                const lower = log.toLowerCase();
                return lower.includes('error') || lower.includes('fail') || lower.includes('exception') || lower.includes('trace');
            });

            if (errorLogs.length > 0) {
                errorContent += `
                    <div class="error-details-section" style="margin-top: 1rem;">
                        <div class="error-header">
                            <span class="error-icon">📝</span>
                            <span class="error-title">Error Logs</span>
                        </div>
                        <div class="error-logs">
                `;

                errorLogs.forEach(log => {
                    const cleanLog = log.replace(/\x1b\[[0-9;]*m/g, '');
                    errorContent += `<div class="log-entry error" style="padding: 0.5rem; margin: 0.25rem 0; background: #fef2f2; border-left: 3px solid #ef4444; color: #991b1b;">${cleanLog}</div>`;
                });

                errorContent += `
                        </div>
                    </div>
                `;
            }
        }

        // Add CSS for error details
        if (!errorContent) {
            return '<div class="text-muted text-center" style="padding: 2rem; color: #9ca3af;">No error details available</div>';
        }

        return `
            <style>
                .error-details-section { margin-bottom: 1.5rem; }
                .error-header { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.75rem; font-weight: 600; color: var(--text-primary); }
                .error-icon { font-size: 1.25rem; }
                .error-title { font-size: 1rem; }
            </style>
            ${errorContent}
        `;
    }

    /**
     * Generate attachments section for test info attachments
     */
    private static generateAttachmentsSection(attachments: any[]): string {
        const attachmentItems = attachments.map((att: any, idx: number) => {
            const isJson = att.contentType === 'application/json';
            const isText = att.contentType === 'text/plain';
            const isImage = att.contentType?.startsWith('image/');
            const icon = isJson ? '📋' : isText ? '📝' : isImage ? '🖼️' : '📄';
            const attachId = 'att-' + Date.now() + '-' + idx + '-' + Math.random().toString(36).substr(2, 5);

            let content = '';
            if (att.body) {
                if (typeof att.body === 'string') {
                    content = att.body;
                } else if (att.body instanceof Buffer) {
                    content = att.body.toString('utf-8');
                } else if (att.body?.type === 'Buffer' && att.body.data) {
                    content = Buffer.from(att.body.data).toString('utf-8');
                }
            }

            const contentHtml = isImage && att.path
                ? '<img src="' + att.path + '" loading="lazy" style="max-width: 100%; height: auto;" />'
                : '<pre style="margin: 0; font-size: 0.85em; white-space: pre-wrap; word-break: break-word;">' + htmlEscape(content) + '</pre>';

            return `
                <div class="attachment-item" style="background: var(--card-bg); border: 1px solid var(--subtle-border); border-radius: 4px; overflow: hidden; min-width: 200px; max-width: 400px;">
                    <div style="padding: 8px 12px; background: var(--subtle-bg); border-bottom: 1px solid var(--subtle-border); display: flex; justify-content: space-between; align-items: center; cursor: pointer;" onclick="toggleAttachment('${attachId}')">
                        <span style="font-weight: 500;">${icon} ${htmlEscape(att.name)}</span>
                        <span class="toggle-icon" style="font-size: 0.7em;">▶</span>
                    </div>
                    <div id="${attachId}" style="display: none; padding: 10px; max-height: 300px; overflow: auto;">
                        ${contentHtml}
                    </div>
                </div>
            `;
        }).join('');

        return `
            <div class="attachments-section" style="margin: 15px; padding: 12px; background: var(--subtle-bg); border-radius: 6px; border-left: 3px solid #17a2b8;">
                <div style="font-weight: 600; color: #17a2b8; margin-bottom: 10px; display: flex; align-items: center; gap: 8px;">
                    📎 Attachments (${attachments.length})
                </div>
                <div class="attachments-list" style="display: flex; flex-wrap: wrap; gap: 10px;">
                    ${attachmentItems}
                </div>
            </div>
        `;
    }

    /**
     * Generate annotations section for test info annotations
     */
    private static generateAnnotationsSection(annotations: any[]): string {
        const annotationItems = annotations.map((ann: any) => `
            <span style="background: #ffeeba; padding: 4px 10px; border-radius: 4px; font-size: 0.85em;">
                <strong>${htmlEscape(ann.type)}:</strong> ${htmlEscape(ann.description || '')}
            </span>
        `).join('');

        return `
            <div class="annotations-section" style="margin: 15px; padding: 12px; background: #fff3cd; border-radius: 6px; border-left: 3px solid #ffc107;">
                <div style="font-weight: 600; color: #856404; margin-bottom: 10px; display: flex; align-items: center; gap: 8px;">
                    🏷️ Annotations (${annotations.length})
                </div>
                <div style="display: flex; flex-wrap: wrap; gap: 8px;">
                    ${annotationItems}
                </div>
            </div>
        `;
    }

    /**
     * Get action type based on log content
     */
    private static getActionType(log: string): string {
        const logLower = log.toLowerCase();
        if (logLower.includes('pass')) return 'pass';
        if (logLower.includes('fail') || logLower.includes('error')) return 'fail';
        if (logLower.includes('warn')) return 'warn';
        return 'info';
    }

    /**
     * Generate Timeline view for test execution timeline
     */
    private static generateTimelineView(suite: TestSuite, stats: any, terms?: TestTerminology): string {
        // Calculate timeline data
        const scenarios = suite.scenarios || [];
        const startTime = suite.startTime ? new Date(suite.startTime).getTime() : Date.now();

        // Group scenarios by actual worker ID
        const workerMap = new Map<number, any[]>();

        scenarios.forEach((scenario: any, index) => {
            const scenarioStart = scenario.startTime ? new Date(scenario.startTime).getTime() : startTime + (index * 1000);
            const scenarioEnd = scenario.endTime ? new Date(scenario.endTime).getTime() : scenarioStart + (scenario.duration || 1000);

            // Use actual workerId if available, otherwise assign based on overlap
            const workerId = scenario.workerId || 1;

            if (!workerMap.has(workerId)) {
                workerMap.set(workerId, []);
            }

            workerMap.get(workerId)!.push({
                name: scenario.name,
                feature: scenario.feature || 'Unknown',
                status: scenario.status,
                startTime: scenarioStart,
                endTime: scenarioEnd,
                duration: scenario.duration || (scenarioEnd - scenarioStart),
                workerId: workerId
            });
        });

        // Convert map to array for display (sorted by worker ID)
        // Also store the worker IDs for proper labeling
        const workerEntries = Array.from(workerMap.entries())
            .sort((a, b) => a[0] - b[0]);
        const threads = workerEntries.map(entry => entry[1]);
        const workerIds = workerEntries.map(entry => entry[0]);
        
        // Generate timeline visualization
        const timelineHTML = `
        <div class="timeline-container">
            <h2>📊 Execution Timeline</h2>
            <div class="timeline-info">
                <div class="timeline-stat">
                    <span class="stat-label">Total Workers:</span>
                    <span class="stat-value">${threads.length}</span>
                </div>
                <div class="timeline-stat">
                    <span class="stat-label">Parallel Execution:</span>
                    <span class="stat-value">${threads.length > 1 ? 'Yes' : 'No'}</span>
                </div>
                <div class="timeline-stat">
                    <span class="stat-label">Total Duration:</span>
                    <span class="stat-value">${this.formatDuration(stats.totalDuration)}</span>
                </div>
            </div>
            
            <div class="timeline-chart-container">
                <canvas id="timeline-gantt-chart" width="1200" height="400" style="width: 100%; max-width: 1200px;"></canvas>
            </div>
            
            <div class="timeline-legend">
                <div class="legend-item">
                    <span class="legend-color passed"></span> Passed
                </div>
                <div class="legend-item">
                    <span class="legend-color failed"></span> Failed
                </div>
                <div class="legend-item">
                    <span class="legend-color skipped"></span> Skipped
                </div>
            </div>
            
            <div class="timeline-details">
                <h3>Worker Details</h3>
                ${threads.map((thread, threadIndex) => `
                    <div class="thread-details">
                        <h4>Worker ${threadIndex + 1}</h4>
                        <div class="thread-scenarios">
                            ${thread.map((scenario: any) => `
                                <div class="timeline-scenario ${scenario.status}">
                                    <div class="scenario-name">${htmlEscape(scenario.name)}</div>
                                    <div class="scenario-time">
                                        ${new Date(scenario.startTime).toLocaleTimeString()} - 
                                        ${new Date(scenario.endTime).toLocaleTimeString()}
                                        (${this.formatDuration(scenario.duration)})
                                    </div>
                                </div>
                            `).join('')}
                        </div>
                    </div>
                `).join('')}
            </div>
        </div>
        
        <style>
            .timeline-container {
                padding: 2rem;
            }
            
            .timeline-info {
                display: flex;
                gap: 2rem;
                margin: 2rem 0;
                padding: 1rem;
                background: var(--surface);
                border-radius: 8px;
            }
            
            .timeline-stat {
                display: flex;
                align-items: center;
                gap: 0.5rem;
            }
            
            .timeline-stat .stat-label {
                color: var(--text-secondary);
                font-weight: 500;
            }
            
            .timeline-stat .stat-value {
                color: var(--brand-text);
                font-weight: 700;
                font-size: 1.2rem;
            }
            
            .timeline-chart-container {
                background: var(--card-bg);
                border: 1px solid var(--border);
                border-radius: 12px;
                padding: 2rem;
                margin: 2rem 0;
                overflow-x: auto;
            }
            
            .timeline-legend {
                display: flex;
                gap: 2rem;
                justify-content: center;
                margin: 2rem 0;
            }
            
            .legend-item {
                display: flex;
                align-items: center;
                gap: 0.5rem;
                color: var(--text-primary);
            }
            
            .legend-color {
                width: 20px;
                height: 20px;
                border-radius: 4px;
            }
            
            .legend-color.passed { background: var(--success-color); }
            .legend-color.failed { background: var(--danger-color); }
            .legend-color.skipped { background: var(--warning-color); }
            
            .timeline-details {
                margin-top: 2rem;
            }
            
            .thread-details {
                background: var(--surface);
                border-radius: 8px;
                padding: 1.5rem;
                margin-bottom: 1.5rem;
            }
            
            .thread-details h4 {
                color: var(--brand-text);
                margin-bottom: 1rem;
            }
            
            .thread-scenarios {
                display: flex;
                flex-direction: column;
                gap: 0.5rem;
            }
            
            .timeline-scenario {
                padding: 0.75rem;
                border-radius: 6px;
                border-left: 4px solid;
                background: var(--card-bg);
            }
            
            .timeline-scenario.passed { border-left-color: var(--success-color); }
            .timeline-scenario.failed { border-left-color: var(--danger-color); }
            .timeline-scenario.skipped { border-left-color: var(--warning-color); }
            
            .scenario-name {
                font-weight: 600;
                margin-bottom: 0.25rem;
            }
            
            .scenario-time {
                font-size: 0.85rem;
                color: var(--text-secondary);
            }
        </style>
        
        <script>
            // Initialize timeline Gantt chart when the view is shown
            setTimeout(() => {
                const timelineData = ${CSHtmlReportGenerator.safeJSON(threads)};
                const workerIds = ${CSHtmlReportGenerator.safeJSON(workerIds)};
                if (typeof initializeTimelineGantt === 'function') {
                    initializeTimelineGantt(timelineData, workerIds);
                }

                // Initialize Scatter Plot Chart
                const scatterCanvas = document.getElementById('scatter-chart');
                if (scatterCanvas && typeof CSChart !== 'undefined') {
                    const scatterData = [];
                    const scatterLabels = [];
                    timelineData.forEach((thread) => {
                        thread.forEach((scenario) => {
                            scatterData.push(scenario.duration || 0);
                            scatterData.push(scenario.startTime || 0);
                            scatterLabels.push(scenario.name.substring(0, 20));
                        });
                    });

                    new CSChart(scatterCanvas, {
                        type: 'scatter',
                        data: {
                            labels: scatterLabels,
                            datasets: [{
                                data: scatterData,
                                backgroundColor: timelineData.reduce((acc, thread) => {
                                    thread.forEach(s => {
                                        acc.push(s.status === 'passed' ? 'rgb(34, 197, 94)' :
                                                s.status === 'failed' ? 'rgb(239, 68, 68)' : 'rgb(250, 204, 21)');
                                    });
                                    return acc;
                                }, [])
                            }]
                        },
                        options: {
                            plugins: {
                                legend: { display: false }
                            }
                        }
                    });
                }
            }, 100);
            
            // Re-initialize when timeline tab is clicked
            document.addEventListener('DOMContentLoaded', () => {
                const timelineTab = document.querySelector('[data-view="timeline"]');
                if (timelineTab) {
                    timelineTab.addEventListener('click', () => {
                        setTimeout(() => {
                            const timelineData = ${CSHtmlReportGenerator.safeJSON(threads)};
                            const workerIds = ${CSHtmlReportGenerator.safeJSON(workerIds)};
                            if (typeof initializeTimelineGantt === 'function') {
                                initializeTimelineGantt(timelineData, workerIds);
                            }
                        }, 100);
                    });
                }
            });
        </script>
        `;
        
        return timelineHTML;
    }

    /**
     * Generate comprehensive failure analysis view
     */
    private static generateFailureAnalysisView(suite: TestSuite, stats: any, terms?: TestTerminology): string {
        // Get test results from CSReporter to access AI data
        const testResults = CSReporter.getResults();

        // Aggregate AI data and generate AI sections
        let aiSectionsHTML = '';
        if (testResults && testResults.length > 0) {
            const aiAggregator = CSAIReportAggregator.getInstance();
            const aiSummary = aiAggregator.aggregateAIData(testResults);

            // Generate AI statistics HTML if there are AI operations
            if (aiSummary.totalOperations > 0) {
                aiSectionsHTML = aiAggregator.generateAIStatsHTML(aiSummary);
            }
        }

        // Page load, response and latency figures only when the run measured them (never made up).
        const measured = CSHtmlReportGenerator.measuredTimings(suite);
        const timingCard = (values: number[], label: string, target: string) => {
            if (!values.length) return '';
            const avg = values.reduce((a, b) => a + b, 0) / values.length;
            return `
            <div class="metric-card">
                <div class="metric-value">${this.formatDuration(avg)}</div>
                <div class="metric-label">${label}</div>
                <div class="metric-target">Average of ${values.length} measurement${values.length === 1 ? '' : 's'} · Target: ${target}</div>
            </div>`;
        };
        const timingCards = timingCard(measured.pageLoad, 'Page Load Time', '&lt; 1000ms')
            + timingCard(measured.response, 'Response Time', '&lt; 200ms')
            + timingCard(measured.latency, 'Network Latency', '&lt; 50ms');
        const performanceMetrics = timingCards ? `
        <div class="performance-grid">${timingCards}
        </div>` : '';

        const failureReasons = stats.failureReasons && stats.failureReasons.length > 0 ? `
        <div class="failure-grid">
            <div class="failure-chart">
                <h3>Failure Categories</h3>
                <canvas id="failure-categories-chart" style="width: 100%; height: 400px; max-width: 600px; margin: 0 auto; display: block;"></canvas>
            </div>
            <div class="failure-chart">
                <h3>Common Failure Reasons</h3>
                <ul class="failure-reasons">
                    ${stats.failureReasons.map((reason: any) => `
                        <li class="failure-reason">
                            <span>${reason.reason}</span>
                            <span class="reason-count">${reason.count}</span>
                        </li>
                    `).join('')}
                </ul>
            </div>
        </div>` : '<div class="info-message">No failures to analyze</div>';

        // Enhanced Speedboard-style performance tables (Playwright 1.57 inspired)
        const performanceTables = stats.performanceMetrics && stats.performanceMetrics.fastest && stats.performanceMetrics.slowest ? `
        <div class="failure-grid">
            <div class="card">
                <div class="card-header">
                    <div class="card-title">🚀 Fastest ${terms?.scenarios || 'Scenarios'}</div>
                </div>
                <div class="card-content">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Scenario</th>
                                <th>Duration</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${stats.performanceMetrics.fastest.slice(0, 5).map((item: any) => `
                                <tr>
                                    <td>${item.name}</td>
                                    <td>${this.formatDuration(item.duration)}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
            <div class="card">
                <div class="card-header">
                    <div class="card-title">🐌 Slowest ${terms?.scenarios || 'Scenarios'}</div>
                </div>
                <div class="card-content">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Scenario</th>
                                <th>Duration</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${stats.performanceMetrics.slowest.slice(0, 5).map((item: any) => `
                                <tr>
                                    <td>${item.name}</td>
                                    <td>${this.formatDuration(item.duration)}</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>

        ${this.generateSpeedboard(stats)}

        ` : '<div class="info-message">Performance metrics will be available after running tests</div>';

        const performanceSummary = `
        <div class="card">
            <div class="card-header">
                <div class="card-title">📊 Performance Summary</div>
            </div>
            <div class="card-content">
                <div class="stats-grid">
                    <div class="metric-card">
                        <div class="metric-value">${this.formatDuration(stats.avgScenarioTime || 0)}</div>
                        <div class="metric-label">Avg ${terms?.scenario || 'Scenario'} Time</div>
                    </div>
                    <div class="metric-card">
                        <div class="metric-value">${this.formatDuration(stats.avgStepTime || 0)}</div>
                        <div class="metric-label">Avg ${terms?.step || 'Step'} Time</div>
                    </div>
                    <div class="metric-card">
                        <div class="metric-value">${stats.totalSteps || 0}</div>
                        <div class="metric-label">Total ${terms?.steps || 'Steps'}</div>
                    </div>
                    <div class="metric-card">
                        <div class="metric-value">${(stats.stepsPerSecond || 0).toFixed(2)}</div>
                        <div class="metric-label">${terms?.steps || 'Steps'}/Second</div>
                    </div>
                </div>
            </div>
        </div>`;

        return `
        <h2>Failure Analysis & Performance Metrics</h2>

        ${aiSectionsHTML ? `
        <div class="ai-operations-section">
            <h3>🤖 AI Operations & Intelligent Analysis</h3>
            ${aiSectionsHTML}
        </div>
        ` : ''}

        ${performanceMetrics}
        ${failureReasons}
        ${performanceTables}
        ${performanceSummary}
        `;
    }

    /**
     * Generate enhanced categories view
     */
    private static generateEnhancedCategoriesView(suite: TestSuite, stats: any, terms?: TestTerminology): string {
        return `
        <h2>Test Categories & Analysis</h2>
        
        <div class="dashboard-grid">
            <div class="card">
                <div class="card-header">
                    <div class="card-title">📊 ${terms?.featureDistribution || 'Feature Distribution'}</div>
                </div>
                <div class="card-content">
                    <canvas id="feature-distribution-chart" style="width: 100%; height: 400px; max-width: 600px; margin: 0 auto; display: block;"></canvas>
                </div>
            </div>
            
            <div class="card">
                <div class="card-header">
                    <div class="card-title">🏷️ Tag Analysis</div>
                </div>
                <div class="card-content">
                    ${stats.tagStats && stats.tagStats.length > 0 ? `
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Tag</th>
                                <th>Count</th>
                                <th>Percentage</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${stats.tagStats.map((tag: any) => `
                                <tr>
                                    <td><span class="status-badge">${tag.tag}</span></td>
                                    <td>${tag.count}</td>
                                    <td>${((tag.count / stats.totalScenarios) * 100).toFixed(1)}%</td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    ` : '<div class="info-message">No tags found in test scenarios</div>'}
                </div>
            </div>
            
            <div class="card">
                <div class="card-header">
                    <div class="card-title">🎯 Test Coverage</div>
                </div>
                <div class="card-content">
                    <div class="stats-grid">
                        <div class="metric-card">
                            <div class="metric-value">${stats.totalFeatures}</div>
                            <div class="metric-label">${terms?.features || 'Features'} Covered</div>
                        </div>
                        <div class="metric-card">
                            <div class="metric-value">${stats.totalScenarios}</div>
                            <div class="metric-label">${terms?.scenarios || 'Scenarios'}</div>
                        </div>
                        <div class="metric-card">
                            <div class="metric-value">${stats.totalSteps}</div>
                            <div class="metric-label">${terms?.steps || 'Steps'}</div>
                        </div>
                        <div class="metric-card">
                            <div class="metric-value">${stats.passRate}%</div>
                            <div class="metric-label">Coverage Rate</div>
                        </div>
                    </div>
                </div>
            </div>
            
            <div class="card">
                <div class="card-header">
                    <div class="card-title">📈 Quality Metrics</div>
                </div>
                <div class="card-content">
                    <div class="stats-grid">
                        <div class="metric-card">
                            <div class="metric-value text-success">${stats.stabilityScore}%</div>
                            <div class="metric-label">Stability Score</div>
                        </div>
                        <div class="metric-card">
                            <div class="metric-value text-info">${stats.passRate}%</div>
                            <div class="metric-label">Pass Rate</div>
                        </div>
                        <div class="metric-card">
                            <div class="metric-value text-warning">${((stats.failedScenarios / stats.totalScenarios) * 100).toFixed(1)}%</div>
                            <div class="metric-label">Failure Rate</div>
                        </div>
                        <div class="metric-card">
                            <div class="metric-value text-info">${this.formatDuration(stats.avgScenarioTime)}</div>
                            <div class="metric-label">Avg Duration</div>
                        </div>
                    </div>
                </div>
            </div>
        </div>`;
    }

    /**
     * Generate enhanced environment view with beautiful categorization
     */
    private static generateEnhancedEnvironmentView(environment: any): string {
        return `
        <h2>Environment Details</h2>
        
        <div class="env-section">
            <div class="env-section-title">
                💻 System Information
            </div>
            <table class="env-table">
                <tr><th>Operating System:</th><td>${environment.system.os}</td></tr>
                <tr><th>OS Version:</th><td>${environment.system.osVersion}</td></tr>
                <tr><th>Platform:</th><td>${environment.system.platform}</td></tr>
                <tr><th>CPU Architecture:</th><td>${environment.system.arch}</td></tr>
                <tr><th>CPU Model:</th><td>${environment.system.cpuModel}</td></tr>
                <tr><th>CPU Cores:</th><td>${environment.system.cpuCores}</td></tr>
                <tr><th>Total Memory:</th><td>${environment.system.totalMemory}</td></tr>
                <tr><th>Free Memory:</th><td>${environment.system.freeMemory}</td></tr>
            </table>
        </div>

        <div class="env-section">
            <div class="env-section-title">
                🧪 Test Configuration
            </div>
            <table class="env-table">
                <tr><th>Test Environment:</th><td>${environment.test.environment}</td></tr>
                <tr><th>Base URL:</th><td>${environment.test.baseUrl}</td></tr>
                <tr><th>API Base URL:</th><td>${environment.test.apiBaseUrl}</td></tr>
                <tr><th>Browser:</th><td>${environment.test.browser}</td></tr>
                <tr><th>Browser Version:</th><td>${environment.test.browserVersion}</td></tr>
                <tr><th>Headless Mode:</th><td>${environment.test.headless}</td></tr>
                <tr><th>Screenshot Mode:</th><td>${environment.test.screenshotMode}</td></tr>
                <tr><th>Video Recording:</th><td>${environment.test.videoRecording}</td></tr>
            </table>
        </div>

        <div class="env-section">
            <div class="env-section-title">
                ⚙️ Execution Settings
            </div>
            <table class="env-table">
                <tr><th>Parallel Execution:</th><td>${environment.execution.parallel}</td></tr>
                <tr><th>Max Workers:</th><td>${environment.execution.maxWorkers}</td></tr>
                <tr><th>Test Timeout:</th><td>${environment.execution.timeout}</td></tr>
                <tr><th>Network Recording:</th><td>${environment.execution.networkRecording}</td></tr>
            </table>
        </div>

        <div class="env-section">
            <div class="env-section-title">
                🔧 Runtime Information
            </div>
            <table class="env-table">
                <tr><th>Node Version:</th><td>${environment.runtime.nodeVersion}</td></tr>
                <tr><th>Playwright Version:</th><td>${environment.runtime.playwrightVersion}</td></tr>
                <tr><th>Hostname:</th><td>${environment.system.hostname}</td></tr>
                <tr><th>User:</th><td>${environment.system.user}</td></tr>
                <tr><th>Home Directory:</th><td>${environment.system.homeDir}</td></tr>
                <tr><th>Report Generated:</th><td>${environment.runtime.reportGenerated}</td></tr>
                <tr><th>Time Zone:</th><td>${environment.runtime.timezone}</td></tr>
            </table>
        </div>`;
    }

    /**
     * Generate enhanced artifacts view with better alignment
     */
    private static generateEnhancedArtifactsView(artifacts: Artifacts): string {
        const generateArtifactCard = (title: string, icon: string, artifactList: Artifact[], color: string) => `
            <div class="card">
                <div class="card-header" style="background: ${color}; color: white;">
                    <div class="card-title" style="color: #ffffff;">${icon} ${title} (${(artifactList || []).length})</div>
                </div>
                <div class="card-content">
                    <div class="artifact-list">
                        ${artifactList && artifactList.length > 0 ?
                            artifactList.map(artifact => `
                                <div class="artifact-item">
                                    <a href="${artifact.path}" target="_blank" class="artifact-name">
                                        ${artifact.name}
                                    </a>
                                    <span class="artifact-size">(${this.formatFileSize(artifact.size)})</span>
                                </div>
                            `).join('') :
                            '<div class="text-muted text-center">No artifacts available</div>'
                        }
                    </div>
                </div>
            </div>
        `;

        return `
        <h2>Test Artifacts</h2>

        <div class="artifacts-grid">
            ${generateArtifactCard('Screenshots', '📷', artifacts?.screenshots || [], '#047857')}
            ${generateArtifactCard('Videos', '🎥', artifacts?.videos || [], '#1d4ed8')}
            ${generateArtifactCard('HAR Files', '🌐', artifacts?.har || [], '#b45309')}
            ${generateArtifactCard('Traces', '🔍', artifacts?.traces || [], '#b91c1c')}
            ${generateArtifactCard('Console Logs', '📝', artifacts?.consoleLogs || [], '#4b5563')}
        </div>`;
    }

    /**
     * Generate footer
     */
    private static generateFooter(): string {
        return `
        <footer class="footer">
            <div class="footer-content">
                <p>
                    Generated by <strong>CS Playwright Test Automation Framework v2.0</strong> |
                    ${new Date().toLocaleString()} |
                    <a href="#" onclick="window.print()" style="color: var(--brand-text); text-decoration: none;">🖨️ Print Report</a> |
                    <a href="report-data.json" download style="color: var(--brand-text); text-decoration: none;">💾 Export JSON</a>
                </p>
            </div>
        </footer>`;
    }

    /**
     * Generate enhanced JavaScript with all functionality
     */
    /** Safely embed JSON inside an HTML <script> block — prevents </script> from breaking HTML */
    private static safeJSON(data: any): string {
        return JSON.stringify(data ?? null)
            .replace(/<\//g, '<\\/');
    }

    private static generateEnhancedJavaScript(suite: TestSuite, stats: any, artifacts: Artifacts, history: ExecutionHistory[], terms?: TestTerminology): string {
        // Generate timeline data here for use in JavaScript
        const scenarios = suite.scenarios || [];
        const startTime = suite.startTime ? new Date(suite.startTime).getTime() : Date.now();

        // Group scenarios by actual worker ID (same logic as generateTimelineView)
        const workerMap = new Map<number, any[]>();

        scenarios.forEach((scenario: any, index) => {
            const scenarioStart = scenario.startTime ? new Date(scenario.startTime).getTime() : startTime + (index * 1000);
            const scenarioEnd = scenario.endTime ? new Date(scenario.endTime).getTime() : scenarioStart + (scenario.duration || 1000);

            // Use actual workerId if available, otherwise default to 1
            const workerId = scenario.workerId || 1;

            if (!workerMap.has(workerId)) {
                workerMap.set(workerId, []);
            }

            workerMap.get(workerId)!.push({
                name: scenario.name,
                feature: scenario.feature || 'Unknown',
                status: scenario.status,
                startTime: scenarioStart,
                endTime: scenarioEnd,
                duration: scenario.duration || (scenarioEnd - scenarioStart),
                workerId: workerId
            });
        });

        // Convert map to array for display (sorted by worker ID)
        const workerEntries = Array.from(workerMap.entries())
            .sort((a, b) => a[0] - b[0]);
        const threads = workerEntries.map(entry => entry[1]);
        const workerIds = workerEntries.map(entry => entry[0]);
        return `
        // v1.40.0: dayjs plugin registrations removed — the library was
        // a CDN dependency loaded for no functional purpose (no caller
        // ever invoked the registered plugins).

        // Custom charts are ready to use

        // Global variables
        let charts = {};

        // Navigation functionality
        document.querySelectorAll('.nav-item').forEach(item => {
            item.addEventListener('click', function() {
                const viewName = this.dataset.view;

                // Update active nav
                document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
                this.classList.add('active');

                // Update active view
                document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
                const targetView = document.getElementById(viewName + '-view');
                if (targetView) {
                    targetView.classList.add('active');
                } else {
                    console.error('View not found:', viewName + '-view');
                }

                // Initialize charts for the active view
                setTimeout(() => initializeChartsForView(viewName), 100);
            });
        });

        // Re-render charts when the colour theme changes so canvas charts
        // (which bake their palette at draw time) pick up dark/light colours.
        window.addEventListener('cs-theme-changed', function() {
            setTimeout(() => { try { initializeChartsForView(currentChartView); } catch(e) {} }, 60);
        });
        // In "auto" mode the theme toggle re-applies on system changes and sends cs-theme-changed.

        // Initialize charts based on active view
        let currentChartView = 'dashboard';
        function initializeChartsForView(viewName) {
            try {
                currentChartView = viewName;
                // Clear existing charts when switching views
                Object.keys(charts).forEach(key => {
                    try { if (charts[key] && charts[key].destroy) charts[key].destroy(); } catch(e) {}
                });
                charts = {};

                if (viewName === 'dashboard') {
                    initializeDashboardCharts();
                } else if (viewName === 'timeline') {
                    // Initialize timeline Gantt chart
                    const timelineData = ${CSHtmlReportGenerator.safeJSON(threads)};
                    const workerIds = ${CSHtmlReportGenerator.safeJSON(workerIds)};
                    setTimeout(() => {
                        try { initializeTimelineGantt(timelineData, workerIds); } catch(e) { console.error('Timeline init error:', e); }
                    }, 200);
                } else if (viewName === 'failure-analysis') {
                    initializeFailureAnalysisCharts();
                } else if (viewName === 'categories') {
                    initializeCategoryCharts();
                }
            } catch(e) { console.error('Chart view init error:', e); }
        }

        // Dashboard charts initialization
        function initializeTimelineGantt(timelineData, workerIds) {
            const canvas = document.getElementById('timeline-gantt-chart');
            if (!canvas || !timelineData || timelineData.length === 0) {
                console.log('Timeline chart initialization failed:', {
                    canvas: !!canvas,
                    data: !!timelineData,
                    dataLength: timelineData ? timelineData.length : 0
                });
                return;
            }

            const ctx = canvas.getContext('2d');

            // Ensure canvas has valid dimensions
            const rect = canvas.getBoundingClientRect();
            let canvasWidth = rect.width || canvas.offsetWidth || 1200;
            let canvasHeight = rect.height || canvas.offsetHeight || 400;

            // Fallback to default dimensions if still invalid
            if (canvasWidth <= 0) canvasWidth = 1200;
            if (canvasHeight <= 0) canvasHeight = 400;

            // Set canvas dimensions without devicePixelRatio scaling to avoid issues
            canvas.width = canvasWidth;
            canvas.height = canvasHeight;
            canvas.style.width = canvasWidth + 'px';
            canvas.style.height = canvasHeight + 'px';

            console.log('Canvas dimensions set:', { width: canvasWidth, height: canvasHeight });
            const colors = {
                'passed': '#10b981',
                'failed': '#ef4444',
                'skipped': '#f59e0b'
            };

            // Theme-aware colours (canvas can't use CSS vars directly, so read
            // them at draw time — this flips the timeline to dark correctly).
            const _tcs = getComputedStyle(document.documentElement);
            const tlSurface = _tcs.getPropertyValue('--card-bg').trim() || '#ffffff';
            const tlBorder  = _tcs.getPropertyValue('--border').trim() || '#e5e7eb';
            const tlText    = _tcs.getPropertyValue('--text-primary').trim() || '#1f2937';
            const tlMuted   = _tcs.getPropertyValue('--text-secondary').trim() || '#6b7280';

            // Find min and max times
            let minTime = Infinity;
            let maxTime = -Infinity;
            
            timelineData.forEach(thread => {
                thread.forEach(scenario => {
                    minTime = Math.min(minTime, scenario.startTime);
                    maxTime = Math.max(maxTime, scenario.endTime);
                });
            });
            
            const totalDuration = maxTime - minTime;
            const chartWidth = canvasWidth;
            const chartHeight = canvasHeight;
            const barHeight = 30; // Reduced from 40
            const barGap = 8;     // Reduced from 10
            const leftMargin = 80;  // Reduced from 100
            const rightMargin = 30; // Reduced from 50
            const topMargin = 30;   // Added top margin

            // Debug log
            console.log('Timeline data:', {
                threads: timelineData.length,
                totalScenarios: timelineData.reduce((acc, thread) => acc + thread.length, 0),
                minTime: new Date(minTime).toISOString(),
                maxTime: new Date(maxTime).toISOString(),
                totalDuration: totalDuration
            });
            
            // Clear canvas and add background
            ctx.clearRect(0, 0, chartWidth, chartHeight);

            // Draw themed background (flips to dark surface in dark mode)
            ctx.fillStyle = tlSurface;
            ctx.fillRect(0, 0, chartWidth, chartHeight);

            // Draw border
            ctx.strokeStyle = tlBorder;
            ctx.lineWidth = 1;
            ctx.strokeRect(0, 0, chartWidth, chartHeight);

            // Draw chart title
            ctx.fillStyle = tlText;
            ctx.font = 'bold 14px Arial';
            ctx.textAlign = 'center';
            ctx.fillText('Test Execution Timeline', chartWidth / 2, 15);

            // Check if we have valid time range
            if (!isFinite(minTime) || !isFinite(maxTime) || totalDuration <= 0) {
                ctx.fillStyle = tlMuted;
                ctx.font = '14px Arial';
                ctx.textAlign = 'center';
                ctx.fillText('No timeline data available', chartWidth / 2, chartHeight / 2);
                return;
            }

            // Draw thread labels and scenarios
            timelineData.forEach((thread, threadIndex) => {
                const y = topMargin + threadIndex * (barHeight + barGap);

                // Draw thread label with better font
                ctx.fillStyle = tlText;
                ctx.font = '11px Arial';
                ctx.textAlign = 'right';
                // Use actual worker ID from workerIds array
                const workerId = workerIds && workerIds[threadIndex] ? workerIds[threadIndex] : (threadIndex + 1);
                ctx.fillText('Worker ' + workerId, leftMargin - 10, y + barHeight / 2 + 5);
                
                // Draw scenarios in thread
                thread.forEach(scenario => {
                    const x = leftMargin + ((scenario.startTime - minTime) / totalDuration) * (chartWidth - leftMargin - rightMargin);
                    const width = (scenario.duration / totalDuration) * (chartWidth - leftMargin - rightMargin);
                    
                    // Draw scenario bar
                    ctx.fillStyle = colors[scenario.status] || '#999';
                    ctx.fillRect(x, y, width, barHeight);

                    // Add border to make bars more visible
                    ctx.strokeStyle = '#fff';
                    ctx.lineWidth = 1;
                    ctx.strokeRect(x, y, width, barHeight);

                    // Draw scenario name horizontally inside the bar
                    if (width > 30) {
                        ctx.save();
                        ctx.fillStyle = '#fff';
                        ctx.font = 'bold 11px Arial';
                        ctx.textAlign = 'left';
                        ctx.textBaseline = 'middle';

                        // Calculate max text width
                        const maxTextWidth = width - 10;
                        let text = scenario.name;

                        // Truncate text if needed
                        const metrics = ctx.measureText(text);
                        if (metrics.width > maxTextWidth) {
                            while (ctx.measureText(text + '...').width > maxTextWidth && text.length > 0) {
                                text = text.substring(0, text.length - 1);
                            }
                            text = text + '...';
                        }

                        // Draw text with shadow for better visibility
                        ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
                        ctx.shadowBlur = 2;
                        ctx.fillText(text, x + 5, y + barHeight / 2);
                        ctx.restore();
                    }
                });
            });
            
            // Draw time axis
            ctx.strokeStyle = tlBorder;
            ctx.beginPath();
            ctx.moveTo(leftMargin, chartHeight - 30);
            ctx.lineTo(chartWidth - rightMargin, chartHeight - 30);
            ctx.stroke();

            // Draw time labels: the start as a clock time, then the time since the start
            // (+0.8s, +1.6s …), so a short run does not repeat the same clock second.
            const timePoints = 5;
            const elapsed = (ms) => ms < 1000 ? '+' + Math.round(ms) + ' ms'
                : ms < 60000 ? '+' + (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's'
                : '+' + Math.floor(ms / 60000) + 'm ' + String(Math.round((ms % 60000) / 1000)).padStart(2, '0') + 's';
            let lastTimeLabel = '';
            for (let i = 0; i <= timePoints; i++) {
                const x = leftMargin + (i / timePoints) * (chartWidth - leftMargin - rightMargin);
                const time = minTime + (i / timePoints) * totalDuration;

                ctx.strokeStyle = tlBorder;
                ctx.beginPath();
                ctx.moveTo(x, chartHeight - 35);
                ctx.lineTo(x, chartHeight - 25);
                ctx.stroke();

                ctx.fillStyle = tlMuted;
                ctx.font = '10px Arial';
                ctx.textAlign = 'center';
                const timeLabel = i === 0 ? new Date(time).toLocaleTimeString() : elapsed(time - minTime);
                if (timeLabel === lastTimeLabel) continue;
                lastTimeLabel = timeLabel;
                ctx.fillText(timeLabel, x, chartHeight - 10);
            }
        }

        function initializeDashboardCharts() {
          try {
            // Test Duration Distribution Chart
            const statusCtx = document.getElementById('status-chart');
            if (statusCtx && !charts.status) {
                // Categorize tests by duration
                const scenarios = ${CSHtmlReportGenerator.safeJSON(suite.scenarios.map(s => ({
                    duration: s.duration || 0,
                    name: s.name
                })))};

                // Define duration categories (in milliseconds)
                const categories = {
                    'Fast (<5s)': 0,
                    'Medium (5-15s)': 0,
                    'Slow (15-30s)': 0,
                    'Very Slow (>30s)': 0
                };

                // Categorize each test
                scenarios.forEach(scenario => {
                    const duration = scenario.duration;
                    if (duration < 5000) {
                        categories['Fast (<5s)']++;
                    } else if (duration < 15000) {
                        categories['Medium (5-15s)']++;
                    } else if (duration < 30000) {
                        categories['Slow (15-30s)']++;
                    } else {
                        categories['Very Slow (>30s)']++;
                    }
                });

                charts.status = new CSChart(statusCtx, {
                    type: 'bar',
                    data: {
                        labels: Object.keys(categories),
                        datasets: [{
                            label: 'Number of Tests',
                            data: Object.values(categories),
                            backgroundColor: [
                                '#10b981', // Fast - green
                                '#3b82f6', // Medium - blue
                                '#f59e0b', // Slow - yellow
                                '#ef4444'  // Very Slow - red
                            ],
                            borderWidth: 1,
                            borderColor: '#e5e7eb'
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        scales: {
                            y: {
                                beginAtZero: true,
                                ticks: {
                                    stepSize: 1,
                                    precision: 0
                                },
                                title: {
                                    display: true,
                                    text: 'Number of Tests'
                                }
                            },
                            x: {
                                title: {
                                    display: true,
                                    text: 'Duration Category'
                                }
                            }
                        },
                        plugins: {
                            legend: {
                                display: false
                            },
                            tooltip: {
                                callbacks: {
                                    label: function(context) {
                                        const total = scenarios.length;
                                        // Robust value extraction for different chart contexts
                                        let value = context.parsed?.y ?? context.raw ?? context.formattedValue;

                                        // Fallback: Get from dataset directly
                                        if (value === undefined || value === null) {
                                            value = context.dataset.data[context.dataIndex];
                                        }

                                        // Final fallback to 0
                                        value = value ?? 0;

                                        const percentage = total > 0 ? ((value / total) * 100).toFixed(1) : '0.0';
                                        return 'Tests: ' + value + ' (' + percentage + '%)';
                                    }
                                }
                            },
                            datalabels: {
                                anchor: 'end',
                                align: 'end',
                                color: '#374151',
                                font: {
                                    weight: 'bold',
                                    size: 12
                                },
                                formatter: function(value) {
                                    return value > 0 ? value : '';
                                }
                            }
                        }
                    }
                });
            }

            // Test Execution Summary Chart (replacing heatmap)
            const summaryCtx = document.getElementById('heatmap-chart');
            if (summaryCtx && !charts.summary) {
                // Group scenarios for comprehensive summary
                const scenarios = ${CSHtmlReportGenerator.safeJSON(suite.scenarios.map(s => ({
                    name: s.name,
                    duration: s.duration || 0,
                    status: s.status,
                    startTime: s.startTime
                })))};

                // Create pass/fail distribution with timing
                const passedTests = scenarios.filter(s => s.status === 'passed');
                const failedTests = scenarios.filter(s => s.status === 'failed');
                const skippedTests = scenarios.filter(s => s.status === 'skipped');

                // Create a clearer summary with just test counts and pass rate
                const totalTests = scenarios.length;
                const passRate = totalTests > 0 ? Math.round((passedTests.length / totalTests) * 100) : 0;

                charts.summary = new CSChart(summaryCtx, {
                    type: 'doughnut',
                    data: {
                        labels: ['Passed', 'Failed', 'Skipped'],
                        datasets: [{
                            data: [passedTests.length, failedTests.length, skippedTests.length],
                            backgroundColor: ['#10b981', '#ef4444', '#f59e0b'],
                            borderWidth: 2,
                            borderColor: '#fff'
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        plugins: {
                            legend: {
                                position: 'right',
                                labels: {
                                    generateLabels: function(chart) {
                                        const data = chart.data;
                                        const datasets = chart.data.datasets;
                                        const labels = data.labels;

                                        return labels.map((label, i) => {
                                            const value = datasets[0].data[i];
                                            const percentage = totalTests > 0 ? Math.round((value / totalTests) * 100) : 0;
                                            return {
                                                text: label + ': ' + value + ' (' + percentage + '%)',
                                                fillStyle: datasets[0].backgroundColor[i],
                                                hidden: false,
                                                index: i
                                            };
                                        });
                                    }
                                }
                            },
                            datalabels: {
                                display: true,
                                color: '#fff',
                                font: {
                                    size: 16,
                                    weight: 'bold'
                                },
                                formatter: function(value, context) {
                                    const percentage = totalTests > 0 ? Math.round((value / totalTests) * 100) : 0;
                                    return value > 0 ? value + '\\n(' + percentage + '%)' : '';
                                }
                            },
                            title: {
                                display: true,
                                text: 'Pass Rate: ' + passRate + '%',
                                font: {
                                    size: 14,
                                    weight: 'bold'
                                },
                                color: passRate >= 80 ? '#10b981' : passRate >= 50 ? '#f59e0b' : '#ef4444'
                            }
                        }
                    }
                });
            }

            // Feature Performance Chart
            const featureCtx = document.getElementById('feature-chart');
            if (featureCtx && !charts.feature) {
                const featureData = ${CSHtmlReportGenerator.safeJSON((stats.featureStats || []).slice(0, 10))};
                charts.feature = new CSChart(featureCtx, {
                    type: 'bar',
                    data: {
                        labels: featureData.map(f => f.name.substring(0, 20) + '...'),
                        datasets: [
                            {
                                label: 'Passed',
                                data: featureData.map(f => f.passed),
                                backgroundColor: '#10b981'
                            },
                            {
                                label: 'Failed',
                                data: featureData.map(f => f.failed),
                                backgroundColor: '#ef4444'
                            }
                        ]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        scales: {
                            x: {
                                stacked: true
                            },
                            y: {
                                stacked: true
                            }
                        },
                        plugins: {
                            legend: {
                                position: 'right'
                            }
                        }
                    }
                });
            }

            // Execution Trend Chart (Last 7 Days)
            const trendCtx = document.getElementById('trend-chart');
            console.log('[Trend Chart] Canvas element:', trendCtx);
            console.log('[Trend Chart] CSChart available:', typeof CSChart);
            console.log('[Trend Chart] History data:', ${CSHtmlReportGenerator.safeJSON(history)});

            if (trendCtx && !charts.trend) {
                // Use the LATEST history entry's date as reference to avoid timezone issues
                const historyData = ${CSHtmlReportGenerator.safeJSON(history)};
                const latestEntry = historyData[historyData.length - 1];

                // If no history, use current date, otherwise use latest entry's date
                const referenceDate = latestEntry ? latestEntry.date : new Date().toISOString().split('T')[0];

                const last7Days = [];
                const trendValues = [];

                for (let i = 6; i >= 0; i--) {
                    // Parse reference date and subtract days
                    const [year, month, day] = referenceDate.split('-').map(Number);
                    const targetDate = new Date(year, month - 1, day - i);

                    // TIMEZONE FIX: Don't use toISOString() as it converts to UTC and can shift dates
                    // Build date string directly from the Date components in local timezone
                    const dateStr = \`\${targetDate.getFullYear()}-\${String(targetDate.getMonth() + 1).padStart(2, '0')}-\${String(targetDate.getDate()).padStart(2, '0')}\`;
                    last7Days.push(targetDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));

                    // MULTIPLE EXECUTIONS FIX: Find ALL matching history entries for this date
                    // (there can be multiple executions per day)
                    const dayEntries = historyData.filter(h => h.date === dateStr);

                    // Use the LAST execution of the day (most recent timestamp). A day without a run is
                    // left out of the chart: drawn as 0 % it would look like a day of failures.
                    const historyEntry = dayEntries.length > 0 ? dayEntries[dayEntries.length - 1] : null;
                    if (!historyEntry) { last7Days.pop(); continue; }
                    const passRate = Number(historyEntry.passRate) || 0;
                    trendValues.push(passRate);

                    // Debug: log what we're searching for
                    console.log(\`[Trend] Day \${i}: dateStr=\${dateStr}, found=\${dayEntries.length} executions, passRate=\${passRate}\`);
                }

                console.log('[Trend Chart] Labels:', last7Days);
                console.log('[Trend Chart] Values:', trendValues);
                console.log('[Trend Chart] Max value:', Math.max(...trendValues));
                console.log('[Trend Chart] Non-zero values:', trendValues.filter(v => v > 0).length);

                if (!trendValues.length) {
                    trendCtx.insertAdjacentHTML('afterend', '<div class="chart-empty" style="padding:24px;text-align:center;color:var(--text-secondary)">No runs in the last 7 days.</div>');
                    trendCtx.style.display = 'none';
                } else try {
                    charts.trend = new CSChart(trendCtx, {
                        type: 'line',
                        data: {
                            labels: last7Days,
                            datasets: [{
                                label: 'Pass rate (%)',
                                data: trendValues,
                                borderColor: '#93186C',
                                backgroundColor: 'rgba(147, 24, 108, 0.1)',
                                tension: 0.4,
                                fill: true,
                                borderWidth: 2
                            }]
                        },
                        options: {
                            responsive: true,
                            maintainAspectRatio: false,
                            // The line is the pass rate: a 0–100 % axis with its name.
                            scales: { y: { max: 100, suffix: '%', title: { text: 'Pass rate' } } },
                            plugins: {
                                legend: { display: false },
                                datalabels: { display: true }
                            }
                        }
                    });
                    console.log('[Trend Chart] Chart created successfully');
                } catch (error) {
                    console.error('[Trend Chart] Error creating chart:', error);
                }

                // Remove duplicate chart creation - already created above
            } else {
                console.log('[Trend Chart] Skipped - element not found or chart already exists');
            }

            // Tag Distribution Chart - Only for dashboard view
            const tagCtx = document.getElementById('tag-chart');
            if (tagCtx && !charts.tag && document.getElementById('dashboard-view').classList.contains('active')) {
                const tagData = ${CSHtmlReportGenerator.safeJSON((stats.tagStats || []).slice(0, 10))};
                charts.tag = new CSChart(tagCtx, {
                    type: 'bar',
                    data: {
                        labels: tagData.map(t => t.tag),
                        datasets: [{
                            label: 'Usage Count',
                            data: tagData.map(t => t.count),
                            backgroundColor: (getComputedStyle(document.documentElement).getPropertyValue('--chart-bar').trim() || '${this.brandColor}'),
                            borderRadius: 4
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        plugins: {
                            legend: {
                                display: false
                            }
                        },
                        scales: {
                            y: {
                                beginAtZero: true
                            }
                        }
                    }
                });
            }
          } catch(e) { console.error('Dashboard charts init error:', e); }
        }

        // Failure Analysis charts
        function initializeFailureAnalysisCharts() { try {
            const failureCategoriesCtx = document.getElementById('failure-categories-chart');
            if (failureCategoriesCtx && !charts.failureCategories) {
                const failureData = ${CSHtmlReportGenerator.safeJSON(stats.failureReasons || [])};
                if (failureData && failureData.length > 0) {
                    charts.failureCategories = new CSChart(failureCategoriesCtx, {
                    type: 'pie',
                    data: {
                        labels: failureData.map(f => f.reason),
                        datasets: [{
                            data: failureData.map(f => f.count),
                            backgroundColor: [
                                '#ef4444', '#f59e0b', '#10b981', '#3b82f6', 
                                '#8b5cf6', '#f97316', '#06b6d4', '#84cc16'
                            ]
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        plugins: {
                            legend: {
                                position: 'right',
                                labels: {
                                    padding: 20,
                                    usePointStyle: true
                                }
                            }
                        }
                    }
                });
                }
            }
        } catch(e) { console.error('Failure analysis charts init error:', e); } }

        // Category charts
        function initializeCategoryCharts() { try {
            const featureDistCtx = document.getElementById('feature-distribution-chart');
            if (featureDistCtx && !charts.featureDistribution) {
                const featureData = ${CSHtmlReportGenerator.safeJSON((stats.featureStats || []).slice(0, 8))};
                charts.featureDistribution = new CSChart(featureDistCtx, {
                    type: 'doughnut',
                    data: {
                        labels: featureData.map(f => f.name),
                        datasets: [{
                            data: featureData.map(f => f.total),
                            backgroundColor: [
                                '#ef4444', '#f59e0b', '#10b981', '#3b82f6',
                                '#8b5cf6', '#f97316', '#06b6d4', '#84cc16'
                            ]
                        }]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        plugins: {
                            legend: {
                                position: 'right',
                                labels: {
                                    padding: 20,
                                    usePointStyle: true
                                }
                            }
                        }
                    }
                });
            }
        } catch(e) { console.error('Category charts init error:', e); } }

        // Hierarchical view toggle functions
        function toggleFeature(element) {
            const scenarios = element.nextElementSibling;
            const icon = element.querySelector('.toggle-icon');
            
            if (scenarios.classList.contains('expanded')) {
                scenarios.classList.remove('expanded');
                icon.textContent = '▶';
                icon.classList.remove('expanded');
            } else {
                scenarios.classList.add('expanded');
                icon.textContent = '▼';
                icon.classList.add('expanded');
            }
        }

        function toggleScenario(element) {
            const steps = element.nextElementSibling;
            const icon = element.querySelector('.toggle-icon');
            
            if (steps.classList.contains('expanded')) {
                steps.classList.remove('expanded');
                icon.textContent = '▶';
                icon.classList.remove('expanded');
            } else {
                steps.classList.add('expanded');
                icon.textContent = '▼';
                icon.classList.add('expanded');
            }
        }

        function toggleStep(element) {
            const details = element.nextElementSibling;
            const icon = element.querySelector('.toggle-icon');

            if (details.classList.contains('expanded')) {
                details.classList.remove('expanded');
                icon.textContent = '▶';
                icon.classList.remove('expanded');
            } else {
                details.classList.add('expanded');
                icon.textContent = '▼';
                icon.classList.add('expanded');
            }
        }

        function toggleAttachment(attachId) {
            const content = document.getElementById(attachId);
            if (content) {
                const header = content.previousElementSibling;
                const icon = header ? header.querySelector('.toggle-icon') : null;
                if (content.style.display === 'none' || !content.style.display) {
                    content.style.display = 'block';
                    if (icon) icon.textContent = '▼';
                } else {
                    content.style.display = 'none';
                    if (icon) icon.textContent = '▶';
                }
            }
        }

        function toggleAllColumns(scenarioId) {
            const allColumns = document.getElementById('all-columns-' + scenarioId);
            const usedColumns = document.getElementById('used-columns-' + scenarioId);
            const toggleBtn = document.getElementById('toggle-btn-' + scenarioId);

            if (allColumns && usedColumns && toggleBtn) {
                if (allColumns.style.display === 'none' || !allColumns.style.display) {
                    allColumns.style.display = 'block';
                    usedColumns.style.display = 'none';
                    toggleBtn.textContent = 'Show Used Only';
                } else {
                    allColumns.style.display = 'none';
                    usedColumns.style.display = 'block';
                    toggleBtn.textContent = 'Show All Columns';
                }
            }
        }

        function showStepTab(tabElement, tabId) {
            // Find the parent step-details container
            const stepDetails = tabElement.closest('.step-details');
            if (!stepDetails) return;

            // Remove active class from all tabs in this step. Clear any inline
            // colour/border so the theme-aware .step-tab / .step-tab.active CSS
            // governs — hardcoded colours here made the tabs invisible in dark mode.
            stepDetails.querySelectorAll('.step-tab').forEach(tab => {
                tab.classList.remove('active');
                tab.style.borderBottom = '';
                tab.style.color = '';
            });

            // Activate the clicked tab — its colour + underline come from the
            // CSS tokens (--brand-text), which are readable in both themes.
            tabElement.classList.add('active');
            tabElement.style.borderBottom = '';
            tabElement.style.color = '';

            // Hide all tab panes in this step
            stepDetails.querySelectorAll('.step-tab-pane').forEach(pane => {
                pane.classList.remove('active');
                pane.style.display = 'none';
            });

            // Show the selected tab pane
            const targetPane = stepDetails.querySelector('#' + tabId);
            if (targetPane) {
                targetPane.classList.add('active');
                targetPane.style.display = 'block';
            }
        }

        // Annotated video player: click timeline step to seek video
        document.querySelectorAll('.tl-step').forEach(function(el) {
            el.addEventListener('click', function() {
                var player = el.closest('.annotated-video-player');
                if (!player) return;
                var video = player.querySelector('video');
                if (!video) return;
                video.currentTime = parseFloat(el.dataset.time) || 0;
                video.play();
            });
            el.addEventListener('mouseenter', function() {
                var player = el.closest('.annotated-video-player');
                if (!player) return;
                var detail = player.querySelector('.step-timeline-detail');
                if (detail) detail.textContent = el.getAttribute('title') || '';
            });
            el.addEventListener('mouseleave', function() {
                var player = el.closest('.annotated-video-player');
                if (!player) return;
                var detail = player.querySelector('.step-timeline-detail');
                if (detail) detail.textContent = '';
            });
        });

        // Screenshot modal functionality
        function showScreenshotModal(imageSrc) {
            const modal = document.getElementById('screenshot-modal');
            const img = document.getElementById('screenshot-img');
            img.src = imageSrc;
            modal.style.display = 'block';
        }

        // Modal close functionality
        document.querySelectorAll('.modal-close').forEach(closeBtn => {
            closeBtn.addEventListener('click', function() {
                this.closest('.modal').style.display = 'none';
            });
        });

        // Click outside modal to close
        window.addEventListener('click', function(event) {
            if (event.target.classList.contains('modal')) {
                event.target.style.display = 'none';
            }
        });
        ${generateModalA11yJS()}
        ${generateKeyboardNavJS()}
        ${generateThemeToggleJS()}
        ${generateHamburgerJS()}
        ${generateVirtualScrollJS()}

        // v1.43.3 — Tests-tab filter chips + search (combined)
        (function setupTestsFilter() {
            const searchBox  = document.getElementById('test-search');
            const chips      = document.querySelectorAll('.cs-tests-chip');
            const emptyMsg   = document.getElementById('cs-tests-empty');
            if (!searchBox && chips.length === 0) return;

            let activeStatus = 'all';
            let searchTerm   = '';

            function applyFilters() {
                let totalVisible = 0;
                document.querySelectorAll('.feature-item').forEach(function (feature) {
                    const scenarios = feature.querySelectorAll('.scenario-item');
                    let visibleInFeature = 0;
                    scenarios.forEach(function (sc) {
                        const status = sc.getAttribute('data-status') || '';
                        const name   = sc.getAttribute('data-name') || '';
                        const statusOk = (activeStatus === 'all') || (status === activeStatus);
                        const searchOk = !searchTerm || name.indexOf(searchTerm) !== -1;
                        if (statusOk && searchOk) {
                            sc.style.display = '';
                            visibleInFeature++;
                            totalVisible++;
                        } else {
                            sc.style.display = 'none';
                        }
                    });
                    feature.style.display = visibleInFeature > 0 ? '' : 'none';
                });
                if (emptyMsg) emptyMsg.hidden = totalVisible !== 0;
            }

            chips.forEach(function (chip) {
                chip.addEventListener('click', function () {
                    chips.forEach(function (c) {
                        c.classList.remove('cs-tests-chip--active');
                        c.setAttribute('aria-pressed', 'false');
                    });
                    chip.classList.add('cs-tests-chip--active');
                    chip.setAttribute('aria-pressed', 'true');
                    activeStatus = chip.getAttribute('data-filter') || 'all';
                    applyFilters();
                });
            });

            if (searchBox) {
                let t = null;
                searchBox.addEventListener('input', function () {
                    if (t) clearTimeout(t);
                    const v = this.value;
                    t = setTimeout(function () {
                        searchTerm = String(v || '').toLowerCase().trim();
                        applyFilters();
                    }, 120);
                });
            }
        })();

        // Render custom test execution heat map
        function renderTestExecutionHeatMap(canvas, scenarios) {
            if (!scenarios || scenarios.length === 0) return;

            const ctx = canvas.getContext('2d');
            const rect = canvas.getBoundingClientRect();
            canvas.width = rect.width || canvas.offsetWidth;
            canvas.height = rect.height || canvas.offsetHeight;

            // Group scenarios by hour and day
            const hourlyData = {};
            let totalPassed = 0;
            let totalFailed = 0;

            scenarios.forEach(scenario => {
                const date = new Date(scenario.startTime || Date.now());
                const hour = date.getHours();
                const day = date.toLocaleDateString('en-US', { weekday: 'short' });

                if (!hourlyData[day]) hourlyData[day] = {};
                if (!hourlyData[day][hour]) hourlyData[day][hour] = { passed: 0, failed: 0, total: 0 };

                hourlyData[day][hour].total++;
                if (scenario.status === 'passed') {
                    hourlyData[day][hour].passed++;
                    totalPassed++;
                } else if (scenario.status === 'failed') {
                    hourlyData[day][hour].failed++;
                    totalFailed++;
                }
            });


            // Setup dimensions
            const margin = { left: 50, top: 30, right: 20, bottom: 40 };
            const cellWidth = Math.max(20, (canvas.width - margin.left - margin.right) / 24);
            const days = Object.keys(hourlyData);
            const cellHeight = Math.max(30, (canvas.height - margin.top - margin.bottom) / Math.max(days.length, 1));

            // Clear canvas
            ctx.clearRect(0, 0, canvas.width, canvas.height);

            // Draw cells for each hour/day combination
            days.forEach((day, dayIndex) => {
                for (let hour = 0; hour < 24; hour++) {
                    const x = margin.left + hour * cellWidth;
                    const y = margin.top + dayIndex * cellHeight;

                    let color = '#f3f4f6'; // Default gray for no tests
                    let textColor = '#666';
                    let value = '';

                    if (hourlyData[day] && hourlyData[day][hour]) {
                        const stats = hourlyData[day][hour];
                        const passRate = stats.total > 0 ? (stats.passed / stats.total) : 0;

                        // Color based on pass rate
                        if (passRate > 0.8) {
                            color = '#10b981'; // Green
                            textColor = '#fff';
                        } else if (passRate > 0.5) {
                            color = '#f59e0b'; // Orange
                            textColor = '#fff';
                        } else if (stats.total > 0) {
                            color = '#ef4444'; // Red
                            textColor = '#fff';
                        }

                        value = stats.total.toString();
                    }

                    // Draw cell
                    ctx.fillStyle = color;
                    ctx.fillRect(x, y, cellWidth - 2, cellHeight - 2);

                    // Draw value if exists
                    if (value) {
                        ctx.fillStyle = textColor;
                        ctx.font = '11px sans-serif';
                        ctx.textAlign = 'center';
                        ctx.textBaseline = 'middle';
                        ctx.fillText(value, x + cellWidth/2, y + cellHeight/2);
                    }
                }

                // Draw day labels
                ctx.fillStyle = '#666';
                ctx.font = '12px sans-serif';
                ctx.textAlign = 'right';
                ctx.textBaseline = 'middle';
                ctx.fillText(day, margin.left - 5, margin.top + dayIndex * cellHeight + cellHeight/2);
            });

            // Draw hour labels
            ctx.fillStyle = '#666';
            ctx.font = '11px sans-serif';
            ctx.textAlign = 'center';
            for (let hour = 0; hour < 24; hour++) {
                if (hour % 3 === 0) { // Show every 3rd hour
                    const x = margin.left + hour * cellWidth + cellWidth/2;
                    ctx.fillText(hour + ':00', x, canvas.height - 20);
                }
            }

            // Don't draw title as it's already in the container

            // Draw legend
            const legendItems = [
                { color: '#10b981', label: '>80% Pass' },
                { color: '#f59e0b', label: '50-80%' },
                { color: '#ef4444', label: '<50% Pass' },
                { color: '#f3f4f6', label: 'No Tests' }
            ];

            ctx.font = '10px sans-serif';
            let legendX = canvas.width - 250;
            const legendY = 10;

            legendItems.forEach(item => {
                ctx.fillStyle = item.color;
                ctx.fillRect(legendX, legendY, 12, 12);
                ctx.fillStyle = '#666';
                ctx.textAlign = 'left';
                ctx.fillText(item.label, legendX + 15, legendY + 9);
                legendX += 60;
            });
        }

        // Initialize dashboard charts by default
        setTimeout(() => {
            initializeChartsForView('dashboard');
        }, 500);
        `;
    }

    private static generateSupportingFiles(suite: TestSuite, artifacts: Artifacts, history: ExecutionHistory[], outputDir: string): void {
        // Generate report-data.json
        const reportData = {
            suite,
            artifacts,
            history,
            generatedAt: new Date().toISOString()
        };
        
        fs.writeFileSync(
            path.join(outputDir, 'report-data.json'),
            JSON.stringify(reportData, null, 2)
        );
    }

    /**
     * Generate Speedboard section - Playwright 1.57 inspired feature
     * Shows all scenarios sorted by duration with visual duration bars and percentile indicators
     */
    private static generateSpeedboard(stats: any): string {
        // Get all scenarios sorted by duration (slowest first)
        const allScenarios = stats.performanceMetrics?.allScenarios || [];
        if (allScenarios.length === 0) {
            return '';
        }

        // Sort by duration descending (slowest first - Speedboard style)
        const sortedScenarios = [...allScenarios].sort((a: any, b: any) => b.duration - a.duration);

        // Calculate max duration for progress bar scaling
        const maxDuration = sortedScenarios.length > 0 ? sortedScenarios[0].duration : 1;

        // Calculate percentiles for color coding
        const durations = sortedScenarios.map((s: any) => s.duration);
        const p75 = this.calculatePercentile(durations, 75);
        const p90 = this.calculatePercentile(durations, 90);

        // Calculate statistics
        const totalDuration = durations.reduce((sum: number, d: number) => sum + d, 0);
        const avgDuration = totalDuration / durations.length;

        // Generate rows for speedboard
        const rows = sortedScenarios.slice(0, 20).map((scenario: any, index: number) => {
            const duration = scenario.duration || 0;
            const progressPercent = maxDuration > 0 ? (duration / maxDuration) * 100 : 0;

            // Determine color class based on percentile
            let colorClass = 'speedboard-fast'; // Green - below p75
            let indicator = '✓';
            if (duration >= p90) {
                colorClass = 'speedboard-slow';
                indicator = '⚠️';
            } else if (duration >= p75) {
                colorClass = 'speedboard-medium';
                indicator = '◐';
            }

            // Determine status icon
            const statusIcon = scenario.status === 'passed' ? '✅' :
                              scenario.status === 'failed' ? '❌' : '⏭️';

            return `
                <tr class="${colorClass}">
                    <td class="speedboard-rank">${index + 1}</td>
                    <td class="speedboard-status">${statusIcon}</td>
                    <td class="speedboard-name" title="${scenario.name}">${scenario.name}</td>
                    <td class="speedboard-duration">
                        <div class="speedboard-bar-container">
                            <div class="speedboard-bar ${colorClass}" style="width: ${progressPercent}%"></div>
                            <span class="speedboard-time">${this.formatDuration(duration)}</span>
                        </div>
                    </td>
                    <td class="speedboard-indicator">${indicator}</td>
                </tr>
            `;
        }).join('');

        return `
        <div class="card speedboard-card">
            <div class="card-header">
                <div class="card-title">⚡ Speedboard - All Tests by Duration</div>
                <div class="card-subtitle">Inspired by Playwright 1.57 • Sorted by execution time (slowest first)</div>
            </div>
            <div class="card-content">
                <div class="speedboard-stats">
                    <div class="speedboard-stat">
                        <span class="stat-label">Total Tests</span>
                        <span class="stat-value">${sortedScenarios.length}</span>
                    </div>
                    <div class="speedboard-stat">
                        <span class="stat-label">Avg Duration</span>
                        <span class="stat-value">${this.formatDuration(avgDuration)}</span>
                    </div>
                    <div class="speedboard-stat">
                        <span class="stat-label">P75 Threshold</span>
                        <span class="stat-value">${this.formatDuration(p75)}</span>
                    </div>
                    <div class="speedboard-stat">
                        <span class="stat-label">P90 Threshold</span>
                        <span class="stat-value">${this.formatDuration(p90)}</span>
                    </div>
                </div>
                <div class="speedboard-legend">
                    <span class="legend-item"><span class="legend-color speedboard-fast"></span> Fast (&lt; P75)</span>
                    <span class="legend-item"><span class="legend-color speedboard-medium"></span> Medium (P75-P90)</span>
                    <span class="legend-item"><span class="legend-color speedboard-slow"></span> Slow (&gt; P90)</span>
                </div>
                <table class="data-table speedboard-table">
                    <thead>
                        <tr>
                            <th class="speedboard-rank-header">#</th>
                            <th class="speedboard-status-header">Status</th>
                            <th class="speedboard-name-header">Scenario</th>
                            <th class="speedboard-duration-header">Duration</th>
                            <th class="speedboard-indicator-header">Perf</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rows}
                    </tbody>
                </table>
                ${sortedScenarios.length > 20 ? `<div class="speedboard-more">Showing top 20 slowest of ${sortedScenarios.length} total tests</div>` : ''}
            </div>
        </div>
        `;
    }

    /**
     * Calculate percentile value from array of numbers
     */
    private static calculatePercentile(values: number[], percentile: number): number {
        if (values.length === 0) return 0;
        const sorted = [...values].sort((a, b) => a - b);
        const index = Math.ceil((percentile / 100) * sorted.length) - 1;
        return sorted[Math.max(0, Math.min(index, sorted.length - 1))];
    }

    private static formatDuration(ms: number): string {
        // Short times keep their precision (a 35 ms step is not "0s"); the same rule as the dashboard.
        if (!Number.isFinite(ms) || ms <= 0) return '0s';
        if (ms < 1000) return `${Math.round(ms)} ms`;
        if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
        const seconds = Math.floor(ms / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);

        if (hours > 0) {
            return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
        } else if (minutes > 0) {
            return `${minutes}m ${seconds % 60}s`;
        } else {
            return `${seconds}s`;
        }
    }

    private static formatFileSize(bytes: number): string {
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        if (bytes === 0) return '0 Bytes';
        const i = Math.floor(Math.log(bytes) / Math.log(1024));
        return Math.round(bytes / Math.pow(1024, i) * 100) / 100 + ' ' + sizes[i];
    }
}