/**
 * Model constants — single source of truth for pinned model IDs used in
 * `.agent.md` frontmatter across the framework.
 *
 * Rationale (see docs/mcp/AGENTIC_QA_V3_ARCHITECTURE.md §D4):
 *   * Auto tier (10% discount): Claude Sonnet 4.6, GPT-5.4 mini, GPT-5.6 Luna.
 *   * Out of Auto but purpose-built: GPT-5.3-Codex (code specialization pays for itself).
 *   * Frontier models (Opus 4.7/4.8) are NOT pinned by default — up to 27x more expensive per token.
 *
 * ⚠ The exact `model:` frontmatter string format is what Copilot's picker
 * exposes. If any of these strings don't match Copilot's actual expectation,
 * fix them HERE and every `.agent.md` regenerates from this file.
 *
 * Validation: run `scripts/verify-agent-model-ids.js` (Phase 1.8) which
 * checks every `.github/agents/*.agent.md` `model:` frontmatter against
 * `KNOWN_MODEL_IDS`.
 */

export const MODEL_IDS = {
    // Auto tier (10% discount)
    CLAUDE_SONNET_46: 'claude-sonnet-4.6',
    CLAUDE_SONNET_5:  'claude-sonnet-5',
    GPT_54_MINI:      'gpt-5.4-mini',
    GPT_56_LUNA:      'gpt-5.6-luna',
    GPT_56_TERRA:     'gpt-5.6-terra',
    // Out of Auto (full-price) — purpose-built code model
    GPT_53_CODEX:     'gpt-5.3-codex',
    // Other pinned choices we might reach for
    CLAUDE_HAIKU_45:  'claude-haiku-4.5',
    CLAUDE_OPUS_45:   'claude-opus-4.5',
    CLAUDE_OPUS_46:   'claude-opus-4.6',
    CLAUDE_OPUS_47:   'claude-opus-4.7',
    CLAUDE_OPUS_48:   'claude-opus-4.8',
    GEMINI_31_PRO:    'gemini-3.1-pro',
    GEMINI_35_FLASH:  'gemini-3.5-flash',
    GPT_5_MINI:       'gpt-5-mini',
    GPT_54:           'gpt-5.4',
    GPT_55:           'gpt-5.5',
    GROK_45:          'grok-4.5',
    KIMI_K27_CODE:    'kimi-k2.7-code',
    MAI_CODE_1_FLASH: 'mai-code-1-flash',
} as const;

export type ModelId = typeof MODEL_IDS[keyof typeof MODEL_IDS];

/** Full set of accepted model ids — used by verification scripts. */
export const KNOWN_MODEL_IDS: readonly ModelId[] = Object.values(MODEL_IDS);

/** Which tier a model belongs to. Auto tier gets the 10% Copilot discount. */
export const AUTO_TIER_IDS: readonly ModelId[] = [
    MODEL_IDS.CLAUDE_SONNET_46,
    MODEL_IDS.CLAUDE_SONNET_5,
    MODEL_IDS.GPT_54_MINI,
    MODEL_IDS.GPT_56_LUNA,
    MODEL_IDS.GPT_56_TERRA,
];

export function isAutoTier(id: string): boolean {
    return AUTO_TIER_IDS.includes(id as ModelId);
}

/**
 * Recommended per-agent pins (mirrors AGENTIC_QA_V3_ARCHITECTURE.md §5).
 * Consumed by scripts that regenerate `.agent.md` frontmatter after any
 * change to the picker.
 */
export const AGENT_MODEL_PINS: Record<string, ModelId | null> = {
    planner:              null,                              // inherit user default
    generator:            MODEL_IDS.GPT_53_CODEX,             // code-specialized
    migrator:             MODEL_IDS.CLAUDE_SONNET_46,         // long-context diff
    healer:               MODEL_IDS.GPT_54_MINI,              // fast iteration, cheapest Auto
    'pr-auditor':         MODEL_IDS.CLAUDE_SONNET_46,         // multi-file audit
    'regression-scoper':  null,                              // deterministic-heavy
    'bug-filer':          null,                              // preview-heavy
    'exploratory-tester': null,                              // Playwright-tool-heavy
    publisher:            null,                              // deterministic
};
