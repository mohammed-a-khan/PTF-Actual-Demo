#!/usr/bin/env node
/**
 * Writes src/agents/catalog.generated.ts from ui/src/api.ts: every Studio API call the screens make
 * (name, method, path, arguments, body, result type) and the type definitions they use, so agents can
 * do whatever a screen does. Run after changing ui/src/api.ts (a test checks it is up to date).
 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'ui/src/api.ts'), 'utf8').replace(/\r\n/g, '\n'); // the same output on Windows (CRLF checkouts) and elsewhere

/**
 * Every call of the `api` object, read with the TypeScript parser (so a call written over several lines, wrapped
 * in withPrProject(...), or with its query in the address is read as well as a one-line one).
 */
function calls(text) {
    const ts = require('typescript');
    const sf = ts.createSourceFile('api.ts', text, ts.ScriptTarget.Latest, true);
    const out = [];
    const src = (n) => n.getText(sf).replace(/\s+/g, ' ').trim();
    // The value a path part stands for: :name (the last identifier of the expression).
    const param = (e) => {
        while (ts.isCallExpression(e) && e.arguments.length) e = e.arguments[0];
        if (ts.isPropertyAccessExpression(e)) return e.name.text;
        if (ts.isIdentifier(e)) return e.text;
        const ids = src(e).match(/[A-Za-z_]\w*/g) || [];
        return ids[ids.length - 1] || 'value';
    };
    // Path text (with :name parts) and query parameter names from the path expression.
    const pathOf = (e) => {
        let query = '';
        const walk = (x) => {
            if (ts.isParenthesizedExpression(x)) return walk(x.expression);
            if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) return x.text;
            if (ts.isTemplateExpression(x)) return x.head.text + x.templateSpans.map((sp) => `:${param(sp.expression)}${sp.literal.text}`).join('');
            if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === 'withPrProject') return walk(x.arguments[0]);
            if (ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken) {
                const r = x.right;
                if (ts.isCallExpression(r) && ts.isIdentifier(r.expression) && r.expression.text === 'q') { query = r.arguments.map(src).join(', '); return walk(x.left); }
                return walk(x.left) + walk(r);
            }
            return null;
        };
        let p = walk(e);
        if (p === null) return null;
        // A query in the address (?a=:a&b=:b): the path without it, the names as its query.
        const qi = p.indexOf('?');
        if (qi >= 0) { const names = p.slice(qi + 1).split('&').map((kv) => kv.split('=')[0]).filter(Boolean); p = p.slice(0, qi); query = [query, names.join(', ')].filter(Boolean).join(', '); }
        return { path: p, query };
    };
    const visit = (n) => {
        if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.initializer && ts.isArrowFunction(n.initializer)) {
            const fn = n.initializer;
            let call = null;
            const find = (x) => {
                if (call) return;
                if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) && ['request', 'confirmedRun'].includes(x.expression.text) && x.arguments.length >= 2 && ts.isStringLiteral(x.arguments[0])) { call = x; return; }
                ts.forEachChild(x, find);
            };
            find(fn.body);
            if (call) {
                const method = call.arguments[0].text;
                const pq = pathOf(call.arguments[1]);
                if (pq && /^\/api\//.test(pq.path) && ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
                    const area = (pq.path.split('/')[2] || '').replace(/[^a-z-]/gi, '');
                    // Areas agents may not call (tools.ts BLOCKED): not offered.
                    if (!['agents', 'mcp', 'missions', 'evals', 'agent-builder', 'inbox'].includes(area)) {
                        // A screen's AbortSignal (cancel a request when the person typed on) is not part of the call.
                        const args = fn.parameters.map(src).filter((a) => !/^signal\??:/.test(a)).join(', ');
                        const body = call.arguments.length > 2 ? src(call.arguments[2]) : '';
                        const result = call.typeArguments && call.typeArguments.length ? src(call.typeArguments[0]) : 'unknown';
                        out.push({ name: n.name.text, area, method, path: pq.path, args, ...(pq.query ? { query: pq.query } : {}), ...(body && body !== 'signal' ? { body } : {}), result });
                    }
                }
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
}

/** Server calls no screen makes, but agents need for their work (data, not downloads or live streams). */
const AGENT_ONLY = [
    { name: 'stepDefinitions', area: 'lang', method: 'GET', path: '/api/lang/steps', args: '', result: 'Array<{ pattern: string; file: string; line: number; builtIn: boolean }>' },
    { name: 'languageInfo', area: 'lang', method: 'GET', path: '/api/lang/info', args: '', result: '{ typescript: { version: string; files: number } | null }' },
    { name: 'triageEntries', area: 'triage', method: 'GET', path: '/api/triage', args: '', result: '{ entries: TriageEntry[] }' },
    { name: 'prReviewContext', area: 'ado', method: 'GET', path: '/api/ado/prs/:repo/:id/review-context', args: 'repo: string, id: number, adoProject?: string', query: 'adoProject', result: 'the pull request, its changed files with their diffs and the standards check (what the code review agent reads)' },
    { name: 'apiMonitorRuns', area: 'apiws', method: 'GET', path: '/api/apiws/monitors/:id/runs', args: 'id: string', result: '{ runs: ApiRunJob[] }' },
    { name: 'loadSlaProfile', area: 'load', method: 'GET', path: '/api/load/sla-profile', args: 'file: string', query: 'file', result: '{ file: string; profile: { name: string; description?: string; slas: LoadSla[]; interval?: number } }' },
    { name: 'knowledgeRemoveInvalid', area: 'knowledge', method: 'POST', path: '/api/knowledge/sources/remove-invalid', args: 'index: number', body: '{ index }', result: '{ sources: unknown }' },
    { name: 'securityReportText', area: 'security', method: 'GET', path: '/api/security/scans/:id/report', args: 'id: string, format?: \'md\' | \'sarif\' | \'junit\' | \'html\'', query: 'format', result: 'the scan as Markdown (for a pull request comment), SARIF, JUnit XML or HTML' },
];

function catalog(text) {
    const calls_ = calls(text);
    for (const x of AGENT_ONLY) if (!calls_.some((c) => c.method === x.method && c.path === x.path)) calls_.push(x);
    const types = {};
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const m = /^export (?:interface|type) (\w+)/.exec(lines[i]);
        if (!m) continue;
        let j = i, depth = 0, out = [];
        for (; j < lines.length; j++) {
            out.push(lines[j]);
            depth += (lines[j].match(/\{/g) || []).length - (lines[j].match(/\}/g) || []).length;
            if (depth <= 0 && (/[;}]\s*$/.test(lines[j]) || /^export type .*;$/.test(lines[j]))) break;
        }
        types[m[1]] = out.join('\n').slice(0, 4000);
    }
    return { calls: calls_, types };
}

const c = catalog(src);
const out = `/* Generated by scripts/gen-agent-catalog.js from ui/src/api.ts: do not edit. */
export interface CatalogCall { name: string; area: string; method: string; path: string; args: string; query?: string; body?: string; result: string }
export const CALLS: CatalogCall[] = ${JSON.stringify(c.calls, null, 1)};
export const TYPES: Record<string, string> = ${JSON.stringify(c.types, null, 1)};
`;
const file = path.join(root, 'src/agents/catalog.generated.ts');
if (process.argv.includes('--check')) {
    const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (now !== out) { console.error('src/agents/catalog.generated.ts is out of date: run node scripts/gen-agent-catalog.js'); process.exit(1); }
    console.log('catalog up to date');
} else {
    fs.writeFileSync(file, out);
    console.log(`${c.calls.length} calls, ${Object.keys(c.types).length} types`);
}
module.exports = { catalog };
