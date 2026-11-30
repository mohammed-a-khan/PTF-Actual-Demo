import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse } from 'yaml';
import { DEFAULT_TEMPLATE, readTemplate, repoNameOf, suiteFor, templatePipeline } from '../src/run/templatePipeline';
import { readPipelineSettings, writePipelineSettings } from '../src/ado/pipelineSecrets';

const STAGE = `parameters:
- name: poolName
  type: string
  default: 'Default'
- name: stageToRun
  type: string
  default: ''
- name: repositoryName
  type: string
- name: workingDirectory
  type: string
  default: '.'
- name: suiteConfig
  type: string
- name: targetEnv
  type: string
- name: suiteMode
  type: string
- name: tags
  type: string
- name: emailTo
  type: string
  default: ''
stages:
- stage: Test_Automation
  condition: or(eq('\${{ parameters.stageToRun }}', 'SIT'),eq('\${{ parameters.stageToRun }}', 'UAT'))
`;
const WITH_SECRETS = STAGE.replace('stages:', `- name: secretsVariableGroup
  type: string
  default: ''
- name: secretNames
  type: object
  default: []
stages:`);

const base = { name: 'Orders smoke', project: 'orders', envs: ['sit', 'uat'], repoName: 'orders-tests', suiteConfig: 'test-suite.yaml', variableGroup: '{project}-{env}-secrets', secretNames: ['APP_PASSWORD', 'API_TOKEN'] };

test('the template: its parameters and the stages its condition runs', () => {
    assert.deepEqual(readTemplate(STAGE), { parameters: ['poolName', 'stageToRun', 'repositoryName', 'workingDirectory', 'suiteConfig', 'targetEnv', 'suiteMode', 'tags', 'emailTo'], stages: ['SIT', 'UAT'] });
    assert.equal(readTemplate('parameters: []\nstages: []\n').stages, null);
    assert.throws(() => readTemplate('parameters: [\n'), /not valid YAML/);
});

test('a pipeline that uses the template: only declared parameters, secrets when the template takes them', () => {
    const t = { ...DEFAULT_TEMPLATE, pool: 'Default', agentName: 'BUILD-01', emailTo: 'team@example.test' };
    const old = templatePipeline({ ...base, template: t, info: readTemplate(STAGE) });
    assert.deepEqual(old.left, ['agentName', 'secretsVariableGroup', 'secretNames'], 'not declared: left out (an unknown parameter fails the pipeline)');
    assert.ok(old.warnings.some((w) => /takes no secrets.*APP_PASSWORD, API_TOKEN/.test(w)));
    const y = templatePipeline({ ...base, tags: '@smoke', template: t, info: readTemplate(WITH_SECRETS) });
    assert.deepEqual(y.left, ['agentName']);
    const doc = parse(y.yaml);
    assert.deepEqual(doc.resources.repositories.map((r: { repository: string; name: string; ref: string }) => [r.repository, r.name, r.ref]), [['ado-playwright-shared', 'ado-playwright-shared', 'main'], ['automationRepo', 'orders-tests', 'main']], 'the aliases the templates check out');
    assert.equal(doc.stages[0].template, 'yaml/stages/test.yml@ado-playwright-shared');
    const p = doc.stages[0].parameters;
    assert.deepEqual([p.stageToRun, p.targetEnv, p.poolName, p.repositoryName, p.suiteConfig, p.emailTo], ['${{ parameters.environment }}', '${{ parameters.environment }}', 'Default', 'orders-tests', 'test-suite.yaml', 'team@example.test']);
    assert.equal(p.secretsVariableGroup, 'orders-${{ parameters.environment }}-secrets', 'the group of the chosen environment');
    assert.deepEqual(p.secretNames, ['APP_PASSWORD', 'API_TOKEN']);
    assert.deepEqual(doc.parameters.map((x: { name: string; default: string; values: string[] }) => [x.name, x.default, x.values]), [['environment', 'sit', ['sit', 'uat']], ['suiteMode', 'all', ['all', 'api-only', 'ui-only']], ['tags', '@smoke', ['none', '@smoke', '@regression']]]);
    assert.ok(!y.yaml.includes("- ''"), 'Azure DevOps refuses an empty choice');
    assert.deepEqual(y.warnings, ['The template has no "agentName" parameter: left out.'], 'a value given that this template cannot take is said');
    // An environment the template's stages do not include: said, not silently skipped.
    const dev = templatePipeline({ ...base, envs: ['dev', 'sit'], template: DEFAULT_TEMPLATE, info: readTemplate(WITH_SECRETS) });
    assert.ok(dev.warnings.some((w) => /for dev the test stage would be skipped/.test(w)), dev.warnings.join(' | '));
    // Not read from Azure DevOps: the usual parameters, with a note.
    const blind = templatePipeline({ ...base, template: DEFAULT_TEMPLATE, info: { parameters: null, stages: null } });
    assert.ok(blind.passed.includes('secretNames') && blind.warnings.some((w) => /could not be read/.test(w)));
    // No secrets: no group, no names.
    const none = parse(templatePipeline({ ...base, secretNames: [], template: DEFAULT_TEMPLATE, info: readTemplate(WITH_SECRETS) }).yaml);
    assert.equal(none.stages[0].parameters.secretsVariableGroup, undefined);
    assert.throws(() => templatePipeline({ ...base, repoName: 'a b', template: DEFAULT_TEMPLATE, info: readTemplate(STAGE) }), /repository name/);
    assert.throws(() => templatePipeline({ ...base, template: { ...DEFAULT_TEMPLATE, path: '../x.yml' }, info: readTemplate(STAGE) }), /template path/);
});

test('the suite file: one that runs the project, else a new one; the repository name; settings kept when writing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tplpipe-'));
    try {
        fs.mkdirSync(path.join(dir, 'test', 'orders', 'features'), { recursive: true });
        const fresh = suiteFor(dir, 'orders');
        assert.deepEqual([fresh.file, fresh.exists], ['test-suite.yaml', false]);
        const s = parse(fresh.text!);
        assert.deepEqual(s.projects, [{ name: 'orders', type: 'hybrid', project: 'orders', features: 'test/orders/features', enabled: true }]);
        assert.equal(s.defaults.environment, undefined, 'the pipeline gives the environment');
        fs.writeFileSync(path.join(dir, 'test-suite.yaml'), 'version: "1.0"\nprojects:\n  - name: Billing\n    project: billing\n    features: test/billing\n');
        assert.equal(suiteFor(dir, 'orders').file, 'test-suite-orders.yaml', 'another team\'s suite is not changed');
        assert.deepEqual(suiteFor(dir, 'billing'), { file: 'test-suite.yaml', exists: true });
        assert.equal(repoNameOf('https://dev.azure.com/org/proj/_git/orders%20tests', dir), 'orders tests');
        assert.equal(repoNameOf(null, dir), path.basename(dir));
        writePipelineSettings(dir, { variableGroup: '{project}-{env}-vars' });
        writePipelineSettings(dir, { template: { ...DEFAULT_TEMPLATE, pool: 'Default' } });
        writePipelineSettings(dir, { variableGroup: 'shared-secrets' });
        assert.deepEqual(readPipelineSettings(dir), { variableGroup: 'shared-secrets', template: { ...DEFAULT_TEMPLATE, pool: 'Default' } }, 'each save keeps the other settings');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
