import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { getCsQaPaths, ensureCsQaTree, projectDir, type CsQaPaths } from '../runtime/cs-qa-paths';
import { withFileLock } from '../runtime/flock';
import { v4Error } from '../runtime/typed-errors';
import type {
    IMemoryStore,
    ProjectMemory,
    LearnedHeal,
    AppRegistryEntry,
} from '../runtime/interfaces';

const APP_SCREEN_SCHEMA = z.object({
    label: z.string(),
    url: z.string(),
    xpathAnchors: z.array(z.string()).default([]),
    lastSeenIso: z.string(),
});

const APP_ENTRY_SCHEMA = z.object({
    name: z.string(),
    baseUrl: z.string(),
    credentialsRef: z.string().optional(),
    screens: z.array(APP_SCREEN_SCHEMA).default([]),
});

const PROJECT_MEMORY_SCHEMA = z.object({
    projectSlug: z.string(),
    apps: z.array(APP_ENTRY_SCHEMA).default([]),
    frameworkConventions: z.record(z.string(), z.unknown()).optional(),
    lastUpdatedIso: z.string(),
});

const LEARNED_HEAL_SCHEMA = z.object({
    signature: z.string(),
    pattern: z.string(),
    projectSlug: z.string().optional(),
    fixJson: z.record(z.string(), z.unknown()),
    successCount: z.number().int().nonnegative(),
    firstSeenIso: z.string(),
    lastAppliedIso: z.string(),
});

export class FileKnowledgeStore implements IMemoryStore {
    constructor(private readonly paths: CsQaPaths = getCsQaPaths()) {
        ensureCsQaTree(paths);
    }

    async readProject(projectSlug: string): Promise<ProjectMemory | undefined> {
        const p = this.projectPath(projectSlug);
        if (!fs.existsSync(p)) return undefined;
        try {
            const raw = fs.readFileSync(p, 'utf-8');
            const parsed = PROJECT_MEMORY_SCHEMA.parse(JSON.parse(raw));
            return parsed;
        } catch (e) {
            throw v4Error(
                'run-state-corrupt',
                `Project memory for '${projectSlug}' is corrupt: ${(e as Error).message}`,
                'projectSlug',
                { projectSlug, path: p },
            );
        }
    }

    async writeProject(projectSlug: string, mem: ProjectMemory): Promise<void> {
        const validated = PROJECT_MEMORY_SCHEMA.parse({
            ...mem,
            projectSlug,
            lastUpdatedIso: new Date().toISOString(),
        });
        const dir = projectDir(projectSlug, this.paths);
        fs.mkdirSync(dir, { recursive: true });
        const p = path.join(dir, 'memory.json');
        await withFileLock(p, async () => {
            const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
            fs.writeFileSync(tmp, JSON.stringify(validated, null, 2), 'utf-8');
            fs.renameSync(tmp, p);
        });
    }

    async upsertApp(projectSlug: string, app: AppRegistryEntry): Promise<ProjectMemory> {
        const dir = projectDir(projectSlug, this.paths);
        fs.mkdirSync(dir, { recursive: true });
        const p = path.join(dir, 'memory.json');
        return withFileLock(p, async () => {
            const current = fs.existsSync(p)
                ? PROJECT_MEMORY_SCHEMA.parse(JSON.parse(fs.readFileSync(p, 'utf-8')))
                : this.emptyMemory(projectSlug);
            const idx = current.apps.findIndex((a) => a.name === app.name);
            if (idx >= 0) current.apps[idx] = app;
            else current.apps.push(app);
            current.lastUpdatedIso = new Date().toISOString();
            const validated = PROJECT_MEMORY_SCHEMA.parse(current);
            const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
            fs.writeFileSync(tmp, JSON.stringify(validated, null, 2), 'utf-8');
            fs.renameSync(tmp, p);
            return validated;
        });
    }

    async readLearnedHeals(): Promise<LearnedHeal[]> {
        const dir = this.paths.learnedHeals;
        if (!fs.existsSync(dir)) return [];
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
        const heals: LearnedHeal[] = [];
        for (const f of files) {
            try {
                const raw = fs.readFileSync(path.join(dir, f), 'utf-8');
                heals.push(LEARNED_HEAL_SCHEMA.parse(JSON.parse(raw)));
            } catch {
                // Skip corrupt heal — don't fail the whole read
            }
        }
        return heals;
    }

    async appendLearnedHeal(heal: LearnedHeal): Promise<void> {
        const validated = LEARNED_HEAL_SCHEMA.parse(heal);
        const dir = this.paths.learnedHeals;
        fs.mkdirSync(dir, { recursive: true });
        const p = path.join(dir, `${sanitizeSignature(validated.signature)}.json`);
        await withFileLock(p, async () => {
            let existing: LearnedHeal | undefined;
            if (fs.existsSync(p)) {
                try {
                    existing = LEARNED_HEAL_SCHEMA.parse(JSON.parse(fs.readFileSync(p, 'utf-8')));
                } catch {
                    // treat corrupt as absent — overwrite
                }
            }
            const merged: LearnedHeal = existing
                ? {
                    ...existing,
                    fixJson: validated.fixJson,
                    successCount: existing.successCount + validated.successCount,
                    lastAppliedIso: validated.lastAppliedIso,
                    projectSlug: validated.projectSlug ?? existing.projectSlug,
                }
                : validated;
            const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
            fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf-8');
            fs.renameSync(tmp, p);
        });
    }

    private projectPath(projectSlug: string): string {
        return path.join(projectDir(projectSlug, this.paths), 'memory.json');
    }

    private emptyMemory(projectSlug: string): ProjectMemory {
        return {
            projectSlug,
            apps: [],
            lastUpdatedIso: new Date().toISOString(),
        };
    }
}

function sanitizeSignature(sig: string): string {
    return sig.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'heal';
}

export function computeFailureSignature(input: {
    errorClass?: string;
    normalizedMessage: string;
    stackTop?: string;
}): string {
    const parts = [input.errorClass ?? 'Error', input.normalizedMessage, input.stackTop ?? ''];
    const raw = parts.join('|');
    let hash = 5381;
    for (let i = 0; i < raw.length; i++) hash = ((hash << 5) + hash + raw.charCodeAt(i)) | 0;
    const hex = (hash >>> 0).toString(16).padStart(8, '0');
    return hex;
}
