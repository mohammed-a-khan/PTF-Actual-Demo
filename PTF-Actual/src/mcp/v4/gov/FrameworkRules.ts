import type { FrameworkRuleset, IMemoryStore } from '../runtime/interfaces';

const DEFAULT_RULES: FrameworkRuleset = {
    forbiddenImports: [
        '@playwright/test',
        'playwright',
        'puppeteer',
        'selenium-webdriver',
        'webdriverio',
    ],
    requiredDecorators: ['@CSBDDStepDef', '@Page', '@CSPage', '@StepDefinitions', '@CSGetElement'],
    stepDefNameRules: [
        { pattern: /Validation|Invalid|Reject|Fail/i, requiredAssertion: /error|invalid|reject|fail|toContainText|validation/i },
        { pattern: /Refresh|AfterReload/i, requiredAssertion: /reload|goto|refresh/i },
        { pattern: /Discarded|Absent|Missing|NotFound/i, requiredAssertion: /toHaveCount\(0\)|not\.toBeVisible|not\.toBeAttached/i },
    ],
};

/**
 * Framework ruleset lookup. Combines defaults with per-project overrides
 * stored in project memory (project.frameworkConventions).
 */
export async function resolveFrameworkRules(
    projectSlug: string,
    memory: IMemoryStore,
): Promise<FrameworkRuleset> {
    const mem = await memory.readProject(projectSlug);
    const override = mem?.frameworkConventions;
    if (!override || typeof override !== 'object') return DEFAULT_RULES;

    return {
        forbiddenImports: [
            ...DEFAULT_RULES.forbiddenImports,
            ...(Array.isArray((override as Record<string, unknown>).forbiddenImports)
                ? ((override as Record<string, unknown>).forbiddenImports as string[])
                : []),
        ],
        requiredDecorators: DEFAULT_RULES.requiredDecorators,
        stepDefNameRules: DEFAULT_RULES.stepDefNameRules,
    };
}

export function getDefaultFrameworkRules(): FrameworkRuleset {
    return DEFAULT_RULES;
}
