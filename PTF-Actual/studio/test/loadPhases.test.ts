import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { phasesStory, runPhases } from '../src/load/phases';
import type { RunResult } from '../src/load/engine';

// Intervals of 10 s: [users, p95 ms, error %, throughput /s].
const run = (rows: Array<[number, number, number, number]>) => {
    const intervals = rows.map(([, p95, err, tp], i) => ({ t0: i * 10, t1: (i + 1) * 10, tx: {}, total: { count: Math.round(tp * 10), errors: 0, errorRate: err, avg: p95 / 2, p90: p95, p95, p99: p95, throughput: tp } }));
    const timeline = rows.flatMap(([u], i) => Array.from({ length: 10 }, (_x, k) => ({ t: i * 10 + k, users: u, requests: 1, errors: 0, avg: 1, p95: 1 })));
    return { intervals, timeline } as unknown as Pick<RunResult, 'intervals' | 'timeline'>;
};

test('the phases of a run: ramp-up, steady, slowing down at the same load, an error burst, recovered, ramp-down', () => {
    const p = runPhases(run([[5, 100, 0, 10], [10, 110, 0, 20], [20, 120, 0, 40], [20, 115, 0, 40], [20, 125, 0, 40], [20, 400, 0, 38], [20, 420, 0.2, 37], [20, 300, 12, 30], [20, 130, 0, 40], [20, 120, 0, 40], [8, 110, 0, 16]]));
    assert.deepEqual(p.map((x) => x.label), ['ramp-up', 'steady', 'slowing down', 'error burst', 'recovered', 'steady', 'ramp-down']);
    assert.equal(p[0].why, 'users 0 → 20');
    const slow = p.find((x) => x.label === 'slowing down')!;
    assert.deepEqual([slow.from, slow.to, slow.p95], [50, 70, 420]);
    assert.match(slow.why, /× the steady 120 ms at about the same load/);
    assert.match(p.find((x) => x.label === 'error burst')!.why, /12% errors/);
    const story = phasesStory(p);
    assert.match(story, /got into trouble 2 times: first slowing down at 0:50 with about 20 users/);
});

test('saturation: more users, no more throughput, response times climbing', () => {
    const p = runPhases(run([[10, 100, 0, 50], [20, 110, 0, 100], [30, 200, 0, 104], [40, 400, 0, 105]]));
    assert.ok(p.some((x) => x.label === 'saturated' && /no more work done/.test(x.why)), JSON.stringify(p));
    assert.equal(runPhases(run([])).length, 0);
    assert.match(phasesStory([]), /no intervals/);
});
