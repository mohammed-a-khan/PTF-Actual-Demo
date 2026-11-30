/**
 * cs_qa_extract_selectors_from_page — parse a page-object .ts file and
 * return every @CSGetElement selector for downstream audit.
 *
 * Pure parser — no browser interaction. Feeds the /audit-page-object
 * workflow which then calls Playwright MCP browser_verify_element_visible
 * per selector to check whether the page-object matches reality.
 *
 * Why this exists:
 * Existing page-objects can be lying — fabricated by an earlier bad
 * generation, drifted from the app after a UI refactor, or copy-pasted
 * from a similar screen without update. cs-qa needs a way to verify
 * an existing page-object's selectors against the live app BEFORE
 * reusing it in a new test.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { typedError } from '../../types/typed-errors';

const InputSchema = z.object({
    pageObjectPath: z.string().min(1).describe('Workspace-relative or absolute path to the page-object .ts file.'),
}).strict();
type Input = z.infer<typeof InputSchema>;

const Selector = z.object({
    fieldName: z.string().describe('Class field the selector is bound to (e.g. `firstNameField`).'),
    xpath: z.string().optional(),
    css: z.string().optional(),
    role: z.string().optional(),
    accessibleName: z.string().optional(),
    description: z.string().optional(),
    waitForVisible: z.boolean().optional(),
    /** 1-indexed line where the @CSGetElement decorator starts. */
    line: z.number(),
});

const OutputSchema = z.object({
    pageObjectPath: z.string(),
    className: z.string(),
    slug: z.string().optional().describe('The @CSPage(slug) value if the class uses it.'),
    selectorCount: z.number(),
    selectors: z.array(Selector),
    baseUrl: z.string().optional().describe('URL fragment from navigateToUrl(...) calls in the class body.'),
    warnings: z.array(z.string()),
});
type Output = z.infer<typeof OutputSchema>;

registerTool<Input, Output>({
    name: 'cs_qa_extract_selectors_from_page',
    description: 'Parse a page-object .ts file and return every @CSGetElement selector (xpath/css/role) with its field name + line number. Read-only. Feed into the audit workflow to verify selectors against the live app.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'index-output',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input) => {
        const env = loadEnv();
        const abs = path.isAbsolute(input.pageObjectPath)
            ? input.pageObjectPath
            : path.join(env.workspaceRoot, input.pageObjectPath);
        if (!fs.existsSync(abs)) {
            throw typedError('file-not-found', `Page-object not found: ${input.pageObjectPath}`, 'pageObjectPath');
        }
        const raw = fs.readFileSync(abs, 'utf-8');
        const lines = raw.split(/\r?\n/);
        const warnings: string[] = [];

        // Class name: `export class NamePage extends CSBasePage {`
        const classMatch = /(?:export\s+)?class\s+(\w+)\s+extends\s+CSBasePage/.exec(raw);
        const className = classMatch ? classMatch[1] : path.basename(abs, '.ts');
        if (!classMatch) warnings.push('Could not locate `class X extends CSBasePage` — page may not be a framework page-object.');

        // Optional @CSPage('<slug>')
        const slugMatch = /@CSPage\(\s*['"`]([^'"`]+)['"`]\s*\)/.exec(raw);
        const slug = slugMatch ? slugMatch[1] : undefined;

        // Base URL: look for `this.navigateToUrl('<url>')` in method bodies.
        const urlMatch = /\bnavigateToUrl\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/.exec(raw);
        const baseUrl = urlMatch ? urlMatch[1] : undefined;

        // Extract every @CSGetElement({...}) decorator. The block is single-brace
        // JS-object literal syntax, ordered but not JSON. Regex captures the
        // inside of the parentheses; we then parse the key:value pairs.
        // Line number = the line the `@CSGetElement` starts on.
        const selectors: z.infer<typeof Selector>[] = [];
        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            const ln = lines[lineIdx];
            const decoStart = ln.indexOf('@CSGetElement(');
            if (decoStart < 0) continue;

            // Find the matching `)` — may span multiple lines. Walk with depth counter.
            const startOffset = lines.slice(0, lineIdx).reduce((s, l) => s + l.length + 1, 0) + decoStart;
            const closeOffset = findMatchingParen(raw, startOffset + '@CSGetElement('.length - 1);
            if (closeOffset < 0) {
                warnings.push(`Unclosed @CSGetElement decorator at line ${lineIdx + 1}`);
                continue;
            }
            const decoBody = raw.substring(startOffset + '@CSGetElement('.length, closeOffset);
            const kv = parseDecoratorObject(decoBody);

            // Field name — the next `<name>!:` or `<name> :` after the decorator's `)`.
            const afterDeco = raw.substring(closeOffset + 1);
            const fieldMatch = /^\s*(?:public\s+|private\s+|protected\s+|readonly\s+)*\s*(\w+)\s*!?\s*:/.exec(afterDeco);
            const fieldName = fieldMatch ? fieldMatch[1] : `(unknown-field-line-${lineIdx + 1})`;

            selectors.push({
                fieldName,
                xpath: kv.xpath,
                css: kv.css,
                role: kv.role,
                accessibleName: kv.name || kv.accessibleName,
                description: kv.description,
                waitForVisible: kv.waitForVisible === 'true' ? true : kv.waitForVisible === 'false' ? false : undefined,
                line: lineIdx + 1,
            });
        }

        return {
            pageObjectPath: input.pageObjectPath,
            className,
            slug,
            selectorCount: selectors.length,
            selectors,
            baseUrl,
            warnings,
        };
    },
});

/**
 * Find the matching `)` for a `(` at position openIdx. Handles nested parens,
 * string literals (single/double/backtick), and escapes. Returns -1 if not found.
 */
function findMatchingParen(s: string, openIdx: number): number {
    let depth = 0;
    let inStr: string | null = null;
    let esc = false;
    for (let i = openIdx; i < s.length; i++) {
        const c = s[i];
        if (esc) { esc = false; continue; }
        if (inStr) {
            if (c === '\\') { esc = true; continue; }
            if (c === inStr) inStr = null;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
        if (c === '(') depth++;
        else if (c === ')') { depth--; if (depth === 0) return i; }
    }
    return -1;
}

/**
 * Parse a single-level JS-object-literal decorator body into a string map.
 * Handles `key: 'value'`, `key: "value"`, `key: value`. Doesn't recurse into
 * nested objects (@CSGetElement selectors don't have them).
 */
function parseDecoratorObject(body: string): Record<string, string> {
    const result: Record<string, string> = {};
    // Match key: value pairs where value is a string literal, a bare token, or a boolean.
    // Regex — split by commas at top level (no nested braces expected in our decorators).
    const trimmed = body.trim().replace(/^\{/, '').replace(/\}$/, '');
    // Naive top-level split at commas — safe here because we don't nest.
    let depth = 0;
    let inStr: string | null = null;
    let esc = false;
    let start = 0;
    const parts: string[] = [];
    for (let i = 0; i < trimmed.length; i++) {
        const c = trimmed[i];
        if (esc) { esc = false; continue; }
        if (inStr) {
            if (c === '\\') { esc = true; continue; }
            if (c === inStr) inStr = null;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
        if (c === '{' || c === '[' || c === '(') depth++;
        else if (c === '}' || c === ']' || c === ')') depth--;
        else if (c === ',' && depth === 0) {
            parts.push(trimmed.substring(start, i));
            start = i + 1;
        }
    }
    parts.push(trimmed.substring(start));

    for (const part of parts) {
        const m = /^\s*(\w+)\s*:\s*(.*?)\s*$/s.exec(part);
        if (!m) continue;
        const key = m[1];
        let value = m[2].trim();
        // Strip quotes if present
        if ((value.startsWith("'") && value.endsWith("'")) ||
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith('`') && value.endsWith('`'))) {
            value = value.slice(1, -1);
        }
        result[key] = value;
    }
    return result;
}
