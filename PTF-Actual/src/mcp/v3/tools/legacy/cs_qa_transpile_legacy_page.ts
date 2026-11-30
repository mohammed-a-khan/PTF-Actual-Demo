/**
 * cs_qa_transpile_legacy_page — deterministic scaffold from a legacy
 * page-object file → our CSBasePage-shaped skeleton.
 *
 * The tool ONLY does what's mechanical:
 *   - Extract class name → PascalCase derivation.
 *   - Extract locators → emit `@CSGetElement` fields.
 *   - Extract public method signatures (no bodies) → emit method stubs.
 *   - Detect abstractions we can't handle → return as unmappedAbstractions[].
 *
 * The migrator agent fills the method BODIES using the framework's wrappers
 * (clickWithTimeout, fillWithTimeout, etc). It uses the skill file's
 * training pairs as few-shot examples for each source framework.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { LegacyFrameworkSchema, UnmappedAbstractionSchema, detectFrameworkFromSource, type LegacyLocator, type UnmappedAbstraction } from './shared';
import { safePath } from '../parsers/shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    sourcePath: z.string().min(1).describe('Workspace-relative path to the legacy page-object source file.'),
    framework: LegacyFrameworkSchema.optional().describe('Overrides auto-detection.'),
    /** Target class name. Defaults to PascalCase-of-source-basename. */
    targetClassName: z.string().optional(),
    /** Target file path where the skeleton will be written by the caller. Informs the class name. */
    targetPath: z.string().optional(),
    /** Slug used in @CSPage(<slug>). Defaults to kebab-cased target class. */
    slug: z.string().optional(),
}).strict();

const OutputSchema = z.object({
    framework: LegacyFrameworkSchema.nullable(),
    targetClassName: z.string(),
    slug: z.string(),
    skeleton: z.string().describe('The CSBasePage skeleton TypeScript source. Method bodies are stubs — migrator agent fills them.'),
    elementCount: z.number(),
    methodStubCount: z.number(),
    unmappedAbstractions: z.array(UnmappedAbstractionSchema),
    warnings: z.array(z.string()),
});

registerTool({
    name: 'cs_qa_transpile_legacy_page',
    description: 'Scaffold a CSBasePage skeleton from a legacy page-object file. Extracts locators + method signatures; bodies are `// TODO(migrator agent):` stubs for the migrator to fill.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'default',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const abs = safePath(input.sourcePath, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'sourcePath');
        const src = fs.readFileSync(abs, 'utf-8');
        const detection = detectFrameworkFromSource(src, abs);
        const framework = input.framework || detection.framework;
        const warnings: string[] = [];
        if (!framework) {
            warnings.push('Framework not detected — using default extractor. Consider passing `framework` explicitly.');
        } else if (input.framework && input.framework !== detection.framework && detection.framework !== null) {
            warnings.push(`Framework override: caller="${input.framework}" but auto-detect="${detection.framework}". Using caller value.`);
        }

        const baseName = path.basename(abs).replace(/\.(java|cs|py|js|ts|vbs)$/i, '');
        const targetClassName = input.targetClassName
            || (input.targetPath ? path.basename(input.targetPath).replace(/\.(ts|js)$/i, '') : toPascalCase(baseName) + 'Page');
        const slug = input.slug || toKebabCase(targetClassName.replace(/Page$/, ''));

        const locators = extractLocatorsForPage(src, framework);
        const methods = extractPublicMethodSignatures(src, framework);
        const unmapped = detectUnmappedAbstractions(src, framework);

        const skeleton = renderPageSkeleton({
            className: targetClassName,
            slug,
            locators,
            methods,
            frameworkName: framework || 'unknown',
        });

        return {
            framework,
            targetClassName,
            slug,
            skeleton,
            elementCount: locators.length,
            methodStubCount: methods.length,
            unmappedAbstractions: unmapped,
            warnings,
        };
    },
});

// ---------------------------------------------------------------------------

function toPascalCase(s: string): string {
    return s.replace(/[-_\s]+([A-Za-z0-9])/g, (_m, ch: string) => ch.toUpperCase())
        .replace(/^([a-z])/, (_m, ch: string) => ch.toUpperCase());
}

function toKebabCase(s: string): string {
    return s.replace(/([a-z])([A-Z])/g, '$1-$2').replace(/[_\s]+/g, '-').toLowerCase();
}

interface ExtractedMethod {
    name: string;
    args: string[];
    line: number;
    excerpt: string;
}

const METHOD_PATTERNS: Record<string, RegExp[]> = {
    'selenium-java': [
        /(?:public|protected|package-private)?\s*[\w<>?\[\]]+\s+(\w+)\s*\(([^)]*)\)\s*\{?/g,
    ],
    'selenium-csharp': [
        /(?:public|protected|internal)?\s*(?:async\s+)?[\w<>?\[\]]+\s+(\w+)\s*\(([^)]*)\)\s*\{?/g,
    ],
    'cucumber-jvm': [
        /(?:@(?:Given|When|Then|And|But)[^\n]*\n\s*)?(?:public|protected)?\s*[\w<>?\[\]]+\s+(\w+)\s*\(([^)]*)\)\s*\{?/g,
    ],
    'python-playwright': [
        /def\s+(\w+)\s*\(([^)]*)\)\s*(?:->\s*[^:]+)?\s*:/g,
    ],
    'js-playwright': [
        /(?:async\s+)?(\w+)\s*\(([^)]*)\)\s*\{/g,
    ],
    'uft-vbscript': [
        /(?:Public\s+|Private\s+)?(?:Sub|Function)\s+(\w+)\s*\(([^)]*)\)/gi,
    ],
};

function extractPublicMethodSignatures(src: string, framework: string | null): ExtractedMethod[] {
    const patterns = METHOD_PATTERNS[framework || 'selenium-java'] || METHOD_PATTERNS['selenium-java'];
    const found: ExtractedMethod[] = [];
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const pat of patterns) {
            pat.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = pat.exec(line)) !== null) {
                const name = m[1];
                if (!name || /^(if|for|while|switch|catch|return|throw|new|typeof|import|super|constructor|main|toString)$/.test(name)) continue;
                const args = m[2].trim() ? m[2].split(',').map((s) => s.trim()) : [];
                found.push({ name, args, line: i + 1, excerpt: line.trim().slice(0, 200) });
            }
        }
    }
    // Dedupe by name (keep first occurrence).
    const seen = new Set<string>();
    return found.filter((m) => { if (seen.has(m.name)) return false; seen.add(m.name); return true; });
}

interface LocatorLite { fieldName: string; xpath: string; description: string; }

function extractLocatorsForPage(src: string, framework: string | null): LocatorLite[] {
    // Reuse the strategy from cs_qa_extract_legacy_locators inline to avoid a tool round-trip.
    // Focused on the "field = By.xxx(...)" shape most page objects use.
    const out: LocatorLite[] = [];
    const lines = src.split('\n');
    const patterns: Array<{ re: RegExp; strategyKind: 'xpath' | 'css' | 'id' | 'name' }> = framework === 'selenium-csharp' ? [
        { re: /(\w+)\s*=\s*By\.XPath\s*\(\s*(['"])((?:(?!\2).)*)\2\s*\)/g, strategyKind: 'xpath' },
        { re: /(\w+)\s*=\s*By\.Id\s*\(\s*(['"])((?:(?!\2).)*)\2\s*\)/g, strategyKind: 'id' },
    ] : framework === 'uft-vbscript' ? [
        // No `By.` construct — inline `.WebXxx("name")` — extraction is harder.
        // Return empty for VBScript; migrator will need to inspect raw source.
    ] : [
        // Selenium-Java, Cucumber-JVM, Python/JS Playwright — common shape
        { re: /(?:private|public|protected|final|static)?\s*(?:By|WebElement|Locator)?\s*(\w+)\s*=\s*By\.xpath\s*\(\s*(['"`])((?:(?!\2).)*)\2\s*\)/g, strategyKind: 'xpath' },
        { re: /(?:private|public|protected|final|static)?\s*(?:By|WebElement|Locator)?\s*(\w+)\s*=\s*By\.id\s*\(\s*(['"`])((?:(?!\2).)*)\2\s*\)/g, strategyKind: 'id' },
        { re: /(?:private|public|protected|final|static)?\s*(?:By|WebElement|Locator)?\s*(\w+)\s*=\s*By\.name\s*\(\s*(['"`])((?:(?!\2).)*)\2\s*\)/g, strategyKind: 'name' },
        { re: /(?:private|public|protected|final|static)?\s*(?:By|WebElement|Locator)?\s*(\w+)\s*=\s*By\.cssSelector\s*\(\s*(['"`])((?:(?!\2).)*)\2\s*\)/g, strategyKind: 'css' },
    ];
    for (const line of lines) {
        for (const p of patterns) {
            p.re.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = p.re.exec(line)) !== null) {
                const fieldName = m[1];
                const rawValue = m[3] || m[2] || '';
                if (!fieldName || !rawValue) continue;
                let xpath = rawValue;
                if (p.strategyKind === 'id') xpath = `//*[@id='${rawValue}']`;
                else if (p.strategyKind === 'name') xpath = `//*[@name='${rawValue}']`;
                else if (p.strategyKind === 'css') xpath = `<needs manual xpath conversion from CSS: ${rawValue}>`;
                out.push({ fieldName, xpath, description: humanizeFieldName(fieldName) });
            }
        }
    }
    return out;
}

function humanizeFieldName(name: string): string {
    return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
}

function detectUnmappedAbstractions(src: string, framework: string | null): UnmappedAbstraction[] {
    const out: UnmappedAbstraction[] = [];
    const lines = src.split('\n');
    const rules: Array<{ re: RegExp; label: string; hint: string; frameworks?: string[] }> = [
        { re: /extends\s+PageFactory/, label: 'PageFactory inheritance', hint: 'CSBasePage does not need PageFactory. Extend CSBasePage directly.' },
        { re: /@FindBy\b/, label: 'Selenium PageFactory @FindBy annotation', hint: 'Rewrite each @FindBy field as @CSGetElement({xpath: ...}).' },
        { re: /new\s+WebDriverWait/, label: 'WebDriverWait manual wait', hint: 'Framework uses element.waitForVisible(ms) / expect.poll on the page — no ad-hoc WebDriverWait.' },
        { re: /ExpectedConditions\./, label: 'Selenium ExpectedConditions', hint: 'Move the wait into a page method: this.<elem>.waitForVisible(ms).' },
        { re: /Actions\s*\(\s*driver\s*\)/, label: 'Selenium Actions chain', hint: 'Framework wrappers cover hover/drag/keypress — consult the migrate-<framework> skill for the mapping.' },
        { re: /(?:driver|browser|context)\.(?:manage|switch_to|window_handles)/, label: 'Driver.manage/switch_to abstraction', hint: 'Framework hides tab/window/frame management via basePage helpers — see the skill.' },
        { re: /Browser\("[^"]*"\)\.Page\(/, label: 'UFT Browser/Page navigation', hint: 'CSBrowserManager owns the page instance. Use this.page in the emitted class.' },
        { re: /Reporter\.ReportEvent/, label: 'UFT Reporter.ReportEvent', hint: 'Use CSReporter.pass/info/fail/warn instead.' },
    ];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const r of rules) {
            if (r.frameworks && (!framework || !r.frameworks.includes(framework))) continue;
            if (r.re.test(line)) {
                out.push({ label: r.label, line: i + 1, excerpt: line.trim().slice(0, 200), hint: r.hint });
            }
        }
    }
    return out;
}

function renderPageSkeleton(opts: {
    className: string;
    slug: string;
    locators: LocatorLite[];
    methods: ExtractedMethod[];
    frameworkName: string;
}): string {
    const elementFields = opts.locators.map((l) =>
        `    @CSGetElement({ xpath: '${l.xpath.replace(/'/g, "\\'")}', description: '${l.description.replace(/'/g, "\\'")}', selfHeal: true })\n    private ${l.fieldName}!: CSWebElement;`,
    ).join('\n\n');

    const methodStubs = opts.methods.map((m) => {
        const args = m.args.map((a, i) => `arg${i}: unknown`).join(', ');
        return `    public async ${m.name}(${args}): Promise<void> {\n        // TODO(migrator agent): fill body using migrate-${opts.frameworkName} skill training pairs\n        // Legacy signature: ${m.excerpt}\n        throw new Error('${m.name}: not yet migrated');\n    }`;
    }).join('\n\n');

    return `import { CSBasePage } from '@mdakhan.mak/cs-playwright-test-framework';
import { CSPage } from '@mdakhan.mak/cs-playwright-test-framework/bdd';
import { CSGetElement, CSWebElement } from '@mdakhan.mak/cs-playwright-test-framework/element';

@CSPage('${opts.slug}')
export class ${opts.className} extends CSBasePage {

${elementFields || '    // (no locators extracted — migrator agent will add them)'}

    protected initializeElements(): void {}

${methodStubs || '    // (no methods extracted — migrator agent will add them from source)'}
}
`;
}
