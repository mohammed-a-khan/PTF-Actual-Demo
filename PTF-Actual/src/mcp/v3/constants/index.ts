export * from './models';
export * from './payload-caps';

/** HITL confirm-token TTL (per D5: 15 min default). */
export const HITL_TOKEN_TTL_MS = 15 * 60 * 1000;

/** Cache TTL for index tools. */
export const CACHE_TTL_MS_DEFAULT = 5 * 60 * 1000;

/** Journal file names under $CS_QA_JOURNAL_DIR (default .cct-qa/). */
export const JOURNAL_FILES = {
    audit:         'audit.jsonl',
    recovery:      'recovery.jsonl',
    security:      'security.jsonl',
    coverage:      'coverage.jsonl',
    healAttempts:  'heal-attempts.jsonl',
    db:            'db.jsonl',
    prReview:      'pr-review.jsonl',
    cost:          'cost.jsonl',
} as const;

/** Chars-per-token approximation used when tiktoken isn't loaded. Overestimates slightly on English, closer on code. */
export const CHARS_PER_TOKEN_ROUGH = 4;
