import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { v4Error } from '../runtime/typed-errors';

export interface RunOptions {
    /** Workspace root where the framework test command runs. */
    cwd: string;
    /** Package-manager binary — 'npm', 'yarn', 'pnpm'. */
    packageManager: 'npm' | 'yarn' | 'pnpm';
    /** Script name in package.json (e.g. 'test' → npm run test). */
    scriptName: string;
    /** Extra CLI args passed after `--` to the script. */
    extraArgs?: string[];
    /** Where to persist stdout+stderr. */
    logFilePath: string;
    /** Where the framework writes its JUnit-like XML or JSON report (for parsing). */
    reportFilePath?: string;
    /** Max time before we kill the process. */
    timeoutMs?: number;
    /** Called on each stdout/stderr chunk — used by TaskRuntime to update progress. */
    onProgress?: (chunk: string) => void;
    /** Called between chunk reads to check if the caller wants to bail. */
    isCancelled?: () => boolean;
}

export interface RunResult {
    exitCode: number | null;
    signal: string | null;
    durationMs: number;
    stdoutBytes: number;
    stderrBytes: number;
    logFilePath: string;
    reportFilePath?: string;
    parsedSummary?: TestRunSummary;
}

export interface TestRunSummary {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    failures: TestFailure[];
    /** Any parse error from the report file — non-fatal, run still returns. */
    parseError?: string;
}

export interface TestFailure {
    id: string;
    scenarioId?: string;
    title: string;
    error: string;
    stack?: string;
    screenshotPath?: string;
}

export interface ITestRunner {
    run(opts: RunOptions): Promise<RunResult>;
}

export class SpawnTestRunner implements ITestRunner {
    async run(opts: RunOptions): Promise<RunResult> {
        const start = Date.now();
        const args = [
            opts.packageManager === 'npm' ? 'run' : 'run',
            opts.scriptName,
        ];
        if (opts.extraArgs && opts.extraArgs.length > 0) {
            args.push('--');
            args.push(...opts.extraArgs);
        }

        fs.mkdirSync(path.dirname(opts.logFilePath), { recursive: true });
        const logStream = fs.createWriteStream(opts.logFilePath);
        let stdoutBytes = 0;
        let stderrBytes = 0;

        const child = spawn(opts.packageManager, args, {
            cwd: opts.cwd,
            shell: process.platform === 'win32',
            env: process.env,
        });

        const cancelCheck = setInterval(() => {
            if (opts.isCancelled?.()) {
                try { child.kill('SIGTERM'); } catch { /* ignore */ }
            }
        }, 500);

        child.stdout.on('data', (buf: Buffer) => {
            stdoutBytes += buf.length;
            logStream.write(buf);
            opts.onProgress?.(buf.toString('utf-8'));
        });
        child.stderr.on('data', (buf: Buffer) => {
            stderrBytes += buf.length;
            logStream.write(buf);
            opts.onProgress?.(buf.toString('utf-8'));
        });

        const exitInfo: { code: number | null; signal: string | null } = { code: null, signal: null };
        try {
            await new Promise<void>((resolve, reject) => {
                const timeout = opts.timeoutMs
                    ? setTimeout(() => {
                        try { child.kill('SIGKILL'); } catch { /* ignore */ }
                        reject(v4Error('task-still-running', `Test run exceeded ${opts.timeoutMs}ms`, 'timeoutMs'));
                    }, opts.timeoutMs)
                    : null;
                child.on('exit', (code, signal) => {
                    exitInfo.code = code;
                    exitInfo.signal = signal;
                    if (timeout) clearTimeout(timeout);
                    resolve();
                });
                child.on('error', (e) => {
                    if (timeout) clearTimeout(timeout);
                    reject(v4Error('unknown', `spawn failed: ${e.message}`, 'command'));
                });
            });
        } finally {
            clearInterval(cancelCheck);
            logStream.end();
        }

        const parsed = opts.reportFilePath
            ? await tryParseReport(opts.reportFilePath)
            : undefined;

        return {
            exitCode: exitInfo.code,
            signal: exitInfo.signal,
            durationMs: Date.now() - start,
            stdoutBytes,
            stderrBytes,
            logFilePath: opts.logFilePath,
            reportFilePath: opts.reportFilePath,
            parsedSummary: parsed,
        };
    }
}

/**
 * Try to parse a JUnit XML or JSON report file. Best-effort — parse errors
 * are non-fatal (returned in TestRunSummary.parseError).
 */
export async function tryParseReport(reportPath: string): Promise<TestRunSummary | undefined> {
    if (!fs.existsSync(reportPath)) return undefined;
    const raw = fs.readFileSync(reportPath, 'utf-8');
    if (raw.trim().startsWith('{')) {
        try {
            const j = JSON.parse(raw);
            return parseJsonReport(j);
        } catch (e) {
            return { total: 0, passed: 0, failed: 0, skipped: 0, failures: [], parseError: `JSON parse: ${(e as Error).message}` };
        }
    }
    if (raw.trim().startsWith('<')) {
        return parseJunitXml(raw);
    }
    return { total: 0, passed: 0, failed: 0, skipped: 0, failures: [], parseError: 'unknown report format' };
}

function parseJsonReport(j: unknown): TestRunSummary {
    const o = j as Record<string, unknown>;
    const summary = (o.summary ?? o) as Record<string, unknown>;
    const failures: TestFailure[] = [];
    const scenarios = (o.scenarios ?? o.tests ?? []) as Array<Record<string, unknown>>;
    for (const s of scenarios) {
        const status = String(s.status ?? s.result ?? '');
        if (status === 'failed' || status === 'error') {
            failures.push({
                id: String(s.id ?? s.name ?? failures.length),
                scenarioId: typeof s.scenarioId === 'string' ? s.scenarioId : undefined,
                title: String(s.title ?? s.name ?? '(untitled)'),
                error: String(s.error ?? s.message ?? ''),
                stack: typeof s.stack === 'string' ? s.stack : undefined,
                screenshotPath: typeof s.screenshotPath === 'string' ? s.screenshotPath : undefined,
            });
        }
    }
    return {
        total: Number(summary.total ?? scenarios.length ?? 0),
        passed: Number(summary.passed ?? 0),
        failed: Number(summary.failed ?? failures.length),
        skipped: Number(summary.skipped ?? 0),
        failures,
    };
}

function parseJunitXml(xml: string): TestRunSummary {
    const testsRe = /tests="(\d+)"/;
    const failRe = /failures="(\d+)"/;
    const skipRe = /skipped="(\d+)"/;
    const errRe = /errors="(\d+)"/;
    const total = parseInt(testsRe.exec(xml)?.[1] ?? '0', 10);
    const failed = parseInt(failRe.exec(xml)?.[1] ?? '0', 10);
    const errored = parseInt(errRe.exec(xml)?.[1] ?? '0', 10);
    const skipped = parseInt(skipRe.exec(xml)?.[1] ?? '0', 10);
    const failures: TestFailure[] = [];
    const caseRe = /<testcase\b([^>]*)>([\s\S]*?)<\/testcase>|<testcase\b([^/]*)\/>/g;
    let m: RegExpExecArray | null;
    while ((m = caseRe.exec(xml)) !== null) {
        const inner = m[2] ?? '';
        const attrs = m[1] ?? m[3] ?? '';
        const nameMatch = /name="([^"]*)"/.exec(attrs);
        const failMatch = /<failure\b([^>]*)>([\s\S]*?)<\/failure>|<error\b([^>]*)>([\s\S]*?)<\/error>/.exec(inner);
        if (failMatch) {
            const msgMatch = /message="([^"]*)"/.exec(failMatch[1] ?? failMatch[3] ?? '');
            failures.push({
                id: nameMatch?.[1] ?? `f${failures.length}`,
                title: nameMatch?.[1] ?? '(untitled)',
                error: msgMatch?.[1] ?? (failMatch[2] ?? failMatch[4] ?? '').trim().slice(0, 400),
            });
        }
    }
    return {
        total,
        passed: total - failed - errored - skipped,
        failed: failed + errored,
        skipped,
        failures,
    };
}

// Injectable — swap in tests
let RUNNER: ITestRunner = new SpawnTestRunner();

export function getTestRunner(): ITestRunner {
    return RUNNER;
}

export function _injectTestRunner(r: ITestRunner): void {
    RUNNER = r;
}

export function _resetTestRunner(): void {
    RUNNER = new SpawnTestRunner();
}
