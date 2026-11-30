import type { Page } from '@playwright/test';
import { z } from 'zod';
import { v4Error } from '../runtime/typed-errors';

export const PreStepSchema = z.object({
    action: z.enum(['click', 'fill', 'waitFor', 'waitForTimeout', 'select', 'check', 'uncheck']),
    selector: z.string().optional(),
    value: z.string().optional(),
    timeoutMs: z.number().int().positive().max(60000).optional(),
});
export type PreStep = z.infer<typeof PreStepSchema>;

export interface PreStepReport {
    index: number;
    action: string;
    selector?: string;
    ok: boolean;
    error?: string;
}

const DEFAULT_STEP_TIMEOUT_MS = 15_000;

export async function executePreSteps(page: Page, steps: PreStep[]): Promise<PreStepReport[]> {
    const reports: PreStepReport[] = [];
    for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const timeout = step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
        try {
            const locator = step.selector ? page.locator(step.selector) : null;
            switch (step.action) {
                case 'click':
                    if (!locator) throw new Error('click requires selector');
                    await locator.first().click({ timeout });
                    break;
                case 'fill':
                    if (!locator) throw new Error('fill requires selector');
                    await locator.first().fill(step.value ?? '', { timeout });
                    break;
                case 'waitFor':
                    if (!locator) throw new Error('waitFor requires selector');
                    await locator.first().waitFor({ state: 'visible', timeout });
                    break;
                case 'waitForTimeout':
                    await page.waitForTimeout(parseInt(step.value ?? '500', 10));
                    break;
                case 'select':
                    if (!locator) throw new Error('select requires selector');
                    await locator.first().selectOption(step.value ?? '', { timeout });
                    break;
                case 'check':
                    if (!locator) throw new Error('check requires selector');
                    await locator.first().check({ timeout });
                    break;
                case 'uncheck':
                    if (!locator) throw new Error('uncheck requires selector');
                    await locator.first().uncheck({ timeout });
                    break;
            }
            reports.push({ index: i, action: step.action, selector: step.selector, ok: true });
        } catch (e) {
            reports.push({
                index: i, action: step.action, selector: step.selector,
                ok: false, error: (e as Error).message,
            });
            throw v4Error(
                'browser-unavailable',
                `preStep[${i}] ${step.action}${step.selector ? ' ' + step.selector : ''} failed: ${(e as Error).message}`,
                `preSteps[${i}]`,
                { report: reports },
            );
        }
    }
    return reports;
}
