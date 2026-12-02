import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { progressLine } from '../src/runProgress';

test('"Run it once" shows the run\'s latest meaningful line, without colour codes, shortened', () => {
    assert.equal(progressLine([]), undefined);
    assert.equal(progressLine(['Starting…', '\x1b[32m  ✓ Given I open the home page\x1b[0m', '', '────────']), '✓ Given I open the home page');
    const long = progressLine(['When ' + 'x'.repeat(300)])!;
    assert.equal(long.length, 138);
    assert.ok(long.endsWith('…'));
});
