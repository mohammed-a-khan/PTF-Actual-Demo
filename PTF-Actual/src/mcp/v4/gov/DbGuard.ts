import { v4Error } from '../runtime/typed-errors';

const FORBIDDEN_KEYWORDS = [
    'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE',
    'TRUNCATE', 'GRANT', 'REVOKE', 'MERGE', 'REPLACE', 'RENAME',
    'ATTACH', 'DETACH', 'COMMIT', 'ROLLBACK', 'SAVEPOINT',
    'EXEC', 'EXECUTE', 'CALL', 'DO',
];

const ALLOWED_STARTS = ['SELECT', 'WITH', 'EXPLAIN', 'DESCRIBE', 'DESC', 'SHOW'];

export function checkSelectOnly(sqlRaw: string): void {
    if (typeof sqlRaw !== 'string' || sqlRaw.trim().length === 0) {
        throw v4Error('db-forbidden-statement', 'Empty SQL is not allowed', 'sql');
    }

    const stripped = stripCommentsAndStrings(sqlRaw);
    const normalized = stripped.replace(/\s+/g, ' ').trim().toUpperCase();

    // Reject multiple statements — one statement per call
    const withoutTrailingSemi = normalized.replace(/;\s*$/, '');
    if (withoutTrailingSemi.includes(';')) {
        throw v4Error(
            'db-forbidden-statement',
            'Multi-statement SQL is not allowed. Submit one SELECT per call.',
            'sql',
            { firstFewChars: sqlRaw.slice(0, 100) },
        );
    }

    // Must start with an allowed verb
    const firstWord = normalized.split(/\s+/)[0] ?? '';
    if (!ALLOWED_STARTS.includes(firstWord)) {
        throw v4Error(
            'db-forbidden-statement',
            `SQL must start with one of [${ALLOWED_STARTS.join(', ')}]; got '${firstWord}'. Only read-only queries are permitted.`,
            'sql',
            { firstWord },
        );
    }

    // Reject any forbidden keyword as a whole word
    for (const kw of FORBIDDEN_KEYWORDS) {
        const re = new RegExp(`\\b${kw}\\b`);
        if (re.test(normalized)) {
            throw v4Error(
                'db-forbidden-statement',
                `Forbidden keyword '${kw}' detected. Only SELECT/WITH/EXPLAIN/DESCRIBE/SHOW are permitted (hard rule).`,
                'sql',
                { keyword: kw },
            );
        }
    }
}

/** Strip comments and string literals so keyword-detection isn't fooled by them. */
export function stripCommentsAndStrings(sql: string): string {
    let out = '';
    let i = 0;
    const n = sql.length;
    while (i < n) {
        const c = sql[i];
        const c2 = sql[i + 1];
        // Line comment --
        if (c === '-' && c2 === '-') {
            while (i < n && sql[i] !== '\n') i++;
            continue;
        }
        // Block comment /* */
        if (c === '/' && c2 === '*') {
            i += 2;
            while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
            if (i < n) i += 2;
            continue;
        }
        // Single-quoted string
        if (c === "'") {
            i++;
            while (i < n) {
                if (sql[i] === "'") {
                    if (sql[i + 1] === "'") { i += 2; continue; }
                    i++;
                    break;
                }
                i++;
            }
            out += "''";
            continue;
        }
        // Double-quoted identifier / string
        if (c === '"') {
            i++;
            while (i < n && sql[i] !== '"') i++;
            if (i < n) i++;
            out += '""';
            continue;
        }
        // Bracketed identifier (SQL Server)
        if (c === '[') {
            while (i < n && sql[i] !== ']') i++;
            if (i < n) i++;
            out += '[]';
            continue;
        }
        out += c;
        i++;
    }
    return out;
}
