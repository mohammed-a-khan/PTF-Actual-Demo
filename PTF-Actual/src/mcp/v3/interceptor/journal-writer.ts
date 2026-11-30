/**
 * JSONL journal writer.
 *
 * One line per event, append-only. No mutation in place.
 * Uses synchronous `fs.appendFileSync` — cheap for JSONL, ordering is guaranteed,
 * and journal writes are on the critical path only for audit correctness, not throughput.
 */

import * as fs from 'fs';
import * as path from 'path';
import { JOURNAL_FILES } from '../constants';

export type JournalFileKey = keyof typeof JOURNAL_FILES | string;

export class JournalWriter {
    constructor(private readonly journalDir: string) {
        this.ensureDir();
    }

    private ensureDir(): void {
        if (!fs.existsSync(this.journalDir)) {
            fs.mkdirSync(this.journalDir, { recursive: true });
        }
    }

    /**
     * Write one JSON object as a single JSONL line to the named file.
     * `fileKey` can be a known key (from JOURNAL_FILES) or an arbitrary tool-specific name.
     */
    write(fileKey: JournalFileKey, entry: Record<string, unknown>): void {
        this.ensureDir();
        const fileName = (JOURNAL_FILES as Record<string, string>)[fileKey] || `${fileKey}.jsonl`;
        const line = JSON.stringify(entry) + '\n';
        fs.appendFileSync(path.join(this.journalDir, fileName), line, 'utf-8');
    }

    /** Test-only helper — clear all journals under the dir. */
    clearAll(): void {
        if (!fs.existsSync(this.journalDir)) return;
        for (const f of fs.readdirSync(this.journalDir)) {
            if (f.endsWith('.jsonl')) fs.unlinkSync(path.join(this.journalDir, f));
        }
    }
}
