/**
 * Outbound network from agent commands (data protection): a command that can send data off the computer — web
 * requests, file transfers, remote shells, name lookups (DNS carries data too), pushes to a repository or registry,
 * an interpreter given inline code that opens a connection — is found with the hosts it names. A host the team
 * allows goes ahead; anything else needs the person's approval with the full command shown (or is refused where no
 * one can approve). Package installs and local tools are not network sends and are left alone.
 */

export interface EgressFinding { what: string; hosts: string[] }

const URL_RE = /\b(?:https?|ftp|sftp|ssh|git|wss?|smb|ldap):\/\/([^\s/'"`:@<>]+@)?([^\s/'"`:<>?#]+)/gi;
const HOST_AT_RE = /(?:^|\s)(?:[\w.-]+@)?([a-z0-9][a-z0-9.-]*\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}):[\w/~.-]*/gi;

/** Commands (first word of a pipeline segment, any case, Windows or Unix names) that send data over the network. */
const NET_COMMANDS: Array<{ re: RegExp; what: string }> = [
    { re: /^(curl|wget|httpie|http|xh|aria2c)(\.exe)?$/i, what: 'web request' },
    { re: /^(invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|bitsadmin(\.exe)?)$/i, what: 'web request' },
    { re: /^(nc|ncat|netcat|socat|telnet)(\.exe)?$/i, what: 'raw network connection' },
    { re: /^(ssh|scp|sftp|rsync|ftp|tftp|pscp|plink)(\.exe)?$/i, what: 'remote shell or file transfer' },
    { re: /^(nslookup|dig|host|ping|traceroute|tracert|resolve-dnsname|test-netconnection|tnc)(\.exe)?$/i, what: 'network lookup (DNS can carry data)' },
];
/** Sub-commands that write to something outside: repository pushes, package and image publishing. */
const PUBLISH: Array<{ re: RegExp; what: string }> = [
    { re: /\bgit\s+(?:-\S+\s+)*push\b/i, what: 'push to a repository' },
    { re: /\bgit\s+(?:-\S+\s+)*remote\s+(add|set-url)\b/i, what: 'new repository remote' },
    { re: /\b(npm|pnpm|yarn)\s+publish\b/i, what: 'package publish' },
    { re: /\b(docker|podman)\s+(push|login)\b/i, what: 'image push' },
    { re: /\btwine\s+upload\b|\bdotnet\s+nuget\s+push\b|\bnuget(\.exe)?\s+push\b|\bmvn\s+deploy\b|\bgradle\w*\s+publish\b/i, what: 'package publish' },
    { re: /\bcertutil(\.exe)?\s+.*-urlcache\b/i, what: 'download through certutil' },
    { re: /\b(python3?|py|node|deno|bun|ruby|perl|php|pwsh|powershell)(\.exe)?\s+(-c|-e|--eval|-Command|-EncodedCommand|-enc)\b[\s\S]*(https?:\/\/|socket|urllib|requests\.|http\.request|fetch\(|Net\.WebClient|TcpClient|dns)/i, what: 'inline code with a network call' },
    { re: /\b(powershell|pwsh)(\.exe)?\s+[^|;&]*-(e|enc|encodedcommand)\s+[A-Za-z0-9+/=]{20,}/i, what: 'encoded PowerShell (cannot be checked)' },
];

const segments = (cmd: string) => cmd.split(/\|\||&&|[|;&\n]|\$\(|`/).map((x) => x.trim()).filter(Boolean);
const firstWord = (seg: string) => (seg.replace(/^(sudo|env\s+\S+=\S+|nohup|time|exec)\s+/i, '').match(/^["']?([^\s"']+)/)?.[1] ?? '').split(/[\\/]/).pop() ?? '';

/** A word that is a file name, not a host (report.zip, app.config.json). */
const FILE_EXT = /\.(zip|gz|tgz|tar|7z|rar|txt|log|csv|tsv|json|jsonl|xml|ya?ml|ini|cfg|conf|env|md|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|java|cs|go|rs|sh|ps1|bat|cmd|exe|dll|jar|war|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|svg|har|feature|sql|bak|dump|pem|key|crt|cer|pfx)$/i;

/** Hosts a command names (URLs, user@host:path, and bare host arguments of network commands). */
export function hostsIn(cmd: string): string[] {
    const out = new Set<string>();
    for (const m of cmd.matchAll(URL_RE)) out.add(m[2].toLowerCase().replace(/\.$/, ''));
    for (const m of cmd.matchAll(HOST_AT_RE)) if (!FILE_EXT.test(m[1])) out.add(m[1].toLowerCase());
    for (const seg of segments(cmd)) {
        if (!NET_COMMANDS.some((n) => n.re.test(firstWord(seg)))) continue;
        for (const w of seg.split(/\s+/).slice(1)) {
            const v = w.replace(/^["']|["']$/g, '').replace(/^[\w.-]+@/, '').split(':')[0];
            if (/^-/.test(w) || !v) continue;
            if ((/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(v) && !FILE_EXT.test(v)) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(v) || /^localhost$/i.test(v)) out.add(v.toLowerCase());
        }
    }
    return [...out];
}

/** What in a command can send data out, with the hosts it names (empty: nothing found). */
export function egressIn(cmd: string): EgressFinding[] {
    const out: EgressFinding[] = [];
    const hosts = hostsIn(cmd);
    for (const seg of segments(cmd)) {
        const w = firstWord(seg);
        const n = NET_COMMANDS.find((x) => x.re.test(w));
        if (n) out.push({ what: `${n.what} (${w})`, hosts: hostsIn(seg) });
    }
    for (const p of PUBLISH) if (p.re.test(cmd)) out.push({ what: p.what, hosts });
    return out;
}

/** Whether a host is allowed: this computer, or an entry of the list (exact, or *.suffix / .suffix for subdomains). */
export function hostAllowed(host: string, allow: string[]): boolean {
    const h = host.toLowerCase();
    if (/^(localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/.test(h)) return true;
    return allow.some((a) => {
        const x = a.trim().toLowerCase();
        if (!x) return false;
        if (x.startsWith('*.') || x.startsWith('.')) { const suf = x.replace(/^\*?\./, ''); return h === suf || h.endsWith(`.${suf}`); }
        return h === x;
    });
}

/** The verdict for a command: null when it sends nothing out (or only to allowed hosts), else why. */
export function egressVerdict(cmd: string, allow: string[]): { reason: string; findings: EgressFinding[] } | null {
    const f = egressIn(cmd);
    if (!f.length) return null;
    // Publishing and pushes always need the person (an allowed host does not make a push harmless); encoded commands too.
    const always = f.filter((x) => /push|publish|remote|encoded|inline code/.test(x.what));
    const unknown = f.filter((x) => !always.includes(x) && (!x.hosts.length || x.hosts.some((h) => !hostAllowed(h, allow))));
    if (!always.length && !unknown.length) return null;
    const list = [...always, ...unknown];
    const hosts = [...new Set(list.flatMap((x) => x.hosts))];
    return { reason: `${[...new Set(list.map((x) => x.what))].join(', ')}${hosts.length ? ` to ${hosts.join(', ')}` : ''}`, findings: list };
}
