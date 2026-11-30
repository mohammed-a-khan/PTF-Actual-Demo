/**
 * Records of checks kept with a run's results (<results>/<kind>/<time>-<name>.json): accessibility checks and
 * snapshot comparisons, visual comparisons. A check's own files (baselines, the latest screenshot) are
 * overwritten by the next run; these records stay with the run that made them, for its report and for review.
 */
import * as fs from 'fs';
import * as path from 'path';

let seq = 0;

/** Write a record (never throws: a check does not fail because its record could not be written). */
export function recordRunResult(kind: 'accessibility' | 'visual', name: string, data: Record<string, unknown>): string | null {
    try {
        const { CSTestResultsManager } = require('./CSTestResultsManager');
        const manager = CSTestResultsManager.getInstance();
        // Only within a run (its results folder is known): a check called on its own creates no results folder.
        const inRun = !!(manager as { currentTestRunDir?: string }).currentTestRunDir
            || !!require('../core/CSConfigurationManager').CSConfigurationManager.getInstance().get('TEST_RESULTS_DIR', '');
        if (!inRun) return null;
        const dir = path.join(manager.getDirectories().base, kind);
        fs.mkdirSync(dir, { recursive: true });
        const safe = name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'check';
        const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${++seq}-${safe}.json`);
        fs.writeFileSync(file, JSON.stringify({ kind, name, timestamp: new Date().toISOString(), ...currentScenario(), ...data }, null, 2));
        return file;
    } catch {
        return null;
    }
}

/** The scenario and feature running, when known. */
export function currentScenario(): { scenario?: string; feature?: string } {
    try {
        const scenario = require('../bdd/CSScenarioContext').CSScenarioContext.getInstance().getCurrentScenario?.();
        const feature = require('../bdd/CSBDDContext').CSBDDContext.getInstance().getCurrentFeature?.();
        return { ...(scenario ? { scenario: String(scenario) } : {}), ...(feature ? { feature: String(feature) } : {}) };
    } catch {
        return {};
    }
}
