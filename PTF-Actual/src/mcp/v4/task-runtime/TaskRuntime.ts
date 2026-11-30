import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { getCsQaPaths, runDir, type CsQaPaths } from '../runtime/cs-qa-paths';
import { withFileLock } from '../runtime/flock';
import { v4Error } from '../runtime/typed-errors';

export const TaskStatusEnum = z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']);
export type TaskStatus = z.infer<typeof TaskStatusEnum>;

export const TaskRecordSchema = z.object({
    taskId: z.string(),
    runId: z.string(),
    kind: z.string(),
    status: TaskStatusEnum,
    progress: z.number().min(0).max(100).default(0),
    message: z.string().default(''),
    createdIso: z.string(),
    startedIso: z.string().optional(),
    finishedIso: z.string().optional(),
    result: z.unknown().optional(),
    error: z.object({
        code: z.string(),
        message: z.string(),
        field: z.string().optional(),
    }).optional(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export interface StartTaskOptions {
    runId: string;
    kind: string;
    /** The actual async work. Receives update() to report progress; may throw. */
    work: (update: (patch: TaskUpdatePatch) => Promise<void>, cancelled: () => boolean) => Promise<unknown>;
    csQaPaths?: CsQaPaths;
}

export interface TaskUpdatePatch {
    progress?: number;
    message?: string;
}

const TASK_INDEX = new Map<string, { cancelled: boolean }>();

export function generateTaskId(): string {
    const ts = Date.now().toString(36);
    const rand = Math.random().toString(36).slice(2, 10);
    return `task-${ts}-${rand}`;
}

function tasksDir(runId: string, paths: CsQaPaths): string {
    return path.join(runDir(runId, paths), 'tasks');
}

function taskFilePath(runId: string, taskId: string, paths: CsQaPaths): string {
    return path.join(tasksDir(runId, paths), `${taskId}.json`);
}

export async function startTask(opts: StartTaskOptions): Promise<{ taskId: string }> {
    const paths = opts.csQaPaths ?? getCsQaPaths();
    const dir = tasksDir(opts.runId, paths);
    fs.mkdirSync(dir, { recursive: true });
    const taskId = generateTaskId();
    const record: TaskRecord = {
        taskId,
        runId: opts.runId,
        kind: opts.kind,
        status: 'pending',
        progress: 0,
        message: '',
        createdIso: new Date().toISOString(),
    };
    await writeTask(record, paths);

    const controls = { cancelled: false };
    TASK_INDEX.set(taskId, controls);

    setImmediate(async () => {
        try {
            await mutateTask(taskId, opts.runId, (r) => {
                r.status = 'running';
                r.startedIso = new Date().toISOString();
            }, paths);

            const result = await opts.work(
                async (patch) => {
                    await mutateTask(taskId, opts.runId, (r) => {
                        if (typeof patch.progress === 'number') r.progress = Math.max(0, Math.min(100, patch.progress));
                        if (typeof patch.message === 'string') r.message = patch.message;
                    }, paths);
                },
                () => controls.cancelled,
            );

            await mutateTask(taskId, opts.runId, (r) => {
                if (controls.cancelled) {
                    r.status = 'cancelled';
                } else {
                    r.status = 'completed';
                    r.progress = 100;
                    r.result = result;
                }
                r.finishedIso = new Date().toISOString();
            }, paths);
        } catch (e) {
            const err = e as Error & { typed?: { code: string; field?: string } };
            await mutateTask(taskId, opts.runId, (r) => {
                r.status = controls.cancelled ? 'cancelled' : 'failed';
                r.finishedIso = new Date().toISOString();
                r.error = {
                    code: err.typed?.code ?? 'unknown',
                    message: err.message ?? String(e),
                    field: err.typed?.field,
                };
            }, paths);
        } finally {
            TASK_INDEX.delete(taskId);
        }
    });

    return { taskId };
}

export async function getTask(
    runId: string,
    taskId: string,
    csQaPaths?: CsQaPaths,
): Promise<TaskRecord> {
    const paths = csQaPaths ?? getCsQaPaths();
    const p = taskFilePath(runId, taskId, paths);
    if (!fs.existsSync(p)) {
        throw v4Error('task-not-found', `Task ${taskId} for run ${runId} not found`, 'taskId');
    }
    const raw = fs.readFileSync(p, 'utf-8');
    return TaskRecordSchema.parse(JSON.parse(raw));
}

export function cancelTask(taskId: string): boolean {
    const controls = TASK_INDEX.get(taskId);
    if (!controls) return false;
    controls.cancelled = true;
    return true;
}

async function writeTask(r: TaskRecord, paths: CsQaPaths): Promise<void> {
    const p = taskFilePath(r.runId, r.taskId, paths);
    await withFileLock(p, async () => {
        const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(r, null, 2), 'utf-8');
        fs.renameSync(tmp, p);
    });
}

async function mutateTask(
    taskId: string,
    runId: string,
    mutator: (r: TaskRecord) => void,
    paths: CsQaPaths,
): Promise<TaskRecord> {
    const p = taskFilePath(runId, taskId, paths);
    return withFileLock(p, async () => {
        if (!fs.existsSync(p)) {
            throw v4Error('task-not-found', `Task ${taskId} not found while mutating`, 'taskId');
        }
        const current = TaskRecordSchema.parse(JSON.parse(fs.readFileSync(p, 'utf-8')));
        mutator(current);
        const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf-8');
        fs.renameSync(tmp, p);
        return current;
    });
}

export async function waitForTask(
    runId: string,
    taskId: string,
    opts: { pollMs?: number; timeoutMs?: number; csQaPaths?: CsQaPaths } = {},
): Promise<TaskRecord> {
    const pollMs = opts.pollMs ?? 50;
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    while (true) {
        const t = await getTask(runId, taskId, opts.csQaPaths);
        if (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') return t;
        if (Date.now() >= deadline) {
            throw v4Error('task-still-running', `Task ${taskId} did not finish within ${timeoutMs}ms`, 'taskId', { last: t });
        }
        await new Promise((r) => setTimeout(r, pollMs));
    }
}
