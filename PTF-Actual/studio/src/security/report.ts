/**
 * A security scan, kept and reported: one HTML page for people, SARIF 2.1.0 for code-scanning tools (Azure
 * DevOps' SARIF viewer, GitHub code scanning), JUnit XML for pipelines (a failure for each finding at or above
 * the gate's severity), Markdown for a pull request comment.
 */
import type { SecurityFinding, Severity } from './passive';
import { countBySeverity, gateFails, SEVERITIES } from './passive';

export interface SecurityScan {
    id: string;
    project: string;
    /** What was read: a page scan, a UI run, an API run, a HAR file, ZAP. */
    kind: 'page' | 'ui-run' | 'api-run' | 'har' | 'zap';
    target: string;
    startedAt: string;
    endedAt?: string;
    state: 'running' | 'finished' | 'failed' | 'stopped';
    error?: string;
    /** Requests read, pages opened. */
    requests: number;
    pages?: string[];
    progress?: string;
    findings: SecurityFinding[];
    /** Pages or files that could not be read. */
    problems?: Array<{ url: string; error: string }>;
    failOn: Severity | 'none';
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const COLORS: Record<Severity, string> = { high: '#b42318', medium: '#b54708', low: '#175cd3', info: '#475467' };

export function scanSummary(s: SecurityScan): { counts: Record<Severity, number>; accepted: number; failed: boolean } {
    return { counts: countBySeverity(s.findings), accepted: s.findings.filter((f) => f.accepted).length, failed: gateFails(s.findings, s.failOn) };
}

export function htmlReport(s: SecurityScan): string {
    const sum = scanSummary(s);
    const rows = s.findings.map((f) => `
<section class="f ${f.accepted ? 'acc' : ''}">
  <h3><span class="sev" style="background:${COLORS[f.severity]}">${f.severity}</span> ${esc(f.title)} <small>${esc(f.origin)}</small>${f.accepted ? ' <em>accepted</em>' : ''}</h3>
  <p><b>Why it matters:</b> ${esc(f.why)}</p>
  <p><b>Fix:</b> ${esc(f.fix)}</p>
  ${f.owasp || f.cwe ? `<p class="ref">${[f.owasp, f.cwe ? `CWE-${f.cwe}` : ''].filter(Boolean).map(esc).join(' · ')}</p>` : ''}
  ${f.accepted ? `<p class="ref">Accepted by ${esc(f.accepted.by)} on ${esc(f.accepted.at.slice(0, 10))}: ${esc(f.accepted.reason)}</p>` : ''}
  <table><tr><th>Where</th><th>Evidence</th><th>Seen in</th></tr>${f.where.map((w) => `<tr><td><code>${esc(w.method)} ${esc(w.url)}</code>${w.status ? ` (${w.status})` : ''}</td><td>${esc(w.evidence ?? '')}</td><td>${esc(w.source ?? '')}</td></tr>`).join('')}</table>
</section>`).join('');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Security checks</title>
<style>body{font:14px/1.45 system-ui,sans-serif;margin:24px;color:#101828;background:#fff}h1{font-size:20px}h3{font-size:15px;margin:0 0 6px}small{color:#667085;font-weight:400}
.sev{color:#fff;border-radius:4px;padding:1px 6px;font-size:12px;text-transform:uppercase;margin-right:6px}.f{border:1px solid #eaecf0;border-radius:8px;padding:12px;margin:10px 0}.acc{opacity:.6}
table{border-collapse:collapse;width:100%;font-size:12px}td,th{border-top:1px solid #eaecf0;padding:4px;text-align:left;vertical-align:top}code{word-break:break-all}.ref{color:#667085;font-size:12px}.k span{margin-right:14px}</style></head><body>
<h1>Security checks: ${esc(s.target)}</h1>
<p>${esc(s.kind)} · ${esc(s.startedAt.slice(0, 19).replace('T', ' '))} · ${s.requests} requests read${s.pages ? ` · ${s.pages.length} pages` : ''} · gate: ${s.failOn === 'none' ? 'off' : `fails on ${s.failOn} or worse`} → <b>${sum.failed ? 'FAILED' : 'passed'}</b></p>
<p class="k">${SEVERITIES.map((v) => `<span><b style="color:${COLORS[v]}">${sum.counts[v]}</b> ${v}</span>`).join('')}${sum.accepted ? `<span>${sum.accepted} accepted</span>` : ''}</p>
${rows || '<p>No findings.</p>'}
${s.problems?.length ? `<h2>Not read</h2><ul>${s.problems.map((p) => `<li><code>${esc(p.url)}</code>: ${esc(p.error)}</li>`).join('')}</ul>` : ''}
<p class="ref">Passive checks read the traffic only; they do not attack the site. They do not replace a penetration test.</p>
</body></html>`;
}

const SARIF_LEVEL: Record<Severity, string> = { high: 'error', medium: 'warning', low: 'note', info: 'note' };
export function sarifReport(s: SecurityScan, toolVersion = '1'): string {
    const rules = [...new Map(s.findings.map((f) => [f.rule, f])).values()];
    return JSON.stringify({
        $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
        runs: [{
            tool: { driver: { name: 'CS Test Studio security checks', version: toolVersion, informationUri: 'https://owasp.org/www-project-secure-headers/', rules: rules.map((f) => ({ id: f.rule, name: f.title, shortDescription: { text: f.title }, fullDescription: { text: f.why }, help: { text: f.fix }, defaultConfiguration: { level: SARIF_LEVEL[f.severity] }, properties: { tags: ['security', ...(f.owasp ? [f.owasp] : []), ...(f.cwe ? [`CWE-${f.cwe}`] : [])], 'security-severity': ({ high: '8.0', medium: '5.5', low: '3.0', info: '0.0' })[f.severity] } })) } },
            results: s.findings.map((f) => ({
                ruleId: f.rule, level: SARIF_LEVEL[f.severity], message: { text: `${f.title} on ${f.origin}. ${f.fix}` },
                locations: f.where.slice(0, 10).map((w) => ({ physicalLocation: { artifactLocation: { uri: w.url } }, message: { text: [w.method, w.evidence, w.source].filter(Boolean).join(' · ') } })),
                partialFingerprints: { ruleOrigin: `${f.rule}|${f.origin}` },
                ...(f.accepted ? { suppressions: [{ kind: 'external', justification: f.accepted.reason }] } : {}),
            })),
        }],
    }, null, 2);
}

const xml = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
export function junitReport(s: SecurityScan): string {
    const limit = s.failOn === 'none' ? -1 : SEVERITIES.indexOf(s.failOn);
    const failing = (f: SecurityFinding) => !f.accepted && limit >= 0 && SEVERITIES.indexOf(f.severity) <= limit;
    const cases = s.findings.map((f) => {
        const name = `${f.severity}: ${f.title} (${f.origin})`;
        const body = `${f.why}\nFix: ${f.fix}\n${f.where.map((w) => `${w.method} ${w.url}${w.evidence ? ` - ${w.evidence}` : ''}`).join('\n')}`;
        return `  <testcase classname="security.${xml(f.rule)}" name="${xml(name)}">${failing(f) ? `<failure message="${xml(f.title)}">${xml(body)}</failure>` : f.accepted ? `<skipped message="${xml(`accepted: ${f.accepted.reason}`)}"/>` : `<system-out>${xml(body)}</system-out>`}</testcase>`;
    });
    const failures = s.findings.filter(failing).length;
    return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="Security checks: ${xml(s.target)}" tests="${Math.max(1, cases.length)}" failures="${failures}" skipped="${s.findings.filter((f) => f.accepted).length}" timestamp="${xml(s.startedAt)}">\n${cases.join('\n') || '  <testcase classname="security" name="no findings"/>'}\n</testsuite>\n`;
}

export function markdownReport(s: SecurityScan): string {
    const sum = scanSummary(s);
    const lines = [`### Security checks: ${s.target}`, '', `${SEVERITIES.map((v) => `**${sum.counts[v]}** ${v}`).join(' · ')}${sum.accepted ? ` · ${sum.accepted} accepted` : ''} — ${sum.failed ? '**failed** the gate' : 'passed the gate'}`, ''];
    for (const f of s.findings.filter((x) => !x.accepted)) lines.push(`- **${f.severity}** ${f.title} — ${f.origin} (${f.where.length} place${f.where.length === 1 ? '' : 's'}). ${f.fix}`);
    return lines.join('\n');
}
