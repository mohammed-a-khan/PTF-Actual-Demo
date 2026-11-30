/**
 * Shared types + helpers for the legacy-transpile tool family.
 *
 * Design principle (per §4.3 + research finding: AI ceiling ~65-70%):
 * transpilers do STRUCTURAL extraction (imports, class shape, locators,
 * method signatures) deterministically. Semantic body translation is the
 * migrator agent's job — it fills the emitted skeleton using the training
 * pairs in .github/skills/migrate-<framework>/examples/.
 *
 * Transpilers REFUSE to emit code for abstractions they don't have a
 * mapping rule for. Unmapped abstractions get returned as `unmappedAbstractions[]`
 * so the migrator agent knows what needs manual attention or a new training pair.
 */

import { z } from 'zod';

/** Every legacy framework we can currently ingest. */
export const LegacyFrameworkSchema = z.enum([
    'selenium-java',
    'selenium-csharp',
    'cucumber-jvm',
    'python-playwright',
    'js-playwright',
    'uft-vbscript',
]);
export type LegacyFramework = z.infer<typeof LegacyFrameworkSchema>;

/** Common locator shape — one entry per extracted locator. */
export const LegacyLocatorSchema = z.object({
    /** Framework-native locator string (xpath/css/id/name/etc). */
    raw: z.string(),
    /** Strategy — best guess. Used to steer the transpiler's rewrite. */
    strategy: z.enum(['xpath', 'css', 'id', 'name', 'linkText', 'className', 'tagName', 'accessibility', 'unknown']),
    /** Line number in the source file (1-based). */
    line: z.number().int(),
    /** Surrounding line text (up to 200 chars) for context. */
    contextLine: z.string(),
    /**
     * The variable name / field name the locator was assigned to
     * (`private By loginButton = By.xpath(...)` → `loginButton`). Empty when
     * locator is inline.
     */
    fieldName: z.string().optional(),
});
export type LegacyLocator = z.infer<typeof LegacyLocatorSchema>;

/** What every transpile-* tool returns for its "we can't touch this" set. */
export const UnmappedAbstractionSchema = z.object({
    /** A short label the migrator agent can look up in the framework's skill file. */
    label: z.string(),
    /** Line number in source. */
    line: z.number().int(),
    /** The raw source excerpt that we're refusing to transpile. */
    excerpt: z.string(),
    /** Suggested next step. */
    hint: z.string(),
});
export type UnmappedAbstraction = z.infer<typeof UnmappedAbstractionSchema>;

/**
 * Heuristic → framework detection. Reads the file's first ~4KB and matches
 * against known-signature import statements + syntax markers.
 */
export function detectFrameworkFromSource(source: string, filePath: string): { framework: LegacyFramework | null; confidence: 'high' | 'medium' | 'low'; evidence: string[] } {
    const evidence: string[] = [];
    const head = source.slice(0, 4096);
    const ext = filePath.toLowerCase().split('.').pop() || '';

    // Selenium-Java
    if (/import\s+org\.openqa\.selenium/.test(head)) evidence.push('import org.openqa.selenium');
    if (/import\s+org\.testng/.test(head)) evidence.push('import org.testng');
    if (/import\s+org\.junit/.test(head)) evidence.push('import org.junit');
    if (evidence.some((e) => e.startsWith('import org.openqa.selenium')) && ext === 'java') {
        // Check for Cucumber-JVM tags → distinguish selenium-java from cucumber-jvm
        if (/import\s+io\.cucumber/.test(head)) return { framework: 'cucumber-jvm', confidence: 'high', evidence: [...evidence, 'import io.cucumber'] };
        return { framework: 'selenium-java', confidence: 'high', evidence };
    }
    // Cucumber-JVM (without Selenium, e.g., pure API tests)
    if (/import\s+io\.cucumber/.test(head) && ext === 'java') {
        return { framework: 'cucumber-jvm', confidence: 'high', evidence: [...evidence, 'import io.cucumber'] };
    }
    // Selenium-C#
    if (/using\s+OpenQA\.Selenium/.test(head)) evidence.push('using OpenQA.Selenium');
    if (evidence.some((e) => e.startsWith('using OpenQA.Selenium')) && (ext === 'cs')) {
        return { framework: 'selenium-csharp', confidence: 'high', evidence };
    }
    // Python-Playwright
    if (/from\s+playwright\.(sync_api|async_api)/.test(head)) evidence.push('from playwright.*_api');
    if (evidence.some((e) => e.startsWith('from playwright')) && ext === 'py') {
        return { framework: 'python-playwright', confidence: 'high', evidence };
    }
    // JS-Playwright (plain — NOT our own framework)
    const jsPlaywrightImports = /(?:const|import)\s*\{[^}]*\}\s*=?\s*(?:require\(['"]@playwright\/test['"]\)|from\s+['"]@playwright\/test['"])/;
    if (jsPlaywrightImports.test(head)) evidence.push('@playwright/test import');
    if (evidence.some((e) => e.includes('@playwright/test')) && (ext === 'js' || ext === 'ts' || ext === 'mjs')) {
        // Distinguish OUR framework from raw Playwright.
        if (/@mdakhan\.mak\/cs-playwright-test-framework/.test(head)) {
            return { framework: null, confidence: 'high', evidence: [...evidence, 'already using CS framework — nothing to migrate'] };
        }
        return { framework: 'js-playwright', confidence: 'high', evidence };
    }
    // UFT / VBScript
    if (ext === 'vbs' || ext === 'qfl' || ext === 'mts' || ext === 'mtr') {
        evidence.push(`.${ext} extension`);
        // Look for UFT/QTP-specific globals
        if (/\bBrowser\s*\(/.test(head) || /\bPage\s*\(/.test(head) || /\bReporter\.ReportEvent/.test(head)) {
            evidence.push('UFT globals (Browser/Page/Reporter)');
            return { framework: 'uft-vbscript', confidence: 'high', evidence };
        }
        return { framework: 'uft-vbscript', confidence: 'medium', evidence };
    }

    return { framework: null, confidence: 'low', evidence: evidence.length > 0 ? evidence : ['no known framework signatures found'] };
}
