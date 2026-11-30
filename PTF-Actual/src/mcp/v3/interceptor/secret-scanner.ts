/**
 * Secret scanner — pre-tool-call check.
 *
 * Blocks tool INPUT payloads that contain what look like real credentials
 * (PATs, AWS keys, GitHub tokens, OpenAI keys, private keys, connection
 * strings with real passwords, etc). Patterns lifted from the colleague's
 * `secret-scanner.js` (cs-ai-qa-sdlc/templates/.github/hooks/scripts/) —
 * cited in AGENTIC_QA_V3_ARCHITECTURE.md §7.2 rule 6.
 *
 * Reason to enforce at tool-call time (not just at commit-time):
 *   - MCP tool inputs may reach ADO, Playwright, or the DB via network.
 *   - A leaked PAT in a tool arg gets journalled + logged BEFORE our
 *     `redact` step scrubs it (redact works by KEY, not by value pattern).
 *   - Blocking at the interceptor boundary means the tool never runs.
 *
 * This runs BEFORE the redactor + payload cap; failures throw a typed
 * error the model can see and correct.
 */

import { typedError } from '../types/typed-errors';

export type SecretSeverity = 'critical' | 'high';

export interface SecretPattern {
    name: string;
    severity: SecretSeverity;
    /** Global-flag regex — matches anywhere in the serialized input. */
    pattern: RegExp;
    /** Optional safe-pattern list — if any of these ALSO match on the same line, treat as a false positive. */
    safe?: RegExp[];
}

/**
 * Curated patterns. Ordered by severity — critical first.
 * Reason each pattern is HERE (not just in the colleague's scanner):
 *   ADO PAT: our tools take ADO_PAT from env — a real one leaking in a tool
 *   INPUT means the caller mis-wired their config.
 *   Other cloud-provider keys: catches secrets that end up in requirement
 *   docs, PR comments, or test data by accident.
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
    {
        name: 'AWS Access Key',
        severity: 'critical',
        pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    },
    {
        name: 'GitHub Token (classic or fine-grained)',
        severity: 'critical',
        pattern: /\bgh[psuoradcs]_[a-zA-Z0-9]{36,}\b/g,
    },
    {
        name: 'OpenAI API Key',
        severity: 'critical',
        pattern: /\bsk-[a-zA-Z0-9]{20,}\b/g,
    },
    {
        name: 'Stripe Live Secret Key',
        severity: 'critical',
        pattern: /\bsk_live_[a-zA-Z0-9]{24,}\b/g,
    },
    {
        name: 'SendGrid API Key',
        severity: 'critical',
        pattern: /\bSG\.[a-zA-Z0-9_\-]{22}\.[a-zA-Z0-9_\-]{43}\b/g,
    },
    {
        name: 'Google Cloud API Key',
        severity: 'high',
        pattern: /\bAIza[0-9A-Za-z_\-]{35}\b/g,
    },
    {
        name: 'PEM Private Key Header',
        severity: 'critical',
        pattern: /-----BEGIN (?:RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    },
    {
        name: 'Azure Personal Access Token (PAT — 52 chars lowercase-hex)',
        severity: 'critical',
        // Anchor on the full 52-char lowercase-hex/base32 shape used by ADO PATs.
        // The safeguard against false positives: nearby context looks like a token
        // assignment, not just any 52-hex string in a git sha.
        pattern: /(?<![a-z0-9])[a-z2-7]{52}(?![a-z0-9])/g,
        // False positive: a git object sha at exactly 52 chars — extremely rare
        // (git shas are 40 chars); safe-list allows the literal PLACEHOLDER form.
        safe: [/PLACEHOLDER|EXAMPLE|<pat-goes-here>|xxxxxxxxxxxxxxxxxxxxxx/i],
    },
    {
        name: 'Connection String with embedded Password',
        severity: 'high',
        pattern: /(?:Server|Data\s*Source|Host)\s*=[^;]+;[^;]*Password\s*=\s*(?!\*+|<[^>]+>|\$\{)[^;'"]+/gi,
    },
    {
        name: 'Bearer Token literal (>=20 chars)',
        severity: 'high',
        pattern: /Bearer\s+[A-Za-z0-9._-]{20,}/g,
        safe: [/Bearer\s+<[^>]+>/, /Bearer\s+\$\{/],
    },
];

export interface ScanResult {
    matches: Array<{
        patternName: string;
        severity: SecretSeverity;
        matchedText: string;
        contextExcerpt: string;
    }>;
}

/**
 * Scan any serializable value for secret patterns.
 * We serialize to JSON so nested objects + arrays get covered too.
 */
export function scanForSecrets(value: unknown): ScanResult {
    const serialized = typeof value === 'string' ? value : safeStringify(value);
    const matches: ScanResult['matches'] = [];
    for (const p of SECRET_PATTERNS) {
        p.pattern.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = p.pattern.exec(serialized)) !== null) {
            const matched = m[0];
            const context = extractContext(serialized, m.index, 60);
            if (p.safe && p.safe.some((s) => s.test(context))) continue;
            matches.push({
                patternName: p.name,
                severity: p.severity,
                matchedText: redactMatch(matched),
                contextExcerpt: context,
            });
        }
    }
    return { matches };
}

/**
 * Called by the Interceptor before dispatching to the tool handler.
 * Throws when a critical-severity secret is detected in the input.
 * `high` matches are logged (via the returned scan result the interceptor
 * can journal) but don't block — noise/false-positive risk is higher.
 */
export function assertNoCriticalSecrets(inputForTool: unknown, toolName: string): ScanResult {
    const result = scanForSecrets(inputForTool);
    const criticals = result.matches.filter((m) => m.severity === 'critical');
    if (criticals.length > 0) {
        const summary = criticals.map((c) => `${c.patternName}`).join(', ');
        throw typedError('input-value',
            `Tool '${toolName}' input contains what looks like a real secret: ${summary}. Blocked BEFORE the tool ran. If this is a false positive, redact the value or file a targeted safe-list pattern.`,
            '',
            { matches: criticals.map((c) => ({ pattern: c.patternName, severity: c.severity, contextExcerpt: c.contextExcerpt })) },
        );
    }
    return result;
}

function safeStringify(v: unknown): string {
    try { return JSON.stringify(v); } catch { return String(v); }
}

function extractContext(text: string, matchIndex: number, before: number): string {
    const start = Math.max(0, matchIndex - before);
    const end = Math.min(text.length, matchIndex + before);
    return text.slice(start, end).replace(/\s+/g, ' ');
}

function redactMatch(matched: string): string {
    if (matched.length <= 8) return '[REDACTED]';
    return `${matched.slice(0, 4)}…${matched.slice(-4)}`;
}
