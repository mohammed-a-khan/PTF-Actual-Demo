const REDACTED = '<REDACTED>';

const KEY_NAME_PATTERNS = [
    /^(password|passwd|pwd|secret|token|apikey|api[_-]?key|access[_-]?key|private[_-]?key|pat|personalAccessToken|clientSecret|authtoken|refreshtoken|sessionToken|bearer|adopat|githubToken)$/i,
];

const VALUE_PATTERNS: Array<{ regex: RegExp; describe: string }> = [
    { regex: /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, describe: 'bearer-token' },
    { regex: /Basic\s+[A-Za-z0-9+/=]{16,}/gi, describe: 'basic-auth' },
    { regex: /-----BEGIN [A-Z ]+ (?:PRIVATE KEY|CERTIFICATE)-----[\s\S]+?-----END [A-Z ]+ (?:PRIVATE KEY|CERTIFICATE)-----/g, describe: 'pem-block' },
    { regex: /AKIA[0-9A-Z]{16}/g, describe: 'aws-access-key' },
    { regex: /(?:password|passwd|pwd|secret|token|apikey)\s*[=:]\s*[^&"'\s;]{6,}/gi, describe: 'kv-secret' },
    { regex: /gh[pousr]_[A-Za-z0-9]{20,}/g, describe: 'github-token' },
    { regex: /npm_[A-Za-z0-9]{20,}/g, describe: 'npm-token' },
];

export interface RedactOptions {
    replacement?: string;
    maxDepth?: number;
    /** Extra key names to redact whose values are always secrets in this project. */
    extraKeyNames?: string[];
}

export function redactSecrets<T>(value: T, opts: RedactOptions = {}): T {
    const replacement = opts.replacement ?? REDACTED;
    const maxDepth = opts.maxDepth ?? 12;
    const extraKeys = new Set((opts.extraKeyNames ?? []).map((s) => s.toLowerCase()));
    return walk(value, 0);

    function walk(v: unknown, depth: number): T {
        if (depth > maxDepth) return replacement as unknown as T;
        if (v == null) return v as unknown as T;
        if (typeof v === 'string') return redactString(v, replacement) as unknown as T;
        if (typeof v !== 'object') return v as unknown as T;
        if (Array.isArray(v)) {
            return v.map((item) => walk(item, depth + 1)) as unknown as T;
        }
        const out: Record<string, unknown> = {};
        for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
            if (isSecretKey(k) || extraKeys.has(k.toLowerCase())) {
                out[k] = replacement;
                continue;
            }
            out[k] = walk(raw, depth + 1);
        }
        return out as unknown as T;
    }
}

function isSecretKey(key: string): boolean {
    for (const p of KEY_NAME_PATTERNS) if (p.test(key)) return true;
    return false;
}

function redactString(s: string, replacement: string): string {
    if (s.length === 0) return s;
    let out = s;
    for (const { regex } of VALUE_PATTERNS) {
        out = out.replace(regex, replacement);
    }
    return out;
}
