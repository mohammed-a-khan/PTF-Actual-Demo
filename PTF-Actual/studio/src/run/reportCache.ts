/**
 * What the Studio takes from each run's report data file, read once.
 *
 * Several screens (Quality, Healed locators, coverage, the release gate) read the same report files, each the
 * whole file, on every visit. On a network drive every read is slow, so a screen could take minutes. Here each
 * file is read and parsed once; what is taken from it (the results, the start time, the heals) is kept with the
 * file's size and modification time, and taken again only when the file changed. It is also kept on this computer's
 * own disk (the Studio's folder), so after a restart a report is only looked at (its size and time), not read.
 */
import * as fs from 'fs';
import * as path from 'path';

const VERSION = 1;
const MAX_ENTRIES = 2000;

interface Entry { mtimeMs: number; size: number; values: Record<string, unknown> }

const mem = new Map<string, Entry>();
let diskFile: string | null = null;
let saveTimer: NodeJS.Timeout | null = null;
/** The last parsed files (a screen takes several things from one file in a row). */
const parsed: Array<{ key: string; mtimeMs: number; size: number; data: unknown }> = [];

/** Keep the cache on disk in this folder (the Studio's own folder on this computer). */
export function useReportCacheDir(dir: string): void {
    diskFile = path.join(dir, 'cache', `reports-v${VERSION}.json`);
    try {
        const d = JSON.parse(fs.readFileSync(diskFile, 'utf8')) as { version: number; entries: Record<string, Entry> };
        if (d.version === VERSION && d.entries && typeof d.entries === 'object') for (const [k, v] of Object.entries(d.entries)) if (!mem.has(k)) mem.set(k, v);
    } catch { /* none yet, or unreadable: built again */ }
}

function scheduleSave(): void {
    if (!diskFile || saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        if (!diskFile) return;
        try {
            // The newest entries, at most MAX_ENTRIES (reports deleted since are dropped when the file is gone).
            const keep = [...mem.entries()].filter(([k]) => fs.existsSync(k)).slice(-MAX_ENTRIES);
            fs.mkdirSync(path.dirname(diskFile), { recursive: true });
            const tmp = `${diskFile}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, entries: Object.fromEntries(keep) }));
            fs.renameSync(tmp, diskFile);
        } catch { /* a cache: the next save tries again */ }
    }, 2000);
    saveTimer.unref?.();
}

/**
 * A value taken from a report data file (`what` names it: 'summary', 'startTime', 'heals'…): from the cache while
 * the file has the same size and modification time, else computed from the file's parsed JSON and kept.
 * Throws as reading or parsing the file would (a file being written, a damaged one).
 */
export function fromReport<T>(file: string, what: string, compute: (data: any) => T): T { // eslint-disable-line @typescript-eslint/no-explicit-any
    const key = path.resolve(file);
    const st = fs.statSync(key);
    let e = mem.get(key);
    if (!e || e.mtimeMs !== st.mtimeMs || e.size !== st.size) { e = { mtimeMs: st.mtimeMs, size: st.size, values: {} }; mem.delete(key); mem.set(key, e); }
    if (what in e.values) return e.values[what] as T;
    let p = parsed.find((x) => x.key === key && x.mtimeMs === st.mtimeMs && x.size === st.size);
    if (!p) {
        p = { key, mtimeMs: st.mtimeMs, size: st.size, data: JSON.parse(fs.readFileSync(key, 'utf8')) };
        parsed.unshift(p);
        parsed.length = Math.min(parsed.length, 4);
    }
    const v = compute(p.data);
    e.values[what] = v;
    if (mem.size > MAX_ENTRIES * 1.2) { const drop = mem.size - MAX_ENTRIES; for (const k of [...mem.keys()].slice(0, drop)) mem.delete(k); }
    scheduleSave();
    return v;
}

/** Forget everything (tests). */
export function clearReportCache(): void { mem.clear(); parsed.length = 0; }
