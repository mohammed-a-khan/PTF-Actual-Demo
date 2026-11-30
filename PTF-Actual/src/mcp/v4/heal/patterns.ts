import * as fs from 'fs';

export interface FailureInput {
    failureId: string;
    scenarioId?: string;
    title: string;
    error: string;
    stack?: string;
    screenshotPath?: string;
    /** Absolute path to the failing test file, if known. */
    filePath?: string;
    /** Line hint if the stack pointed inside the test file. */
    line?: number;
}

export interface HealAttempt {
    pattern: string;
    signature: string;
    /** True if pattern matched the failure signature. */
    matched: boolean;
    /** Description of what the pattern would do. */
    proposal?: string;
    /** True if the fix was actually applied to disk. */
    applied: boolean;
    /** Files touched. */
    filesTouched: string[];
}

export interface HealPattern {
    name: string;
    matches(failure: FailureInput): boolean;
    apply(failure: FailureInput): HealAttempt;
}

export const LocatorNotFoundPattern: HealPattern = {
    name: 'LocatorNotFound',
    matches(f) {
        return /(?:locator|selector|element)\s.*?(not\s+found|couldn't\s+find|no\s+such\s+element)/i.test(f.error)
            || /Element with selector .+ not found/i.test(f.error);
    },
    apply(f) {
        return {
            pattern: 'LocatorNotFound',
            signature: hashFailure(f),
            matched: true,
            proposal: 'Re-snapshot the affected screen and replace the xpath with the newly-verified value. Requires re-running cs_qa_snapshot_screen followed by cs_qa_generate_files.',
            applied: false,
            filesTouched: [],
        };
    },
};

export const TimeoutPattern: HealPattern = {
    name: 'Timeout',
    matches(f) {
        return /timeout|timed\s+out/i.test(f.error)
            && !/Navigation timeout/i.test(f.error);
    },
    apply(f) {
        if (!f.filePath || !fs.existsSync(f.filePath)) {
            return { pattern: 'Timeout', signature: hashFailure(f), matched: true, applied: false, filesTouched: [], proposal: 'Would bump waitForVisible/timeouts from 15000→45000ms in the affected file, but filePath unknown.' };
        }
        const src = fs.readFileSync(f.filePath, 'utf-8');
        const patched = src.replace(/waitForVisible\(15000\)/g, 'waitForVisible(45000)')
            .replace(/clickWithTimeout\(30000\)/g, 'clickWithTimeout(60000)')
            .replace(/fillWithTimeout\(([^,]+),\s*30000\)/g, 'fillWithTimeout($1, 60000)');
        if (patched === src) {
            return { pattern: 'Timeout', signature: hashFailure(f), matched: true, applied: false, filesTouched: [], proposal: 'Timeout signature matches but no known-shape timeout literal found — model needs to inspect the specific line.' };
        }
        fs.writeFileSync(f.filePath, patched, 'utf-8');
        return {
            pattern: 'Timeout',
            signature: hashFailure(f),
            matched: true,
            proposal: 'Bumped waitForVisible/click/fill timeouts by ~2× to accommodate slow app response.',
            applied: true,
            filesTouched: [f.filePath],
        };
    },
};

export const StaleElementPattern: HealPattern = {
    name: 'StaleElement',
    matches(f) { return /stale\s+element|element\s+(is|was)\s+stale/i.test(f.error); },
    apply(f) {
        return {
            pattern: 'StaleElement',
            signature: hashFailure(f),
            matched: true,
            proposal: 'Add an explicit waitForVisible immediately before the failing action. The element reference was invalidated by a DOM re-render between locate and use.',
            applied: false,
            filesTouched: [],
        };
    },
};

export const NavigationTimeoutPattern: HealPattern = {
    name: 'NavigationTimeout',
    matches(f) {
        return /Navigation\s+timeout|page\.(goto|reload).*timeout/i.test(f.error);
    },
    apply(f) {
        return {
            pattern: 'NavigationTimeout',
            signature: hashFailure(f),
            matched: true,
            proposal: 'Change navigate waitUntil from networkidle to domcontentloaded (some SPAs never idle). Or increase page.goto timeout via test config.',
            applied: false,
            filesTouched: [],
        };
    },
};

export const ElementNotVisiblePattern: HealPattern = {
    name: 'ElementNotVisible',
    matches(f) {
        return /(is|was)\s+not\s+visible|element\s+is\s+hidden/i.test(f.error);
    },
    apply(f) {
        return {
            pattern: 'ElementNotVisible',
            signature: hashFailure(f),
            matched: true,
            proposal: 'Add scrollIntoViewIfNeeded before the action. Element is present in DOM but off-viewport or hidden by CSS.',
            applied: false,
            filesTouched: [],
        };
    },
};

export const ALL_PATTERNS: HealPattern[] = [
    LocatorNotFoundPattern,
    TimeoutPattern,
    StaleElementPattern,
    NavigationTimeoutPattern,
    ElementNotVisiblePattern,
];

export function tryPatterns(f: FailureInput): HealAttempt | undefined {
    for (const p of ALL_PATTERNS) {
        if (p.matches(f)) return p.apply(f);
    }
    return undefined;
}

export function hashFailure(f: FailureInput): string {
    const normalized = (f.error || '').toLowerCase()
        .replace(/["'][^"']+["']/g, '"?"')
        .replace(/\d+/g, 'N')
        .slice(0, 200);
    let hash = 5381;
    for (let i = 0; i < normalized.length; i++) hash = ((hash << 5) + hash + normalized.charCodeAt(i)) | 0;
    return (hash >>> 0).toString(16).padStart(8, '0');
}
