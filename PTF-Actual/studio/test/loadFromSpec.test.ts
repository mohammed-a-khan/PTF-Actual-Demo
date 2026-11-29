import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { importOpenApi } from '../src/api/openapi';
import { scenarioFromCollection } from '../src/load/fromSpec';
import { validScenario } from '../src/load/scenario';

const SPEC = { openapi: '3.0.0', info: { title: 'Pets', version: '1' }, servers: [{ url: 'https://pets.example.test/v1' }], paths: {
    '/pets': { get: { summary: 'List pets', parameters: [{ name: 'limit', in: 'query', example: 10 }] }, post: { summary: 'Add a pet', requestBody: { content: { 'application/json': { example: { name: 'Rex' } } } } } },
    '/pets/{petId}': { get: { summary: 'Get a pet', parameters: [{ name: 'petId', in: 'path', required: true }] }, delete: { summary: 'Remove a pet' } },
    '/health': { head: { summary: 'Health' } },
} };

test('an OpenAPI description becomes a load scenario: reads by default, writes on purpose, unfilled values said', () => {
    const { collection } = importOpenApi(JSON.stringify(SPEC));
    const { scenario, report } = scenarioFromCollection(collection, 'test/p/api/pets.collection.json', 'Pets');
    assert.deepEqual(report.included.map((x) => `${x.method} ${x.name}`), ['GET List pets', 'HEAD Health']);
    const why = Object.fromEntries(report.skipped.map((x) => [`${x.method} ${x.name}`, x.why]));
    assert.match(why['POST Add a pet'], /changes data/);
    assert.match(why['GET Get a pet'], /needs \{\{petId\}\}/);
    assert.deepEqual(scenario.requests, report.included.map((x) => x.id));
    assert.equal(scenario.collection, 'test/p/api/pets.collection.json');
    assert.doesNotThrow(() => validScenario(scenario));
    // Writes asked for: the POST is in; a value with no example still is not.
    const w = scenarioFromCollection(collection, 'test/p/api/pets.collection.json', 'Pets', { writes: true });
    assert.deepEqual(w.report.included.map((x) => x.method).sort(), ['GET', 'HEAD', 'POST']);
    assert.ok(w.report.skipped.some((x) => x.method === 'DELETE' && /petId/.test(x.why)));
    // An example given for the path value: the operation is in.
    const withExample = importOpenApi(JSON.stringify({ ...SPEC, paths: { '/pets/{petId}': { get: { summary: 'Get a pet', parameters: [{ name: 'petId', in: 'path', example: 7 }] } } } })).collection;
    assert.equal(scenarioFromCollection(withExample, 'test/p/api/x.collection.json', 'X').report.included.length, 1);
});
