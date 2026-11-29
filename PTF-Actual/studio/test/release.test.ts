/** Release readiness (src/quality/release.ts). */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { releaseReadiness, severityMatches } from '../src/quality/release';
import { buildCoverage } from '../src/ado/coverage';

const req = (id: number, tests: number[]) => ({ id, title: `Story ${id}`, type: 'User Story', state: 'Active', url: `u/${id}`, tests });
const cov = (outcome: Record<number, string>, reqs = [req(1, [11]), req(2, [12])]) => buildCoverage({
    requirements: reqs, testCases: new Map(), scenarios: new Map(), local: [],
    outcomes: new Map(Object.entries(outcome).map(([k, v]) => [Number(k), { outcome: v, plans: [1], points: 1 }])),
});
const gateOk = { ok: true, run: 'r1', rules: [{ name: 'Pass rate at least 95%', ok: true, detail: '100%' }], project: 'p' };

test('Severities match by number or by word', () => {
    const block = ['1 - Critical', '2 - High'];
    assert.ok(severityMatches('2 - High', block));
    assert.ok(severityMatches('2', block));
    assert.ok(severityMatches('high', block));
    assert.ok(!severityMatches('3 - Medium', block));
    assert.ok(!severityMatches(undefined, block));
    assert.ok(!severityMatches('', block));
});

test('Everything passed is a go', () => {
    const r = releaseReadiness({ scope: 's', gate: gateOk, coverage: cov({ 11: 'Passed', 12: 'Passed' }), bugs: [{ id: 5, title: 'Typo', state: 'New', severity: '4 - Low', url: '' }] });
    assert.equal(r.verdict, 'go');
    assert.ok(r.checks.every((c) => c.level === 'pass'));
    assert.match(r.markdown, /^## Release readiness: Go$/m);
    assert.match(r.checks.find((c) => c.key === 'bugs')!.detail, /None blocking; 1 other open/);
});

test('Untested or unproved requirements, quarantine and unread parts are risks, never a plain go', () => {
    let r = releaseReadiness({ scope: 's', gate: gateOk, coverage: cov({ 11: 'Passed' }, [req(1, [11]), req(2, []), req(3, [13])]), bugs: [], quarantined: 2 });
    assert.equal(r.verdict, 'risks');
    assert.deepEqual(r.checks.filter((c) => c.level === 'warn').map((c) => c.key), ['reqs-tested', 'reqs-proved', 'quarantine']);
    assert.deepEqual(r.checks.find((c) => c.key === 'reqs-tested')!.items!.map((i) => i.id), [2]);
    // A part that could not be read is unknown (a risk), not passed.
    r = releaseReadiness({ scope: 's', gate: gateOk, coverage: { error: 'Test Management (Read) missing' }, bugs: [] });
    assert.equal(r.verdict, 'risks');
    assert.equal(r.checks.find((c) => c.key === 'reqs')!.level, 'unknown');
    r = releaseReadiness({ scope: 's', coverage: cov({ 11: 'Passed', 12: 'Passed' }), bugs: [] });
    assert.equal(r.checks[0].level, 'unknown');
    assert.equal(r.verdict, 'risks');
    // No requirements in scope proves nothing.
    r = releaseReadiness({ scope: 's', gate: gateOk, coverage: cov({}, []), bugs: [] });
    assert.equal(r.checks.find((c) => c.key === 'reqs')!.level, 'unknown');
});

test('A failed gate, a failing requirement or a blocking bug is a no-go, with each reason listed', () => {
    const r = releaseReadiness({
        scope: 'team A, current sprint',
        gate: { ok: false, run: 'r2', rules: [{ name: 'Pass rate at least 95%', ok: false, detail: '80%' }, { name: 'No new failures', ok: true, detail: 'None.' }] },
        coverage: cov({ 11: 'Failed', 12: 'Passed' }),
        bugs: [{ id: 7, title: 'Payment fails', state: 'Active', severity: '1 - Critical', url: 'u/7' }, { id: 8, title: 'Label', state: 'New', severity: '3 - Medium', url: '' }],
    });
    assert.equal(r.verdict, 'no-go');
    assert.deepEqual(r.checks.filter((c) => c.level === 'fail').map((c) => c.key), ['gate', 'reqs-failing', 'bugs']);
    assert.equal(r.checks[0].detail, 'Failed on run r2: Pass rate at least 95%.');
    assert.match(r.markdown, /  - Pass rate at least 95% \(failed: 80%\)/);
    assert.deepEqual(r.checks.find((c) => c.key === 'reqs-failing')!.items, [{ id: 1, title: 'Story 1', url: 'u/1', note: '11 failed' }]);
    assert.match(r.markdown, /No-go/);
    assert.match(r.markdown, /- 7 Payment fails \(1 - Critical, Active\)/);
    assert.match(r.markdown, /Scope: team A, current sprint/);
});

test('Blocking severities can be changed', () => {
    const r = releaseReadiness({ scope: 's', gate: gateOk, coverage: cov({ 11: 'Passed', 12: 'Passed' }), bugs: [{ id: 8, title: 'x', state: 'New', severity: '3 - Medium', url: '' }], settings: { blockingSeverities: ['3 - Medium'] } });
    assert.equal(r.verdict, 'no-go');
});

test('the other signals as release checks: security, monitors, application coverage', () => {
    const { signalChecks, releaseReadiness } = require('../src/quality/release') as typeof import('../src/quality/release');
    const extra = signalChecks({
        security: { target: 'https://shop.test/', at: '2026-01-01', failed: true, failOn: 'high', counts: { high: 1, medium: 2, low: 0, info: 0 } },
        monitors: [{ name: 'Home', enabled: true, ok: true, uptime24: 100 }, { name: 'Checkout', enabled: true, ok: false, error: 'HTTP 503', uptime24: 92.5 }, { name: 'Off', enabled: false, ok: null }],
        coverage: { at: '2026-01-01', percent: 41.2, known: 500, untestedFiles: 3 },
    });
    assert.deepEqual(extra.map((c) => [c.key, c.level]), [['security', 'fail'], ['monitors', 'fail'], ['app-coverage', 'warn']]);
    assert.match(extra[1].detail, /1 monitor down now/);
    assert.equal(extra[1].items!.find((i) => i.title === 'Checkout')!.note, 'down: HTTP 503, 92.5% in 24 h');
    assert.match(extra[2].detail, /41.2% of 500 lines; 3 files no test runs/);
    const r = releaseReadiness({ scope: 's', extra });
    assert.equal(r.verdict, 'no-go');
    assert.match(r.markdown, /❌ \*\*Monitors up\*\*/);
    assert.deepEqual(signalChecks({ monitors: [] }), [], 'no data: no check');
    assert.equal(signalChecks({ security: { target: 'x', at: '', failed: false, failOn: 'high', counts: { high: 0, medium: 0, low: 0 } } })[0].level, 'pass');
});
