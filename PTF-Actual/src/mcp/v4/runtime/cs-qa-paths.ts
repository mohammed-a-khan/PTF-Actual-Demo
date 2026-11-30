import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';

const OVERRIDE_ENV = 'CS_QA_HOME';

export interface CsQaPaths {
    root: string;
    runs: string;
    projects: string;
    learnedHeals: string;
    config: string;
}

let cached: CsQaPaths | undefined;

export function getCsQaPaths(overrideEnv: NodeJS.ProcessEnv = process.env): CsQaPaths {
    if (cached && overrideEnv === process.env) return cached;
    const root = overrideEnv[OVERRIDE_ENV] || path.join(os.homedir(), '.cs-qa');
    const paths: CsQaPaths = {
        root,
        runs: path.join(root, 'runs'),
        projects: path.join(root, 'projects'),
        learnedHeals: path.join(root, 'learned-heals'),
        config: path.join(root, 'config.json'),
    };
    if (overrideEnv === process.env) cached = paths;
    return paths;
}

export function ensureCsQaTree(paths: CsQaPaths = getCsQaPaths()): void {
    fs.mkdirSync(paths.runs, { recursive: true });
    fs.mkdirSync(paths.projects, { recursive: true });
    fs.mkdirSync(paths.learnedHeals, { recursive: true });
}

export function runDir(runId: string, paths: CsQaPaths = getCsQaPaths()): string {
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(runId)) {
        throw new Error(`Invalid runId shape: ${runId}`);
    }
    return path.join(paths.runs, runId);
}

export function projectDir(projectSlug: string, paths: CsQaPaths = getCsQaPaths()): string {
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(projectSlug)) {
        throw new Error(`Invalid projectSlug shape: ${projectSlug}`);
    }
    return path.join(paths.projects, projectSlug);
}

export function _resetCache(): void {
    cached = undefined;
}
