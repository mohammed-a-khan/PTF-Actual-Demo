/**
 * Passive security checks: read the traffic tests already make (API runs, UI test traces, a page scan) and say
 * what an attacker could use, without sending a single attack. Each finding names the rule, how bad it is, why it
 * matters, how to fix it and where it was seen (URL and method, with a short piece of evidence; secret values are
 * never shown, only their kind and a masked hint).
 *
 * The rules (OWASP Secure Headers, cookie and CORS guidance, and what the OWASP ZAP passive rules look for):
 *   transport      plain HTTP to a remote host; sign-in or passwords sent over plain HTTP; no / short HSTS
 *   headers        no CSP or a weak one; no clickjacking protection; no nosniff; server versions shown
 *   cookies        session cookies without Secure, HttpOnly or SameSite; SameSite=None without Secure
 *   CORS           any origin with credentials; the caller's origin echoed back with credentials; null origin
 *   content        secrets in responses; stack traces and database errors; directory listings; mixed content;
 *                  password forms that post to plain HTTP; tokens in the address; JWTs with no signature
 *   caching        signed-in answers that proxies may keep
 * Local addresses (localhost, 127.x, ::1) are not blamed for plain HTTP or HSTS: test labs run there.
 */
import { CONTENT_RULES } from '../scanner/rules';

export type Severity = 'high' | 'medium' | 'low' | 'info';
export const SEVERITIES: Severity[] = ['high', 'medium', 'low', 'info'];

/** One request and its answer, from wherever the traffic was seen. */
export interface Exchange {
    url: string;
    method: string;
    status: number;
    /** Header names in any case; values joined when repeated (Set-Cookie: see setCookies). */
    requestHeaders: Record<string, string>;
    responseHeaders: Record<string, string>;
    setCookies?: string[];
    /** The request body (text) when known: for passwords sent over plain HTTP. */
    requestBody?: string;
    /** The answer's text (when it is text). */
    body?: string;
    /** Where it was seen: "API run …", "UI test …", "page scan". */
    source?: string;
}

export interface Where { url: string; method: string; status?: number; evidence?: string; source?: string }
export interface SecurityFinding {
    rule: string;
    severity: Severity;
    title: string;
    why: string;
    fix: string;
    /** The site (scheme://host:port) the finding is about. */
    origin: string;
    /** OWASP Top 10 (2021) / CWE, for reports. */
    owasp?: string;
    cwe?: number;
    where: Where[];
    /** Accepted as a known risk (the team's list), with the reason. */
    accepted?: { reason: string; by: string; at: string };
}

interface RuleDef { severity: Severity; title: string; why: string; fix: string; owasp?: string; cwe?: number }
export const RULES: Record<string, RuleDef> = {
    'plain-http': { severity: 'medium', title: 'Plain HTTP to a remote site', why: 'Anyone on the network path can read and change the traffic.', fix: 'Serve the site over HTTPS only and redirect HTTP to HTTPS.', owasp: 'A02:2021 Cryptographic Failures', cwe: 319 },
    'credentials-over-http': { severity: 'high', title: 'Sign-in details sent over plain HTTP', why: 'A password, token or session sent unencrypted can be read by anyone on the network path.', fix: 'Send credentials over HTTPS only; refuse sign-in over HTTP on the server.', owasp: 'A02:2021 Cryptographic Failures', cwe: 523 },
    'no-hsts': { severity: 'low', title: 'No Strict-Transport-Security', why: 'Without HSTS a first visit or a typed address can be downgraded to plain HTTP.', fix: 'Send Strict-Transport-Security: max-age=31536000; includeSubDomains on HTTPS answers.', owasp: 'A05:2021 Security Misconfiguration', cwe: 319 },
    'hsts-short': { severity: 'info', title: 'Strict-Transport-Security kept for a short time', why: 'A max-age under 180 days lets browsers forget the HTTPS-only rule soon.', fix: 'Use max-age=31536000 (one year) or more.', owasp: 'A05:2021 Security Misconfiguration', cwe: 319 },
    'no-csp': { severity: 'medium', title: 'No Content-Security-Policy on pages', why: 'Without a CSP an injected script (XSS) runs with the page\'s full rights.', fix: "Send a Content-Security-Policy, starting from default-src 'self'; allow only the script sources the page needs.", owasp: 'A05:2021 Security Misconfiguration', cwe: 693 },
    'weak-csp': { severity: 'low', title: 'Content-Security-Policy allows unsafe scripts', why: "'unsafe-inline', 'unsafe-eval' or a wildcard in script-src lets an injected script run anyway.", fix: "Use nonces or hashes for inline scripts; drop 'unsafe-eval' and wildcards from script-src / default-src.", owasp: 'A05:2021 Security Misconfiguration', cwe: 693 },
    'no-frame-protection': { severity: 'medium', title: 'Pages can be framed by any site (clickjacking)', why: 'Another site can show the page in a hidden frame and trick a user into clicking.', fix: "Send Content-Security-Policy: frame-ancestors 'self' (or X-Frame-Options: DENY / SAMEORIGIN).", owasp: 'A05:2021 Security Misconfiguration', cwe: 1021 },
    'no-nosniff': { severity: 'low', title: 'No X-Content-Type-Options: nosniff', why: 'Browsers may guess a different content type and run an uploaded or returned file as script.', fix: 'Send X-Content-Type-Options: nosniff on every answer.', owasp: 'A05:2021 Security Misconfiguration', cwe: 693 },
    'server-version': { severity: 'low', title: 'Server software and version shown', why: 'Exact versions tell an attacker which known vulnerabilities to try.', fix: 'Remove or blank the Server version, X-Powered-By, X-AspNet-Version and X-AspNetMvc-Version headers.', owasp: 'A05:2021 Security Misconfiguration', cwe: 200 },
    'cookie-no-secure': { severity: 'medium', title: 'Cookie without Secure on HTTPS', why: 'The browser also sends it over plain HTTP, where it can be read.', fix: 'Set the Secure attribute on every cookie of an HTTPS site.', owasp: 'A05:2021 Security Misconfiguration', cwe: 614 },
    'cookie-no-httponly': { severity: 'medium', title: 'Session cookie readable by scripts (no HttpOnly)', why: 'An injected script can read the session cookie and take over the session.', fix: 'Set HttpOnly on session and sign-in cookies.', owasp: 'A05:2021 Security Misconfiguration', cwe: 1004 },
    'cookie-no-samesite': { severity: 'low', title: 'Session cookie without SameSite', why: 'Older browsers send it on requests from other sites (cross-site request forgery).', fix: 'Set SameSite=Lax (or Strict) on session cookies.', owasp: 'A01:2021 Broken Access Control', cwe: 1275 },
    'cookie-samesite-none-insecure': { severity: 'medium', title: 'SameSite=None cookie without Secure', why: 'Browsers refuse it, or send it to every site over plain HTTP.', fix: 'SameSite=None needs Secure; use Lax unless the cookie must go to other sites.', owasp: 'A05:2021 Security Misconfiguration', cwe: 1275 },
    'cors-any-with-credentials': { severity: 'high', title: 'CORS lets any site read signed-in answers', why: 'Access-Control-Allow-Origin: * with credentials (or an echoed origin) lets any web page read the user\'s data.', fix: 'Allow only the origins that need it, from a fixed list; never echo the request\'s Origin with credentials.', owasp: 'A01:2021 Broken Access Control', cwe: 942 },
    'cors-reflected-origin': { severity: 'medium', title: 'CORS echoes the caller\'s origin', why: 'An answer that copies the request\'s Origin trusts any site that asks.', fix: 'Compare the Origin with a fixed list of allowed sites.', owasp: 'A01:2021 Broken Access Control', cwe: 942 },
    'cors-null-origin': { severity: 'medium', title: 'CORS trusts the "null" origin', why: 'Sandboxed frames and local files send Origin: null; any site can make one.', fix: 'Do not allow the null origin.', owasp: 'A01:2021 Broken Access Control', cwe: 942 },
    'secret-in-response': { severity: 'high', title: 'A secret in an answer', why: 'Keys, tokens and passwords returned to the client can be copied by anyone who sees the answer.', fix: 'Do not return secrets; rotate the exposed one.', owasp: 'A02:2021 Cryptographic Failures', cwe: 200 },
    'error-details': { severity: 'medium', title: 'Stack trace or database error shown', why: 'Internal errors reveal code paths, libraries and queries, and help build an attack (SQL injection).', fix: 'Return a general error message and an id; log the details on the server.', owasp: 'A05:2021 Security Misconfiguration', cwe: 209 },
    'directory-listing': { severity: 'low', title: 'Folder listing shown', why: 'A listing reveals files that were never meant to be linked.', fix: 'Turn off directory listing on the web server.', owasp: 'A05:2021 Security Misconfiguration', cwe: 548 },
    'mixed-content': { severity: 'medium', title: 'HTTPS page loads scripts or styles over HTTP', why: 'A script loaded over HTTP can be changed on the way and runs inside the secure page.', fix: 'Load every resource over HTTPS (or relative addresses).', owasp: 'A02:2021 Cryptographic Failures', cwe: 311 },
    'form-to-http': { severity: 'high', title: 'Password form posts to plain HTTP', why: 'The password typed into the form is sent unencrypted.', fix: 'Post forms with passwords to an HTTPS address.', owasp: 'A02:2021 Cryptographic Failures', cwe: 319 },
    'sensitive-in-url': { severity: 'medium', title: 'Password or token in the address', why: 'Addresses are kept in browser history, server and proxy logs and sent on in Referer headers.', fix: 'Send secrets in a header or the body, never in the query string.', owasp: 'A04:2021 Insecure Design', cwe: 598 },
    'jwt-unsigned': { severity: 'high', title: 'A JWT with no signature (alg "none")', why: 'Anyone can make such a token with any user and rights.', fix: 'Sign tokens (RS256 / ES256) and refuse alg "none" when checking them.', owasp: 'A02:2021 Cryptographic Failures', cwe: 347 },
    'signed-in-cacheable': { severity: 'low', title: 'Signed-in answers may be kept by caches', why: 'Without Cache-Control: no-store (or private) a shared cache or the browser may keep personal data.', fix: 'Send Cache-Control: no-store on answers to signed-in requests.', owasp: 'A04:2021 Insecure Design', cwe: 525 },
};

const lc = (h: Record<string, string>) => Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), String(v ?? '')]));
export const originOf = (u: string) => { try { const x = new URL(u); return `${x.protocol}//${x.host}`; } catch { return u; } };
export function isLocal(u: string): boolean {
    try { const h = new URL(u).hostname.replace(/^\[|\]$/g, ''); return h === 'localhost' || /\.localhost$/.test(h) || /^127\./.test(h) || h === '::1' || h === '0.0.0.0'; } catch { return false; }
}
const isHtml = (ct: string, body?: string) => /text\/html|application\/xhtml/i.test(ct) || (!ct && /^\s*<(!doctype html|html)/i.test(body ?? ''));
const short = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** A secret's hint: its kind and the first/last characters only. */
const hint = (v: string) => (v.length <= 8 ? '•'.repeat(v.length) : `${v.slice(0, 3)}…${v.slice(-2)} (${v.length} characters)`);

const SESSION_COOKIE = /sess|sid\b|^sid|token|auth|jwt|login|remember|^connect\.sid$|jsessionid|asp\.net_sessionid|phpsessid|\.aspnetcore\.|identity|csrf|xsrf/i;
const SENSITIVE_PARAM = /^(password|passwd|pwd|pass|secret|client_secret|token|access_token|id_token|refresh_token|api[_-]?key|apikey|session|sessionid|auth|authorization|private[_-]?key)$/i;
const ERROR_PATTERNS: Array<{ re: RegExp; what: string }> = [
    { re: /(?:\n|\\n)\s+at [\w.$<>[\] ]+ \((?:[A-Za-z]:)?[^()\n]*:\d+:\d+\)/, what: 'a JavaScript stack trace' },
    { re: /Traceback \(most recent call last\)/, what: 'a Python traceback' },
    { re: /\b(?:java|javax|org\.springframework|org\.hibernate)\.[\w.]+(?:Exception|Error)\b[\s\S]{0,200}\n\s+at [\w.$]+\(/, what: 'a Java stack trace' },
    { re: /\bSystem\.[\w.]+Exception\b[\s\S]{0,300}\bat [\w.]+\(/, what: 'a .NET stack trace' },
    { re: /\bORA-\d{5}\b/, what: 'an Oracle error' },
    { re: /\bSQLSTATE\[\w+\]|\bPSQLException\b|\bPG::\w+Error\b|ERROR:\s+syntax error at or near/, what: 'a PostgreSQL error' },
    { re: /You have an error in your SQL syntax|\bMySqlException\b|\bER_\w+:/, what: 'a MySQL error' },
    { re: /Unclosed quotation mark after the character string|\bSqlException\b|Microsoft OLE DB Provider|Incorrect syntax near/, what: 'a SQL Server error' },
    { re: /\bSQLITE_ERROR\b|sqlite3\.OperationalError/, what: 'a SQLite error' },
    { re: /<b>(?:Fatal error|Warning|Parse error)<\/b>:.*? in <b>[^<]+<\/b> on line/, what: 'a PHP error' },
];

function headerChecks(e: Exchange, rq: Record<string, string>, rs: Record<string, string>, add: (rule: string, w: Partial<Where>) => void) {
    const https = /^https:/i.test(e.url), local = isLocal(e.url);
    const ct = rs['content-type'] ?? '';
    const html = isHtml(ct, e.body);
    if (https && !local) {
        const hsts = rs['strict-transport-security'];
        if (!hsts) add('no-hsts', {});
        else { const age = Number(/max-age\s*=\s*"?(\d+)/i.exec(hsts)?.[1] ?? 0); if (age < 15552000) add('hsts-short', { evidence: `Strict-Transport-Security: ${short(hsts)}` }); }
    }
    if (html && e.status < 300) {
        const csp = rs['content-security-policy'] ?? '';
        if (!csp) add('no-csp', {});
        else {
            const dir = (name: string) => new RegExp(`(?:^|;)\\s*${name}\\s+([^;]*)`, 'i').exec(csp)?.[1];
            const scripts = dir('script-src') ?? dir('default-src');
            if (scripts !== undefined) {
                const hasNonce = /'nonce-|'sha(256|384|512)-|'strict-dynamic'/i.test(scripts);
                const bad = [/'unsafe-eval'/i.test(scripts) && "'unsafe-eval'", /'unsafe-inline'/i.test(scripts) && !hasNonce && "'unsafe-inline'", /(^|\s)(\*|https?:|data:)(\s|$)/i.test(scripts) && 'a wildcard source'].filter(Boolean);
                if (bad.length) add('weak-csp', { evidence: `script sources allow ${bad.join(', ')}` });
            }
        }
        if (!/frame-ancestors/i.test(csp) && !/^(deny|sameorigin)$/i.test((rs['x-frame-options'] ?? '').trim())) add('no-frame-protection', {});
    }
    if (e.status < 400 && (e.body ?? '').length > 0 && (rs['x-content-type-options'] ?? '').toLowerCase().trim() !== 'nosniff') add('no-nosniff', {});
    const shown = [
        /\d/.test(rs.server ?? '') ? `Server: ${rs.server}` : '',
        rs['x-powered-by'] ? `X-Powered-By: ${rs['x-powered-by']}` : '',
        rs['x-aspnet-version'] ? `X-AspNet-Version: ${rs['x-aspnet-version']}` : '',
        rs['x-aspnetmvc-version'] ? `X-AspNetMvc-Version: ${rs['x-aspnetmvc-version']}` : '',
    ].filter(Boolean);
    if (shown.length) add('server-version', { evidence: short(shown.join('; ')) });
    // CORS
    const acao = (rs['access-control-allow-origin'] ?? '').trim();
    const creds = /^true$/i.test((rs['access-control-allow-credentials'] ?? '').trim());
    const origin = (rq.origin ?? '').trim();
    if (acao === '*' && creds) add('cors-any-with-credentials', { evidence: 'Access-Control-Allow-Origin: * with Access-Control-Allow-Credentials: true' });
    else if (acao && acao.toLowerCase() === 'null') add('cors-null-origin', { evidence: 'Access-Control-Allow-Origin: null' });
    else if (acao && origin && acao === origin && origin !== originOf(e.url)) {
        // An origin echoed back: certain only when the request came from a made-up origin (the probe), else "check".
        const probe = /\.invalid$/i.test(origin.replace(/:\d+$/, ''));
        if (probe) add(creds ? 'cors-any-with-credentials' : 'cors-reflected-origin', { evidence: `Origin: ${origin} was answered with Access-Control-Allow-Origin: ${acao}${creds ? ' and credentials' : ''}` });
    }
    // Caching of signed-in answers
    const signedIn = !!(rq.authorization || rq.cookie);
    const cc = (rs['cache-control'] ?? '').toLowerCase();
    if (signedIn && e.status === 200 && /json|html|xml/i.test(ct) && !/no-store|private/.test(cc)) add('signed-in-cacheable', { evidence: `Cache-Control: ${cc || '(none)'}` });
}

function cookieChecks(e: Exchange, add: (rule: string, w: Partial<Where>) => void) {
    const https = /^https:/i.test(e.url);
    for (const line of e.setCookies ?? []) {
        const [nv, ...attrs] = line.split(';');
        const name = nv.split('=')[0].trim();
        if (!name) continue;
        const value = nv.slice(nv.indexOf('=') + 1).trim();
        // A cookie being deleted (empty value or expired) is not a risk.
        if (!value || /max-age\s*=\s*0\b|expires=thu, 01 jan 1970/i.test(line)) continue;
        const a = attrs.map((x) => x.trim().toLowerCase());
        const has = (k: string) => a.some((x) => x === k || x.startsWith(`${k}=`));
        const samesite = a.find((x) => x.startsWith('samesite='))?.slice(9);
        const session = SESSION_COOKIE.test(name);
        const ev = { evidence: `Set-Cookie: ${name}=…; ${attrs.map((x) => x.trim()).filter((x) => !/^(expires|max-age|path|domain)=/i.test(x)).join('; ') || '(no attributes)'}` };
        if (https && !has('secure')) add('cookie-no-secure', ev);
        if (session && !has('httponly') && !/csrf|xsrf/i.test(name)) add('cookie-no-httponly', ev);
        if (samesite === 'none' && !has('secure')) add('cookie-samesite-none-insecure', ev);
        else if (session && !samesite) add('cookie-no-samesite', ev);
        jwtCheck(value, `the ${name} cookie`, add);
    }
}

function jwtCheck(text: string, where: string, add: (rule: string, w: Partial<Where>) => void) {
    for (const m of text.matchAll(/\b(eyJ[A-Za-z0-9_-]{5,})\.(eyJ[A-Za-z0-9_-]*)\.([A-Za-z0-9_-]*)/g)) {
        try {
            const h = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')) as { alg?: string };
            if (String(h.alg ?? '').toLowerCase() === 'none' || !m[3]) { add('jwt-unsigned', { evidence: `${where}: a token with alg "${h.alg ?? ''}"${m[3] ? '' : ' and no signature'}` }); return; }
        } catch { /* not a JWT */ }
    }
}

function contentChecks(e: Exchange, rq: Record<string, string>, rs: Record<string, string>, add: (rule: string, w: Partial<Where>) => void, knownSecrets: string[]) {
    const https = /^https:/i.test(e.url), local = isLocal(e.url);
    const body = e.body ?? '';
    const ct = rs['content-type'] ?? '';
    // Transport
    if (!https && /^http:/i.test(e.url) && !local) {
        add('plain-http', {});
        const pw = /(^|[&{",\s])"?(password|passwd|pwd|pass|client_secret)"?\s*[=:]/i.test(e.requestBody ?? '');
        if (rq.authorization || pw) add('credentials-over-http', { evidence: rq.authorization ? `Authorization: ${rq.authorization.split(' ')[0]} …` : 'a password field in the request body' });
    }
    // The address
    try {
        const u = new URL(e.url);
        const bad = [...u.searchParams.keys()].filter((k) => SENSITIVE_PARAM.test(k) && (u.searchParams.get(k) ?? '').length > 0);
        if (bad.length) add('sensitive-in-url', { evidence: `?${bad.map((k) => `${k}=…`).join('&')}` });
    } catch { /* not a URL */ }
    if (rq.authorization) jwtCheck(rq.authorization, 'the Authorization header', add);
    if (!body) return;
    const text = body.length > 2_000_000 ? body.slice(0, 2_000_000) : body;
    // Secrets: the scanner's high-confidence rules, and the team's own stored secrets.
    for (const r of CONTENT_RULES) {
        if (r.confidence !== 'high') continue;
        r.re.lastIndex = 0;
        const m = r.re.exec(text);
        r.re.lastIndex = 0;
        if (m) { const v = m.groups?.v ?? m[0]; add('secret-in-response', { evidence: `${r.type}: ${hint(v)}` }); }
    }
    for (const k of knownSecrets) if (k.length >= 8 && text.includes(k)) { add('secret-in-response', { evidence: `one of your stored secrets: ${hint(k)}` }); break; }
    for (const p of ERROR_PATTERNS) if (p.re.test(text)) { add('error-details', { evidence: p.what }); break; }
    if (isHtml(ct, text)) {
        if (/<title>\s*(Index of \/|Directory listing for \/)/i.test(text)) add('directory-listing', {});
        if (https) {
            const mixed = /<(script|iframe)\b[^>]*\ssrc\s*=\s*["']?http:\/\/|<link\b[^>]*rel\s*=\s*["']?stylesheet[^>]*href\s*=\s*["']?http:\/\/|<link\b[^>]*href\s*=\s*["']?http:\/\/[^>]*rel\s*=\s*["']?stylesheet/i.exec(text);
            if (mixed) add('mixed-content', { evidence: short(mixed[0], 100) });
        }
        for (const f of text.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
            if (!/type\s*=\s*["']?password/i.test(f[2])) continue;
            const action = /action\s*=\s*["']([^"']*)["']/i.exec(f[1])?.[1] ?? '';
            let target = e.url;
            try { target = new URL(action || e.url, e.url).toString(); } catch { /* keep */ }
            if (/^http:/i.test(target) && !isLocal(target)) { add('form-to-http', { evidence: `<form action="${short(action || '(this page)', 80)}">` }); break; }
        }
    }
}

export interface ScanOptions {
    /** Values the team keeps in the secret store: flagged when an answer contains one. */
    knownSecrets?: string[];
    /** Rules the team switched off. */
    disabled?: string[];
}

/** The findings of a set of exchanges: one per rule and site, with up to 20 places it was seen. */
export function passiveScan(exchanges: Exchange[], o: ScanOptions = {}): SecurityFinding[] {
    const byKey = new Map<string, SecurityFinding>();
    const off = new Set(o.disabled ?? []);
    for (const e of exchanges) {
        const rq = lc(e.requestHeaders), rs = lc(e.responseHeaders);
        const cookies = e.setCookies ?? (rs['set-cookie'] ? rs['set-cookie'].split(/\n/) : []);
        const ex = { ...e, setCookies: cookies };
        const origin = originOf(e.url);
        const add = (rule: string, w: Partial<Where>) => {
            if (off.has(rule)) return;
            const def = RULES[rule];
            const key = `${rule}\u0000${origin}`;
            let f = byKey.get(key);
            if (!f) { f = { rule, severity: def.severity, title: def.title, why: def.why, fix: def.fix, origin, ...(def.owasp ? { owasp: def.owasp } : {}), ...(def.cwe ? { cwe: def.cwe } : {}), where: [] }; byKey.set(key, f); }
            const url = e.url.split('#')[0];
            if (f.where.length < 20 && !f.where.some((x) => x.url === url && x.method === e.method && x.evidence === w.evidence)) f.where.push({ url, method: e.method, status: e.status, ...(w.evidence ? { evidence: w.evidence } : {}), ...(e.source ? { source: e.source } : {}) });
        };
        headerChecks(ex, rq, rs, add);
        cookieChecks(ex, add);
        contentChecks(ex, rq, rs, add, o.knownSecrets ?? []);
    }
    const rank = (s: Severity) => SEVERITIES.indexOf(s);
    return [...byKey.values()].sort((a, b) => rank(a.severity) - rank(b.severity) || a.rule.localeCompare(b.rule) || a.origin.localeCompare(b.origin));
}

export interface AcceptedRisk { rule: string; origin: string; reason: string; by: string; at: string }
/** Marks the findings the team accepted (same rule and site); they stay in the list, shown as accepted. */
export function markAccepted(findings: SecurityFinding[], accepted: AcceptedRisk[]): SecurityFinding[] {
    return findings.map((f) => { const a = accepted.find((x) => x.rule === f.rule && (x.origin === f.origin || x.origin === '*')); return a ? { ...f, accepted: { reason: a.reason, by: a.by, at: a.at } } : f; });
}

export function countBySeverity(findings: SecurityFinding[]): Record<Severity, number> {
    const c: Record<Severity, number> = { high: 0, medium: 0, low: 0, info: 0 };
    for (const f of findings) if (!f.accepted) c[f.severity]++;
    return c;
}

/** Fails at this severity or worse (findings accepted by the team do not count). */
export function gateFails(findings: SecurityFinding[], failOn: Severity | 'none'): boolean {
    if (failOn === 'none') return false;
    const limit = SEVERITIES.indexOf(failOn);
    return findings.some((f) => !f.accepted && SEVERITIES.indexOf(f.severity) <= limit);
}
