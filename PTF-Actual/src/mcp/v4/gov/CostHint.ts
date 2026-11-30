import type { CostThreshold, ICostAccountant } from '../runtime/interfaces';

export interface CostAccountantOptions {
    thresholds?: CostThreshold[];
    onThresholdCrossed?: (runId: string, threshold: CostThreshold, total: number) => void;
}

const DEFAULT_THRESHOLDS: CostThreshold[] = [100, 250, 500];

export class InMemoryCostAccountant implements ICostAccountant {
    private readonly totals = new Map<string, number>();
    private readonly firedThresholds = new Map<string, Set<CostThreshold>>();
    private readonly thresholds: CostThreshold[];
    private readonly onThresholdCrossed?: (runId: string, threshold: CostThreshold, total: number) => void;

    constructor(opts: CostAccountantOptions = {}) {
        this.thresholds = (opts.thresholds ?? DEFAULT_THRESHOLDS).slice().sort((a, b) => a - b) as CostThreshold[];
        this.onThresholdCrossed = opts.onThresholdCrossed;
    }

    accrue(runId: string, credits: number, breakdown: Record<string, number>): void {
        if (credits < 0) return;
        const prev = this.totals.get(runId) ?? 0;
        this.totals.set(runId, prev + credits);
        void breakdown;
    }

    getRunTotal(runId: string): number {
        return this.totals.get(runId) ?? 0;
    }

    checkThresholds(runId: string): CostThreshold | undefined {
        const total = this.getRunTotal(runId);
        const fired = this.firedThresholds.get(runId) ?? new Set<CostThreshold>();
        for (const t of this.thresholds) {
            if (total >= t && !fired.has(t)) {
                fired.add(t);
                this.firedThresholds.set(runId, fired);
                if (this.onThresholdCrossed) this.onThresholdCrossed(runId, t, total);
                return t;
            }
        }
        return undefined;
    }
}

/**
 * Rough tokens estimate — 4 chars per token is the standard heuristic.
 * Sufficient for cost hints; not for billing.
 */
export function estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
}

/**
 * Rough credits estimate. Copilot billing since 2026-06-01 is per-token; exact
 * pricing varies by model. Use a conservative constant for pre-invocation hints;
 * the actual bill is authoritative (visible in the user's dashboard, not to us).
 */
export function estimateCreditsFromBytes(bytes: number, costPerKTokens = 0.02): number {
    const tokens = Math.ceil(bytes / 4);
    return Number(((tokens / 1000) * costPerKTokens).toFixed(4));
}
