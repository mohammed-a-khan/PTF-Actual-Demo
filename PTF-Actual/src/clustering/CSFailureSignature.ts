/**
 * A failure's signature: its error without the details that change between runs (numbers, ids, addresses,
 * quoted values, times), so the same problem in different scenarios and runs has the same signature. A bug
 * filed for a failure carries the signature's tag (cs-failure-<hash>): the next run finds that bug instead of
 * filing another, and CS Test Studio's triage (which computes the same signature) links to it.
 *
 * Keep in step with CS Test Studio's failureSignature (studio/src/quality/quality.ts): the same error must give
 * the same signature in both.
 */
import * as crypto from 'crypto';

const strip = (t: string) => t.replace(/\u001b\[[0-9;]*m/g, '');

export function failureSignature(error: string): string {
    const lines = strip(error).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^at\s/.test(l) && !/^=+/.test(l) && !/^Call log:?$/i.test(l));
    let first = lines[0] ?? '';
    // A Playwright check names its element on a line of its own ("Locator: getByTestId('total')"): part of the cause.
    const loc = lines.find((l, i) => i > 0 && /^Locator:\s*\S/.test(l));
    if (loc && !first.includes(loc.replace(/^Locator:\s*/, ''))) first = `${first} @ ${loc.replace(/^Locator:\s*/, '')}`;
    // Quoted values are data (masked), except where they name the element (a locator, a selector): kept, digits masked.
    const element = /locator|selector|getBy|element/i.test(first);
    // HTTP status codes are part of the cause (503 and 500 are different problems): kept when the message is about a status.
    const keep: string[] = [];
    if (/status|http|response/i.test(first)) first = first.replace(/\b[1-5]\d\d\b/g, (c) => { keep.push(c); return `\u0000${String.fromCharCode(96 + keep.length)}\u0000`; });
    return first
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
        .replace(/https?:\/\/[^\s"'`)]+/g, '<url>')
        .replace(/\b\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?\b/g, '<date>')
        .replace(/"[^"]{0,200}"|'[^']{0,200}'|`[^`]{0,200}`/g, (q) => (element ? q.slice(0, 80) : '"…"'))
        .replace(/\b0x[0-9a-f]+\b/gi, '<n>')
        // Every number, also inside names (row-12, id q7): values that change between runs
        .replace(/\d+(\.\d+)?(\s*(ms|px|%)\b)?/g, '<n>')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\u0000([a-z])\u0000/g, (_m, i: string) => keep[i.charCodeAt(0) - 97] ?? '')
        .slice(0, 200);
}

/** The work item tag of a failure signature (letters, digits and dashes: valid in Azure DevOps tags). */
export function signatureTag(signature: string): string {
    return `cs-failure-${crypto.createHash('sha256').update(signature).digest('hex').slice(0, 12)}`;
}
