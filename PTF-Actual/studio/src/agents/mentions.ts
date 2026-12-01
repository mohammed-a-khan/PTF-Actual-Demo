/**
 * #file mentions in a chat message: "#test/shop/features/cart.feature" attaches that file of the repository to the
 * message (its text, as the agent would read it), so the agent works from it without searching. Only files inside the
 * repository, text only, size-limited; secret values masked like everything else the model gets. A "#" word that is no
 * file of the repository (#1, #todo) is left as it is.
 */
import * as fs from 'fs';
import * as path from 'path';

export const MENTION_LIMITS = { files: 8, perFile: 60_000, total: 200_000 };

/** Repository-relative paths mentioned as #path (a word starting with #, with a / or a file extension). */
export function mentionedPaths(text: string): string[] {
    const out: string[] = [];
    for (const m of text.matchAll(/(^|[\s(,;:])#([\w@.\-/]+[\w/])/g)) {
        const p = m[2];
        if (!p.includes('/') && !/\.\w{1,8}$/.test(p)) continue; // #1, #todo: not a path
        if (!out.includes(p)) out.push(p);
    }
    return out;
}

export interface Attached { block: string; files: string[]; skipped: string[] }

/** The files mentioned, read from the repository: the block added to the prompt, and what was left out (why). */
export function attachMentions(text: string, repoRoot: string, mask: (t: string) => string = (t) => t): Attached {
    const root = fs.realpathSync(repoRoot);
    const files: string[] = [], skipped: string[] = [], parts: string[] = [];
    let total = 0;
    for (const rel of mentionedPaths(text)) {
        const why = (() => {
            if (/(^|\/)\.\.(\/|$)/.test(rel) || path.isAbsolute(rel)) return 'outside the repository';
            if (/^\.git(\/|$)/.test(rel) || /(^|\/)\.git\//.test(rel)) return 'Git\'s own folder';
            let real: string;
            try { real = fs.realpathSync(path.join(root, rel)); } catch { return null; } // no such file: a plain # word
            if (real !== root && !real.startsWith(root + path.sep)) return 'outside the repository';
            const st = fs.statSync(real);
            if (st.isDirectory()) {
                const names = fs.readdirSync(real, { withFileTypes: true }).filter((d) => !d.name.startsWith('.')).slice(0, 200).map((d) => d.name + (d.isDirectory() ? '/' : ''));
                parts.push(`### ${rel.replace(/\/?$/, '/')} (folder)\n${names.join('\n')}`);
                files.push(rel); return '';
            }
            if (files.length >= MENTION_LIMITS.files) return `more than ${MENTION_LIMITS.files} files`;
            if (st.size > MENTION_LIMITS.perFile) return `larger than ${MENTION_LIMITS.perFile / 1000} KB (the agent can read it itself)`;
            if (total + st.size > MENTION_LIMITS.total) return `over ${MENTION_LIMITS.total / 1000} KB in all`;
            const buf = fs.readFileSync(real);
            if (buf.subarray(0, 8000).includes(0)) return 'not a text file';
            total += st.size;
            parts.push(`### ${rel}\n\`\`\`${path.extname(rel).slice(1)}\n${mask(buf.toString('utf8'))}\n\`\`\``);
            files.push(rel);
            return '';
        })();
        if (why) skipped.push(`${rel}: ${why}`);
    }
    const block = parts.length ? `\n\nFiles the person attached with # (the repository's current version):\n\n${parts.join('\n\n')}` : '';
    return { block, files, skipped };
}
