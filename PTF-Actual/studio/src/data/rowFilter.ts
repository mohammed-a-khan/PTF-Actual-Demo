/**
 * An Examples / data-source filter exactly as the framework applies it (CSDataProvider.applyStringFilter):
 *  - OR: conditions separated by | or " OR " (any holds); else AND: separated by &, ; or " AND " (all hold);
 *  - each condition column OP value with OP one of >= <= != <> = > < ~ (contains) : (in a comma list);
 *  - columns matched case-insensitively; values compared case-insensitively, as numbers when both are;
 *  - a condition without an operator is ignored; a column that is not there fails the condition.
 */
export type DataRow = Record<string, string>;

export function filterRows(rows: DataRow[], filter?: string): DataRow[] {
    const f = (filter ?? '').trim();
    if (!f) return rows;
    if (f.includes('|') || /\s+OR\s+/i.test(f)) {
        const any = f.split(/\||\s+OR\s+/i).map((x) => x.trim()).filter(Boolean);
        return rows.filter((r) => any.some((e) => holds(r, e)));
    }
    const all = f.split(/[&;]|\s+AND\s+/i).map((x) => x.trim()).filter(Boolean);
    return all.length ? rows.filter((r) => all.every((e) => holds(r, e))) : rows;
}

const OPS: Array<[RegExp, string]> = [[/>=/, '>='], [/<=/, '<='], [/!=|<>/, '!='], [/=/, '='], [/>/, '>'], [/</, '<'], [/~/, '~'], [/:/, ':']];

function holds(row: DataRow, expr: string): boolean {
    let col = '', op = '', want = '';
    for (const [re, name] of OPS) {
        const m = re.exec(expr);
        if (!m) continue;
        col = expr.slice(0, m.index).trim(); op = name; want = expr.slice(m.index + m[0].length).trim().replace(/^['"]|['"]$/g, '');
        break;
    }
    if (!op) return true;
    const key = Object.keys(row).find((k) => k.toLowerCase() === col.toLowerCase());
    if (key === undefined) return false;
    const have = String(row[key] ?? '');
    const a = Number(have), b = Number(want);
    const num = have.trim() !== '' && want !== '' && !isNaN(a) && !isNaN(b);
    switch (op) {
        case '=': return num ? a === b : have.toLowerCase() === want.toLowerCase();
        case '!=': return num ? a !== b : have.toLowerCase() !== want.toLowerCase();
        case '>': return num ? a > b : have > want;
        case '<': return num ? a < b : have < want;
        case '>=': return num ? a >= b : have >= want;
        case '<=': return num ? a <= b : have <= want;
        case '~': return have.toLowerCase().includes(want.toLowerCase());
        default: return want.split(',').map((v) => v.trim().toLowerCase()).includes(have.toLowerCase());
    }
}
