import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { diffFields, diffParts, partsSummary } from '../src/outsideChange';

test('a collection changed outside the screen: requests added, changed and removed, by id', () => {
    const before = [{ id: 'a', url: '/a' }, { id: 'b', url: '/b' }, { id: 'c', url: '/c' }];
    const after = [{ id: 'a', url: '/a' }, { id: 'b', url: '/b?x=1' }, { id: 'd', url: '/d' }, { id: 'e', url: '/e' }];
    const d = diffParts(before, after, (x) => x.id);
    assert.deepEqual(d, { added: ['d', 'e'], changed: ['b'], removed: ['c'] });
    assert.equal(partsSummary(d, 'request'), '2 requests added, 1 changed, 1 removed');
    assert.equal(partsSummary({ added: [], changed: ['b'], removed: [] }, 'request'), '1 request changed');
    assert.equal(partsSummary({ added: [], changed: [], removed: [] }, 'request'), '');
});

test('a scenario changed outside the screen: the parts that differ (order of the new version)', () => {
    const before = { name: 'Peak', slas: [{ target: 'p95', max: 800 }], thinkTime: { min: 1, max: 3 }, requests: ['a'] };
    const after = { name: 'Peak', requests: ['a', 'b'], slas: [{ target: 'p95', max: 600 }], thinkTime: { min: 1, max: 3 }, pacing: 2 };
    assert.deepEqual(diffFields(before, after), ['requests', 'slas', 'pacing']);
    assert.deepEqual(diffFields(before, after, ['requests']), ['slas', 'pacing']);
});
