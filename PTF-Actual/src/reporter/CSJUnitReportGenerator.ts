/**
 * JUnit XML report (junit-results.xml): one <testsuite> per feature, one <testcase> per scenario, with the failing
 * step's error as <failure>, skipped scenarios as <skipped/>, retries and tags as properties. It is what Azure DevOps
 * PublishTestResults@2 (testResultsFormat: JUnit), Jenkins and GitLab read.
 */
import * as fs from 'fs';
import * as path from 'path';

export interface JUnitStep { name: string; status: string; duration?: number; error?: string }
export interface JUnitScenario {
    name: string;
    status: 'passed' | 'failed' | 'skipped' | string;
    feature?: string;
    tags?: string[];
    steps?: JUnitStep[];
    /** Milliseconds. */
    duration?: number;
    startTime?: Date | string;
    retries?: number;
    flaky?: boolean;
}
export interface JUnitSuite { name: string; scenarios: JUnitScenario[]; startTime?: Date | string }

/** Text safe in XML (attributes and content): escaped, without characters XML 1.0 does not allow. */
export function xmlText(s: unknown): string {
    return String(s ?? '')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const secs = (ms: number | undefined) => ((ms ?? 0) / 1000).toFixed(3);

export function junitXml(suite: JUnitSuite): string {
    const byFeature = new Map<string, JUnitScenario[]>();
    for (const s of suite.scenarios) {
        const f = s.feature || suite.name || 'Tests';
        byFeature.set(f, [...(byFeature.get(f) ?? []), s]);
    }
    const stamp = new Date(suite.startTime ?? Date.now());
    const iso = Number.isNaN(stamp.getTime()) ? new Date().toISOString() : stamp.toISOString();
    const all = { tests: 0, failures: 0, skipped: 0, time: 0 };
    const suites: string[] = [];
    let id = 0;
    for (const [feature, list] of byFeature) {
        const failures = list.filter((s) => s.status === 'failed').length;
        const skipped = list.filter((s) => s.status === 'skipped').length;
        const time = list.reduce((n, s) => n + (s.duration ?? 0), 0);
        all.tests += list.length; all.failures += failures; all.skipped += skipped; all.time += time;
        const cases = list.map((s) => {
            const props = [
                ...(s.tags ?? []).map((t) => `<property name="tag" value="${xmlText(t)}"/>`),
                ...(s.retries ? [`<property name="retries" value="${s.retries}"/>`] : []),
                ...(s.flaky ? ['<property name="flaky" value="true"/>'] : []),
            ];
            const steps = s.steps ?? [];
            const failed = steps.find((st) => st.status === 'failed');
            const out = steps.map((st) => `${st.status === 'passed' ? '✓' : st.status === 'failed' ? '✗' : '-'} ${st.name}${st.duration !== undefined ? ` (${st.duration} ms)` : ''}`).join('\n');
            let body = props.length ? `<properties>${props.join('')}</properties>` : '';
            if (s.status === 'failed') {
                const msg = failed?.error ?? 'Scenario failed';
                body += `<failure message="${xmlText(msg.split('\n')[0].slice(0, 500))}" type="${xmlText(failed ? `Step: ${failed.name}` : 'Failure')}">${xmlText(msg)}</failure>`;
            } else if (s.status === 'skipped') body += '<skipped/>';
            if (out) body += `<system-out>${xmlText(out)}</system-out>`;
            return `    <testcase name="${xmlText(s.name)}" classname="${xmlText(feature)}" time="${secs(s.duration)}">${body}</testcase>`;
        });
        suites.push(`  <testsuite id="${id++}" name="${xmlText(feature)}" tests="${list.length}" failures="${failures}" errors="0" skipped="${skipped}" time="${secs(time)}" timestamp="${iso.replace(/\.\d+Z$/, '')}">\n${cases.join('\n')}\n  </testsuite>`);
    }
    return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="${xmlText(suite.name)}" tests="${all.tests}" failures="${all.failures}" errors="0" skipped="${all.skipped}" time="${secs(all.time)}">\n${suites.join('\n')}\n</testsuites>\n`;
}

/** Write junit-results.xml into `dir`; returns its path. */
export function writeJUnitReport(suite: JUnitSuite, dir: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'junit-results.xml');
    fs.writeFileSync(file, junitXml(suite), 'utf8');
    return file;
}

/** REPORT_TYPES (comma separated) asks for a JUnit report. */
export function wantsJUnit(reportTypes: string | undefined): boolean {
    return (reportTypes ?? '').split(',').map((x) => x.trim().toLowerCase()).includes('junit');
}
