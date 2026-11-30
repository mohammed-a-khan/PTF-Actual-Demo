/**
 * cs_qa_index_features — enumerate .feature files + their scenarios/tags.
 *
 * Also detects duplicate @TC:NNN tags (framework rule: each ADO test-case id
 * maps to exactly one scenario).
 *
 * TTL-cached. Payload capped at index-output.
 */

import { z } from 'zod';
import type { ToolRegistration } from '../../interceptor/types';
import { registerTool } from '../registry';
import { loadEnv } from '../../config/env';
import { scanFiles, readSafely, relToRoot } from './scan';
import { TtlCache } from '../../cache/ttl-cache';

const InputSchema = z.object({
    glob: z.string().optional().describe('Substring the file path must contain. Default: "/features/".'),
    topN: z.number().int().min(1).max(100).optional().default(30),
    forceRescan: z.boolean().optional().default(false),
}).strict();
type Input = z.infer<typeof InputSchema>;

const ScenarioInfo = z.object({
    name: z.string(),
    line: z.number(),
    isOutline: z.boolean(),
    tags: z.array(z.string()),
});

const FeatureInfo = z.object({
    path: z.string(),
    featureName: z.string(),
    tags: z.array(z.string()),
    scenarioCount: z.number(),
    scenarios: z.array(ScenarioInfo),
});

const OutputSchema = z.object({
    root: z.string(),
    totalFeatures: z.number(),
    totalScenarios: z.number(),
    returned: z.number(),
    truncated: z.boolean(),
    features: z.array(FeatureInfo),
    /** Duplicate @TC:NNN tags (framework rule: unique across the project). */
    duplicateTestCaseTags: z.array(z.object({
        tag: z.string(),
        locations: z.array(z.string()),
    })),
    cacheHit: z.boolean(),
});
type Output = z.infer<typeof OutputSchema>;
type Feature = z.infer<typeof FeatureInfo>;
type Scenario = z.infer<typeof ScenarioInfo>;

interface Cached { root: string; features: Feature[]; }
const CACHE = new TtlCache<string, Cached>(50, 5 * 60 * 1000);

const registration: ToolRegistration<Input, Output> = {
    name: 'cs_qa_index_features',
    description: 'Enumerate Gherkin .feature files with their scenarios + tags. Flags duplicate @TC:NNN tags across the project. TTL-cached.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'index-output',
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (input, _ctx) => {
        const env = loadEnv();
        const glob = input.glob || '/features/';
        const cacheKey = `${env.workspaceRoot}::${glob}`;

        let cached = input.forceRescan ? undefined : CACHE.get(cacheKey);
        const cacheHit = !!cached;
        if (!cached) {
            cached = buildIndex(env.workspaceRoot, glob);
            CACHE.set(cacheKey, cached);
        }

        const topN = input.topN ?? 30;
        const returned = cached.features.slice(0, topN);
        const totalScenarios = cached.features.reduce((sum, f) => sum + f.scenarioCount, 0);

        return {
            root: cached.root,
            totalFeatures: cached.features.length,
            totalScenarios,
            returned: returned.length,
            truncated: returned.length < cached.features.length,
            features: returned,
            duplicateTestCaseTags: findDupeTcTags(cached.features),
            cacheHit,
        };
    },
};

registerTool(registration);
export default registration;

export function _clearCache(): void { CACHE.clear(); }

const FEATURE_HEADER_RE = /^\s*Feature\s*:\s*(.+?)\s*$/m;
const SCENARIO_RE = /^\s*(Scenario|Scenario Outline)\s*:\s*(.+?)\s*$/;
const TAG_LINE_RE = /^\s*@[\w:.-]+.*$/;

function buildIndex(root: string, pathContains: string): Cached {
    const scan = scanFiles({ root, extensions: ['.feature'], pathContains, maxFiles: 2000 });
    const features: Feature[] = [];
    for (const abs of scan.files) {
        const src = readSafely(abs);
        if (!src) continue;
        const parsed = parseFeature(src);
        if (!parsed) continue;
        features.push({
            path: relToRoot(abs, root),
            featureName: parsed.name,
            tags: parsed.featureTags,
            scenarioCount: parsed.scenarios.length,
            scenarios: parsed.scenarios,
        });
    }
    return { root, features };
}

function parseFeature(src: string): { name: string; featureTags: string[]; scenarios: Scenario[] } | null {
    const featureHeaderMatch = FEATURE_HEADER_RE.exec(src);
    if (!featureHeaderMatch) return null;
    const name = featureHeaderMatch[1];

    const lines = src.split('\n');
    let featureTags: string[] = [];
    let pendingTags: string[] = [];
    const scenarios: Scenario[] = [];

    let seenFeatureHeader = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (TAG_LINE_RE.test(trimmed)) {
            const tags = trimmed.split(/\s+/).filter((t) => t.startsWith('@'));
            pendingTags.push(...tags);
            continue;
        }

        if (/^\s*Feature\s*:/.test(trimmed)) {
            featureTags = [...pendingTags];
            pendingTags = [];
            seenFeatureHeader = true;
            continue;
        }

        const sc = SCENARIO_RE.exec(trimmed);
        if (sc && seenFeatureHeader) {
            scenarios.push({
                name: sc[2],
                line: i + 1,
                isOutline: sc[1] === 'Scenario Outline',
                tags: [...pendingTags],
            });
            pendingTags = [];
            continue;
        }

        // Any non-tag, non-blank line without a Scenario header resets pending tags
        // (Gherkin: tags apply to the NEXT keyword only).
        if (trimmed.length > 0 && !trimmed.startsWith('#') && pendingTags.length > 0 && seenFeatureHeader) {
            const isKeyword = /^(Background|Rule|Given|When|Then|And|But|Examples|\|)/.test(trimmed);
            if (isKeyword) pendingTags = [];
        }
    }

    return { name, featureTags, scenarios };
}

function findDupeTcTags(features: Feature[]): Output['duplicateTestCaseTags'] {
    const map = new Map<string, string[]>();
    for (const f of features) {
        for (const s of f.scenarios) {
            for (const tag of s.tags) {
                const m = /^@TC:(\d+)$/i.exec(tag);
                if (!m) continue;
                const key = `@TC:${m[1]}`;
                const arr = map.get(key) || [];
                arr.push(`${f.path}:${s.line}`);
                map.set(key, arr);
            }
        }
    }
    const dupes: Output['duplicateTestCaseTags'] = [];
    for (const [tag, locations] of map) {
        if (locations.length > 1) dupes.push({ tag, locations });
    }
    return dupes;
}
