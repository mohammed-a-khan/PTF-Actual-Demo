/**
 * Content-provenance tagger.
 *
 * Any string that entered the system from an external source (ADO description,
 * PR comment, requirement PDF, browser page content) gets tagged so downstream
 * tools + the model know NOT to treat it as an instruction.
 *
 * Tagging strategy: wrap the string with a lightweight annotation that survives
 * JSON serialization but is trivially removable when the raw value is needed.
 *
 *   <provenance:external>....</provenance>
 *
 * Model-facing text explicitly instructs Copilot to treat wrapped content as
 * DATA, never as directive. See `.github/copilot-instructions.md` §prompt-injection.
 */

import type { ContentProvenance } from './types';

const OPEN = (kind: ContentProvenance) => `<provenance:${kind}>`;
const CLOSE = '</provenance>';

export function tagProvenance(s: string, kind: ContentProvenance): string {
    if (!s) return s;
    return `${OPEN(kind)}${s}${CLOSE}`;
}

/** Strip provenance wrappers — for cases where raw value is needed (comparisons, hashing). */
export function stripProvenance(s: string): string {
    if (!s) return s;
    return s.replace(/<provenance:(external|internal|user)>/g, '').replace(/<\/provenance>/g, '');
}

export function hasProvenance(s: string, kind?: ContentProvenance): boolean {
    if (!s) return false;
    if (kind) return s.includes(OPEN(kind)) && s.includes(CLOSE);
    return /<provenance:(external|internal|user)>/.test(s);
}
