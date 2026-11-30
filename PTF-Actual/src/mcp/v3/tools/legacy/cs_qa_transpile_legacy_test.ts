/**
 * cs_qa_transpile_legacy_test — scaffold a Gherkin .feature + .steps.ts pair
 * from a legacy test file.
 *
 * Framework mapping:
 *   - JUnit/TestNG `@Test` methods       → one Scenario each
 *   - Cucumber-JVM step files              → step-def stubs preserving the
 *                                            Given/When/Then annotations
 *   - Pytest `def test_*`                  → one Scenario each
 *   - Playwright `test('...')` blocks      → one Scenario each
 *   - UFT actions                          → one Scenario per action
 *
 * Each scenario carries an `@TC:new` tag by default (migrator agent can
 * remap to `@TC:<existing-id>` when linking to an ADO TC). Body of each
 * step is a stub the migrator agent fills using the skill training pairs.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { LegacyFrameworkSchema, UnmappedAbstractionSchema, detectFrameworkFromSource, type UnmappedAbstraction } from './shared';
import { safePath } from '../parsers/shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    sourcePath: z.string().min(1),
    framework: LegacyFrameworkSchema.optional(),
    featureName: z.string().optional().describe('Feature: <name> line. Defaults to PascalCase-of-source-basename.'),
    /** Target class name for the step-definitions file. */
    stepsClassName: z.string().optional(),
}).strict();

const OutputSchema = z.object({
    framework: LegacyFrameworkSchema.nullable(),
    feature: z.string().describe('The .feature source text.'),
    steps: z.string().describe('The .steps.ts source text.'),
    scenarioCount: z.number(),
    stepStubCount: z.number(),
    unmappedAbstractions: z.array(UnmappedAbstractionSchema),
    warnings: z.array(z.string()),
});

registerTool({
    name: 'cs_qa_transpile_legacy_test',
    description: 'Scaffold a .feature + .steps.ts from a legacy test (JUnit/TestNG/pytest/Playwright/Cucumber-JVM/UFT). Each method → Scenario @TC:new; step bodies are TODO stubs.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'default',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const abs = safePath(input.sourcePath, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'sourcePath');
        const src = fs.readFileSync(abs, 'utf-8');
        const framework = input.framework || detectFrameworkFromSource(src, abs).framework;
        const warnings: string[] = [];
        if (!framework) warnings.push('Framework not detected — default extractor used. Pass `framework` for better results.');

        const baseName = path.basename(abs).replace(/\.(java|cs|py|js|ts|vbs)$/i, '');
        const featureName = input.featureName || pascalCase(baseName).replace(/(Test|Tests|Spec)$/i, '');
        const stepsClassName = input.stepsClassName || (featureName + 'Steps');

        const scenarios = extractScenariosForTest(src, framework);
        const unmapped = detectUnmappedAbstractions(src, framework);

        const feature = renderFeature({ featureName, scenarios });
        const steps = renderSteps({ stepsClassName, scenarios, frameworkName: framework || 'unknown' });

        return {
            framework,
            feature,
            steps,
            scenarioCount: scenarios.length,
            stepStubCount: scenarios.reduce((n, s) => n + s.steps.length, 0),
            unmappedAbstractions: unmapped,
            warnings,
        };
    },
});

// ---------------------------------------------------------------------------

interface Scenario {
    name: string;
    tags: string[];
    steps: { keyword: 'Given' | 'When' | 'Then'; text: string }[];
}

function extractScenariosForTest(src: string, framework: string | null): Scenario[] {
    switch (framework) {
        case 'selenium-java':
        case 'cucumber-jvm':
            return extractJavaScenarios(src);
        case 'selenium-csharp':
            return extractCSharpScenarios(src);
        case 'python-playwright':
            return extractPythonScenarios(src);
        case 'js-playwright':
            return extractJSScenarios(src);
        case 'uft-vbscript':
            return extractUftScenarios(src);
        default:
            return [];
    }
}

function extractJavaScenarios(src: string): Scenario[] {
    const out: Scenario[] = [];
    // JUnit/TestNG: `@Test public void <name>()` or `@Test(...) public void <name>()`
    // Match `@Test` followed by an optional (args), then whitespace (with or
    // without a newline), then an optional `public`, a return type, and the
    // method name.
    const testRe = /@Test(?:\s*\([^)]*\))?\s+(?:public\s+)?(?:void|[\w<>]+)\s+(\w+)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = testRe.exec(src)) !== null) {
        out.push({
            name: humanizeMethodName(m[1]),
            tags: ['@TC:new', '@P2'],
            steps: [
                { keyword: 'Given', text: `preconditions for ${humanizeMethodName(m[1])}` },
                { keyword: 'When', text: `the user performs the ${humanizeMethodName(m[1])} action` },
                { keyword: 'Then', text: `the expected outcome is observed` },
            ],
        });
    }
    // Cucumber-JVM annotations — pass through as-is.
    const cukeRe = /@(Given|When|Then)\s*\(\s*"([^"]+)"\s*\)/g;
    while ((m = cukeRe.exec(src)) !== null) {
        // Group cucumber steps into one implicit scenario if no @Test scenarios were found.
        if (out.length === 0) {
            out.push({ name: 'Migrated scenarios', tags: ['@TC:new', '@P2'], steps: [] });
        }
        const kw = m[1] as 'Given' | 'When' | 'Then';
        out[out.length - 1].steps.push({ keyword: kw, text: m[2] });
    }
    return out;
}

function extractCSharpScenarios(src: string): Scenario[] {
    const out: Scenario[] = [];
    // NUnit / MSTest / xUnit: `[Test]`, `[TestMethod]`, `[Fact]` above a method.
    const re = /\[(?:Test|TestMethod|Fact)(?:[^\]]*)?\]\s*(?:\[.*?\]\s*)*public\s+(?:async\s+Task|void)\s+(\w+)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
        out.push({
            name: humanizeMethodName(m[1]),
            tags: ['@TC:new', '@P2'],
            steps: [
                { keyword: 'Given', text: `preconditions for ${humanizeMethodName(m[1])}` },
                { keyword: 'When', text: `the user performs the action` },
                { keyword: 'Then', text: `the expected outcome is observed` },
            ],
        });
    }
    return out;
}

function extractPythonScenarios(src: string): Scenario[] {
    const out: Scenario[] = [];
    const re = /def\s+(test_\w+)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
        out.push({
            name: humanizeMethodName(m[1].replace(/^test_/, '')),
            tags: ['@TC:new', '@P2'],
            steps: [
                { keyword: 'Given', text: `preconditions for ${humanizeMethodName(m[1].replace(/^test_/, ''))}` },
                { keyword: 'When', text: `the user performs the action` },
                { keyword: 'Then', text: `the expected outcome is observed` },
            ],
        });
    }
    return out;
}

function extractJSScenarios(src: string): Scenario[] {
    const out: Scenario[] = [];
    const re = /\btest\s*\(\s*(['"`])((?:(?!\1).)*)\1/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
        const title = m[2];
        out.push({
            name: title,
            tags: ['@TC:new', '@P2'],
            steps: [
                { keyword: 'Given', text: `preconditions for "${title}"` },
                { keyword: 'When', text: `the user performs the action` },
                { keyword: 'Then', text: `the expected outcome is observed` },
            ],
        });
    }
    return out;
}

function extractUftScenarios(src: string): Scenario[] {
    // UFT actions typically live in .mts files with a single main action or
    // multiple `Function <name>` blocks. Treat each function/sub as a scenario.
    const out: Scenario[] = [];
    const re = /(?:Public\s+|Private\s+)?(?:Sub|Function)\s+(\w+)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
        const name = m[1];
        if (/^(Class_Initialize|Class_Terminate|Main)$/i.test(name)) continue;
        out.push({
            name: humanizeMethodName(name),
            tags: ['@TC:new', '@P2', '@Migrated'],
            steps: [
                { keyword: 'Given', text: `preconditions for ${humanizeMethodName(name)}` },
                { keyword: 'When', text: `the user runs the ${humanizeMethodName(name)} flow` },
                { keyword: 'Then', text: `the expected outcome is observed` },
            ],
        });
    }
    return out;
}

function humanizeMethodName(name: string): string {
    return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
}

function pascalCase(s: string): string {
    return s.replace(/[-_\s]+([A-Za-z0-9])/g, (_m, ch: string) => ch.toUpperCase())
        .replace(/^([a-z])/, (_m, ch: string) => ch.toUpperCase());
}

function detectUnmappedAbstractions(src: string, framework: string | null): UnmappedAbstraction[] {
    const out: UnmappedAbstraction[] = [];
    const lines = src.split('\n');
    const rules: Array<{ re: RegExp; label: string; hint: string }> = [
        { re: /@BeforeAll|@BeforeClass|BeforeClassAttribute/, label: 'BeforeAll/BeforeClass hook', hint: 'Framework uses per-scenario Background: sections or fixture data seeding.' },
        { re: /@AfterAll|@AfterClass/, label: 'AfterAll/AfterClass hook', hint: 'Framework does teardown via fixture hooks — see skill migrate-<framework>/examples/*.pair.md.' },
        { re: /@RunWith\b|@ExtendWith\b/, label: 'JUnit runner annotation', hint: 'No runner needed — Cucumber+Playwright via framework CLI runs all tagged specs.' },
        { re: /pytest\.fixture\b|@pytest\./, label: 'pytest fixture / marker', hint: 'Framework uses named-query fixtures via config/*.env — see skill.' },
        { re: /\bScenarioContext\.|\bScenario\.Context\./, label: 'SpecFlow ScenarioContext', hint: 'Framework uses CSBDDContext.getInstance().set/get.' },
    ];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const r of rules) {
            if (r.re.test(line)) out.push({ label: r.label, line: i + 1, excerpt: line.trim().slice(0, 200), hint: r.hint });
        }
    }
    return out;
}

function renderFeature(opts: { featureName: string; scenarios: Scenario[] }): string {
    const scenarioBlocks = opts.scenarios.map((s) => {
        const tagLine = s.tags.join(' ');
        const stepLines = s.steps.map((st) => `    ${st.keyword} ${st.text}`).join('\n');
        return `  ${tagLine}\n  Scenario: ${s.name}\n${stepLines}`;
    }).join('\n\n');
    return `@Regression\nFeature: ${opts.featureName}\n\n${scenarioBlocks || '  # (no scenarios extracted — migrator agent will add them from source)'}\n`;
}

function renderSteps(opts: { stepsClassName: string; scenarios: Scenario[]; frameworkName: string }): string {
    const seen = new Set<string>();
    const stubs = opts.scenarios.flatMap((s) => s.steps).flatMap((step) => {
        const regex = step.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const methodName = methodNameFromStep(step);
        if (seen.has(methodName)) return [];
        seen.add(methodName);
        return [
            `    @CSBDDStepDef('${regex.replace(/'/g, "\\'")}')\n    async ${methodName}(): Promise<void> {\n        // TODO(migrator agent): fill via migrate-${opts.frameworkName} skill\n        throw new Error('${methodName}: not yet migrated');\n    }`,
        ];
    }).join('\n\n');
    return `import { StepDefinitions, CSBDDStepDef, Page } from '@mdakhan.mak/cs-playwright-test-framework/bdd';\nimport { CSReporter } from '@mdakhan.mak/cs-playwright-test-framework/reporting';\n\n@StepDefinitions\nexport class ${opts.stepsClassName} {\n\n${stubs || '    // (no step-defs extracted — migrator agent will add them)'}\n}\n`;
}

function methodNameFromStep(step: { keyword: string; text: string }): string {
    const tokens = step.text.toLowerCase().split(/\W+/).filter(Boolean).slice(0, 6);
    return step.keyword.toLowerCase() + tokens.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join('');
}
