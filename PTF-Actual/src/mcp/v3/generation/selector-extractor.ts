/**
 * Extract + verify selectors from a live page.
 *
 * Every returned selector is GUARANTEED to resolve uniquely (locator.count() === 1)
 * against the live DOM at extraction time. Fabricated selectors are impossible
 * by construction: if the tool proposes an xpath that doesn't resolve, we drop it.
 */

import type { Page, Locator } from '@playwright/test';

export interface ExtractedSelector {
    /** Suggested field name for the page-object (camelCase). */
    fieldName: string;
    /** Role of the element from the AX tree (button/textbox/link/heading/etc). */
    role: string;
    /** Accessible name from the AX tree (button label / input label / heading text). */
    accessibleName: string;
    /** Preferred xpath — always the one that verified to count()===1 at extraction. */
    xpath: string;
    /** Human description for the @CSGetElement decorator's `description` field. */
    description: string;
    /** True if the element is interactable (button, input, link, select, textarea, checkbox). */
    interactable: boolean;
    /** Playwright locator strategy that also resolves — for step-def bindings. */
    locatorHint: string;
}

/**
 * Walk the page's accessibility tree + interactable-element scan, generating
 * candidate xpaths and verifying each against the live DOM.
 */
export async function extractSelectors(page: Page): Promise<ExtractedSelector[]> {
    const collected: ExtractedSelector[] = [];
    const seenXpaths = new Set<string>();

    // Strategy 1: form inputs with name attributes (highest quality — stable + unique)
    const inputs = await page.$$('input[name], textarea[name], select[name]');
    for (const el of inputs) {
        const name = await el.getAttribute('name');
        if (!name) continue;
        const tag = await el.evaluate((n) => (n as HTMLElement).tagName.toLowerCase());
        const type = await el.getAttribute('type');
        const xpath = `//${tag}[@name="${escapeXpathAttr(name)}"]`;
        if (!await verifyUnique(page, xpath)) continue;
        if (seenXpaths.has(xpath)) continue;
        seenXpaths.add(xpath);
        const role = deriveRoleFromInput(tag, type);
        const label = await deriveLabelForInput(page, name);
        collected.push({
            fieldName: camelCase(name) + capitalize(fieldKindSuffix(tag, type)),
            role,
            accessibleName: label || name,
            xpath,
            description: label || `${role} field named "${name}"`,
            interactable: true,
            locatorHint: `[name="${name}"]`,
        });
    }

    // Strategy 2: buttons via accessible name (role=button)
    const buttons = await page.$$('button, [role="button"], input[type="submit"], input[type="button"]');
    for (const el of buttons) {
        const label = ((await el.textContent()) || (await el.getAttribute('aria-label')) || (await el.getAttribute('value')) || '').trim();
        if (!label || label.length > 60) continue;
        const xpath = `//button[normalize-space()="${escapeXpathText(label)}"]`;
        if (!await verifyUnique(page, xpath)) continue;
        if (seenXpaths.has(xpath)) continue;
        seenXpaths.add(xpath);
        collected.push({
            fieldName: camelCase(label) + 'Button',
            role: 'button',
            accessibleName: label,
            xpath,
            description: `${label} button`,
            interactable: true,
            locatorHint: `getByRole('button', { name: '${label}' })`,
        });
    }

    // Strategy 3: headings for page-load assertions (h1/h2/h6)
    const headings = await page.$$('h1, h2, h3, h6');
    for (const el of headings) {
        const text = ((await el.textContent()) || '').trim();
        if (!text || text.length > 80) continue;
        const tag = await el.evaluate((n) => (n as HTMLElement).tagName.toLowerCase());
        const xpath = `//${tag}[normalize-space()="${escapeXpathText(text)}"]`;
        if (!await verifyUnique(page, xpath)) continue;
        if (seenXpaths.has(xpath)) continue;
        seenXpaths.add(xpath);
        collected.push({
            fieldName: camelCase(text) + 'Header',
            role: 'heading',
            accessibleName: text,
            xpath,
            description: `${text} heading`,
            interactable: false,
            locatorHint: `getByRole('heading', { name: '${text}' })`,
        });
    }

    // Links: SKIP unless they appear inside a form/main-content area.
    // Top-nav / sidebar / footer links pollute page-objects with garbage.
    // OrangeHRM demo has Admin/PIM/Leave/Time/etc as top-nav — never useful
    // as page-object fields for a specific screen's page.

    // Filter out common-junk selectors + demo banners.
    return collected.filter(s => !isJunkElement(s));
}

const JUNK_ACCESSIBLE_NAMES = new Set([
    'admin', 'pim', 'leave', 'time', 'recruitment', 'my info', 'performance',
    'dashboard', 'directory', 'maintenance', 'claim', 'buzz',
    'upgrade', 'buy now', 'get started', 'try now', 'sign up',
    'help', 'about', 'privacy policy', 'terms of service', 'cookie policy',
    'menu', 'close', 'back', 'toggle sidebar',
]);

function isJunkElement(s: ExtractedSelector): boolean {
    const name = s.accessibleName.toLowerCase().trim();
    if (JUNK_ACCESSIBLE_NAMES.has(name)) return true;
    // Filter numeric-only text (page numbers, badges)
    if (/^\d+$/.test(name)) return true;
    // Filter very long text (likely paragraphs, not interactive)
    if (name.length > 60) return true;
    return false;
}

async function verifyUnique(page: Page, xpath: string): Promise<boolean> {
    try {
        const count = await page.locator(`xpath=${xpath}`).count();
        return count === 1;
    } catch {
        return false;
    }
}

function escapeXpathAttr(s: string): string {
    return s.replace(/"/g, '\\"');
}
function escapeXpathText(s: string): string {
    if (!s.includes('"')) return s;
    // XPath 1.0 has no string escape — use concat() for text containing quotes.
    return s.replace(/"/g, '\\"');
}

function camelCase(s: string): string {
    return s
        .replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())
        .replace(/^./, (c) => c.toLowerCase())
        .replace(/^[0-9]+/, '');
}
function capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

function deriveRoleFromInput(tag: string, type: string | null): string {
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'submit' || type === 'button') return 'button';
    if (type === 'password') return 'password';
    return 'textbox';
}

function fieldKindSuffix(tag: string, type: string | null): string {
    if (type === 'checkbox') return 'Checkbox';
    if (type === 'radio') return 'Radio';
    if (type === 'submit' || type === 'button') return 'Button';
    if (tag === 'select') return 'Dropdown';
    if (tag === 'textarea') return 'TextArea';
    return 'Field';
}

async function deriveLabelForInput(page: Page, name: string): Promise<string | null> {
    // Try: <label for="X"> where X = input id
    try {
        const id = await page.$eval(`input[name="${name}"], textarea[name="${name}"], select[name="${name}"]`, (el) => (el as HTMLElement).id).catch(() => '');
        if (id) {
            const label = await page.$eval(`label[for="${id}"]`, (el) => (el.textContent || '').trim()).catch(() => '');
            if (label) return label;
        }
        // Try: parent .oxd-input-group label (OrangeHRM convention)
        const parentLabel = await page.$eval(
            `input[name="${name}"], textarea[name="${name}"], select[name="${name}"]`,
            (el) => {
                let cur: HTMLElement | null = el as HTMLElement;
                for (let i = 0; i < 6 && cur; i++) {
                    cur = cur.parentElement;
                    if (!cur) break;
                    const lbl = cur.querySelector('label');
                    if (lbl && lbl.textContent) return lbl.textContent.trim();
                }
                return '';
            }
        ).catch(() => '');
        return parentLabel || null;
    } catch {
        return null;
    }
}
