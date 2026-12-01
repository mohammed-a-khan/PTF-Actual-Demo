import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { clearReportCache, fromReport, useReportCacheDir } from '../src/run/reportCache';
import { readCatalog } from '../src/run/catalog';
import { allReportFiles, readReport } from '../src/run/runner';

test('a report is read once while it does not change; a change is read again; kept on disk for the next start', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repcache-'));
    try {
        const f = path.join(dir, 'report-data.json');
        fs.writeFileSync(f, JSON.stringify({ suite: { startTime: '2026-11-30T10:00:00Z', scenarios: [{ name: 'A', status: 'passed', duration: 5 }] } }));
        useReportCacheDir(path.join(dir, 'home'));
        let computed = 0;
        const take = () => fromReport(f, 'names', (d: { suite: { scenarios: Array<{ name: string }> } }) => { computed++; return d.suite.scenarios.map((s) => s.name); });
        assert.deepEqual(take(), ['A']); assert.deepEqual(take(), ['A']);
        assert.equal(computed, 1, 'not read again while unchanged');
        fs.writeFileSync(f, JSON.stringify({ suite: { scenarios: [{ name: 'A', status: 'passed' }, { name: 'Bee', status: 'failed', error: 'x' }] } }));
        assert.deepEqual(take(), ['A', 'Bee']);
        assert.equal(computed, 2, 'a changed file is read again');
        assert.equal(readReport(f).failed, 1);
        await new Promise((r) => setTimeout(r, 2500));
        const saved = JSON.parse(fs.readFileSync(path.join(dir, 'home', 'cache', 'reports-v1.json'), 'utf8'));
        assert.deepEqual(saved.entries[path.resolve(f)].values.names, ['A', 'Bee']);
        // A new start (the memory cleared): taken from the disk, the file not read.
        clearReportCache(); useReportCacheDir(path.join(dir, 'home'));
        assert.deepEqual(take(), ['A', 'Bee']); assert.equal(computed, 2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the catalog sees a feature added or changed outside the Studio at once; the report search skips artifact folders', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catcache-'));
    try {
        fs.mkdirSync(path.join(dir, 'test', 'shop', 'features'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'test', 'shop', 'features', 'a.feature'), 'Feature: A\n  Scenario: One\n    Given x\n');
        assert.deepEqual(readCatalog(dir).map((f) => f.name), ['A']);
        // Added in a new folder, and changed in place, right after a read.
        fs.mkdirSync(path.join(dir, 'test', 'shop', 'features', 'more'));
        fs.writeFileSync(path.join(dir, 'test', 'shop', 'features', 'more', 'b.feature'), 'Feature: B\n  Scenario: Two\n    Given y\n');
        fs.writeFileSync(path.join(dir, 'test', 'shop', 'features', 'a.feature'), '@smoke\nFeature: A\n  Scenario: One\n    Given x\n  Scenario: Three\n    Given z\n');
        const c = readCatalog(dir);
        assert.deepEqual(c.map((f) => [f.name, f.tags, f.scenarios.length]), [['A', ['@smoke'], 2], ['B', [], 1]]);
        // A caller changing what it got does not change what is kept.
        c[0].scenarios.length = 0; c[0].tags.push('@mine');
        assert.deepEqual(readCatalog(dir)[0].scenarios.length, 2);
        assert.deepEqual(readCatalog(dir)[0].tags, ['@smoke']);
        // Removed: gone.
        fs.rmSync(path.join(dir, 'test', 'shop', 'features', 'more'), { recursive: true });
        assert.deepEqual(readCatalog(dir).map((f) => f.name), ['A']);
        // Reports: in a run folder and its reports folder, not in its screenshots / videos.
        const run = path.join(dir, 'reports', 'test-results-1');
        for (const d of ['reports', 'screenshots', 'videos']) fs.mkdirSync(path.join(run, d), { recursive: true });
        fs.writeFileSync(path.join(run, 'reports', 'report-data.json'), '{}');
        fs.writeFileSync(path.join(run, 'screenshots', 'report-data.json'), '{}');
        assert.deepEqual(allReportFiles(dir).map((f) => path.relative(dir, f).split(path.sep).join('/')), ['reports/test-results-1/reports/report-data.json']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
