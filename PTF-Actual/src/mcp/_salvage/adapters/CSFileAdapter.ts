/**
 * File-system adapter for MCP v2. Wraps every filesystem read/write the
 * master tool and mode implementations perform, so:
 *
 *   - tests can inject an in-memory adapter with zero disk touch
 *   - error paths are typed (`{found: false}` beats a thrown ENOENT)
 *   - writes are atomic (tmp + rename) so a crashed process never leaves a
 *     half-written page object or feature file on disk
 *   - path resolution is centralized (repo-relative → absolute) so mode
 *     code never hard-codes `E:\PTF-ADO\...` or forgets to normalise slashes
 *
 * Zero third-party deps. Pure Node fs.
 *
 * @module mcp/v2/adapters/CSFileAdapter
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

// ---------------------------------------------------------------------------
// Interface — the shape modes / tests / the LLM-fetch helpers program against.
// Concrete `CSFileAdapter` uses real fs; `CSInMemoryFileAdapter` (in tests)
// swaps in a Map<path, content>.
// ---------------------------------------------------------------------------

export interface FileAdapter {
    /** Absolute path to the repo root; every relative path passed to this adapter is resolved against it. */
    readonly rootDir: string;

    /**
     * Read UTF-8 text file. Returns `null` when the file doesn't exist;
     * throws ONLY on unexpected I/O errors (permissions, disk failure).
     * Callers pattern-match null instead of catching.
     */
    readText(relPath: string): Promise<string | null>;

    /**
     * Write UTF-8 text file atomically. Creates parent dirs. On crash mid-write,
     * the target file is either the OLD content or the NEW content — never a
     * torn half-write.
     */
    writeText(relPath: string, content: string): Promise<FileWriteResult>;

    /** True iff the file exists and is a regular file. Follows symlinks. */
    exists(relPath: string): Promise<boolean>;

    /**
     * Get file metadata WITHOUT reading its content. Returns null on missing.
     * `checksum` is a SHA1 of the content — computed once and cached per stat.
     * Callers use it to detect "did this change since I last read it."
     */
    stat(relPath: string): Promise<FileStat | null>;

    /**
     * List files matching a glob-like pattern. Returns relative paths.
     * Supports `*`, `**`, `?` — the same subset the framework's data-loading
     * layer uses so mode code inherits familiar semantics.
     */
    glob(pattern: string): Promise<string[]>;

    /**
     * Absolute path for a repo-relative path. Never resolves outside `rootDir`
     * (throws on `../` escapes). Useful when a downstream tool needs an
     * absolute path (spawn, external tool).
     */
    absolute(relPath: string): string;
}

export interface FileStat {
    /** UNIX ms of last modification. */
    mtimeMs: number;
    /** Size in bytes. */
    size: number;
    /** SHA1 hex of content — cached per stat call. */
    checksum: string;
}

export interface FileWriteResult {
    /** Absolute path where the file was written. */
    filePath: string;
    /** Bytes written. */
    bytes: number;
    /** True iff the write changed the file's content (checksum differed from prior). Idempotent writes report false. */
    changed: boolean;
}

// ---------------------------------------------------------------------------
// Concrete implementation — real filesystem.
// ---------------------------------------------------------------------------

export interface CSFileAdapterOptions {
    /** Absolute path to the repo root. Defaults to process.cwd(). */
    rootDir?: string;
}

export class CSFileAdapter implements FileAdapter {
    readonly rootDir: string;

    constructor(opts: CSFileAdapterOptions = {}) {
        this.rootDir = path.resolve(opts.rootDir ?? process.cwd());
    }

    async readText(relPath: string): Promise<string | null> {
        const abs = this.absolute(relPath);
        try {
            return await fs.promises.readFile(abs, 'utf-8');
        } catch (err: any) {
            if (err && err.code === 'ENOENT') return null;
            throw err;
        }
    }

    async writeText(relPath: string, content: string): Promise<FileWriteResult> {
        const abs = this.absolute(relPath);
        await fs.promises.mkdir(path.dirname(abs), { recursive: true });

        // Detect "no-op" writes so callers can skip re-triggering downstream builds.
        const newChecksum = sha1(content);
        let changed = true;
        try {
            const prior = await fs.promises.readFile(abs, 'utf-8');
            if (sha1(prior) === newChecksum) changed = false;
        } catch { /* missing = definitely changed */ }

        // Atomic write via tmp + rename. rename is atomic on POSIX and Windows
        // (within the same volume — we ensure by placing tmp alongside target).
        // Tmp name must be unique across concurrent writes to the same target;
        // pid+timestamp collided when two writes fired within the same millisecond,
        // so we add random bytes to guarantee uniqueness.
        const tmp = `${abs}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.promises.writeFile(tmp, content, 'utf-8');
        await fs.promises.rename(tmp, abs);

        return { filePath: abs, bytes: Buffer.byteLength(content, 'utf-8'), changed };
    }

    async exists(relPath: string): Promise<boolean> {
        const abs = this.absolute(relPath);
        try {
            const s = await fs.promises.stat(abs);
            return s.isFile();
        } catch {
            return false;
        }
    }

    async stat(relPath: string): Promise<FileStat | null> {
        const abs = this.absolute(relPath);
        let s: fs.Stats;
        try {
            s = await fs.promises.stat(abs);
        } catch (err: any) {
            if (err && err.code === 'ENOENT') return null;
            throw err;
        }
        if (!s.isFile()) return null;
        const buf = await fs.promises.readFile(abs);
        return {
            mtimeMs: s.mtimeMs,
            size: s.size,
            checksum: sha1(buf),
        };
    }

    async glob(pattern: string): Promise<string[]> {
        // Minimal glob — no shell shell-out. Supports `**`, `*`, `?`.
        // Walk rootDir tree; test each file path against a regex derived from the pattern.
        const re = globToRegex(pattern);
        const out: string[] = [];
        await walk(this.rootDir, this.rootDir, out, re);
        return out.sort();
    }

    absolute(relPath: string): string {
        const abs = path.resolve(this.rootDir, relPath);
        // Prevent escaping the root — a mode file that tries `../../etc/passwd` fails loudly.
        const rel = path.relative(this.rootDir, abs);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error(`CSFileAdapter: path escapes rootDir: ${relPath}`);
        }
        return abs;
    }
}

// ---------------------------------------------------------------------------
// In-memory adapter for tests. Same interface; content lives in a Map so
// tests don't need a temp dir and can run in parallel without collision.
// ---------------------------------------------------------------------------

export class CSInMemoryFileAdapter implements FileAdapter {
    readonly rootDir = '/mem';
    private readonly files = new Map<string, string>();
    private readonly mtimes = new Map<string, number>();
    private nowMs: number;

    constructor(seed: Record<string, string> = {}) {
        this.nowMs = 1_700_000_000_000; // fixed clock for deterministic tests
        for (const [rel, content] of Object.entries(seed)) {
            this.files.set(this.normalize(rel), content);
            this.mtimes.set(this.normalize(rel), this.nowMs);
        }
    }

    async readText(relPath: string): Promise<string | null> {
        return this.files.get(this.normalize(relPath)) ?? null;
    }

    async writeText(relPath: string, content: string): Promise<FileWriteResult> {
        const key = this.normalize(relPath);
        const prior = this.files.get(key);
        const changed = prior !== content;
        this.files.set(key, content);
        this.mtimes.set(key, ++this.nowMs);
        return { filePath: `${this.rootDir}/${key}`, bytes: Buffer.byteLength(content, 'utf-8'), changed };
    }

    async exists(relPath: string): Promise<boolean> {
        return this.files.has(this.normalize(relPath));
    }

    async stat(relPath: string): Promise<FileStat | null> {
        const key = this.normalize(relPath);
        const content = this.files.get(key);
        if (content === undefined) return null;
        return {
            mtimeMs: this.mtimes.get(key) ?? this.nowMs,
            size: Buffer.byteLength(content, 'utf-8'),
            checksum: sha1(content),
        };
    }

    async glob(pattern: string): Promise<string[]> {
        const re = globToRegex(pattern);
        const out: string[] = [];
        for (const key of this.files.keys()) {
            if (re.test(key)) out.push(key);
        }
        return out.sort();
    }

    absolute(relPath: string): string {
        return `${this.rootDir}/${this.normalize(relPath)}`;
    }

    private normalize(relPath: string): string {
        return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function sha1(input: string | Buffer): string {
    const h = crypto.createHash('sha1');
    h.update(input);
    return h.digest('hex');
}

/** Convert a glob (with `**`, `*`, `?`) to a RegExp anchored to the full path. */
function globToRegex(pattern: string): RegExp {
    // Normalise separators; escape regex metachars EXCEPT our glob wildcards.
    const normalized = pattern.replace(/\\/g, '/');
    let re = '';
    let i = 0;
    while (i < normalized.length) {
        const c = normalized[i];
        if (c === '*' && normalized[i + 1] === '*') {
            re += '.*';
            i += 2;
            if (normalized[i] === '/') i++;
            continue;
        }
        if (c === '*') { re += '[^/]*'; i++; continue; }
        if (c === '?') { re += '[^/]'; i++; continue; }
        if ('.+^$(){}|[]\\'.includes(c)) { re += '\\' + c; i++; continue; }
        re += c;
        i++;
    }
    return new RegExp('^' + re + '$');
}

/** Recursive dir walk, populating `out` with rel-paths of files matching `re`. Skips node_modules + dist + .git for speed. */
async function walk(rootDir: string, cur: string, out: string[], re: RegExp): Promise<void> {
    let entries: fs.Dirent[];
    try {
        entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
        const abs = path.join(cur, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
            await walk(rootDir, abs, out, re);
        } else if (entry.isFile()) {
            const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
            if (re.test(rel)) out.push(rel);
        }
    }
}
