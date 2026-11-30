/**
 * Debug runs: pause before a step (DEBUG_STEPS=true: every step; DEBUG_BREAKPOINTS: the steps at these
 * feature file lines) and/or when a step fails (PAUSE_ON_FAILURE=true), with the browser still open, until a
 * command arrives on standard input:
 *   Enter or "n" / "next"   run the step and pause before the next one
 *   "c" / "continue"         run on to the next breakpoint (and failure, with PAUSE_ON_FAILURE)
 *   "s" / "stop"             end the run
 *   "break add <file>:<line>", "break remove <file>:<line>", "break set <file>:<line>,…"
 *                            change the breakpoints while the run goes on (no answer needed)
 * DEBUG_BREAKPOINTS is a comma-separated list of <feature file>:<line> (paths relative to the project folder).
 * DEBUG_CONTROL=true listens for commands even without breakpoints yet (an editor adding them later).
 * The same in a terminal and in CS Test Studio (which writes the commands). Each pause is also printed as one
 * machine-readable line: "##cs-debug {json}". Parallel workers do not pause (run with --parallel=false).
 *
 * A code debugger attached to the run (CS Test Studio, stepping through a step definition) asks for a pause before
 * the next step when a step leaves the project's code: globalThis[Symbol.for('cs-test.debug')].pauseBeforeNextStep(),
 * evaluated while the process is paused (stdin would be read too late). To step into the step it is paused before,
 * it asks for the step definition's function (stepFunction()) and breaks when it is called.
 * Its Continue calls runToBreakpoint() (no pause before the next step).
 */
import * as path from 'path';
import * as readline from 'readline';
import { CSConfigurationManager } from '../core/CSConfigurationManager';

export interface DebugPause {
    kind: 'before-step' | 'after-failure';
    step: string; scenario?: string; error?: string;
    /** Feature file (relative to the project folder, with /) and line of the step. */
    file?: string; line?: number;
    /** Why it paused before the step: a breakpoint there, or stepping. */
    reason?: 'breakpoint' | 'step';
}

/** A feature file path as breakpoints name it: relative to the project folder, with forward slashes. */
export function breakpointPath(file: string, cwd = process.cwd()): string {
    const rel = path.isAbsolute(file) ? path.relative(cwd, file) : file;
    return rel.split(path.sep).join('/').replace(/^\.\//, '');
}

/** "a.feature:12,b.feature:3" → the set of "a.feature:12"… (invalid entries left out). */
export function parseBreakpoints(list: string): Set<string> {
    const out = new Set<string>();
    for (const raw of list.split(',')) {
        const m = /^\s*(.+?):(\d+)\s*$/.exec(raw);
        if (m && Number(m[2]) > 0) out.add(`${breakpointPath(m[1])}:${Number(m[2])}`);
    }
    return out;
}

export class CSDebugController {
    private static instance: CSDebugController;
    private stepping = false;
    private pauseOnFailure = false;
    private control = false;
    private breakpoints = new Set<string>();
    private ready = false;
    private queue: string[] = [];
    private waiting: ((line: string | null) => void) | null = null;
    private closed = false;
    /** The text of the step paused before (without its keyword), to find its step definition. */
    private pausedStepText: string | null = null;

    static getInstance(): CSDebugController {
        if (!CSDebugController.instance) CSDebugController.instance = new CSDebugController();
        return CSDebugController.instance;
    }

    /** Read the switches once (after the configuration is loaded). */
    private init(): void {
        if (this.ready) return;
        this.ready = true;
        const config = CSConfigurationManager.getInstance();
        const steps = config.getBoolean('DEBUG_STEPS', false), onFailure = config.getBoolean('PAUSE_ON_FAILURE', false);
        const breakpoints = parseBreakpoints(String(config.get('DEBUG_BREAKPOINTS', '') || ''));
        const control = config.getBoolean('DEBUG_CONTROL', false);
        if (!steps && !onFailure && !breakpoints.size && !control) return;
        if (process.env.IS_WORKER === 'true') {
            console.log('[CS-DEBUG] Debugging (DEBUG_STEPS, DEBUG_BREAKPOINTS, PAUSE_ON_FAILURE) does not pause parallel workers: run with --parallel=false to debug.');
            return;
        }
        this.stepping = steps;
        this.pauseOnFailure = onFailure;
        this.breakpoints = breakpoints;
        this.control = true;
        (globalThis as any)[Symbol.for('cs-test.debug')] = {
            pauseBeforeNextStep: () => { this.stepping = true; return true; },
            // Continue in the code debugger: on to the next breakpoint, as "c" here.
            runToBreakpoint: () => { this.stepping = false; return true; },
            stepFunction: () => {
                if (this.pausedStepText === null) return undefined;
                // Loaded here: the step registry imports much of the framework.
                const { findStepDefinition } = require('../bdd/CSBDDDecorators');
                return findStepDefinition(this.pausedStepText)?.handler;
            },
        };
        const rl = readline.createInterface({ input: process.stdin, terminal: false });
        rl.on('line', (line) => {
            // Breakpoint changes apply at once and need no answer.
            if (this.breakpointCommand(line)) return;
            if (this.waiting) { const w = this.waiting; this.waiting = null; w(line); } else this.queue.push(line);
        });
        // No more input (nobody to answer): carry on without pausing rather than waiting forever.
        rl.on('close', () => { this.closed = true; if (this.waiting) { const w = this.waiting; this.waiting = null; w(null); } });
    }

    /** "break add|remove|set …": true when the line was one. */
    private breakpointCommand(line: string): boolean {
        const m = /^\s*break\s+(add|remove|set)\s*(.*)$/i.exec(line);
        if (!m) return false;
        const list = parseBreakpoints(m[2]);
        const op = m[1].toLowerCase();
        if (op === 'set') this.breakpoints = list;
        else for (const b of list) { if (op === 'add') this.breakpoints.add(b); else this.breakpoints.delete(b); }
        console.log(`##cs-debug ${JSON.stringify({ breakpoints: [...this.breakpoints] })}`);
        return true;
    }

    isActive(): boolean { this.init(); return this.control; }

    private read(): Promise<string | null> {
        if (this.queue.length) return Promise.resolve(this.queue.shift()!);
        if (this.closed) return Promise.resolve(null);
        return new Promise((resolve) => { this.waiting = resolve; });
    }

    private async pause(p: DebugPause): Promise<void> {
        const where = p.kind === 'before-step' ? (p.reason === 'breakpoint' ? 'Breakpoint before' : 'Paused before') : 'Paused after a failure in';
        console.log(`[CS-DEBUG] ${where}: ${p.step}${p.file ? `  (${p.file}${p.line ? `:${p.line}` : ''})` : ''}${p.error ? `\n[CS-DEBUG] ${p.error.split('\n')[0]}` : ''}`);
        console.log(`[CS-DEBUG] Enter = ${p.kind === 'before-step' ? 'run this step' : 'go on'}, c = continue, s = stop`);
        console.log(`##cs-debug ${JSON.stringify(p)}`);
        const line = await this.read();
        const cmd = (line ?? 'c').trim().toLowerCase();
        console.log(`##cs-debug ${JSON.stringify({ resumed: true })}`);
        if (cmd === 's' || cmd === 'stop') {
            console.log('[CS-DEBUG] Stopped by the user.');
            process.exit(130);
        }
        if (cmd === 'c' || cmd === 'continue' || line === null) this.stepping = false;
        // "Next" before a step: pause before the following one too (after a failure the scenario ends: no change).
        else if (p.kind === 'before-step') this.stepping = true;
    }

    /** Before a step runs: DEBUG_STEPS, or a breakpoint on its line. */
    async beforeStep(step: string, scenario?: string, featureFile?: string, line?: number, stepText?: string): Promise<void> {
        if (!this.isActive()) return;
        const file = featureFile ? breakpointPath(featureFile) : undefined;
        const atBreakpoint = !!(file && line && this.breakpoints.has(`${file}:${line}`));
        if (!this.stepping && !atBreakpoint) return;
        this.pausedStepText = stepText ?? null;
        try {
            await this.pause({ kind: 'before-step', step, ...(scenario ? { scenario } : {}), ...(file ? { file } : {}), ...(line ? { line } : {}), reason: atBreakpoint ? 'breakpoint' : 'step' });
        } finally { this.pausedStepText = null; }
    }

    /** After a step failed, before the scenario ends and the browser closes (PAUSE_ON_FAILURE). */
    async afterFailure(step: string, error: string, scenario?: string, featureFile?: string, line?: number): Promise<void> {
        if (!this.isActive() || !this.pauseOnFailure) return;
        const file = featureFile ? breakpointPath(featureFile) : undefined;
        await this.pause({ kind: 'after-failure', step, error, ...(scenario ? { scenario } : {}), ...(file ? { file } : {}), ...(line ? { line } : {}) });
    }
}
