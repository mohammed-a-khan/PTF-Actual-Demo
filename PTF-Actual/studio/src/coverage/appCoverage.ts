/**
 * Which application code each test runs. The application (a Node.js service) runs with its inspector open
 * (node --inspect=host:port); while the tests run, the Studio asks it for V8's precise coverage every fraction of a
 * second (each answer holds what ran since the last one), and gives each slice to the scenario that was running
 * then (from the start and end times in the framework's report; tests run one at a time for this). The result:
 * for each scenario, the files and lines of the application it ran; for each file, its lines run by any test and
 * the tests that run it. "Which tests run this file" picks the tests for a change of the application.
 * TypeScript or bundled code: lines are mapped back through the source map when the script carries one (inline,
 * or a .map file next to it).
 */
import * as fs from 'fs';
import * as path from 'path';
import { originalFor, readInlineMap, ScriptMap, decodeMappings } from '../debug/inspector';

interface Range { startOffset: number; endOffset: number; count: number }
interface FunctionCoverage { functionName: string; ranges: Range[]; isBlockCoverage: boolean }
interface ScriptCoverage { scriptId: string; url: string; functions: FunctionCoverage[] }

/** A small Chrome DevTools Protocol client over the inspector's WebSocket. */
export class Cdp {
    private ws: WebSocket;
    private seq = 0;
    private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>(); // eslint-disable-line @typescript-eslint/no-explicit-any
    readonly ready: Promise<void>;
    closed = false;
    constructor(url: string) {
        this.ws = new WebSocket(url);
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener('open', () => resolve());
            this.ws.addEventListener('error', () => reject(new Error(`Could not connect to the application's inspector (${url}).`)));
        });
        this.ws.addEventListener('message', (ev) => {
            let m: { id?: number; result?: unknown; error?: { message: string } };
            try { m = JSON.parse(String((ev as MessageEvent).data)); } catch { return; }
            if (m.id === undefined) return;
            const p = this.pending.get(m.id);
            if (!p) return;
            this.pending.delete(m.id);
            if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
        });
        this.ws.addEventListener('close', () => { this.closed = true; for (const p of this.pending.values()) p.reject(new Error('The inspector connection closed.')); this.pending.clear(); });
    }
    send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
        const id = ++this.seq;
        return new Promise<T>((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); });
    }
    close() { try { this.ws.close(); } catch { /* closed */ } }
}

/**
 * One connection per application, kept open between recordings: when the inspector's connection closes, V8 ends
 * block coverage, and code compiled until then is only reported as whole functions afterwards.
 */
const connections = new Map<string, Cdp>();
export function sharedCdp(wsUrl: string): Cdp {
    const c = connections.get(wsUrl);
    if (c && !c.closed) return c;
    const n = new Cdp(wsUrl);
    connections.set(wsUrl, n);
    n.ready.catch(() => connections.delete(wsUrl));
    return n;
}
export function closeShared(): void { for (const c of connections.values()) c.close(); connections.clear(); }

/** The WebSocket address of an inspector given as http://host:port (its /json/list), or as ws://… already. */
export async function inspectorSocket(address: string): Promise<string> {
    const a = address.trim();
    if (/^wss?:\/\//i.test(a)) return a;
    const base = /^https?:\/\//i.test(a) ? a.replace(/\/+$/, '') : `http://${a}`;
    let list: Array<{ webSocketDebuggerUrl?: string; type?: string }>;
    try {
        const r = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(5000) });
        list = await r.json() as typeof list;
    } catch (e) { throw new Error(`No Node.js inspector answers at ${base} (start the application with node --inspect=${base.replace(/^https?:\/\//, '')}): ${(e as Error).message}`); }
    const t = list.find((x) => x.webSocketDebuggerUrl && (x.type ?? 'node') === 'node') ?? list.find((x) => x.webSocketDebuggerUrl);
    if (!t?.webSocketDebuggerUrl) throw new Error(`The inspector at ${base} lists no target.`);
    return t.webSocketDebuggerUrl;
}

/** Lines (1-based) that ran, from one script's function ranges: inner ranges with count 0 did not run. */
export function linesRun(source: string, fns: FunctionCoverage[]): { ran: Set<number>; known: Set<number>; whole: number } {
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
    const lineOf = (off: number) => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= off) lo = mid; else hi = mid - 1; } return lo + 1; };
    // Each character's count: outer ranges first, inner ones override (V8 lists them nested, outer first).
    const ran = new Set<number>(), known = new Set<number>();
    const ranges: Range[] = fns.flatMap((f) => f.ranges).filter((r) => r.endOffset > r.startOffset);
    // Whole-script range (offset 0 to the end) is the module body: it ran once at load; keep it out of "known".
    const top = ranges.filter((r) => !(r.startOffset === 0 && r.endOffset >= source.length - 1));
    const counts = new Int32Array(source.length).fill(-1);
    for (const r of top.sort((a, b) => (a.startOffset - b.startOffset) || (b.endOffset - a.endOffset))) for (let i = r.startOffset; i < Math.min(r.endOffset, source.length); i++) counts[i] = r.count;
    for (let i = 0; i < source.length; i++) {
        if (counts[i] < 0 || /\s/.test(source[i])) continue;
        const ln = lineOf(i);
        known.add(ln);
        if (counts[i] > 0) ran.add(ln);
    }
    // Functions V8 reports without their blocks (compiled before block coverage started): run as a whole.
    const whole = fns.filter((f) => !f.isBlockCoverage && f.ranges[0]?.count > 0 && !(f.ranges[0].startOffset === 0 && f.ranges[0].endOffset >= source.length - 1)).length;
    return { ran, known, whole };
}

export interface Slice { at: number; files: Record<string, number[]> }
export interface RecorderOptions {
    /** Which scripts are the application's: a path prefix (its folder) or a part of the address. */
    include?: string[];
    /** The application's folder (for repository-relative names and source maps on disk). */
    appRoot?: string;
    intervalMs?: number;
}

/** Records the application's coverage in slices of time while tests run. */
export class CoverageRecorder {
    private cdp: Cdp;
    private timer?: NodeJS.Timeout;
    private sources = new Map<string, { file: string; text: string; map: ScriptMap | null }>();
    private known = new Map<string, Set<number>>();
    readonly slices: Slice[] = [];
    private taking = false;
    errors: string[] = [];
    /** Functions seen without block detail (reported whole). */
    wholeFunctions = 0;
    constructor(wsUrl: string, private o: RecorderOptions = {}) { this.cdp = sharedCdp(wsUrl); }

    private wanted(url: string): boolean {
        if (!url || url.startsWith('node:') || !/^file:|^\//.test(url) && !/^[A-Za-z]:\\/.test(url)) return false;
        if (/[\\/]node_modules[\\/]/.test(url)) return false;
        const p = url.replace(/^file:\/\//, '');
        return !this.o.include?.length || this.o.include.some((x) => p.includes(x) || p.startsWith(x));
    }
    private fileName(url: string): string {
        const p = decodeURIComponent(url.replace(/^file:\/\//, ''));
        return this.o.appRoot && p.startsWith(this.o.appRoot) ? path.relative(this.o.appRoot, p).replace(/\\/g, '/') : p;
    }
    private async source(sc: ScriptCoverage) {
        let s = this.sources.get(sc.scriptId);
        if (s) return s;
        const text = (await this.cdp.send<{ scriptSource: string }>('Debugger.getScriptSource', { scriptId: sc.scriptId }).catch(() => ({ scriptSource: '' }))).scriptSource;
        // A source map: inline, or a .map file beside the script on this computer.
        let map: ScriptMap | null = readInlineMap(/\/\/# sourceMappingURL=(data:[^\s]+)/.exec(text)?.[1] ? text : undefined);
        if (!map) {
            const m = /\/\/# sourceMappingURL=([^\s]+\.map)\s*$/.exec(text);
            const local = m ? path.resolve(path.dirname(decodeURIComponent(sc.url.replace(/^file:\/\//, ''))), m[1]) : null;
            if (local && fs.existsSync(local)) { try { const j = JSON.parse(fs.readFileSync(local, 'utf8')) as { sources: string[]; mappings: string }; map = { sources: j.sources.map((x) => path.resolve(path.dirname(local), x)), mappings: decodeMappings(j.mappings) }; } catch { map = null; } }
        }
        s = { file: this.fileName(sc.url), text, map };
        this.sources.set(sc.scriptId, s);
        return s;
    }
    /** Lines of the original file (through the source map) or of the script itself. */
    private mapLines(s: { file: string; map: ScriptMap | null }, lines: Set<number>): Record<string, number[]> {
        if (!s.map) return { [s.file]: [...lines].sort((a, b) => a - b) };
        const out: Record<string, Set<number>> = {};
        for (const ln of lines) {
            const m = s.map.mappings.find((x) => x.genLine === ln - 1);
            if (!m) continue;
            const src = s.map.sources[m.src];
            if (!src || /node_modules/.test(src)) continue;
            const f = this.fileName(src.startsWith('/') || /^[A-Za-z]:/.test(src) ? `file://${src}` : src);
            (out[f] ??= new Set()).add(originalFor(s.map, ln - 1, m.genCol) + 1);
        }
        return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].sort((a, b) => a - b)]));
    }

    async start(): Promise<void> {
        await this.cdp.ready;
        await this.cdp.send('Profiler.enable');
        await this.cdp.send('Debugger.enable');
        // Again on a kept connection: harmless, and it is on whatever happened before.
        await this.cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
        // What ran before the tests (start-up, earlier requests): taken and dropped.
        await this.take(false);
    }
    /** One slice: what ran since the last one. */
    async take(keep = true): Promise<void> {
        // One at a time: a take asked while another runs waits for it, then takes what ran since.
        while (this.current) await this.current;
        this.current = this.takeNow(keep).finally(() => { this.current = undefined; });
        return this.current;
    }
    private current?: Promise<void>;
    private async takeNow(keep: boolean): Promise<void> {
        this.taking = true;
        try {
            const at = Date.now();
            const r = await this.cdp.send<{ result: ScriptCoverage[] }>('Profiler.takePreciseCoverage');
            const files: Record<string, Set<number>> = {};
            for (const sc of r.result) {
                if (!this.wanted(sc.url)) continue;
                const s = await this.source(sc);
                if (!s.text) continue;
                const { ran, known, whole } = linesRun(s.text, sc.functions);
                if (keep) this.wholeFunctions += whole;
                for (const [f, ls] of Object.entries(this.mapLines(s, known))) { const k = this.known.get(f) ?? new Set(); ls.forEach((x) => k.add(x)); this.known.set(f, k); }
                if (!keep || !ran.size) continue;
                for (const [f, ls] of Object.entries(this.mapLines(s, ran))) { const set = (files[f] ??= new Set()); ls.forEach((x) => set.add(x)); }
            }
            if (keep && Object.keys(files).length) this.slices.push({ at, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, [...v]])) });
        } catch (e) { if (this.errors.length < 20) this.errors.push((e as Error).message); } finally { this.taking = false; }
    }
    /** Slices every interval (skipped while one is being taken). */
    poll() { this.timer = setInterval(() => { if (!this.taking) void this.take(); }, this.o.intervalMs ?? 250); }
    async stop(): Promise<{ slices: Slice[]; known: Record<string, number[]>; sources: Record<string, string> }> {
        if (this.timer) clearInterval(this.timer);
        await new Promise((r) => setTimeout(r, 50));
        await this.take();
        // Precise coverage stays on in the application: stopping it drops V8's block detail for the code already
        // compiled, and a later recording would see whole functions as run.
        const sources: Record<string, string> = {};
        // The sources of the files (map-less scripts), for showing the lines: at most 300 files of 512 KB.
        for (const s of this.sources.values()) if (!s.map && Object.keys(sources).length < 300 && s.text.length <= 512 * 1024) sources[s.file] = s.text;
        if (this.wholeFunctions) this.errors.push(`${this.wholeFunctions} times a function was reported as a whole (it was compiled before this connection recorded): its lines show as run when the function ran. Restart the application (with --inspect) and record again for exact lines.`);
        // The connection stays open for the next recording (see sharedCdp).
        return { slices: this.slices, known: Object.fromEntries([...this.known].map(([k, v]) => [k, [...v].sort((a, b) => a - b)])), sources };
    }
}

export interface ScenarioTime { name: string; feature: string; start: number; end: number; status: string }
export interface AppCoverage {
    id: string;
    project: string; env: string; run?: string; at: string; app: string;
    scenarios: Array<{ name: string; feature: string; status: string; files: Record<string, number[]>; lines: number }>;
    files: Array<{ file: string; known: number; ran: number; percent: number; scenarios: string[]; lines: number[]; knownLines: number[] }>;
    /** Code that ran outside any scenario (before, between or after). */
    outside: number;
    total: { known: number; ran: number; percent: number };
    sources?: Record<string, string>;
    errors?: string[];
}

/** Each slice to the scenario running at its time (a slice holds what ran since the previous one). */
export function attribute(slices: Slice[], times: ScenarioTime[], known: Record<string, number[]>): Omit<AppCoverage, 'id' | 'project' | 'env' | 'at' | 'app'> {
    const per = new Map<string, Record<string, Set<number>>>();
    let outside = 0;
    let prev = slices.length ? slices[0].at - 250 : 0;
    for (const s of slices) {
        // The slice holds what ran in (prev, at]: the scenario running when it was taken; else the one that
        // overlaps most of it (at least half); else outside the scenarios (start-up, timers between tests).
        const from = prev, to = s.at;
        prev = s.at;
        // (Of scenarios one after another, the one that started last: a slice just after A ended may hold B's start.)
        let sc: ScenarioTime | undefined = times.filter((t) => to >= t.start && to <= t.end + 100).sort((a, b) => b.start - a.start)[0];
        if (!sc) {
            let best = 0;
            for (const t of times) {
                const overlap = Math.min(to, t.end) - Math.max(from, t.start);
                if (overlap > best && overlap >= (to - from) / 2) { best = overlap; sc = t; }
            }
        }
        if (!sc) { outside++; continue; }
        const key = `${sc.feature}\u0000${sc.name}`;
        const m = per.get(key) ?? {};
        for (const [f, ls] of Object.entries(s.files)) { const set = (m[f] ??= new Set()); ls.forEach((x) => set.add(x)); }
        per.set(key, m);
    }
    const scenarios = times.map((t) => {
        const m = per.get(`${t.feature}\u0000${t.name}`) ?? {};
        const files = Object.fromEntries(Object.entries(m).map(([f, v]) => [f, [...v].sort((a, b) => a - b)]));
        return { name: t.name, feature: t.feature, status: t.status, files, lines: Object.values(files).reduce((a, x) => a + x.length, 0) };
    });
    const allFiles = new Set([...Object.keys(known), ...scenarios.flatMap((s) => Object.keys(s.files))]);
    const files = [...allFiles].map((file) => {
        const ran = new Set<number>(); const by: string[] = [];
        for (const s of scenarios) if (s.files[file]?.length) { s.files[file].forEach((x) => ran.add(x)); by.push(s.name); }
        const k = new Set([...(known[file] ?? []), ...ran]);
        return { file, known: k.size, ran: ran.size, percent: k.size ? Math.round((ran.size / k.size) * 1000) / 10 : 0, scenarios: by, lines: [...ran].sort((a, b) => a - b), knownLines: [...k].sort((a, b) => a - b) };
    }).sort((a, b) => a.percent - b.percent || a.file.localeCompare(b.file));
    const tk = files.reduce((a, f) => a + f.known, 0), tr = files.reduce((a, f) => a + f.ran, 0);
    return { scenarios, files, outside, total: { known: tk, ran: tr, percent: tk ? Math.round((tr / tk) * 1000) / 10 : 0 } };
}

/** The tests that run any of these files (paths as in the coverage, or ending with them). */
export function testsForFiles(c: Pick<AppCoverage, 'scenarios'>[], changed: string[]): Array<{ name: string; feature: string; files: string[] }> {
    const want = changed.map((x) => x.replace(/\\/g, '/').replace(/^\.\//, ''));
    const hit = (f: string) => want.some((w) => f === w || f.endsWith(`/${w}`) || w.endsWith(`/${f}`));
    const out = new Map<string, { name: string; feature: string; files: Set<string> }>();
    for (const cov of c) for (const s of cov.scenarios) {
        const fs_ = Object.keys(s.files).filter(hit);
        if (!fs_.length) continue;
        const k = `${s.feature}\u0000${s.name}`;
        const e = out.get(k) ?? { name: s.name, feature: s.feature, files: new Set<string>() };
        fs_.forEach((f) => e.files.add(f));
        out.set(k, e);
    }
    return [...out.values()].map((x) => ({ ...x, files: [...x.files] }));
}
