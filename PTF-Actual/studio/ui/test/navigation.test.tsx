import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { matchRank } from '../src/navMatch';

test('Go to anything: every word must match; a label that starts with it first, then one that has it, then a hint only', () => {
    assert.equal(matchRank('run', 'Run tests'), 0);
    assert.equal(matchRank('tests', 'Run tests'), 1);
    assert.equal(matchRank('cart', 'Add an item', 'Cart · test/shop/cart.feature:12'), 2);
    assert.equal(matchRank('cart remove', 'Remove from the cart'), 1);
    assert.equal(matchRank('cart pay', 'Remove from the cart'), -1, 'every word');
    assert.equal(matchRank('', 'Anything'), 1, 'an empty search lists all');
});
