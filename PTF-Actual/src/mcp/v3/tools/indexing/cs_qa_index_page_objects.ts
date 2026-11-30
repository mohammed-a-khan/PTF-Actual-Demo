/**
 * cs_qa_index_page_objects — enumerate framework page objects.
 *
 * Returns for each page:
 *   - path (relative to workspace root)
 *   - className
 *   - slug (from @CSPage('<slug>'))
 *   - elements: [{ name, xpath, description, selfHeal }]
 *   - methods: [name, ...]
 *
 * TTL-cached (default 5 min). Payload capped at index-output (4KB) — the
 * default response returns TOP-N (ranked by element count so generator picks
 * from richest pages first) with truncated:true if the full set overflows.
 */

import * as path from 'path';
import { z } from 'zod';
import type { ToolRegistration } from '../../interceptor/types';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { scanFiles, readSafely, relToRoot } from './scan';
import { TtlCache } from '../../cache/ttl-cache';

const InputSchema = z.object({
    glob: z.string().optional().describe('Substring the file path must contain. Default: "/pages/".'),
    topN: z.number().int().min(1).max(50).optional().default(20),
    forceRescan: z.boolean().optional().default(false),
}).strict();
type Input = z.infer<typeof InputSchema>;

const PageInfo = z.object({
    path: z.string(),
    className: z.string(),
    slug: z.string().optional(),
    elementCount: z.number(),
    methodCount: z.number(),
    elements: z.array(z.object({
        name: z.string(),
        xpath: z.string().optional(),
        description: z.string().optional(),
        selfHeal: z.boolean().optional(),
    })),
    methods: z.array(z.string()),
});

const OutputSchema = z.object({
    root: z.string(),
    totalFound: z.number(),
    returned: z.number(),
    truncated: z.boolean(),
    pages: z.array(PageInfo),
    cacheHit: z.boolean(),
});
type Output = z.infer<typeof OutputSchema>;
type Page = z.infer<typeof PageInfo>;

// Cache keyed by (root, glob). Value is the FULL list, not the top-N slice.
const CACHE = new TtlCache<string, { root: string; totalFound: number; pages: Page[] }>(50, 5 * 60 * 1000);

const registration: ToolRegistration<Input, Output> = {
    name: 'cs_qa_index_page_objects',
    description: 'Enumerate framework page objects (classes extending CSBasePage). Returns class names, slugs, elements, and method names. TTL-cached.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'index-output',
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (input, _ctx) => {
        const env = loadEnv();
        const glob = input.glob || '/pages/';
        const topN = input.topN ?? 20;
        const cacheKey = `${env.workspaceRoot}::${glob}`;

        let cached = input.forceRescan ? undefined : CACHE.get(cacheKey);
        const cacheHit = !!cached;
        if (!cached) {
            cached = buildIndex(env.workspaceRoot, glob);
            CACHE.set(cacheKey, cached);
        }

        // Rank: prefer richer pages (more elements first — they help generator infer patterns).
        const ranked = [...cached.pages].sort((a, b) => b.elementCount - a.elementCount);
        const returned = ranked.slice(0, topN);
        return {
            root: cached.root,
            totalFound: cached.totalFound,
            returned: returned.length,
            truncated: returned.length < cached.pages.length,
            pages: returned,
            cacheHit,
        };
    },
};

registerTool(registration);
export default registration;

/** For tests. */
export function _clearCache(): void { CACHE.clear(); }

function buildIndex(root: string, pathContains: string): { root: string; totalFound: number; pages: Page[] } {
    const scan = scanFiles({ root, extensions: ['.ts'], pathContains, maxFiles: 5000 });
    const pages: Page[] = [];

    for (const abs of scan.files) {
        const src = readSafely(abs);
        if (!src) continue;
        const parsed = parsePageObject(src);
        if (!parsed) continue;
        pages.push({
            path: relToRoot(abs, root),
            className: parsed.className,
            slug: parsed.slug,
            elementCount: parsed.elements.length,
            methodCount: parsed.methods.length,
            elements: parsed.elements,
            methods: parsed.methods,
        });
    }
    return { root, totalFound: pages.length, pages };
}

interface ParsedPage {
    className: string;
    slug?: string;
    elements: Page['elements'];
    methods: string[];
}

const CLASS_RE = /class\s+([A-Z]\w+)\s+extends\s+CSBasePage/;
const CSPAGE_RE = /@CSPage\(['"]([^'"]+)['"]\)/;
const CSGETELEMENT_RE = /@CSGetElement\(\{([^}]+)\}\)\s*(?:public|private|protected)?\s*(\w+)\s*!?\s*:/g;
const METHOD_RE = /(?:public|private|protected)?\s*async?\s*([a-z]\w+)\s*\(/g;

function parsePageObject(src: string): ParsedPage | null {
    const cls = CLASS_RE.exec(src);
    if (!cls) return null;

    const slugMatch = CSPAGE_RE.exec(src);
    const elements: Page['elements'] = [];

    CSGETELEMENT_RE.lastIndex = 0;
    let em: RegExpExecArray | null;
    while ((em = CSGETELEMENT_RE.exec(src)) !== null) {
        const optsBlob = em[1];
        const name = em[2];
        elements.push({
            name,
            xpath: extractStringOpt(optsBlob, 'xpath'),
            description: extractStringOpt(optsBlob, 'description'),
            selfHeal: /selfHeal\s*:\s*true/.test(optsBlob) || undefined,
        });
    }

    const methods: string[] = [];
    METHOD_RE.lastIndex = 0;
    let mm: RegExpExecArray | null;
    while ((mm = METHOD_RE.exec(src)) !== null) {
        // Skip decorator arg matches by requiring the token to be preceded by newline/whitespace and
        // followed by `(` (already in regex). Also skip common false positives.
        const name = mm[1];
        if (name === 'constructor' || name === 'if' || name === 'while' || name === 'for' || name === 'switch' || name === 'catch' || name === 'return' || name === 'throw' || name === 'function') continue;
        if (!methods.includes(name)) methods.push(name);
    }

    return { className: cls[1], slug: slugMatch?.[1], elements, methods };
}

function extractStringOpt(blob: string, key: string): string | undefined {
    const re = new RegExp(`${key}\\s*:\\s*['"\`]([^'"\`]+)['"\`]`);
    const m = re.exec(blob);
    return m ? m[1] : undefined;
}

// Silence unused import (path helpers may be needed later); keeps tree-shaking honest.
void path;
