/**
 * The comparison report: one self-contained HTML file (and a JSON copy) per comparison, plus a short text summary for
 * the step's error message.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { CompareResult } from './CSCompareTypes';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export function summaryLine(r: CompareResult): string {
    const c = r.counts, parts: string[] = [];
    if (c.fieldsChecked) parts.push(`fields ${c.fieldsMatched}/${c.fieldsChecked}`);
    if (c.tablesChecked) parts.push(`tables found ${c.tablesFound}/${c.tablesChecked}, rows ${c.rowsMatched}/${c.rowsChecked}, cells ${c.cellsMatched}/${c.cellsChecked}`);
    if (c.textChecked) parts.push(`text ${c.textMatched}/${c.textChecked}`);
    return `${r.passed ? 'PASSED' : 'FAILED'} — ${parts.join('; ') || 'nothing to compare'} (${r.findings.length} difference${r.findings.length === 1 ? '' : 's'})`;
}

/** The failure message: the summary and the first differences, one per line. */
export function failureMessage(r: CompareResult, max = 25): string {
    const lines = [`PDF comparison ${summaryLine(r)}`, `  PDF: ${r.pdf}`, `  expected from: ${r.source}`];
    for (const f of r.findings.slice(0, max)) {
        const vals = [f.expected !== undefined ? `expected "${f.expected}"` : '', f.actual !== undefined ? `PDF "${f.actual}"` : ''].filter(Boolean).join(', ');
        lines.push(`  [${f.kind}] ${f.where}${f.page ? ` (page ${f.page})` : ''}${vals ? ': ' + vals : ''}${f.note ? ` — ${f.note}` : ''}`);
    }
    if (r.findings.length > max) lines.push(`  … and ${r.findings.length - max} more (see the HTML report)`);
    return lines.join('\n');
}

export function writeCompareReport(r: CompareResult, outDir: string, name: string): { html: string; json: string } {
    fs.mkdirSync(outDir, { recursive: true });
    const base = path.join(outDir, `${name.replace(/[^\w.-]+/g, '_').slice(0, 80)}-${Date.now()}`);
    const c = r.counts;
    const tile = (label: string, ok: number, all: number) => all ? `<div class="tile ${ok === all ? 'ok' : 'bad'}"><b>${ok}/${all}</b><span>${label}</span></div>` : '';
    const html = `<!doctype html><meta charset="utf-8"><title>PDF comparison — ${esc(name)}</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2430;--mut:#5b6573;--ok:#147a3d;--bad:#b42318;--line:#e3e6ea}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--card:#1d2128;--fg:#e6e9ee;--mut:#9aa3ae;--ok:#4cc38a;--bad:#ff7a6b;--line:#2c323b}}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}main{max-width:1200px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:0 0 4px}.mut{color:var(--mut)}.badge{display:inline-block;padding:2px 10px;border-radius:12px;font-weight:600;color:#fff;background:${r.passed ? 'var(--ok)' : 'var(--bad)'}}
.tiles{display:flex;flex-wrap:wrap;gap:10px;margin:14px 0}.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 14px;min-width:120px}
.tile b{display:block;font-size:20px}.tile.ok b{color:var(--ok)}.tile.bad b{color:var(--bad)}.tile span{color:var(--mut);font-size:12px}
section{background:var(--card);border:1px solid var(--line);border-radius:8px;margin:14px 0;overflow-x:auto}h2{font-size:15px;margin:0;padding:10px 14px;border-bottom:1px solid var(--line)}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;color:var(--mut);font-weight:600}
td.k{font-family:ui-monospace,monospace;font-size:12px;white-space:nowrap}td.e{color:var(--ok)}td.a{color:var(--bad)}code{font-family:ui-monospace,monospace}
</style><main>
<h1>PDF comparison <span class="badge">${r.passed ? 'PASSED' : 'FAILED'}</span></h1>
<div class="mut">PDF: <code>${esc(r.pdf)}</code><br>Expected from: <code>${esc(r.source)}</code><br>${esc(summaryLine(r))} · ${r.durationMs} ms</div>
<div class="tiles">${tile('fields', c.fieldsMatched, c.fieldsChecked)}${tile('tables found', c.tablesFound, c.tablesChecked)}${tile('rows', c.rowsMatched, c.rowsChecked)}${tile('cells', c.cellsMatched, c.cellsChecked)}${tile('text', c.textMatched, c.textChecked)}</div>
<section><h2>Differences (${r.findings.length})</h2>${r.findings.length ? `<table><tr><th>Kind</th><th>Where</th><th>Page</th><th>Expected</th><th>In the PDF</th><th>Note</th></tr>${r.findings.map((f) => `<tr><td class="k">${esc(f.kind)}</td><td>${esc(f.where)}</td><td>${esc(f.page ?? '')}</td><td class="e">${esc(f.expected ?? '')}</td><td class="a">${esc(f.actual ?? '')}</td><td class="mut">${esc(f.note ?? '')}</td></tr>`).join('')}</table>` : '<p style="padding:0 14px">None.</p>'}</section>
<section><h2>Matched (${r.matched.length})</h2><table><tr><th>Where</th><th>Page</th><th>Expected</th><th>In the PDF</th><th>How</th></tr>${r.matched.slice(0, 2000).map((m) => `<tr><td>${esc(m.where)}</td><td>${esc(m.page ?? '')}</td><td>${esc(m.expected)}</td><td>${esc(m.actual)}</td><td class="mut">${esc(m.how ?? '')}</td></tr>`).join('')}</table></section>
</main>`;
    fs.writeFileSync(base + '.html', html);
    fs.writeFileSync(base + '.json', JSON.stringify(r, null, 1));
    return { html: base + '.html', json: base + '.json' };
}
