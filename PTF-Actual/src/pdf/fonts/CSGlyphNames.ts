/**
 * Glyph name → Unicode, by the Adobe Glyph List Specification's algorithm (implemented from the specification):
 *  1. drop everything from the first "." (suffixes like ".sc", ".alt");
 *  2. split the rest on "_" (ligatures: f_f_i) and map each component;
 *  3. a component in the Adobe Glyph List maps to its value;
 *     "uniXXXX…" (groups of 4 upper-case hex digits, no surrogates) to those characters;
 *     "uXXXX"–"uXXXXXX" (4–6 hex digits, a valid scalar value) to that character;
 *     anything else to nothing.
 * The list is the generated data/glyphlist.data.ts. The lookup table is built on first use.
 */
import { GLYPH_LIST_DATA } from '../data/glyphlist.data';

let table: Map<string, string> | null = null;
let reverse: Map<string, string> | null = null;

function load(): Map<string, string> {
    if (table) return table;
    table = new Map();
    for (const line of GLYPH_LIST_DATA.split('\n')) {
        const sp = line.indexOf(' ');
        table.set(line.slice(0, sp), String.fromCharCode(...line.slice(sp + 1).split(',').map((h) => parseInt(h, 16))));
    }
    return table;
}

function component(c: string): string {
    const t = load().get(c);
    if (t !== undefined) return t;
    if (/^uni([0-9A-F]{4})+$/.test(c)) {
        let out = '';
        for (let i = 3; i < c.length; i += 4) {
            const v = parseInt(c.slice(i, i + 4), 16);
            if (v >= 0xd800 && v <= 0xdfff) return '';
            out += String.fromCharCode(v);
        }
        return out;
    }
    const u = /^u([0-9A-F]{4,6})$/.exec(c);
    if (u) {
        const v = parseInt(u[1], 16);
        if ((v >= 0xd800 && v <= 0xdfff) || v > 0x10ffff) return '';
        return String.fromCodePoint(v);
    }
    return '';
}

/** The Unicode string for a glyph name ('' when the name has no mapping). */
export function glyphNameToUnicode(name: string): string {
    if (!name) return '';
    const dot = name.indexOf('.');
    const base = dot >= 0 ? name.slice(0, dot) : name;
    if (!base) return '';
    return base.split('_').map(component).join('');
}

/** The glyph-list name for a single character (the first one listed), for width look-ups. */
export function unicodeToGlyphName(ch: string): string | undefined {
    if (!reverse) {
        reverse = new Map();
        for (const [n, u] of load()) if (!reverse.has(u)) reverse.set(u, n);
    }
    return reverse.get(ch);
}
