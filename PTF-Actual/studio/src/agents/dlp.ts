/**
 * Data protection (DLP) for what the Studio's agents send to a model.
 *
 * A local, deterministic detection cascade runs on every model-bound path (the prompt the Studio sends, and every tool
 * result before the model sees it): exact values of the Studio's secrets, secret patterns (the commit scanner's rules
 * plus bearer tokens and connection-string credentials), financial identifiers validated by their check digits (card
 * numbers by Luhn, IBAN by MOD 97-10, ISIN, ABA routing numbers next to a routing word), personal data (e-mail
 * addresses, phone numbers in international or North-American form, US social security numbers), internal network
 * names (hosts under the organisation's internal domains, private IPv4 addresses) and the team's own terms.
 *
 * What is found is replaced by a typed placeholder that stays the same for the same value within a conversation
 * («HOST_1» everywhere), so the model can still reason about it. Values are kept only in memory, per conversation, and
 * never leave the computer; secrets are never put back, other values only into local file paths and file edits.
 * Modes: redact (the default), block (the prompt is not sent; a tool result is withheld) or warn (sent as is, recorded).
 * Everything found is recorded without the values (counts and salted fingerprints).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CONTENT_RULES } from '../scanner/rules';

export type DlpClass = 'secret' | 'financial' | 'personal' | 'network' | 'custom';
export const DLP_CLASSES: DlpClass[] = ['secret', 'financial', 'personal', 'network', 'custom'];

export interface DataProtectionSettings {
    /** Off by default: an extra feature, turned on in the agent settings (or required by the repository's policy). */
    enabled: boolean;
    /** redact: placeholders; block: nothing with findings is sent; warn: sent as is, recorded. */
    mode: 'redact' | 'block' | 'warn';
    /** The kinds of data looked for. */
    classes: Record<DlpClass, boolean>;
    /** The team's own terms (client, product or project names…): matched as whole words, any case. */
    customTerms: string[];
    /** Internal domain suffixes (corp.example.com): host names under them are internal. */
    internalDomains: string[];
    /** Files agents may not read or write at all (globs such as **\/.env, *.har). */
    protectedPaths: string[];
    /** Remove the agents runtime's own copy of a conversation (which keeps raw tool output) when it ends. */
    purgeRuntimeCopy: boolean;
    /** Outbound network from agent commands and web fetches: anything to a host not listed needs the person (data protection). */
    egress: { control: boolean; allowHosts: string[] };
    /** Canary values: fake secrets planted in test data or configuration; one appearing in what goes to the model is stopped and raised. */
    canaries: boolean;
    /** A local PII service (Microsoft Presidio analyzer or compatible: POST /analyze) for names and other entities in free text. */
    piiService: string;
    /** Tool servers are pinned to the configuration that was approved; a changed one is left out until approved again. */
    pinToolServers: boolean;
}

export const DEFAULT_PROTECTED_PATHS = [
    '.env', '.env.*', '*.pem', '*.key', '*.pfx', '*.p12', '*.kdbx', 'id_rsa*', 'id_ed25519*',
    '*.har', '**/har/**', '**/traces/**', '**/videos/**', '**/.ssh/**', '**/.aws/**', '**/.azure/**', '**/.copilot/**', '**/secrets/**',
];

export const DEFAULT_DATA_PROTECTION: DataProtectionSettings = {
    enabled: false, mode: 'redact',
    classes: { secret: true, financial: true, personal: true, network: true, custom: true },
    customTerms: [], internalDomains: [], protectedPaths: [...DEFAULT_PROTECTED_PATHS], purgeRuntimeCopy: true,
    egress: { control: true, allowHosts: [] }, canaries: true, piiService: '', pinToolServers: true,
};

/** Settings from a file or a screen: every field checked, anything unexpected back to the default. */
export function readDataProtection(v: unknown): DataProtectionSettings {
    const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    const list = (x: unknown, d: string[]) => (Array.isArray(x) ? x.filter((y): y is string => typeof y === 'string').map((y) => y.trim()).filter(Boolean).slice(0, 500) : [...d]);
    const cls = (o.classes && typeof o.classes === 'object' ? o.classes : {}) as Record<string, unknown>;
    return {
        enabled: o.enabled === true,
        mode: o.mode === 'block' || o.mode === 'warn' ? o.mode : 'redact',
        classes: Object.fromEntries(DLP_CLASSES.map((c) => [c, cls[c] !== false])) as Record<DlpClass, boolean>,
        customTerms: list(o.customTerms, []),
        internalDomains: list(o.internalDomains, []).map((d) => d.toLowerCase().replace(/^\*?\./, '')),
        protectedPaths: list(o.protectedPaths, DEFAULT_PROTECTED_PATHS),
        purgeRuntimeCopy: o.purgeRuntimeCopy !== false,
        egress: (() => { const e = (o.egress && typeof o.egress === 'object' ? o.egress : {}) as Record<string, unknown>; return { control: e.control !== false, allowHosts: list(e.allowHosts, []).map((h) => h.toLowerCase()) }; })(),
        canaries: o.canaries !== false,
        piiService: typeof o.piiService === 'string' ? o.piiService.trim() : '',
        pinToolServers: o.pinToolServers !== false,
    };
}

/** Problems with settings a person entered (null when fine). */
export function dataProtectionProblem(s: DataProtectionSettings): string | null {
    for (const t of s.customTerms) if (t.length < 3 || t.length > 200) return `Term "${t.slice(0, 40)}": 3 to 200 characters.`;
    for (const d of s.internalDomains) if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) return `Internal domain "${d.slice(0, 60)}": a domain such as corp.example.com.`;
    for (const p of s.protectedPaths) if (p.length > 300 || /[\0\n]/.test(p)) return `Protected path "${p.slice(0, 40)}" is not a path pattern.`;
    for (const h of s.egress.allowHosts) if (!/^(\*\.|\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(h)) return `Allowed host "${h.slice(0, 60)}": a host such as api.example.com or *.example.com.`;
    if (s.piiService) {
        let u: URL | null = null;
        try { u = new URL(s.piiService); } catch { /* below */ }
        if (!u || !/^https?:$/.test(u.protocol)) return 'PII service: an address such as http://localhost:5002 (a Presidio analyzer).';
        if (u.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) return 'PII service: plain http only on this computer (localhost); use https for a service elsewhere.';
    }
    return null;
}

/** The repository's policy may require data protection and make it stricter; personal settings cannot loosen it. */
export interface DataProtectionPolicy { required?: boolean; mode?: 'redact' | 'block' | 'warn'; customTerms?: string[]; internalDomains?: string[]; protectedPaths?: string[]; purgeRuntimeCopy?: boolean; egressAllowHosts?: string[]; piiService?: string }
const MODE_RANK = { warn: 0, redact: 1, block: 2 } as const;
export function applyDataProtectionPolicy(s: DataProtectionSettings, p?: DataProtectionPolicy): DataProtectionSettings {
    if (!p) return s;
    const uniq = (a: string[], b?: string[]) => [...new Set([...a, ...(b ?? [])])];
    return {
        ...s,
        enabled: s.enabled || p.required === true,
        mode: p.mode && MODE_RANK[p.mode] > MODE_RANK[s.mode] ? p.mode : s.mode,
        // A required policy turns every class on (a person may not switch one off).
        classes: p.required ? Object.fromEntries(DLP_CLASSES.map((c) => [c, true])) as Record<DlpClass, boolean> : s.classes,
        customTerms: uniq(s.customTerms, p.customTerms),
        internalDomains: uniq(s.internalDomains, p.internalDomains?.map((d) => d.toLowerCase().replace(/^\*?\./, ''))),
        protectedPaths: uniq(s.protectedPaths, p.protectedPaths),
        purgeRuntimeCopy: s.purgeRuntimeCopy || p.purgeRuntimeCopy === true,
        // Required: outbound control, canaries and tool-server pinning stay on. The policy's hosts replace personal ones
        // when it lists any (a person cannot widen what the team allows).
        egress: { control: s.egress.control || p.required === true, allowHosts: p.egressAllowHosts ? p.egressAllowHosts.map((h) => h.toLowerCase()) : s.egress.allowHosts },
        canaries: s.canaries || p.required === true,
        piiService: p.piiService ?? s.piiService,
        pinToolServers: s.pinToolServers || p.required === true,
    };
}

// ---------------------------------------------------------------- detection

export interface Finding { cls: DlpClass; kind: string; label: string; start: number; end: number; value: string }

/** Zero-width, bidirectional and Unicode "tag" characters: invisible, used to smuggle instructions or split values. */
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]|[\u{E0000}-\u{E007F}]/gu;
export function stripInvisible(t: string): string { return t.replace(INVISIBLE, ''); }

const luhn = (digits: string) => {
    let sum = 0, alt = false;
    for (let i = digits.length - 1; i >= 0; i--) { let n = digits.charCodeAt(i) - 48; if (alt) { n *= 2; if (n > 9) n -= 9; } sum += n; alt = !alt; }
    return sum % 10 === 0;
};
const mod97 = (s: string) => { let r = 0; for (const ch of s) { const v = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55); for (const d of v) r = (r * 10 + Number(d)) % 97; } return r; };
const ibanOk = (raw: string) => { const s = raw.replace(/\s/g, '').toUpperCase(); return s.length >= 15 && s.length <= 34 && mod97(s.slice(4) + s.slice(0, 4)) === 1; };
const isinOk = (s: string) => {
    const digits = s.slice(0, 11).split('').map((c) => (/\d/.test(c) ? c : String(c.charCodeAt(0) - 55))).join('');
    let sum = 0, dbl = true;
    for (let i = digits.length - 1; i >= 0; i--) { let n = Number(digits[i]); if (dbl) { n *= 2; if (n > 9) n -= 9; } sum += n; dbl = !dbl; }
    return (10 - (sum % 10)) % 10 === Number(s[11]);
};
const abaOk = (s: string) => { const d = s.split('').map(Number); return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0; };
const privateIp = (ip: string) => {
    const p = ip.split('.').map(Number);
    if (p.length !== 4 || p.some((x) => !(x >= 0 && x <= 255))) return false;
    return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 169 && p[1] === 254);
};
/** Documentation and test values that are not data (example domains, test card numbers stay findable on purpose). */
const EXAMPLE_DOMAIN = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;
const DEFAULT_INTERNAL_SUFFIXES = ['internal', 'local', 'corp', 'lan', 'intranet', 'intra'];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Common first names (several languages): a capitalised word after one is taken as a surname. */
const FIRST_NAMES = ['James', 'John', 'Robert', 'Michael', 'William', 'David', 'Richard', 'Joseph', 'Thomas', 'Charles', 'Christopher', 'Daniel', 'Matthew', 'Anthony', 'Donald', 'Steven', 'Paul', 'Andrew', 'Joshua', 'Kenneth',
    'Kevin', 'Brian', 'George', 'Edward', 'Ronald', 'Timothy', 'Jason', 'Jeffrey', 'Ryan', 'Jacob', 'Gary', 'Nicholas', 'Eric', 'Jonathan', 'Stephen', 'Larry', 'Justin', 'Scott', 'Brandon', 'Benjamin', 'Samuel', 'Gregory',
    'Alexander', 'Patrick', 'Frank', 'Raymond', 'Jack', 'Dennis', 'Jerry', 'Tyler', 'Aaron', 'Jose', 'Adam', 'Henry', 'Nathan', 'Douglas', 'Zachary', 'Peter', 'Kyle', 'Walter', 'Ethan', 'Jeremy', 'Harold', 'Keith', 'Christian',
    'Roger', 'Noah', 'Gerald', 'Carl', 'Terry', 'Sean', 'Austin', 'Arthur', 'Lawrence', 'Jesse', 'Dylan', 'Bryan', 'Joe', 'Jordan', 'Billy', 'Bruce', 'Albert', 'Willie', 'Gabriel', 'Logan', 'Alan', 'Juan', 'Wayne', 'Roy', 'Ralph',
    'Randy', 'Eugene', 'Vincent', 'Russell', 'Elijah', 'Louis', 'Bobby', 'Philip', 'Johnny', 'Mary', 'Patricia', 'Jennifer', 'Linda', 'Elizabeth', 'Barbara', 'Susan', 'Jessica', 'Sarah', 'Karen', 'Nancy', 'Lisa', 'Betty', 'Margaret',
    'Sandra', 'Ashley', 'Kimberly', 'Emily', 'Donna', 'Michelle', 'Dorothy', 'Carol', 'Amanda', 'Melissa', 'Deborah', 'Stephanie', 'Rebecca', 'Sharon', 'Laura', 'Cynthia', 'Kathleen', 'Amy', 'Shirley', 'Angela', 'Helen', 'Anna',
    'Brenda', 'Pamela', 'Nicole', 'Emma', 'Samantha', 'Katherine', 'Christine', 'Debra', 'Rachel', 'Catherine', 'Carolyn', 'Janet', 'Ruth', 'Maria', 'Heather', 'Diane', 'Virginia', 'Julie', 'Joyce', 'Victoria', 'Olivia', 'Kelly',
    'Christina', 'Lauren', 'Joan', 'Evelyn', 'Judith', 'Megan', 'Cheryl', 'Andrea', 'Hannah', 'Martha', 'Jacqueline', 'Frances', 'Gloria', 'Ann', 'Teresa', 'Kathryn', 'Sara', 'Janice', 'Jean', 'Alice', 'Madison', 'Doris',
    'Abigail', 'Julia', 'Judy', 'Grace', 'Denise', 'Amber', 'Marilyn', 'Beverly', 'Danielle', 'Theresa', 'Sophia', 'Marie', 'Diana', 'Brittany', 'Natalie', 'Isabella', 'Charlotte', 'Rose', 'Alexis', 'Kayla',
    'Mohammed', 'Muhammad', 'Ahmed', 'Ali', 'Omar', 'Fatima', 'Aisha', 'Hassan', 'Hussein', 'Ibrahim', 'Yusuf', 'Abdul', 'Raj', 'Rahul', 'Amit', 'Priya', 'Anil', 'Sunil', 'Vijay', 'Arjun', 'Deepak', 'Sanjay', 'Ravi',
    'Wei', 'Li', 'Ming', 'Jun', 'Hiroshi', 'Yuki', 'Kenji', 'Akira', 'Carlos', 'Luis', 'Miguel', 'Javier', 'Pedro', 'Ana', 'Sofia', 'Lucia', 'Pierre', 'Jean-Pierre', 'Marie-Claire', 'Hans', 'Klaus', 'Jürgen', 'Stefan', 'Lars',
    'Sven', 'Olga', 'Ivan', 'Dmitri', 'Sergei', 'Giuseppe', 'Marco', 'Giulia', 'Francesca', 'Liam', 'Oliver', 'Lucas', 'Mason', 'Ava', 'Mia', 'Amelia', 'Harper', 'Ella', 'Chloe'].join('|');

interface Detector { cls: DlpClass; kind: string; label: string; find: (t: string, o: DetectOptions) => Array<{ start: number; end: number }> }
export interface DetectOptions {
    knownSecrets: string[]; customTerms: string[]; internalDomains: string[];
    /** Canary values (always found, whatever classes are on). */
    canaries?: string[];
    /** Hashed identifier dictionaries: spans whose words match an imported value. */
    dictionary?: (text: string) => Array<{ start: number; end: number; name: string }>;
}

const all = (re: RegExp, t: string, accept?: (m: RegExpExecArray) => boolean, group?: string) => {
    const out: Array<{ start: number; end: number }> = [];
    re.lastIndex = 0;
    for (let m = re.exec(t); m; m = re.exec(t)) {
        if (m[0] === '') { re.lastIndex++; continue; }
        if (accept && !accept(m)) continue;
        if (group && m.groups?.[group] !== undefined) { const v = m.groups[group]; const at = m.index + m[0].indexOf(v); out.push({ start: at, end: at + v.length }); }
        else out.push({ start: m.index, end: m.index + m[0].length });
    }
    return out;
};
const lineAt = (t: string, i: number) => t.slice(t.lastIndexOf('\n', i - 1) + 1, (t.indexOf('\n', i) + 1 || t.length + 1) - 1);

const DETECTORS: Detector[] = [
    { cls: 'secret', kind: 'known-secret', label: 'SECRET', find: (t, o) => {
        const out: Array<{ start: number; end: number }> = [];
        for (const v of o.knownSecrets) {
            if (!v || v.length < 4) continue;
            for (const form of new Set([v, encodeURIComponent(v), Buffer.from(v).toString('base64')])) {
                if (form.length < 4) continue;
                for (let i = t.indexOf(form); i >= 0; i = t.indexOf(form, i + form.length)) out.push({ start: i, end: i + form.length });
            }
        }
        return out;
    } },
    // The commit scanner's rules (the same ones the Studio checks commits with), applied to any text.
    ...CONTENT_RULES.map((r): Detector => ({ cls: 'secret', kind: r.id, label: 'SECRET', find: (t) => all(new RegExp(r.re.source, r.re.flags.includes('g') ? r.re.flags : `${r.re.flags}g`), t, (m) => !r.accept || r.accept(m.groups?.v ?? m[0], lineAt(t, m.index)), 'v') })),
    { cls: 'secret', kind: 'bearer-token', label: 'SECRET', find: (t) => all(/\b(?:Bearer|Basic)\s+(?<v>[A-Za-z0-9._~+/-]{20,}=*)/g, t, undefined, 'v') },
    { cls: 'secret', kind: 'connection-credential', label: 'SECRET', find: (t) => all(/\b(?:password|pwd|passwd|secret|accountkey|sharedaccesskey)\s*=\s*(?<v>[^;'"\s<>]{4,})/gi, t, (m) => !/^(\{|\$|\*+$|<)/.test(m.groups!.v), 'v') },
    // "the password is Xy7!pq…", "DB password: Xy7!pq…": a secret word, then a value that looks like one (letters and digits or symbols).
    { cls: 'secret', kind: 'password-in-text', label: 'SECRET', find: (t) => all(/\b(?:password|passwd|passphrase|passcode|pwd|pin|secret|api[ _-]?key|access[ _-]?key|token)\b(?:\s+(?:is|was|of|for\s+\S+\s+is))?\s*[:=]?\s+["'`]?(?<v>[^\s"'`<>]{6,128})/gi, t,
        (m) => { const v = m.groups!.v.replace(/[.,;)]+$/, ''); return /[A-Za-z]/.test(v) && /[\d!@#$%^&*()_+\-=[\]{}|~]/.test(v) && !/^(?:https?:|\{\{|\$\{|<|\*+$|xxx|changeme$)/i.test(v) && !/^[a-z]+[._-][a-z]+$/i.test(v); }, 'v')
        .map((r) => { const v = t.slice(r.start, r.end); const trimmed = v.replace(/[.,;)]+$/, ''); return { start: r.start, end: r.start + trimmed.length }; }) },
    { cls: 'secret', kind: 'url-credential', label: 'SECRET', find: (t) => all(/[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:(?<v>[^\s@/]{3,})@/gi, t, undefined, 'v') },
    { cls: 'financial', kind: 'card-number', label: 'CARD', find: (t) => all(/(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])/g, t, (m) => { const d = m[0].replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && !/^(\d)\1+$/.test(d) && luhn(d) && /^[2-6]/.test(d); }) },
    { cls: 'financial', kind: 'iban', label: 'IBAN', find: (t) => all(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g, t, (m) => ibanOk(m[0])) },
    { cls: 'financial', kind: 'isin', label: 'ISIN', find: (t) => all(/\b[A-Z]{2}[A-Z0-9]{9}\d\b/g, t, (m) => /\d/.test(m[0].slice(2, 11)) && isinOk(m[0])) },
    { cls: 'financial', kind: 'routing-number', label: 'ROUTING', find: (t) => all(/\b(?:routing|aba|rtn|transit)\b[^\d\n]{0,25}(?<v>\d{9})\b/gi, t, (m) => abaOk(m.groups!.v), 'v') },
    { cls: 'personal', kind: 'email', label: 'EMAIL', find: (t) => all(/\b[A-Za-z0-9._%+-]+@(?<d>[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g, t, (m) => !EXAMPLE_DOMAIN.test(m.groups!.d) && !/\.(png|jpe?g|gif|svg|webp)$/i.test(m.groups!.d)) },
    { cls: 'personal', kind: 'phone', label: 'PHONE', find: (t) => all(/(?<![\w+])(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)|\d{3})[ .-]\d{3}[ .-]\d{4}(?!\d)|(?<![\w+])\+\d{1,3}(?:[ .-]?\d){8,12}(?!\d)/g, t) },
    { cls: 'personal', kind: 'us-ssn', label: 'SSN', find: (t) => all(/\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g, t) },
    // Person names in free text: after a title or a naming word, or a common first name followed by a capitalised surname.
    { cls: 'personal', kind: 'person-name', label: 'NAME', find: (t) => {
        const name = "[A-Z][a-z'\u00C0-\u017F]+(?:[ -][A-Z][a-z'\u00C0-\u017F]+){0,2}";
        const out = [
            ...all(new RegExp(`\\b(?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof|Sir|Madam)\\.?\\s+(?<v>${name})`, 'g'), t, undefined, 'v'),
            ...all(new RegExp(`\\b(?:[Nn]ame|[Cc]ustomer|[Cc]lient|[Bb]orrower|[Gg]uarantor|[Cc]ontact|[Ee]mployee|[Aa]ccount holder|[Ss]igned by|[Aa]ttn|[Dd]ear|[Pp]repared for|[Aa]pplicant)\\b\\s*[:=,-]?\\s+(?<v>[A-Z][a-z'\u00C0-\u017F]+(?:[ -][A-Z][a-z'\u00C0-\u017F]+){1,2})`, 'g'), t, undefined, 'v'),
            ...all(new RegExp(`\\b(?<v>(?:${FIRST_NAMES})\\s+[A-Z][a-z'\u00C0-\u017F]{2,}(?:-[A-Z][a-z]+)?)\\b`, 'g'), t, (m) => !/^(Will|May|June|Mark|Bill|Grant|Rose|Faith|Hope|Joy|Chase|Page|Lane|Dean|Gene|Pat|Sky|Summer|Autumn|River|Holly|Ivy|Jade)\s+(Be|Not|Have|Run|Is|Of|In|The|To|And|For|Down|Up|Out)$/.test(m.groups!.v), 'v'),
        ];
        return out;
    } },
    { cls: 'network', kind: 'internal-host', label: 'HOST', find: (t, o) => all(/(?<![\w.@-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}(?![\w-]|\.[a-z0-9])/gi, t, (m) => {
        const host = m[0].toLowerCase();
        if (o.internalDomains.some((d) => host === d || host.endsWith(`.${d}`))) return true;
        const labels = host.split('.');
        if (labels.length < 2 || /^(example\.(com|org|net)|localhost)$/.test(labels.slice(-2).join('.'))) return false;
        // An internal label anywhere in the name (orders.internal.corp-name.com, api.payments.lan), not a file name.
        return !/\.(js|ts|tsx|jsx|json|ya?ml|xml|html?|css|md|txt|log|csv|feature|java|cs|py|png|jpe?g|svg|zip|har|env)$/.test(host)
            && labels.slice(1).some((l) => DEFAULT_INTERNAL_SUFFIXES.includes(l));
    }) },
    { cls: 'network', kind: 'private-ip', label: 'IP', find: (t) => all(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, t, (m) => privateIp(m[0])) },
    { cls: 'custom', kind: 'dictionary', label: 'ID', find: (t, o) => (o.dictionary ? o.dictionary(t) : []) },
    { cls: 'custom', kind: 'custom-term', label: 'TERM', find: (t, o) => o.customTerms.length ? all(new RegExp(`(?<![\\w])(?:${o.customTerms.map(escapeRe).sort((a, b) => b.length - a.length).join('|')})(?![\\w])`, 'gi'), t) : [] },
];

/** Every finding of the enabled classes; overlapping ones resolved (secrets first, then the longer). */
export function detect(text: string, classes: Record<DlpClass, boolean>, o: DetectOptions, extra: Finding[] = []): Finding[] {
    const raw: Finding[] = [...extra.filter((f) => classes[f.cls])];
    for (const v of o.canaries ?? []) for (let i = text.indexOf(v); v.length >= 8 && i >= 0; i = text.indexOf(v, i + v.length)) raw.push({ cls: 'secret', kind: 'canary', label: 'SECRET', start: i, end: i + v.length, value: v });
    for (const d of DETECTORS) {
        if (!classes[d.cls]) continue;
        try { for (const r of d.find(text, o)) if (r.end > r.start) raw.push({ cls: d.cls, kind: d.kind, label: d.label, start: r.start, end: r.end, value: text.slice(r.start, r.end) }); }
        catch { /* one detector failing does not stop the others */ }
    }
    // Placeholders already put in (a text checked twice) are never findings themselves, nor part of one.
    const placeholders: Array<[number, number]> = [];
    for (const m of text.matchAll(/«[A-Z]+_\d+»/g)) placeholders.push([m.index!, m.index! + m[0].length]);
    for (let i = raw.length - 1; i >= 0; i--) if (placeholders.some(([a, b]) => raw[i].start < b && a < raw[i].end)) raw.splice(i, 1);
    const order = (f: Finding) => (f.kind === 'canary' ? -1 : f.cls === 'secret' ? 0 : 1);
    raw.sort((a, b) => order(a) - order(b) || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
    const kept: Finding[] = [];
    for (const f of raw) if (!kept.some((k) => f.start < k.end && k.start < f.end)) kept.push(f);
    return kept.sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------- placeholders (one vault per conversation)

const TOKEN_RE = /«([A-Z]+)_(\d+)»/g;
export class DlpVault {
    private byValue = new Map<string, string>();
    private byToken = new Map<string, { value: string; cls: DlpClass }>();
    private counters = new Map<string, number>();
    token(value: string, label: string, cls: DlpClass): string {
        const known = this.byValue.get(`${label}\0${value}`);
        if (known) return known;
        const n = (this.counters.get(label) ?? 0) + 1;
        this.counters.set(label, n);
        const tok = `«${label}_${n}»`;
        this.byValue.set(`${label}\0${value}`, tok);
        this.byToken.set(tok, { value, cls });
        return tok;
    }
    /** Put real values back, for local use only. Secrets never come back. Unknown placeholders stay as they are. */
    reveal(text: string): string { return text.replace(TOKEN_RE, (tok) => { const v = this.byToken.get(tok); return v && v.cls !== 'secret' ? v.value : tok; }); }
    get size() { return this.byToken.size; }
}

export interface ScanResult { text: string; findings: Array<{ cls: DlpClass; kind: string; count: number }>; values: string[]; blocked: boolean; total: number; /** A canary value was in it (always blocked and raised). */ canary?: boolean }

/** Scan one text: replaced (redact), kept (warn) or flagged as blocked (block). */
export function protect(text: string, s: DataProtectionSettings, vault: DlpVault, knownSecrets: string[], mode: DataProtectionSettings['mode'] = s.mode, more: { canaries?: string[]; dictionary?: DetectOptions['dictionary']; extra?: Finding[] } = {}): ScanResult {
    const clean = stripInvisible(text);
    const found = detect(clean, s.classes, { knownSecrets, customTerms: s.customTerms, internalDomains: s.internalDomains, ...(s.canaries && more.canaries ? { canaries: more.canaries } : {}), ...(more.dictionary ? { dictionary: more.dictionary } : {}) }, more.extra ?? []);
    const canary = found.some((f) => f.kind === 'canary');
    if (canary) mode = 'block';
    const counts = new Map<string, { cls: DlpClass; kind: string; count: number; seen: Set<string> }>();
    for (const f of found) { const k = `${f.cls}:${f.kind}`; const c = counts.get(k) ?? { cls: f.cls, kind: f.kind, count: 0, seen: new Set<string>() }; if (!c.seen.has(f.value)) { c.seen.add(f.value); c.count++; } counts.set(k, c); }
    let out = clean;
    // Placeholders numbered in reading order (the first value found is _1), then put in from the end (offsets stay valid).
    if (mode !== 'warn') { const toks = found.map((f) => vault.token(f.value, f.label, f.cls)); for (let i = found.length - 1; i >= 0; i--) out = out.slice(0, found[i].start) + toks[i] + out.slice(found[i].end); }
    return { text: mode === 'block' && found.length ? clean : out, findings: [...counts.values()].map(({ cls, kind, count }) => ({ cls, kind, count })), values: [...new Set(found.map((f) => f.value))], blocked: mode === 'block' && found.length > 0, total: found.length, canary };
}

/** Findings of several texts as one (each distinct value of a kind counted once). */
export function mergeFindings(parts: Array<{ findings: ScanResult['findings']; values: string[] }>): { findings: ScanResult['findings']; values: string[] } {
    const by = new Map<string, { cls: DlpClass; kind: string; count: number }>();
    for (const p of parts) for (const f of p.findings) { const k = `${f.cls}:${f.kind}`; const c = by.get(k); if (!c || f.count > c.count) by.set(k, { ...f }); }
    return { findings: [...by.values()], values: [...new Set(parts.flatMap((p) => p.values))] };
}

/** "2 secrets, 1 card number": what was found, without the values. */
export function describe(findings: ScanResult['findings']): string {
    const by = new Map<string, number>();
    const name: Record<DlpClass, string> = { secret: 'secret', financial: 'financial identifier', personal: 'personal data item', network: 'internal host or address', custom: 'protected term' };
    for (const f of findings) by.set(f.cls, (by.get(f.cls) ?? 0) + f.count);
    return [...by].map(([c, n]) => `${n} ${name[c as DlpClass]}${n === 1 ? '' : 's'}`).join(', ');
}

/** Apply a string transform to every string inside a JSON-like value (tool arguments, results). */
export function mapStrings<T>(v: T, f: (s: string) => string, depth = 0): T {
    if (depth > 20) return v;
    if (typeof v === 'string') return f(v) as unknown as T;
    if (Array.isArray(v)) return v.map((x) => mapStrings(x, f, depth + 1)) as unknown as T;
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, mapStrings(x, f, depth + 1)])) as T;
    return v;
}

// ---------------------------------------------------------------- protected paths

/** A glob (**, *, ?) as a regular expression over a path with forward slashes. */
export function globRe(glob: string): RegExp {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
        else if (c === '*') re += '[^/]*';
        else if (c === '?') re += '[^/]';
        else re += escapeRe(c);
    }
    return new RegExp(`(?:^|/)${re}$`, 'i');
}

/** The protected pattern a path matches (patterns without a slash match the file name), or null. */
export function protectedMatch(p: string, globs: string[]): string | null {
    const norm = p.replace(/\\/g, '/').replace(/^["']|["']$/g, '');
    const base = norm.split('/').pop() ?? norm;
    for (const g of globs) {
        const re = globRe(g.replace(/\\/g, '/'));
        if (g.includes('/') ? re.test(norm) || re.test(`/${norm}`) : re.test(base)) return g;
    }
    return null;
}

/** Paths a tool call names (path, file, paths…, and file-like words of a shell command). */
export function pathsIn(args: unknown): string[] {
    const out: string[] = [];
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    for (const k of ['path', 'file', 'filePath', 'file_path', 'filename', 'target', 'source', 'dir', 'directory', 'cwd']) if (typeof a[k] === 'string') out.push(a[k] as string);
    for (const k of ['paths', 'files']) if (Array.isArray(a[k])) for (const x of a[k] as unknown[]) if (typeof x === 'string') out.push(x);
    const cmd = typeof a.command === 'string' ? a.command : typeof a.input === 'string' ? a.input : '';
    if (cmd) for (const w of cmd.split(/[\s;|&<>()`'"]+/)) if (w && /[./\\]/.test(w)) out.push(w);
    return out;
}

// ---------------------------------------------------------------- audit (no values)

/** One decision: where (the message, a tool's result, a tool call, the runtime's copy), what was done, what was found (counts only). */
export interface DlpAuditEvent { at: string; session: string; path: 'prompt' | 'tool-output' | 'tool-input' | 'recording' | 'runtime'; tool?: string; action: 'redacted' | 'blocked' | 'warned' | 'denied' | 'asked' | 'allowed' | 'purged'; findings: ScanResult['findings']; fingerprints: string[]; detail?: string }

/** The Studio's DLP record: one JSON line per decision, under <home>/agent-dlp/<day>.jsonl, values as salted HMACs. */
export class DlpAudit {
    private key: Buffer | null = null;
    constructor(private readonly dir: string) {}
    private salt(): Buffer {
        if (this.key) return this.key;
        const f = path.join(this.dir, '.key');
        try { this.key = fs.readFileSync(f); }
        catch { fs.mkdirSync(this.dir, { recursive: true }); this.key = crypto.randomBytes(32); fs.writeFileSync(f, this.key, { mode: 0o600 }); }
        return this.key;
    }
    fingerprint(value: string): string { return this.hmac(value).slice(0, 16); }
    /** The full salted HMAC of a value (dictionaries compare these; the salt never leaves this computer). */
    hmac(value: string): string { return crypto.createHmac('sha256', this.salt()).update(value).digest('hex'); }
    write(e: Omit<DlpAuditEvent, 'fingerprints'> & { values?: string[] }): void {
        try {
            const { values, ...rest } = e;
            const line: DlpAuditEvent = { ...rest, fingerprints: [...new Set((values ?? []).map((v) => this.fingerprint(v)))].slice(0, 50) };
            fs.mkdirSync(this.dir, { recursive: true });
            fs.appendFileSync(path.join(this.dir, `${e.at.slice(0, 10)}.jsonl`), `${JSON.stringify(line)}\n`, { mode: 0o600 });
        } catch { /* the audit is best effort; the protection itself does not depend on it */ }
    }
    /** Decisions since a moment (oldest first), from the day files that can hold them. */
    since(fromIso: string, limit = 50_000): DlpAuditEvent[] {
        const out: DlpAuditEvent[] = [];
        try {
            const day = fromIso.slice(0, 10);
            for (const f of fs.readdirSync(this.dir).filter((x) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(x) && x.slice(0, 10) >= day).sort()) {
                for (const l of fs.readFileSync(path.join(this.dir, f), 'utf8').split('\n')) {
                    if (!l) continue;
                    try { const e = JSON.parse(l) as DlpAuditEvent; if (e.at >= fromIso) out.push(e); } catch { /* skip */ }
                    if (out.length >= limit) return out;
                }
            }
        } catch { /* none */ }
        return out;
    }
    /** What was checked each day (messages, tool results, commands), found or not: the denominators of the screen. */
    count(kind: 'messages' | 'toolResults' | 'commands', n = 1): void {
        try {
            const f = path.join(this.dir, 'counters.json');
            let c: Record<string, Record<string, number>> = {};
            try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* new */ }
            const day = new Date().toISOString().slice(0, 10);
            c[day] = { ...(c[day] ?? {}), [kind]: (c[day]?.[kind] ?? 0) + n };
            for (const d of Object.keys(c).sort().slice(0, -400)) delete c[d];
            fs.mkdirSync(this.dir, { recursive: true });
            fs.writeFileSync(f, JSON.stringify(c), { mode: 0o600 });
        } catch { /* best effort */ }
    }
    counted(fromDay: string): Record<'messages' | 'toolResults' | 'commands', number> {
        const out = { messages: 0, toolResults: 0, commands: 0 };
        try { const c = JSON.parse(fs.readFileSync(path.join(this.dir, 'counters.json'), 'utf8')) as Record<string, Record<string, number>>; for (const [d, v] of Object.entries(c)) if (d >= fromDay) for (const k of Object.keys(out) as Array<keyof typeof out>) out[k] += v[k] ?? 0; } catch { /* none */ }
        return out;
    }
    /** The latest decisions (newest first). */
    recent(limit = 200): DlpAuditEvent[] {
        try {
            const files = fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse();
            const out: DlpAuditEvent[] = [];
            for (const f of files) {
                const lines = fs.readFileSync(path.join(this.dir, f), 'utf8').split('\n').filter(Boolean).reverse();
                for (const l of lines) { try { out.push(JSON.parse(l)); } catch { /* skip */ } if (out.length >= limit) return out; }
            }
            return out;
        } catch { return []; }
    }
}


// ---------------------------------------------------------------- identifier dictionaries and canaries

const normWords = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}@._-]+/gu, ' ').trim().replace(/\s+/g, ' ');
const WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}@._-]*/gu;

export interface DictionaryInfo { name: string; count: number; maxWords: number; created: string }

/**
 * Identifier dictionaries (customer and account numbers, deal or system names…) imported from a list: only salted
 * HMACs of the values are kept, so the list itself never sits on disk. Text is matched by hashing its words and
 * phrases (up to the longest entry's word count) and looking them up. And the canary values: fake secrets made here,
 * to be planted in test data or configuration; one appearing in what goes to the model is stopped and raised.
 */
export class DlpStore {
    private cache: { sets: Array<{ name: string; hashes: Set<string>; maxWords: number }> } | null = null;
    constructor(private readonly dir: string, private readonly audit: DlpAudit) {}
    private dictDir() { return path.join(this.dir, 'dictionaries'); }

    dictionaries(): DictionaryInfo[] {
        try {
            return fs.readdirSync(this.dictDir()).filter((f) => f.endsWith('.json')).map((f) => {
                const j = JSON.parse(fs.readFileSync(path.join(this.dictDir(), f), 'utf8')) as DictionaryInfo & { hashes: string[] };
                return { name: j.name, count: j.hashes.length, maxWords: j.maxWords, created: j.created };
            }).sort((a, b) => a.name.localeCompare(b.name));
        } catch { return []; }
    }

    /** Import values (any count; empty and one-character ones skipped): stored as salted hashes only. */
    importDictionary(name: string, values: string[]): DictionaryInfo {
        const n = name.trim();
        if (!/^[\w .-]{1,60}$/.test(n)) throw new Error('Dictionary name: up to 60 letters, digits, spaces, . _ -');
        const norm = [...new Set(values.map(normWords).filter((v) => v.length >= 3))];
        if (!norm.length) throw new Error('No values to import (each needs at least 3 characters).');
        if (norm.length > 2_000_000) throw new Error('At most 2,000,000 values per dictionary.');
        const maxWords = Math.min(6, Math.max(...norm.map((v) => v.split(' ').length)));
        const info = { name: n, maxWords, created: new Date().toISOString() };
        fs.mkdirSync(this.dictDir(), { recursive: true });
        fs.writeFileSync(path.join(this.dictDir(), `${n.replace(/[^\w.-]/g, '_')}.json`), JSON.stringify({ ...info, hashes: norm.map((v) => this.audit.hmac(v)) }), { mode: 0o600 });
        this.cache = null;
        return { ...info, count: norm.length };
    }

    removeDictionary(name: string): boolean {
        this.cache = null;
        try { fs.rmSync(path.join(this.dictDir(), `${name.replace(/[^\w.-]/g, '_')}.json`)); return true; } catch { return false; }
    }

    /** Spans of a text matching a dictionary entry (longest phrase first). */
    match(text: string): Array<{ start: number; end: number; name: string }> {
        if (!this.cache) {
            const sets: Array<{ name: string; hashes: Set<string>; maxWords: number }> = [];
            try { for (const f of fs.readdirSync(this.dictDir()).filter((x) => x.endsWith('.json'))) { const j = JSON.parse(fs.readFileSync(path.join(this.dictDir(), f), 'utf8')); sets.push({ name: j.name, hashes: new Set(j.hashes), maxWords: j.maxWords }); } } catch { /* none */ }
            this.cache = { sets };
        }
        if (!this.cache.sets.length) return [];
        // Words without trailing punctuation ("Trading." ends a sentence; the full stop is not part of the name).
        const words = [...text.matchAll(WORD_RE)].map((m) => { const w = m[0].replace(/[._-]+$/, ''); return { start: m.index!, end: m.index! + w.length, w: normWords(w) }; }).filter((x) => x.w);
        const maxW = Math.max(...this.cache.sets.map((x) => x.maxWords));
        const out: Array<{ start: number; end: number; name: string }> = [];
        for (let i = 0; i < words.length; i++) {
            let hit: { end: number; name: string; n: number } | null = null;
            for (let n = Math.min(maxW, words.length - i); n >= 1 && !hit; n--) {
                const phrase = words.slice(i, i + n).map((x) => x.w).join(' ');
                if (phrase.length < 3) continue;
                const h = this.audit.hmac(phrase);
                const set = this.cache.sets.find((x) => n <= x.maxWords && x.hashes.has(h));
                if (set) hit = { end: words[i + n - 1].end, name: set.name, n };
            }
            if (hit) { out.push({ start: words[i].start, end: hit.end, name: hit.name }); i += hit.n - 1; }
        }
        return out;
    }

    /** The canary values (made on first use, kept here). */
    canaries(): Array<{ kind: string; value: string }> {
        const f = path.join(this.dir, 'canaries.json');
        try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* make them */ }
        const b32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', b62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        const pick = (alphabet: string, n: number) => [...crypto.randomBytes(n)].map((x) => alphabet[x % alphabet.length]).join('');
        const list = [
            { kind: 'Cloud access key', value: `AKIA${pick(b32, 16)}` },
            { kind: 'API token', value: `cs_live_${pick(b62, 28)}` },
            { kind: 'Password', value: `Cnry-${pick(b62, 12)}!9` },
        ];
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(f, JSON.stringify(list, null, 1), { mode: 0o600 });
        return list;
    }
}
