/**
 * cs_qa_extract_legacy_locators — regex/AST-lite scan for element locators.
 *
 * Extracts locators from legacy source with best-effort strategy detection
 * (xpath/css/id/name/linkText/etc). Returns line + context so the migrator
 * agent can build the mapping table when it emits `@CSGetElement` fields.
 */

import * as fs from 'fs';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { LegacyLocatorSchema, LegacyFrameworkSchema, detectFrameworkFromSource, type LegacyFramework, type LegacyLocator } from './shared';
import { safePath } from '../parsers/shared';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    path: z.string().min(1),
    /** Overrides framework detection when supplied. */
    framework: LegacyFrameworkSchema.optional(),
}).strict();

const OutputSchema = z.object({
    path: z.string(),
    framework: LegacyFrameworkSchema.nullable(),
    locators: z.array(LegacyLocatorSchema),
    count: z.number(),
    truncated: z.boolean(),
});

const MAX_LOCATORS = 500;

registerTool({
    name: 'cs_qa_extract_legacy_locators',
    description: 'Regex-scan a legacy source file for element locators (By.xpath/css/id/name, driver.find_element, page.locator, etc). Returns raw/strategy/line/context/field per locator.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'index-output',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const abs = safePath(input.path, env.workspaceRoot);
        if (!fs.existsSync(abs)) throw typedError('file-not-found', `File not found: ${abs}`, 'path');
        const src = fs.readFileSync(abs, 'utf-8');
        const framework = input.framework || detectFrameworkFromSource(src, abs).framework;

        const locators: LegacyLocator[] = [];
        const lines = src.split('\n');
        const patterns = LOCATOR_PATTERNS[framework || 'selenium-java'] || LOCATOR_PATTERNS.default;

        for (let i = 0; i < lines.length && locators.length < MAX_LOCATORS; i++) {
            const line = lines[i];
            for (const p of patterns) {
                p.regex.lastIndex = 0;
                let m: RegExpExecArray | null;
                while ((m = p.regex.exec(line)) !== null && locators.length < MAX_LOCATORS) {
                    const raw = m[p.rawGroup] || '';
                    if (!raw) continue;
                    // Field-name heuristic: look leftward for `<type> <name> =`
                    const beforeMatch = line.slice(0, m.index);
                    const fieldMatch = /(?:private|public|protected|final|static|const|let|var|internal|readonly)\s+[\w<>?]+\s+(\w+)\s*=\s*$/.exec(beforeMatch)
                        || /(\w+)\s*=\s*$/.exec(beforeMatch);
                    locators.push({
                        raw,
                        strategy: p.strategy,
                        line: i + 1,
                        contextLine: line.trim().slice(0, 200),
                        fieldName: fieldMatch?.[1],
                    });
                }
            }
        }

        return {
            path: input.path,
            framework,
            locators,
            count: locators.length,
            truncated: locators.length >= MAX_LOCATORS,
        };
    },
});

interface LocatorPattern {
    regex: RegExp;
    rawGroup: number;
    strategy: LegacyLocator['strategy'];
}

const LOCATOR_PATTERNS: Record<string, LocatorPattern[]> = {
    'selenium-java': [
        { regex: /By\.xpath\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'xpath' },
        { regex: /By\.cssSelector\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'css' },
        { regex: /By\.id\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'id' },
        { regex: /By\.name\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'name' },
        { regex: /By\.linkText\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'linkText' },
        { regex: /By\.className\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'className' },
        { regex: /By\.tagName\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'tagName' },
    ],
    'selenium-csharp': [
        { regex: /By\.XPath\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'xpath' },
        { regex: /By\.CssSelector\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'css' },
        { regex: /By\.Id\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'id' },
        { regex: /By\.Name\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'name' },
        { regex: /By\.LinkText\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'linkText' },
    ],
    'cucumber-jvm': [
        // Cucumber-JVM step files often embed locators via inherited Selenium page objects.
        { regex: /By\.xpath\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'xpath' },
        { regex: /By\.cssSelector\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'css' },
    ],
    'python-playwright': [
        { regex: /page\.locator\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'css' },
        { regex: /driver\.find_element\s*\(\s*By\.XPATH\s*,\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'xpath' },
        { regex: /driver\.find_element\s*\(\s*By\.CSS_SELECTOR\s*,\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'css' },
    ],
    'js-playwright': [
        { regex: /page\.locator\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'css' },
        { regex: /page\.getBy(?:Role|Label|Text|TestId|Title|Placeholder)\s*\(\s*(['"`])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'accessibility' },
    ],
    'uft-vbscript': [
        // UFT: Browser("...").Page("...").WebEdit("username").Set "..."
        // Extract the innermost identifier as the locator.
        { regex: /\.(?:Web(?:Edit|Button|Element|Link|List|CheckBox|Radio|List)|Frame|Image|Page)\s*\(\s*(['"])((?:(?!\1).)*)\1\s*\)/g, rawGroup: 2, strategy: 'name' },
    ],
    default: [
        { regex: /(['"`])(\/\/[^'"`]+)\1/g, rawGroup: 2, strategy: 'xpath' },
    ],
};
