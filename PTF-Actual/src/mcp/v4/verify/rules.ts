import type { FrameworkRuleset } from '../runtime/interfaces';
import type { StepDefMethod, PageObjectField } from './ast-utils';

export interface Rejection {
    file: string;
    line: number;
    kind: 'stub-verification' | 'name-body-mismatch' | 'forbidden-import' | 'element-name-shape' | 'element-desc-mismatch' | 'method-body-empty';
    subject: string;
    reason: string;
    hint: string;
}

const GENERIC_BODY_MARKERS = [
    'verifyPage',
    'waitForVisible',
    'CSReporter.pass',
    'CSReporter.info',
    'CSReporter.debug',
    'CSReporter.log',
];

/**
 * Return true if the step body ONLY does generic actions with no specific
 * assertion — the signature "stub" pattern.
 */
export function looksLikeStubBody(body: string): boolean {
    const trimmed = body.replace(/[\s{}]/g, '');
    if (trimmed.length === 0) return true;

    // Count non-comment lines with actual work
    const meaningfulLines = body
        .split('\n')
        .map((l) => l.replace(/\/\/.*$/, '').trim())
        .filter((l) => l.length > 0 && l !== '{' && l !== '}');
    if (meaningfulLines.length === 0) return true;

    // If EVERY meaningful line calls only a generic marker, treat as stub
    const allGeneric = meaningfulLines.every((line) => {
        // Strip leading await/return
        const clean = line.replace(/^\s*(await\s+|return\s+)+/, '');
        return GENERIC_BODY_MARKERS.some((m) => clean.includes(m));
    });
    return allGeneric;
}

export function verifyStepDefRules(
    filePath: string,
    stepDefs: StepDefMethod[],
    rules: FrameworkRuleset,
): Rejection[] {
    const rejections: Rejection[] = [];
    for (const s of stepDefs) {
        // Empty body
        if (!s.body || s.body.replace(/[\s{}]/g, '').length === 0) {
            rejections.push({
                file: filePath,
                line: s.line,
                kind: 'method-body-empty',
                subject: `${s.className}.${s.methodName}`,
                reason: `Step '${s.stepText}' has an empty body`,
                hint: 'Implement the step body to invoke a page-object method AND make an assertion.',
            });
            continue;
        }

        // Name-body rule matches
        for (const rule of rules.stepDefNameRules) {
            if (!rule.pattern.test(s.stepText) && !rule.pattern.test(s.methodName)) continue;
            if (!rule.requiredAssertion.test(s.body)) {
                rejections.push({
                    file: filePath,
                    line: s.line,
                    kind: 'name-body-mismatch',
                    subject: `${s.className}.${s.methodName}`,
                    reason: `Step '${s.stepText}' name matches pattern ${rule.pattern} but body does not contain required assertion pattern ${rule.requiredAssertion}`,
                    hint: `Add an assertion whose text matches ${rule.requiredAssertion} — the name promises this behavior.`,
                });
            }
        }

        // Generic-stub check: applies to any step whose name promises specific
        // verification but whose body is entirely generic markers.
        if (isVerifierStep(s.stepText, s.methodName) && looksLikeStubBody(s.body)) {
            rejections.push({
                file: filePath,
                line: s.line,
                kind: 'stub-verification',
                subject: `${s.className}.${s.methodName}`,
                reason: `Step '${s.stepText}' claims a verification but body only contains generic markers (${GENERIC_BODY_MARKERS.join(', ')})`,
                hint: 'The body must reference an element or state specific to what the step name claims. Generic verifyPage/waitForVisible does not verify what the step name promises.',
            });
        }
    }
    return rejections;
}

function isVerifierStep(stepText: string, methodName: string): boolean {
    return /verify|assert|check|confirm|expect/i.test(stepText)
        || /verify|assert|check|confirm|expect/i.test(methodName);
}

export function verifyImportRules(
    filePath: string,
    source: string,
    rules: FrameworkRuleset,
): Rejection[] {
    const rejections: Rejection[] = [];
    for (const forbidden of rules.forbiddenImports) {
        const re = new RegExp(`from\\s+['"]${escapeRegex(forbidden)}['"]`);
        if (re.test(source)) {
            const lineMatch = source.split('\n').findIndex((l) => re.test(l));
            rejections.push({
                file: filePath,
                line: lineMatch >= 0 ? lineMatch + 1 : 1,
                kind: 'forbidden-import',
                subject: forbidden,
                reason: `Import from '${forbidden}' is forbidden — this repo uses only CS framework wrappers.`,
                hint: `Replace with the framework equivalent from @mdakhan.mak/cs-playwright-test-framework.`,
            });
        }
    }
    return rejections;
}

export function verifyPageObjectRules(
    filePath: string,
    fields: PageObjectField[],
): Rejection[] {
    const rejections: Rejection[] = [];
    for (const f of fields) {
        if (!f.xpath) continue;
        const shape = inferElementShape(f.xpath);
        const prefix = expectedPrefix(shape);
        if (prefix && !f.fieldName.startsWith(prefix)) {
            rejections.push({
                file: filePath,
                line: f.line,
                kind: 'element-name-shape',
                subject: `${f.className}.${f.fieldName}`,
                reason: `Field name '${f.fieldName}' should start with '${prefix}' based on xpath '${f.xpath}' (${shape}).`,
                hint: `Rename to ${prefix}${capitalize(stripCommonPrefix(f.fieldName))}.`,
            });
        }
        if (f.description && !descriptionAgreesWithXpath(f.description, f.xpath, shape)) {
            rejections.push({
                file: filePath,
                line: f.line,
                kind: 'element-desc-mismatch',
                subject: `${f.className}.${f.fieldName}`,
                reason: `Description '${f.description}' disagrees with xpath '${f.xpath}' (${shape}).`,
                hint: `Either update description to reflect the actual element type, or fix the xpath.`,
            });
        }
    }
    return rejections;
}

type ElementShape = 'button' | 'link' | 'input' | 'checkbox' | 'select' | 'header' | 'label' | 'radio' | 'other';

function inferElementShape(xpath: string): ElementShape {
    const x = xpath.toLowerCase();
    if (/\/\/button\b|@role=['"]button|type=['"]button|type=['"]submit/.test(x)) return 'button';
    if (/\/\/a\b|@role=['"]link/.test(x)) return 'link';
    if (/@type=['"]checkbox/.test(x)) return 'checkbox';
    if (/@type=['"]radio/.test(x)) return 'radio';
    if (/\/\/select\b|@role=['"]combobox|@role=['"]listbox/.test(x)) return 'select';
    if (/\/\/input\b|\/\/textarea\b/.test(x)) return 'input';
    if (/\/\/h[1-6]\b|@role=['"]heading/.test(x)) return 'header';
    if (/\/\/label\b/.test(x)) return 'label';
    return 'other';
}

function expectedPrefix(s: ElementShape): string | undefined {
    switch (s) {
        case 'button': return 'button';
        case 'link': return 'link';
        case 'input': return 'textBox';
        case 'checkbox': return 'checkBox';
        case 'radio': return 'radioButton';
        case 'select': return 'dropDownList';
        case 'header': return 'header';
        case 'label': return 'label';
        default: return undefined;
    }
}

function descriptionAgreesWithXpath(desc: string, xpath: string, shape: ElementShape): boolean {
    if (shape === 'other') return true;
    const d = desc.toLowerCase();
    if (shape === 'button' && !/\bbutton\b/.test(d) && !/\bclick\b/.test(d) && !/\bsubmit\b/.test(d)) return false;
    if (shape === 'input' && !/\bfield\b|\binput\b|\btext\b/.test(d)) return false;
    if (shape === 'checkbox' && !/\bcheck\b/.test(d)) return false;
    if (shape === 'select' && !/\bdropdown\b|\bselect\b/.test(d)) return false;
    if (shape === 'header' && !/\bheading\b|\bheader\b|\btitle\b/.test(d)) return false;
    return true;
}

function stripCommonPrefix(s: string): string {
    return s.replace(/^(textbox|button|checkbox|dropdown|dropdownlist|radiobutton|header|label|link)/i, '');
}

function capitalize(s: string): string {
    return s ? s[0].toUpperCase() + s.slice(1) : '';
}

function escapeRegex(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
