/**
 * cs_qa_index_step_defs — enumerate step-definition classes + their @CSBDDStepDef
 * regexes across the project.
 *
 * Key output: a REGEX INDEX so the generator/migrator can check step-uniqueness
 * (framework rule: every regex must be unique across all step-def files) BEFORE
 * emitting a duplicate. Also flags method-name collisions.
 *
 * TTL-cached. Payload capped at index-output (4KB) — full index goes to
 * resource:// on truncation.
 */

import { z } from 'zod';
import type { ToolRegistration } from '../../interceptor/types';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { scanFiles, readSafely, relToRoot } from './scan';
import { TtlCache } from '../../cache/ttl-cache';

const InputSchema = z.object({
    glob: z.string().optional().describe('Substring the file path must contain. Default: "/steps/".'),
    topN: z.number().int().min(1).max(200).optional().default(50),
    forceRescan: z.boolean().optional().default(false),
    /** If set, only return step-defs whose regex would collide with this new phrase. */
    collidesWith: z.string().optional(),
}).strict();
type Input = z.infer<typeof InputSchema>;

const StepDefInfo = z.object({
    path: z.string(),
    className: z.string(),
    methodName: z.string(),
    /** Original @CSBDDStepDef regex (Gherkin phrase — may contain {string}, {number}, etc.). */
    stepRegex: z.string(),
    /** Line number in the source file (1-based). */
    line: z.number(),
});

const OutputSchema = z.object({
    root: z.string(),
    totalSteps: z.number(),
    returned: z.number(),
    truncated: z.boolean(),
    steps: z.array(StepDefInfo),
    /** Method-name collisions in the whole project (unique methods only rule). */
    methodCollisions: z.array(z.object({
        methodName: z.string(),
        occurrences: z.array(z.string()),
    })),
    cacheHit: z.boolean(),
});
type Output = z.infer<typeof OutputSchema>;
type Step = z.infer<typeof StepDefInfo>;

interface Cached { root: string; steps: Step[]; }
const CACHE = new TtlCache<string, Cached>(50, 5 * 60 * 1000);

const registration: ToolRegistration<Input, Output> = {
    name: 'cs_qa_index_step_defs',
    description: 'Enumerate @CSBDDStepDef bindings. Returns regex/class/method/path per step. Use `collidesWith` to check if a new phrase would clash. TTL-cached.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'index-output',
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (input, _ctx) => {
        const env = loadEnv();
        const glob = input.glob || '/steps/';
        const cacheKey = `${env.workspaceRoot}::${glob}`;

        let cached = input.forceRescan ? undefined : CACHE.get(cacheKey);
        const cacheHit = !!cached;
        if (!cached) {
            cached = buildIndex(env.workspaceRoot, glob);
            CACHE.set(cacheKey, cached);
        }

        let steps = cached.steps;
        if (input.collidesWith) {
            const normalized = normalizeRegex(input.collidesWith);
            steps = steps.filter((s) => normalizeRegex(s.stepRegex) === normalized);
        }
        const topN = input.topN ?? 50;
        const returned = steps.slice(0, topN);

        return {
            root: cached.root,
            totalSteps: cached.steps.length,
            returned: returned.length,
            truncated: returned.length < steps.length,
            steps: returned,
            methodCollisions: findMethodCollisions(cached.steps),
            cacheHit,
        };
    },
};

registerTool(registration);
export default registration;

export function _clearCache(): void { CACHE.clear(); }

const STEPDEF_RE = /@CSBDDStepDef\(['"`]([^'"`]+)['"`]\)\s*(?:public|private|protected)?\s*(?:async\s+)?(\w+)/g;
const CLASS_RE = /class\s+([A-Z]\w+)/;

function buildIndex(root: string, pathContains: string): Cached {
    const scan = scanFiles({ root, extensions: ['.ts'], pathContains, maxFiles: 5000 });
    const steps: Step[] = [];
    for (const abs of scan.files) {
        const src = readSafely(abs);
        if (!src) continue;
        const cls = CLASS_RE.exec(src);
        const className = cls?.[1] || 'unknown';
        const relPath = relToRoot(abs, root);
        STEPDEF_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = STEPDEF_RE.exec(src)) !== null) {
            const stepRegex = m[1];
            const methodName = m[2];
            const line = src.slice(0, m.index).split('\n').length;
            steps.push({ path: relPath, className, methodName, stepRegex, line });
        }
    }
    return { root, steps };
}

/** Normalize placeholder markers so `{string}` in two variants collapses to the same key. */
function normalizeRegex(regex: string): string {
    return regex
        .toLowerCase()
        .replace(/\{[a-z]+\}/g, '{}') // {string}/{int}/{float} → {}
        .replace(/\s+/g, ' ')
        .trim();
}

function findMethodCollisions(steps: Step[]): Output['methodCollisions'] {
    const byName = new Map<string, string[]>();
    for (const s of steps) {
        const arr = byName.get(s.methodName) || [];
        arr.push(`${s.path}:${s.line}`);
        byName.set(s.methodName, arr);
    }
    const collisions: Output['methodCollisions'] = [];
    for (const [methodName, occurrences] of byName) {
        if (occurrences.length > 1) collisions.push({ methodName, occurrences });
    }
    return collisions;
}
