/**
 * Shared file-walk + read helper for indexing tools.
 *
 * Uses fast-glob if available, else falls back to a Node-only walker.
 * Skips node_modules / .git / dist / _salvage.
 */

import * as fs from 'fs';
import * as path from 'path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.cct-qa', '_salvage']);

export interface ScanOptions {
    /** Root directory (typically the workspace root). */
    root: string;
    /** File extension filter, e.g. ['.ts', '.tsx']. */
    extensions: readonly string[];
    /** Optional path-fragment filter (e.g. '/pages/' for page-object files). */
    pathContains?: string;
    /** Max files to return (bounded for token safety). */
    maxFiles?: number;
}

export interface ScanResult {
    /** Absolute paths. */
    files: string[];
    /** True if we hit the maxFiles cap. */
    truncated: boolean;
    /** Root-relative path from which the scan started. */
    root: string;
}

export function scanFiles(opts: ScanOptions): ScanResult {
    const results: string[] = [];
    const maxFiles = opts.maxFiles ?? 5000;
    const exts = new Set(opts.extensions.map((e) => e.toLowerCase()));
    let truncated = false;

    const stack: string[] = [opts.root];
    while (stack.length > 0 && results.length < maxFiles) {
        const dir = stack.pop() as string;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch { continue; }
        for (const e of entries) {
            if (e.isSymbolicLink()) continue;
            if (e.isDirectory()) {
                if (SKIP_DIRS.has(e.name)) continue;
                if (e.name.startsWith('.') && e.name !== '.github') continue;
                stack.push(path.join(dir, e.name));
                continue;
            }
            if (!e.isFile()) continue;
            const ext = path.extname(e.name).toLowerCase();
            if (!exts.has(ext)) continue;
            const full = path.join(dir, e.name);
            // Normalize separators BEFORE substring compare — path.join uses '\'
            // on Windows, but pathContains callers pass forward-slash filters
            // like '/pages/'. Without normalization every indexer returned
            // empty results on Windows.
            const normalizedForFilter = full.split(path.sep).join('/');
            if (opts.pathContains && !normalizedForFilter.includes(opts.pathContains)) continue;
            results.push(full);
            if (results.length >= maxFiles) {
                truncated = true;
                break;
            }
        }
    }
    return { files: results, truncated, root: opts.root };
}

/** Read a file safely; returns '' on failure. */
export function readSafely(file: string): string {
    try {
        return fs.readFileSync(file, 'utf-8');
    } catch {
        return '';
    }
}

/** Relativize an absolute path against the workspace root. */
export function relToRoot(abs: string, root: string): string {
    const rel = path.relative(root, abs);
    return rel.split(path.sep).join('/');
}
