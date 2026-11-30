/**
 * Values read from the application under test (Playwright page): a table (HTML table, ARIA table or grid) and single
 * elements (inputs, selects, check boxes, text).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

export interface UiTable { columns: string[]; rows: string[][] }

/** The table at (or inside) the element the locator finds. Header from thead/th or ARIA column headers. */
export async function readUiTable(page: any, locator: string): Promise<UiTable> {
    const el = page.locator(locator).first();
    await el.waitFor({ state: 'attached', timeout: 15_000 });
    return el.evaluate((root: any) => {
        const text = (c: any): string => {
            const input = c.querySelector?.('input:not([type=hidden]),select,textarea');
            if (input && !String(c.innerText || '').trim()) {
                if (input.tagName === 'SELECT') return input.selectedOptions?.[0]?.text ?? input.value ?? '';
                if (input.type === 'checkbox' || input.type === 'radio') return input.checked ? 'Yes' : 'No';
                return input.value ?? '';
            }
            return String(c.innerText ?? c.textContent ?? '').replace(/\s+/g, ' ').trim();
        };
        const isTable = (e: any) => e && (e.tagName === 'TABLE' || ['table', 'grid', 'treegrid'].includes(e.getAttribute?.('role')));
        const t = isTable(root) ? root : root.querySelector('table,[role=table],[role=grid],[role=treegrid]');
        if (!t) throw new Error('No table (HTML table, role=table or role=grid) at or inside the element.');
        if (t.tagName === 'TABLE') {
            const all = Array.from(t.rows) as any[];
            let headRow = t.tHead?.rows?.[t.tHead.rows.length - 1] ?? all.find((r) => r.querySelector('th') && !r.querySelector('td'));
            const columns = headRow ? Array.from(headRow.cells).map(text) : [];
            const body = all.filter((r) => r !== headRow && !(t.tHead && t.tHead.contains(r)) && r.offsetParent !== null);
            const rows = body.map((r) => Array.from(r.cells).map(text)).filter((r: string[]) => r.some((c) => c));
            return { columns: columns.length ? columns : (rows[0] ?? []).map((_: string, i: number) => `column ${i + 1}`), rows };
        }
        const columns = Array.from(t.querySelectorAll('[role=columnheader]')).map(text);
        const rows = (Array.from(t.querySelectorAll('[role=row]')) as any[])
            .filter((r) => r.querySelector('[role=cell],[role=gridcell]'))
            .map((r) => Array.from(r.querySelectorAll('[role=cell],[role=gridcell],[role=rowheader]')).map(text));
        return { columns, rows };
    });
}

/** The value a user sees in one element: an input's value, a select's chosen option, a check box state, or text. */
export async function readUiValue(page: any, locator: string): Promise<string> {
    const el = page.locator(locator).first();
    await el.waitFor({ state: 'attached', timeout: 15_000 });
    return el.evaluate((e: any) => {
        if (e.tagName === 'SELECT') return Array.from(e.selectedOptions ?? []).map((o: any) => o.text).join(', ');
        if (e.tagName === 'INPUT' && (e.type === 'checkbox' || e.type === 'radio')) return e.checked ? 'Yes' : 'No';
        if (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA') return e.value ?? '';
        if (e.getAttribute?.('aria-checked')) return e.getAttribute('aria-checked') === 'true' ? 'Yes' : 'No';
        return String(e.innerText ?? e.textContent ?? '').replace(/\s+/g, ' ').trim();
    });
}
