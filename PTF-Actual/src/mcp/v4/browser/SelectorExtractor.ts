import type { Page } from '@playwright/test';
import { z } from 'zod';

export const ExtractedSelectorSchema = z.object({
    fieldName: z.string(),
    role: z.string(),
    accessibleName: z.string(),
    xpath: z.string(),
    description: z.string(),
    interactable: z.boolean(),
    locatorHint: z.string(),
});
export type ExtractedSelector = z.infer<typeof ExtractedSelectorSchema>;

const JUNK_ACCESSIBLE_NAMES = new Set([
    'admin', 'pim', 'leave', 'time', 'recruitment', 'my info', 'performance',
    'dashboard', 'directory', 'maintenance', 'claim', 'buzz', 'help',
    'about', 'support', 'upgrade', 'logout', 'toggle sidebar',
]);
const NUMERIC_ONLY = /^\d+$/;

export interface ExtractOptions {
    /** Max total selectors per screen. Prevents huge responses. */
    max?: number;
}

export async function extractAndVerifySelectors(
    page: Page,
    opts: ExtractOptions = {},
): Promise<ExtractedSelector[]> {
    const max = opts.max ?? 40;
    const results: ExtractedSelector[] = [];

    // 1) Form inputs by @name
    const inputs = await page.locator('input[name], textarea[name], select[name]').all();
    for (const el of inputs) {
        if (results.length >= max) break;
        try {
            const name = await el.getAttribute('name');
            const type = (await el.getAttribute('type')) ?? '';
            const tag = await el.evaluate((n) => n.tagName.toLowerCase());
            if (!name || isJunkName(name)) continue;
            const xpath = `//${tag}[@name="${name}"]`;
            if (!await isUniqueXpath(page, xpath)) continue;
            const fieldName = elementFieldName(tag, type, name);
            const role = elementRole(tag, type);
            const description = elementDescription(tag, type, name);
            results.push({
                fieldName,
                role,
                accessibleName: name,
                xpath,
                description,
                interactable: true,
                locatorHint: `input[name="${name}"]`,
            });
        } catch { /* skip */ }
    }

    // 2) Buttons by text
    const buttons = await page.locator('button, [role="button"]').all();
    const seenBtnText = new Set<string>();
    for (const el of buttons) {
        if (results.length >= max) break;
        try {
            const text = ((await el.textContent()) ?? '').trim();
            if (!text || text.length > 60 || NUMERIC_ONLY.test(text)) continue;
            if (isJunkName(text) || seenBtnText.has(text)) continue;
            seenBtnText.add(text);
            const xpath = `//button[normalize-space()="${escapeQuotes(text)}"]`;
            if (!await isUniqueXpath(page, xpath)) continue;
            results.push({
                fieldName: `button${capitalizeSlug(text)}`,
                role: 'button',
                accessibleName: text,
                xpath,
                description: `${text} button`,
                interactable: true,
                locatorHint: `button:has-text("${text}")`,
            });
        } catch { /* skip */ }
    }

    // 3) Headings
    const headings = await page.locator('h1, h2, h3, h4, h5, h6').all();
    for (const el of headings) {
        if (results.length >= max) break;
        try {
            const text = ((await el.textContent()) ?? '').trim();
            if (!text || text.length > 100 || isJunkName(text)) continue;
            const tag = await el.evaluate((n) => n.tagName.toLowerCase());
            const xpath = `//${tag}[normalize-space()="${escapeQuotes(text)}"]`;
            if (!await isUniqueXpath(page, xpath)) continue;
            results.push({
                fieldName: `header${capitalizeSlug(text)}`,
                role: 'heading',
                accessibleName: text,
                xpath,
                description: `${text} heading`,
                interactable: false,
                locatorHint: `${tag}:has-text("${text}")`,
            });
        } catch { /* skip */ }
    }

    return results;
}

async function isUniqueXpath(page: Page, xpath: string): Promise<boolean> {
    try {
        const count = await page.locator(`xpath=${xpath}`).count();
        return count === 1;
    } catch {
        return false;
    }
}

function isJunkName(s: string): boolean {
    const lower = s.trim().toLowerCase();
    if (JUNK_ACCESSIBLE_NAMES.has(lower)) return true;
    if (lower.length < 2 || lower.length > 80) return true;
    return false;
}

function elementFieldName(tag: string, type: string, name: string): string {
    const camel = camelize(name);
    if (tag === 'textarea') return `textArea${capitalize(camel)}`;
    if (tag === 'select') return `dropDownList${capitalize(camel)}`;
    if (type === 'checkbox') return `checkBox${capitalize(camel)}`;
    if (type === 'radio') return `radioButton${capitalize(camel)}`;
    if (type === 'password') return `passwordField${capitalize(camel)}`;
    return `textBox${capitalize(camel)}`;
}

function elementRole(tag: string, type: string): string {
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'password') return 'textbox';
    return 'textbox';
}

function elementDescription(tag: string, type: string, name: string): string {
    if (tag === 'select') return `${humanize(name)} dropdown`;
    if (type === 'checkbox') return `${humanize(name)} checkbox`;
    if (type === 'radio') return `${humanize(name)} radio`;
    if (type === 'password') return `${humanize(name)} password field`;
    return `${humanize(name)} field`;
}

function camelize(s: string): string {
    return s.replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase()).replace(/^([A-Z])/, (m) => m.toLowerCase());
}

function humanize(s: string): string {
    return s.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

function capitalize(s: string): string {
    return s ? s[0].toUpperCase() + s.slice(1) : '';
}

function capitalizeSlug(s: string): string {
    return s.split(/\s+/).map(capitalize).join('').replace(/[^A-Za-z0-9]/g, '');
}

function escapeQuotes(s: string): string {
    return s.replace(/"/g, '\\"');
}
