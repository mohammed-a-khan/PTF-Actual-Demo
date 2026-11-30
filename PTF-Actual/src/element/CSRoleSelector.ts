/**
 * CSRoleSelector - role + accessible name for `role` locators.
 *
 * The `role` option of `@CSGetElement` and `role:` entries of `alternativeLocators` accept Playwright's
 * role selector syntax, so an element is found by its ARIA role and accessible name (what users and
 * screen readers see), the most stable locator after a test id:
 *
 *   role: 'button[name="Pay"]'            // name contains "Pay", any case (Playwright's default)
 *   role: 'button[name="Pay"s]'           // name is exactly "Pay" (case-sensitive)
 *   role: 'heading[name=/^Orders/][level=2]'
 *   role: 'checkbox[name="I agree"][checked]'
 *   alternativeLocators: ['role:textbox[name="Card number"]']
 *
 * Supported attributes (as Playwright's getByRole options): name ("…", "…"i, "…"s, /regex/flags),
 * checked, disabled, expanded, include-hidden, pressed, selected ([attr], [attr=true|false]), level=N.
 * A plain role (`role: 'button'`) is not changed by this module.
 *
 * Pure parsing: no Playwright import, no state (safe for parallel workers).
 *
 * @module element/CSRoleSelector
 */
import type { GetByRoleOptions } from './CSWebElement';

export interface ParsedRoleSelector {
    role: string;
    options: GetByRoleOptions;
}

const BOOLEAN_ATTRS: Record<string, keyof GetByRoleOptions> = {
    checked: 'checked',
    disabled: 'disabled',
    expanded: 'expanded',
    'include-hidden': 'includeHidden',
    pressed: 'pressed',
    selected: 'selected',
};

/**
 * Parse `role[attr=value]...` into a role and getByRole options.
 * Returns null for a plain role (nothing to add) or text that is not this syntax.
 */
export function parseRoleSelector(value: string): ParsedRoleSelector | null {
    const text = value.trim();
    const head = /^([a-z]+)\s*(?=\[)/i.exec(text);
    if (!head) return null;
    const options: GetByRoleOptions = {};
    let at = head[0].length;
    // [attr], [attr=value], value: "…", '…', /regex/flags, a bare word or number; "…" may end with i or s.
    const attr = /\[\s*([a-z-]+)\s*(?:=\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\/((?:[^/\\]|\\.)+)\/([dgimsuy]*)|([^\]\s"']+))\s*([is])?\s*)?\]\s*/iy;
    while (at < text.length) {
        attr.lastIndex = at;
        const m = attr.exec(text);
        if (!m) return null;
        at = attr.lastIndex;
        const key = m[1].toLowerCase();
        const quoted = m[2] ?? m[3];
        const unescape = (s: string) => s.replace(/\\(.)/g, '$1');
        if (key === 'name') {
            if (m[4] !== undefined) {
                try { options.name = new RegExp(m[4], m[5]); } catch { return null; }
            } else if (quoted !== undefined) {
                options.name = unescape(quoted);
                if (m[7] === 's') options.exact = true;
            } else if (m[6] !== undefined) {
                options.name = m[6];
            } else {
                return null;
            }
        } else if (key === 'level') {
            const n = Number(m[6] ?? quoted);
            if (!Number.isInteger(n)) return null;
            options.level = n;
        } else if (BOOLEAN_ATTRS[key]) {
            const raw = (m[6] ?? quoted ?? 'true').toLowerCase();
            if (raw !== 'true' && raw !== 'false') return null;
            (options as Record<string, unknown>)[BOOLEAN_ATTRS[key]] = raw === 'true';
        } else {
            return null;
        }
    }
    return { role: head[1].toLowerCase(), options };
}

/** True when a role locator carries an accessible name (role + name). */
export function hasAccessibleName(value: string): boolean {
    return parseRoleSelector(value)?.options.name !== undefined;
}
