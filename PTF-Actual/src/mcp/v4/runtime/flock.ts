import * as fs from 'fs';
import * as path from 'path';
import { v4Error } from './typed-errors';

export interface FlockOptions {
    lockDir?: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
    staleAfterMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_MS = 50;
const DEFAULT_STALE_MS = 60_000;

export async function withFileLock<T>(
    targetPath: string,
    fn: () => Promise<T>,
    opts: FlockOptions = {},
): Promise<T> {
    const lockPath = opts.lockDir
        ? path.join(opts.lockDir, `${path.basename(targetPath)}.lock`)
        : `${targetPath}.lock`;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const pollMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
    const staleMs = opts.staleAfterMs ?? DEFAULT_STALE_MS;
    const deadline = Date.now() + timeoutMs;

    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    while (true) {
        try {
            const fd = fs.openSync(lockPath, 'wx');
            fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
            fs.closeSync(fd);
            try {
                return await fn();
            } finally {
                try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
            }
        } catch (e) {
            if (!isEEXIST(e)) throw e;
            const stale = isStaleLock(lockPath, staleMs);
            if (stale) {
                try { fs.unlinkSync(lockPath); } catch { /* another proc got it */ }
                continue;
            }
            if (Date.now() >= deadline) {
                throw v4Error(
                    'lock-timeout',
                    `Timed out waiting for lock on ${targetPath} after ${timeoutMs}ms`,
                    'lockPath',
                    { lockPath, timeoutMs },
                );
            }
            await sleep(pollMs);
        }
    }
}

function isEEXIST(e: unknown): boolean {
    return typeof e === 'object' && e !== null && (e as NodeJS.ErrnoException).code === 'EEXIST';
}

function isStaleLock(lockPath: string, staleMs: number): boolean {
    try {
        const raw = fs.readFileSync(lockPath, 'utf-8');
        const meta = JSON.parse(raw) as { pid?: number; ts?: number };
        if (typeof meta.ts !== 'number') return true;
        if (Date.now() - meta.ts > staleMs) return true;
        if (typeof meta.pid === 'number' && !isProcessAlive(meta.pid)) return true;
        return false;
    } catch {
        return true;
    }
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
