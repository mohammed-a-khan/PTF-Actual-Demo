/**
 * cs_qa_find_similar_page — locate the closest existing page object to a URL or name.
 *
 * Ranks by:
 *   1. Slug substring match (@CSPage('<slug>')) vs. the requested URL fragments
 *   2. Class-name token overlap vs. the requested name
 *   3. Element count (richer = more useful pattern reference)
 *
 * Uses the page-object index cache — no extra tree walk.
 */

import { z } from 'zod';
import type { ToolRegistration } from '../../interceptor/types';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { scanFiles, readSafely, relToRoot } from './scan';
import { TtlCache } from '../../cache/ttl-cache';

const InputSchema = z.object({
    urlOrName: z.string().min(1).optional().describe('URL fragment ("/payments/wire") or plain name ("WireMatchProcess") to search for. Either this OR `description` is required.'),
    description: z.string().min(1).optional().describe('Alias for urlOrName. Accepted for convenience because callers often reach for `description` naturally.'),
    topN: z.number().int().min(1).max(10).optional().default(5),
    glob: z.string().optional().describe('Path filter for candidate pages. Default: "/pages/".'),
}).strict().refine((v) => v.urlOrName || v.description, {
    message: 'Provide either urlOrName or description.',
});
type Input = z.infer<typeof InputSchema>;

const PageCandidate = z.object({
    path: z.string(),
    className: z.string(),
    slug: z.string().optional(),
    elementCount: z.number(),
    similarityScore: z.number(),
});

const OutputSchema = z.object({
    query: z.string(),
    matches: z.array(PageCandidate),
    note: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

// Reuse a light in-file index (parallel to cs_qa_index_page_objects but sample-only fields).
interface Candidate { path: string; className: string; slug?: string; elementCount: number; }
const CACHE = new TtlCache<string, Candidate[]>(50, 5 * 60 * 1000);

const registration: ToolRegistration<Input, Output> = {
    name: 'cs_qa_find_similar_page',
    description: 'Given a URL fragment or page name, return top-N existing page objects most similar. Feed to generator so it patterns after existing conventions.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'index-output',
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (input, _ctx) => {
        const env = loadEnv();
        const glob = input.glob || '/pages/';
        const key = `${env.workspaceRoot}::${glob}`;
        let candidates = CACHE.get(key);
        if (!candidates) {
            candidates = buildCandidates(env.workspaceRoot, glob);
            CACHE.set(key, candidates);
        }

        const query = (input.urlOrName || input.description)!;
        const ranked = candidates
            .map((c) => ({ ...c, similarityScore: scoreSimilarity(c, query) }))
            .filter((c) => c.similarityScore > 0)
            .sort((a, b) => b.similarityScore - a.similarityScore)
            .slice(0, input.topN ?? 5);

        return {
            query,
            matches: ranked,
            note: ranked.length === 0
                ? 'No similar page found. Consider seeding the generator with a fresh scaffold.'
                : `Top ${ranked.length} match(es). Pattern after the highest-scoring one for wrapper conventions.`,
        };
    },
};

registerTool(registration);
export default registration;

export function _clearCache(): void { CACHE.clear(); }

const CLASS_RE = /class\s+([A-Z]\w+)\s+extends\s+CSBasePage/;
const CSPAGE_RE = /@CSPage\(['"]([^'"]+)['"]\)/;
const CSGETELEMENT_COUNT_RE = /@CSGetElement\(/g;

function buildCandidates(root: string, pathContains: string): Candidate[] {
    const scan = scanFiles({ root, extensions: ['.ts'], pathContains, maxFiles: 5000 });
    const out: Candidate[] = [];
    for (const abs of scan.files) {
        const src = readSafely(abs);
        if (!src) continue;
        const cls = CLASS_RE.exec(src);
        if (!cls) continue;
        const slug = CSPAGE_RE.exec(src)?.[1];
        const elementCount = (src.match(CSGETELEMENT_COUNT_RE) || []).length;
        out.push({
            path: relToRoot(abs, root),
            className: cls[1],
            slug,
            elementCount,
        });
    }
    return out;
}

function scoreSimilarity(c: Candidate, query: string): number {
    const q = query.toLowerCase();
    const qTokens = tokenize(q);
    if (qTokens.length === 0) return 0;

    let score = 0;

    // 1. Slug substring bonus (URL fragments)
    if (c.slug) {
        const slug = c.slug.toLowerCase();
        if (slug === q) score += 1.0;
        else if (slug.includes(q) || q.includes(slug)) score += 0.6;
        else {
            const overlap = tokenOverlap(qTokens, tokenize(slug));
            if (overlap > 0) score += 0.3 * overlap;
        }
    }

    // 2. Class-name token overlap
    const clsTokens = tokenize(c.className.toLowerCase());
    const clsOverlap = tokenOverlap(qTokens, clsTokens);
    score += 0.4 * clsOverlap;

    // 3. Element-count bonus (log-scale — a page with 40 elements is only 2x more useful than one with 10)
    if (score > 0 && c.elementCount > 0) {
        score += Math.min(0.15, Math.log10(c.elementCount + 1) * 0.05);
    }

    return score;
}

function tokenize(s: string): string[] {
    return s
        .replace(/[/_\-.]/g, ' ')
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length > 1);
}

function tokenOverlap(a: string[], b: string[]): number {
    if (a.length === 0 || b.length === 0) return 0;
    const setB = new Set(b);
    let hits = 0;
    for (const t of a) if (setB.has(t)) hits += 1;
    return hits / Math.max(a.length, b.length);
}
