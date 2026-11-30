/**
 * Selective Step Definition Loader
 *
 * Loads only the step definitions required for test scenarios,
 * reducing startup time and memory usage.
 *
 * Thread-Safe: Uses worker-aware singleton pattern for parallel execution
 * Caching: Tracks loaded groups per worker for efficient reuse
 */

import * as path from 'path';
import * as fs from 'fs';
import { ModuleRequirements } from './CSModuleDetector';
import { CSReporter } from '../reporter/CSReporter';
import { CSConfigurationManager } from './CSConfigurationManager';
import type { ParsedFeature } from '../bdd/CSBDDTypes'

export type StepGroup = 'common' | 'api' | 'database' | 'soap' | 'browser' | 'ai' | 'auth'
    | 'visual' | 'accessibility' | 'performance' | 'report-validation' | 'flaky';

/**
 * Step groups loaded when a feature uses one of their steps (or MODULES names them): their step patterns are read
 * from the files without loading them. Module detection cannot tell from a scenario that it checks visuals,
 * accessibility, a PDF report or performance, so before, these steps were never loaded ("Step definition not found").
 */
export const ON_DEMAND_GROUPS: StepGroup[] = ['visual', 'accessibility', 'performance', 'report-validation', 'flaky'];
/** MODULES names of the on-demand groups. */
const ON_DEMAND_MODULES: Record<string, StepGroup> = {
    visual: 'visual', accessibility: 'accessibility', a11y: 'accessibility', performance: 'performance',
    'report-validation': 'report-validation', pdf: 'report-validation', reports: 'report-validation', flaky: 'flaky',
};

/** The step patterns written in a step file's source or compiled JavaScript (decorators and registrations). */
export function stepPatternsInSource(content: string): string[] {
    const out: string[] = [];
    // @CSBDDStepDef('…'), (0, X.CSBDDStepDef)('…'), @Then('…'), (0, X.Then)("…"), registerStepDefinition('…')
    const re = /(?:CSBDDStepDef|Given|When|Then|And|But|registerStepDefinition)\)?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*[,)]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) out.push(m[2].replace(/\\(['"`\\])/g, '$1'));
    return out;
}

/** A step pattern ({string}, {int}, {float}, {word}, other {…}) as a regular expression over step text. */
export function stepPatternRegex(pattern: string): RegExp | null {
    try {
        if (pattern.startsWith('^') || pattern.endsWith('$')) return new RegExp(pattern);
        const esc = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            .replace(/\\\{string\\\}/g, '(?:"[^"]*"|\'[^\']*\')')
            .replace(/\\\{int\\\}/g, '-?\\d+')
            .replace(/\\\{float\\\}/g, '[+-]?\\d*\\.?\\d+')
            .replace(/\\\{word\\\}/g, '\\S+')
            .replace(/\\\{[^}]*\\\}/g, '.*?');
        return new RegExp(`^${esc}$`);
    } catch {
        return null;
    }
}

/**
 * Every step text of the features (backgrounds, scenarios, rules). A Scenario Outline step is filled in with its
 * examples' rows (as it runs); without rows (an external data source), its <placeholders> become a number and a
 * quoted text, so a step taking either still matches its pattern.
 */
export function featureStepTexts(features: ParsedFeature[]): string[] {
    const out = new Set<string>();
    for (const f of features) {
        for (const st of f.background?.steps ?? f.backgroundSteps?.steps ?? []) out.add(st.text);
        for (const sc of [...(f.scenarios ?? []), ...(f.rules ?? []).flatMap((r) => r.scenarios ?? [])]) {
            const headers = sc.examples?.headers ?? [], rows = (sc.examples?.rows ?? []).slice(0, 20);
            for (const st of sc.steps ?? []) {
                if (!/<[^<>]+>/.test(st.text)) { out.add(st.text); continue; }
                for (const row of rows) out.add(st.text.replace(/<([^<>]+)>/g, (m, h) => { const i = headers.indexOf(h); return i >= 0 && row[i] !== undefined ? String(row[i]) : m; }));
                if (!rows.length) { out.add(st.text.replace(/<[^<>]+>/g, '1')); out.add(st.text.replace(/<[^<>]+>/g, '"x"')); }
            }
        }
    }
    return [...out];
}

/** Whether a step already has a definition (the project's, or a loaded group's). */
function defined(text: string): boolean {
    try { return !!require('../bdd/CSBDDDecorators').findStepDefinition(text); } catch { return false; }
}

export class CSStepLoader {
    private static instance: CSStepLoader;
    private static workerInstances: Map<number, CSStepLoader> = new Map();
    private loadedGroups: Set<StepGroup> = new Set();
    private config: CSConfigurationManager;
    private frameworkRoot: string;

    // No hardcoded step groups - framework discovers step files automatically
    // by scanning dist/steps/{groupName}/ directories

    private constructor() {
        this.config = CSConfigurationManager.getInstance();

        // Detect framework root directory
        // When installed as dependency: node_modules/cs-playwright-test-framework/
        // When in development: current project root
        this.frameworkRoot = this.detectFrameworkRoot();
    }

    /**
     * Detect the framework's root directory
     * Handles both node_modules installation and development scenarios
     */
    private detectFrameworkRoot(): string {
        // Try to find the framework's package.json
        try {
            // __dirname in compiled code points to dist/core/
            // Go up to find the framework root
            const thisFileDir = __dirname; // e.g., /path/to/node_modules/@scope/framework/dist/core

            // Check if we're in dist/core (compiled framework)
            if (thisFileDir.includes('dist/core') || thisFileDir.includes('dist\\core')) {
                // Go up two levels: dist/core -> dist -> framework-root
                const frameworkRoot = path.resolve(thisFileDir, '../..');

                // Verify this is the framework by checking package.json and framework structure
                const packageJsonPath = path.join(frameworkRoot, 'package.json');
                const stepsDir = path.join(frameworkRoot, 'dist', 'steps');
                if (fs.existsSync(packageJsonPath) && fs.existsSync(stepsDir)) {
                    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
                    // Accept any package name containing 'cs-playwright-test-framework'
                    if (pkg.name && pkg.name.includes('cs-playwright-test-framework')) {
                        CSReporter.debug(`Framework root detected: ${frameworkRoot} (${pkg.name})`);
                        return frameworkRoot;
                    }
                }
            }

            // Fallback: Try to find package.json by walking up from __dirname
            // This handles cases where the package is installed in node_modules
            let currentDir = thisFileDir;
            for (let i = 0; i < 5; i++) { // Max 5 levels up
                const packageJsonPath = path.join(currentDir, 'package.json');
                if (fs.existsSync(packageJsonPath)) {
                    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
                    if (pkg.name && pkg.name.includes('cs-playwright-test-framework')) {
                        CSReporter.debug(`Framework root resolved: ${currentDir} (${pkg.name})`);
                        return currentDir;
                    }
                }
                currentDir = path.dirname(currentDir);
            }
        } catch (error) {
            CSReporter.debug(`Framework root detection fallback to cwd: ${error}`);
        }

        // Fallback to current working directory (development mode)
        return process.cwd();
    }

    /**
     * Worker-aware singleton pattern
     * Each worker process gets its own instance with independent cache
     */
    public static getInstance(): CSStepLoader {
        // Check if running in worker thread
        if (typeof process !== 'undefined' && process.env.WORKER_ID) {
            const workerId = parseInt(process.env.WORKER_ID);
            if (!CSStepLoader.workerInstances.has(workerId)) {
                CSStepLoader.workerInstances.set(workerId, new CSStepLoader());
            }
            return CSStepLoader.workerInstances.get(workerId)!;
        }

        // Main thread singleton
        if (!CSStepLoader.instance) {
            CSStepLoader.instance = new CSStepLoader();
        }
        return CSStepLoader.instance;
    }

    /**
     * Load only the step definitions required for given modules
     * OPTIMIZED: Simplified logic, removed unnecessary scanning
     *
     * @param requirements - Module requirements from CSModuleDetector
     * @param features - Optional parsed features for file-level filtering
     */
    public async loadRequiredSteps(requirements: ModuleRequirements, features?: ParsedFeature[]): Promise<void> {
        const startTime = Date.now();

        // AI steps are ALWAYS loaded unconditionally - available to every consumer
        // regardless of STEP_DEFINITIONS_PATH or module detection settings
        if (!this.loadedGroups.has('ai')) {
            try {
                const aiLoaded = await this.loadStepGroup('ai');
                if (aiLoaded.length > 0) {
                    CSReporter.debug(`[StepLoader] AI steps loaded: ${aiLoaded.length} file(s)`);
                }
            } catch (error: any) {
                CSReporter.debug(`[StepLoader] AI steps not available: ${error.message}`);
            }
        }

        // Auth steps are ALWAYS loaded unconditionally - SSO login steps
        // must be available to any consumer that needs authentication flows
        if (!this.loadedGroups.has('auth')) {
            try {
                const authLoaded = await this.loadStepGroup('auth');
                if (authLoaded.length > 0) {
                    CSReporter.debug(`[StepLoader] Auth steps loaded: ${authLoaded.length} file(s)`);
                }
            } catch (error: any) {
                CSReporter.debug(`[StepLoader] Auth steps not available: ${error.message}`);
            }
        }

        // Check if framework steps should be loaded based on STEP_DEFINITIONS_PATH
        const stepPaths = this.config.get('STEP_DEFINITIONS_PATH', '');

        // Check if STEP_DEFINITIONS_PATH contains any framework-related paths
        const shouldLoadFrameworkSteps = stepPaths.includes('node_modules') &&
                                         stepPaths.includes('cs-playwright-test-framework');

        if (!shouldLoadFrameworkSteps) {
            CSReporter.debug('[StepLoader] Framework steps not in STEP_DEFINITIONS_PATH, skipping');
            return;
        }

        // Determine which step groups to load
        const groupsToLoad: StepGroup[] = [];
        const filesLoaded: string[] = [];

        // Check if explicit modules were specified
        const explicitModules = this.config.get('MODULES');

        if (explicitModules) {
            // User explicitly specified modules
            const moduleList = explicitModules.split(',').map(m => m.trim().toLowerCase());
            if (moduleList.includes('common') || moduleList.includes('ui') || moduleList.includes('browser')) {
                groupsToLoad.push('common');
            }
            if (moduleList.includes('api')) groupsToLoad.push('api');
            if (moduleList.includes('database') || moduleList.includes('db')) groupsToLoad.push('database');
            if (moduleList.includes('soap')) groupsToLoad.push('soap');
            for (const m of moduleList) { const g = ON_DEMAND_MODULES[m]; if (g && !groupsToLoad.includes(g)) groupsToLoad.push(g); }
        } else {
            // Auto-detect based on requirements
            // Always load common steps for browser/UI tests or when no specific module is detected
            const needsCommon = requirements.browser || (!requirements.api && !requirements.database && !requirements.soap);
            if (needsCommon) groupsToLoad.push('common');
            if (requirements.api) groupsToLoad.push('api');
            if (requirements.database) groupsToLoad.push('database');
            if (requirements.soap) groupsToLoad.push('soap');
        }
        // Visual, accessibility, PDF report, performance and flaky steps: when a feature uses one of them.
        if (features?.length) for (const g of this.groupsUsedBy(features, groupsToLoad)) if (!groupsToLoad.includes(g)) groupsToLoad.push(g);

        // Filter out already loaded groups
        const newGroups = groupsToLoad.filter(g => !this.loadedGroups.has(g));

        if (newGroups.length === 0) {
            CSReporter.debug('[StepLoader] All required framework step groups already loaded');
            return;
        }

        CSReporter.info(`[StepLoader] Loading framework step groups: ${newGroups.join(', ')}`);

        // Load each required group
        for (const group of newGroups) {
            const loaded = await this.loadStepGroup(group);
            filesLoaded.push(...loaded);
        }

        const duration = Date.now() - startTime;
        const workerId = process.env.WORKER_ID ? `Worker ${process.env.WORKER_ID}` : 'Main';
        CSReporter.info(`[${workerId}] ✅ Loaded ${filesLoaded.length} framework step files in ${duration}ms`);
    }

    private patternCache = new Map<StepGroup, Array<{ pattern: string; re: RegExp }>>();

    /**
     * The on-demand groups (not loaded yet) whose steps the features use: a step matching a pattern of the group
     * that the groups loaded (or about to be) do not define too (the performance group repeats an API step).
     */
    private groupsUsedBy(features: ParsedFeature[], alsoLoading: StepGroup[] = []): StepGroup[] {
        if (ON_DEMAND_GROUPS.every((g) => this.loadedGroups.has(g))) return [];
        // Once per feature (a feature's scenarios ask again): the steps that have no definition yet.
        const one = features.length === 1 ? features[0] : null;
        let texts = one ? this.undefinedTexts.get(one) : undefined;
        if (!texts) {
            texts = featureStepTexts(features).filter((t) => !defined(t));
            if (one) this.undefinedTexts.set(one, texts);
        }
        texts = texts.filter((t) => !defined(t));
        if (!texts.length) return [];
        const patternsOf = new Set<string>();
        for (const g of new Set<StepGroup>([...this.loadedGroups, ...alsoLoading])) for (const p of this.groupPatterns(g)) patternsOf.add(p.pattern);
        return ON_DEMAND_GROUPS.filter((g) => !this.loadedGroups.has(g) && !alsoLoading.includes(g)
            && texts!.some((t) => this.groupPatterns(g).some((p) => !patternsOf.has(p.pattern) && p.re.test(t))));
    }
    /**
     * Whether the features' steps include a visual or accessibility check: they look at the page, so the
     * browser is needed whatever module detection makes of the other steps.
     */
    public usesPageChecks(features: ParsedFeature[]): boolean {
        const texts = featureStepTexts(features);
        return (['visual', 'accessibility'] as StepGroup[]).some((g) => texts.some((t) => this.groupPatterns(g).some((p) => p.re.test(t))));
    }

    /** Per feature: its step texts without a definition when it was first looked at. */
    private undefinedTexts = new WeakMap<ParsedFeature, string[]>();

    /**
     * Load the visual, accessibility, PDF report, performance and flaky steps these features use (a parallel
     * worker's later scenarios: the framework groups are loaded with its first one).
     */
    public async loadStepsUsedBy(features: ParsedFeature[]): Promise<void> {
        const stepPaths = this.config.get('STEP_DEFINITIONS_PATH', '');
        if (!(stepPaths.includes('node_modules') && stepPaths.includes('cs-playwright-test-framework'))) return;
        const groups = this.groupsUsedBy(features);
        if (!groups.length) return;
        CSReporter.info(`[StepLoader] Loading framework step groups: ${groups.join(', ')}`);
        for (const g of groups) await this.loadStepGroup(g);
    }

    /** The step patterns of a group's files (read, not loaded). */
    private groupPatterns(group: StepGroup): Array<{ pattern: string; re: RegExp }> {
        const cached = this.patternCache.get(group);
        if (cached) return cached;
        const out: Array<{ pattern: string; re: RegExp }> = [];
        const dir = [path.join(this.frameworkRoot, 'dist', 'steps', group), path.join(this.frameworkRoot, 'src', 'steps', group)].find((d) => fs.existsSync(d));
        if (dir) {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                if (!e.isFile() || !this.isStepFile(e.name)) continue;
                try {
                    for (const p of stepPatternsInSource(fs.readFileSync(path.join(dir, e.name), 'utf-8'))) { const re = stepPatternRegex(p); if (re) out.push({ pattern: p, re }); }
                } catch { /* unreadable: its steps are not offered */ }
            }
        }
        this.patternCache.set(group, out);
        return out;
    }

    /**
     * Load all step definitions for a specific group by scanning its directory
     * OPTIMIZED: Fast loading without expensive file content analysis
     * @param groupName - The step group to load (api, database, common, soap, browser)
     * @param stepPatterns - Optional step patterns (IGNORED for performance - loads all files)
     * @returns Array of loaded file names
     */
    private async loadStepGroup(groupName: StepGroup, stepPatterns?: Set<string>): Promise<string[]> {
        const startTime = Date.now();
        const loadedFiles: string[] = [];

        // Determine the directory to scan
        // Try dist/steps/{groupName}/ first (compiled), then src/steps/{groupName}/ (dev mode)
        const distDir = path.join(this.frameworkRoot, 'dist', 'steps', groupName);
        const srcDir = path.join(this.frameworkRoot, 'src', 'steps', groupName);

        let stepDir = distDir;

        if (!fs.existsSync(distDir)) {
            if (fs.existsSync(srcDir)) {
                stepDir = srcDir;
            } else {
                this.loadedGroups.add(groupName);
                return loadedFiles;
            }
        }

        // Read all files in the directory (single I/O operation)
        try {
            const entries = fs.readdirSync(stepDir, { withFileTypes: true });

            // Filter to step files only
            const stepFiles = entries.filter(entry =>
                entry.isFile() && this.isStepFile(entry.name)
            );

            if (stepFiles.length === 0) {
                this.loadedGroups.add(groupName);
                return loadedFiles;
            }

            CSReporter.debug(`[StepLoader] Loading ${stepFiles.length} ${groupName} step files...`);

            // PERFORMANCE OPTIMIZATION: Load all step files
            // Note: require() is synchronous but very fast for compiled JS files
            // The bottleneck is usually decorator registration, not file loading
            for (const entry of stepFiles) {
                const fullPath = path.join(stepDir, entry.name);
                try {
                    // Check if module is already in cache
                    if (require.cache[require.resolve(fullPath)]) {
                        loadedFiles.push(fullPath);
                        continue;
                    }

                    require(fullPath);
                    loadedFiles.push(fullPath);
                } catch (error: any) {
                    CSReporter.error(`Failed to load ${entry.name}: ${error.message}`);
                }
            }

            const duration = Date.now() - startTime;
            CSReporter.debug(`[StepLoader] Loaded ${loadedFiles.length} ${groupName} step files (${duration}ms)`);

        } catch (error: any) {
            CSReporter.error(`Failed to read step directory ${stepDir}: ${error.message}`);
        }

        this.loadedGroups.add(groupName);
        return loadedFiles;
    }

    /**
     * Check if a step group is loaded
     */
    public isGroupLoaded(group: StepGroup): boolean {
        return this.loadedGroups.has(group);
    }

    /**
     * Get all loaded groups
     */
    public getLoadedGroups(): StepGroup[] {
        return Array.from(this.loadedGroups);
    }

    /**
     * Reset loaded groups (for testing)
     */
    public reset(): void {
        this.loadedGroups.clear();
    }

    /**
     * Load steps for a specific project with selective loading based on feature files
     * OPTIMIZED: Removed expensive pattern matching - now just loads all discovered step files
     *
     * @param project - Project name
     * @param featureFiles - Array of feature file paths (not used anymore - kept for API compatibility)
     * @param stepPaths - Custom step paths (optional)
     */
    public async loadSelectiveProjectSteps(
        project: string,
        featureFiles: string[] = [],
        stepPaths?: string
    ): Promise<void> {
        // Just delegate to loadProjectSteps - no more expensive pattern matching
        return this.loadProjectSteps(project, stepPaths);
    }

    /**
     * Load steps for a specific project
     * OPTIMIZED: Simplified - removed cache complexity, uses direct loading
     *
     * @param project - Project name
     * @param stepPaths - Custom step paths (optional)
     */
    public async loadProjectSteps(project: string, stepPaths?: string): Promise<void> {
        if (!project) return;

        const startTime = Date.now();

        const paths = stepPaths || this.config.get(
            'STEP_DEFINITIONS_PATH',
            'test/common/steps;test/{project}/steps;test/{project}/step-definitions;src/steps'
        );

        // Parse and expand paths
        const expandedPaths = paths
            .split(';')
            .map(p => p.trim().replace('{project}', project))
            .map(p => path.resolve(process.cwd(), p));

        const loadedFilePaths: string[] = [];

        for (const stepDir of expandedPaths) {
            // Skip framework paths - handled separately
            if (stepDir.includes('node_modules') && stepDir.includes('cs-playwright-test-framework')) {
                continue;
            }

            if (fs.existsSync(stepDir)) {
                this.loadStepFilesRecursively(stepDir, loadedFilePaths);
            }
        }

        const duration = Date.now() - startTime;
        const workerId = process.env.WORKER_ID ? `Worker ${process.env.WORKER_ID}` : 'Main';

        if (loadedFilePaths.length > 0) {
            CSReporter.info(`[${workerId}] ✅ Loaded ${loadedFilePaths.length} project step files in ${duration}ms`);
        } else {
            CSReporter.debug(`[${workerId}] No project step definitions found in: ${expandedPaths.join(', ')}`);
        }
    }

    /**
     * Recursively load step definition files from a directory
     */
    private loadStepFilesRecursively(dir: string, loadedFilePaths?: string[]): boolean {
        let filesLoaded = false;

        if (!fs.existsSync(dir)) {
            return false;
        }

        const entries = fs.readdirSync(dir, { withFileTypes: true });

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);

            if (entry.isDirectory()) {
                // Recursively load from subdirectories
                filesLoaded = this.loadStepFilesRecursively(fullPath, loadedFilePaths) || filesLoaded;
            } else if (entry.isFile() && this.isStepFile(entry.name)) {
                try {
                    // Handle TypeScript vs JavaScript
                    let fileToLoad = fullPath;
                    if (fullPath.endsWith('.ts') && fullPath.includes('/src/')) {
                        const distPath = fullPath.replace('/src/', '/dist/').replace('.ts', '.js');
                        if (fs.existsSync(distPath)) {
                            fileToLoad = distPath;
                        }
                    }

                    if (fs.existsSync(fileToLoad)) {
                        require(fileToLoad);
                        CSReporter.debug(`Loaded step file: ${fileToLoad}`);
                        filesLoaded = true;
                        if (loadedFilePaths) {
                            loadedFilePaths.push(fileToLoad);
                        }
                    } else {
                        require(fullPath);
                        CSReporter.debug(`Loaded step file: ${fullPath}`);
                        filesLoaded = true;
                        if (loadedFilePaths) {
                            loadedFilePaths.push(fullPath);
                        }
                    }
                } catch (e: any) {
                    CSReporter.warn(`Failed to load step file ${fullPath}: ${e.message}`);
                }
            }
        }

        return filesLoaded;
    }

    /**
     * Check if a file is a step definition file
     */
    private isStepFile(filename: string): boolean {
        return (
            filename.endsWith('.steps.ts') ||
            filename.endsWith('.steps.js') ||
            filename.endsWith('Steps.js') ||
            filename.endsWith('Steps.ts')
        );
    }
}
