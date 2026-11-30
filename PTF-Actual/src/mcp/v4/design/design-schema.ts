import { z } from 'zod';

export const DesignStepSchema = z.object({
    kind: z.enum(['given', 'when', 'and', 'but', 'then']),
    text: z.string().min(3).max(300),
    /** Optional data placeholder name — resolves at code-gen from data JSON row. */
    dataParam: z.string().optional(),
});
export type DesignStep = z.infer<typeof DesignStepSchema>;

export const DesignAssertionSchema = z.object({
    /** Element name (must match a page-object field name in the same design). */
    element: z.string().min(1),
    /** Assertion mode — the code generator uses this to pick the framework matcher. */
    mode: z.enum([
        'visible', 'notVisible', 'hasText', 'notHasText',
        'countEquals', 'countAtLeast', 'countZero',
        'enabled', 'disabled', 'checked', 'unchecked',
        'urlContains', 'headerReads', 'dbRowExists', 'dbRowMatches',
    ]),
    /** Expected value or reference. Meaning depends on `mode`. */
    expected: z.union([z.string(), z.number(), z.boolean()]).optional(),
    /** Free-text reasoning — captured for audit trace. */
    reasoning: z.string().min(1).max(500),
});
export type DesignAssertion = z.infer<typeof DesignAssertionSchema>;

export const DesignScenarioSchema = z.object({
    /** ID pattern: TS_{storyId}_{NN} */
    id: z.string().regex(/^TS_[A-Za-z0-9]+_\d{2,}$/, 'id must be TS_<sourceId>_<NN>'),
    /** Which AC number(s) this scenario covers. Empty list only permitted if source has no ACs. */
    acNumbers: z.array(z.number().int().positive()).min(1),
    title: z.string().min(5).max(200),
    /** Category tag — one of the standard categories. */
    category: z.enum(['@happy-path', '@negative', '@role-gate', '@crud', '@db', '@navigation', '@on-change', '@sort', '@edge-case']),
    steps: z.array(DesignStepSchema).min(2),
    assertions: z.array(DesignAssertionSchema).min(1),
    /** Which page names this scenario touches. Must match declared pages. */
    pagesInvolved: z.array(z.string().min(1)).min(1),
    /** Optional DB queries this scenario needs (verified read-only later). */
    dbQueries: z.array(z.string()).optional(),
    /** Free-text notes surfaced in the audit trail. */
    reasoning: z.string().min(1).max(500),
});
export type DesignScenario = z.infer<typeof DesignScenarioSchema>;

export const DesignScreenSpecSchema = z.object({
    label: z.string().min(1),
    url: z.string().url(),
    /** Whether we expect this screen to need preSteps (post-save tab, dialog, wizard). */
    needsPreSteps: z.boolean().default(false),
    /** Hint for what the preSteps should do. Model reads this before calling snapshot_screen. */
    preStepsHint: z.string().optional(),
});
export type DesignScreenSpec = z.infer<typeof DesignScreenSpecSchema>;

export const DesignPageObjectSchema = z.object({
    /** PascalCase class name (must end with 'Page'). */
    name: z.string().regex(/^[A-Z][A-Za-z0-9]*Page$/, 'name must be PascalCase ending in "Page"'),
    /** Kebab-slug for the @CSPage decorator. */
    slug: z.string().regex(/^[a-z][a-z0-9-]{2,}$/, 'slug must be kebab-case'),
    /** Base URL for the page (informational — snapshot_screen provides the actual). */
    baseUrl: z.string().url().optional(),
    /** Screens the model wants snapshotted for this page. */
    screens: z.array(DesignScreenSpecSchema).min(1),
});
export type DesignPageObject = z.infer<typeof DesignPageObjectSchema>;

export const DesignSchema = z.object({
    /** Explicit source id echo — must match run's sourceRef (validated by apply). */
    sourceId: z.string(),
    scenarios: z.array(DesignScenarioSchema).min(1),
    pages: z.array(DesignPageObjectSchema).min(1),
    /** Free-text reasoning about the overall approach — captured to audit. */
    designReasoning: z.string().min(20).max(2000),
});
export type Design = z.infer<typeof DesignSchema>;
