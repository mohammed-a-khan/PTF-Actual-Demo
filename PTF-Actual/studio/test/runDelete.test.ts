/** Deleting a test run from Recent runs: the history entry and its kept output go; its results folder only when asked,
 * only inside the repository, and never one another kept run still shows. A running run cannot be deleted. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TestRunner } from '../src/run/runner';

function setup(runs: Array<{ id: string; state: string; results?: string }>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-del-'));
    const studio = path.join(root, '.cs-studio');
    fs.mkdirSync(path.join(studio, 'run-logs'), { recursive: true });
    const history = runs.map((r) => {
        if (r.results) { fs.mkdirSync(path.join(root, r.results, 'reports'), { recursive: true }); fs.writeFileSync(path.join(root, r.results, 'reports', 'index.html'), '<html></html>'); }
        fs.writeFileSync(path.join(studio, 'run-logs', `${r.id}.json`), '[]');
        return { id: r.id, state: r.state, startedAt: new Date().toISOString(), request: { project: 'demo', env: 'dev' }, command: [], secretNames: [],
            ...(r.results ? { summary: { reportDir: path.join(root, r.results, 'reports'), passed: 1, failed: 0, scenarios: [] } } : {}) };
    });
    const historyFile = path.join(studio, 'runs.json');
    fs.writeFileSync(historyFile, JSON.stringify(history));
    return { root, studio, historyFile };
}

test('a finished run is deleted from the history with its kept output; its results stay unless asked', () => {
    const { root, studio, historyFile } = setup([{ id: 'a1', state: 'passed', results: 'test-results-1' }, { id: 'b2', state: 'failed', results: 'test-results-2' }]);
    const runner = new TestRunner(root, historyFile);
    const out = runner.remove('a1');
    assert.deepEqual(out, { removed: true });
    assert.equal(runner.get('a1'), undefined);
    assert.deepEqual(runner.list().map((r) => r.id), ['b2']);
    assert.ok(!fs.existsSync(path.join(studio, 'run-logs', 'a1.json')), 'its output file is gone');
    assert.ok(fs.existsSync(path.join(root, 'test-results-1')), 'its results folder is kept when not asked');
    assert.deepEqual(new TestRunner(root, historyFile).list().map((r) => r.id), ['b2'], 'the deletion is saved');
    assert.deepEqual(runner.remove('nosuch'), { removed: false });
    fs.rmSync(root, { recursive: true, force: true });
});

test('with results, the run\'s whole results folder goes (report and evidence)', () => {
    const { root, historyFile } = setup([{ id: 'a1', state: 'passed', results: 'test-results-1' }]);
    fs.mkdirSync(path.join(root, 'test-results-1', 'har'));
    fs.writeFileSync(path.join(root, 'test-results-1', 'har', 'network.har'), '{}');
    const out = new TestRunner(root, historyFile).remove('a1', { results: true });
    assert.deepEqual(out, { removed: true, resultsRemoved: 'test-results-1' });
    assert.ok(!fs.existsSync(path.join(root, 'test-results-1')));
    assert.ok(fs.existsSync(root), 'the repository itself is untouched');
    fs.rmSync(root, { recursive: true, force: true });
});

test('a results folder another kept run still shows is not deleted', () => {
    const { root, historyFile } = setup([{ id: 'a1', state: 'passed', results: 'test-results-1' }, { id: 'b2', state: 'passed', results: 'test-results-1' }]);
    const out = new TestRunner(root, historyFile).remove('a1', { results: true });
    assert.deepEqual(out, { removed: true });
    assert.ok(fs.existsSync(path.join(root, 'test-results-1')));
    fs.rmSync(root, { recursive: true, force: true });
});

test('a run in progress cannot be deleted', () => {
    const { root, historyFile } = setup([{ id: 'a1', state: 'passed' }]);
    const runner = new TestRunner(root, historyFile);
    (runner.get('a1') as { state: string }).state = 'running';
    assert.throws(() => runner.remove('a1'), /still in progress/);
    assert.ok(runner.get('a1'));
    fs.rmSync(root, { recursive: true, force: true });
});
