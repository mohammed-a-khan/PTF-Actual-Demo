import type { Design } from './design-schema';
import type { RequirementsDoc } from '../ingestors/types';

export interface CoverageIssue {
    kind: 'ac-not-covered' | 'scenario-covers-nonexistent-ac' | 'scenario-page-not-declared' | 'duplicate-scenario-id';
    detail: string;
}

/**
 * Post-schema-parse coverage check. Enforces:
 *   - Every AC in requirements has ≥1 scenario referencing it (unless AC list is empty).
 *   - Every acNumber referenced by a scenario exists in the requirements.
 *   - Every pagesInvolved entry references a page declared in design.pages.
 *   - Scenario ids are unique.
 */
export function checkCoverage(design: Design, docs: RequirementsDoc[]): CoverageIssue[] {
    const issues: CoverageIssue[] = [];
    const allAcNumbers = new Set<number>();
    for (const d of docs) for (const ac of d.acceptanceCriteria) allAcNumbers.add(ac.number);

    const declaredPages = new Set(design.pages.map((p) => p.name));
    const seenScenarioIds = new Set<string>();

    for (const s of design.scenarios) {
        if (seenScenarioIds.has(s.id)) {
            issues.push({ kind: 'duplicate-scenario-id', detail: `Scenario id '${s.id}' appears more than once` });
        }
        seenScenarioIds.add(s.id);

        for (const n of s.acNumbers) {
            if (allAcNumbers.size > 0 && !allAcNumbers.has(n)) {
                issues.push({
                    kind: 'scenario-covers-nonexistent-ac',
                    detail: `Scenario '${s.id}' references AC ${n} but requirements have no such AC (available: [${Array.from(allAcNumbers).join(', ')}])`,
                });
            }
        }
        for (const p of s.pagesInvolved) {
            if (!declaredPages.has(p)) {
                issues.push({
                    kind: 'scenario-page-not-declared',
                    detail: `Scenario '${s.id}' references page '${p}' but design.pages does not declare it. Declared: [${Array.from(declaredPages).join(', ')}]`,
                });
            }
        }
    }

    // AC coverage — every AC must have at least one scenario
    if (allAcNumbers.size > 0) {
        const coveredAcs = new Set<number>();
        for (const s of design.scenarios) for (const n of s.acNumbers) coveredAcs.add(n);
        for (const acNum of allAcNumbers) {
            if (!coveredAcs.has(acNum)) {
                issues.push({
                    kind: 'ac-not-covered',
                    detail: `AC #${acNum} has no scenario. Every AC must have ≥1 scenario — no coverage-washing.`,
                });
            }
        }
    }

    return issues;
}
