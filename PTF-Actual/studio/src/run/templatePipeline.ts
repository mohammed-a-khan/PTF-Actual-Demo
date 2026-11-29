/**
 * A test pipeline that uses the team's shared pipeline template (ado-playwright-shared) instead of its own steps:
 * the template is referenced, never copied, so a change to it reaches every project.
 *
 *   resources: the template repository (alias ado-playwright-shared) and this test repository (alias
 *              automationRepo): the templates check both out by these names.
 *   stages:    - template: <path>@ado-playwright-shared with its parameters.
 *
 * Templates differ between teams (and versions): an unknown parameter fails the pipeline, so only the parameters
 * the template declares are passed when its text is known (read from Azure DevOps). The stage names its condition
 * accepts are read too: an environment outside them would make the test stage skip silently.
 *
 * The template runs a suite file (npx cs-playwright-test --suite=multi-project --suite-config=<file>); a project
 * without one gets a one-project suite (no fixed environment: the pipeline's environment applies).
 */
import * as fs from 'fs';
import * as path from 'path';
import { parse } from 'yaml';
import { UserError } from '../core/errors';

export interface TemplateSettings {
    /** The Azure DevOps repository holding the templates. */
    repository: string;
    /** Its branch or tag. */
    ref: string;
    /** The stage template in it. */
    path: string;
    pool?: string;
    /** One agent of the pool (the template's agentName, where it has one). */
    agentName?: string;
    nodeVersion?: string;
    emailTo?: string;
}
export const DEFAULT_TEMPLATE: TemplateSettings = { repository: 'ado-playwright-shared', ref: 'main', path: 'yaml/stages/test.yml' };

/** What is known of the template: its parameters and the stages its condition accepts (null: not read). */
export interface TemplateInfo { parameters: string[] | null; stages: string[] | null }

/** The parameters a template declares, and the stage names its condition compares stageToRun with. */
export function readTemplate(text: string): TemplateInfo {
    let doc: unknown;
    try { doc = parse(text); } catch (e) { throw new UserError(`The template is not valid YAML: ${(e as Error).message.split('\n')[0]}`); }
    const params = (doc && typeof doc === 'object' && Array.isArray((doc as Record<string, unknown>).parameters)) ? ((doc as Record<string, unknown>).parameters as Array<Record<string, unknown>>).map((p) => String(p?.name ?? '')).filter(Boolean) : [];
    const stages = [...text.matchAll(/eq\(\s*'\$\{\{\s*parameters\.stageToRun\s*\}\}'\s*,\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
    return { parameters: params, stages: stages.length ? [...new Set(stages)] : null };
}

export interface TemplatePipelineOptions {
    name: string;
    project: string;
    envs: string[];
    /** The test repository's name in Azure DevOps. */
    repoName: string;
    branch?: string;
    suiteConfig: string;
    tags?: string;
    schedule?: string;
    prValidation?: boolean;
    /** The variable group per environment: {project} and {env} filled in. */
    variableGroup?: string;
    secretNames: string[];
    template: TemplateSettings;
    info: TemplateInfo;
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function templatePipeline(o: TemplatePipelineOptions): { yaml: string; warnings: string[]; passed: string[]; left: string[] } {
    if (!o.envs.length) throw new UserError('Choose at least one environment.');
    if (!/^[\w.-]{1,100}$/.test(o.repoName)) throw new UserError('The test repository name: letters, digits, - _ and . (its name in Azure DevOps).');
    if (!/^[\w.-]{1,100}$/.test(o.template.repository)) throw new UserError('The template repository name: letters, digits, - _ and .');
    if (!/^[\w./-]{1,200}\.ya?ml$/.test(o.template.path) || o.template.path.includes('..')) throw new UserError('The template path: a .yml file in the template repository, e.g. yaml/stages/test.yml.');
    if (!/^[\w./-]{1,100}$/.test(o.template.ref)) throw new UserError('The template branch: e.g. main.');
    if (o.schedule && !/^[\d*/,\- ]+$/.test(o.schedule)) throw new UserError('Schedule: a cron line, e.g. 0 2 * * 1-5.');
    const warnings: string[] = [];
    const env = '${{ parameters.environment }}';
    const group = o.variableGroup && o.secretNames.length ? o.variableGroup.replace(/\{project\}/g, o.project).replace(/\{env\}/g, env) : '';
    // Every parameter the Studio can fill, in the template's usual order; only the declared ones are passed.
    const wanted: Array<[string, string | string[]]> = [
        ['stageToRun', env],
        ['poolName', o.template.pool ?? ''],
        ['agentName', o.template.agentName ?? ''],
        ['nodeVersion', o.template.nodeVersion ?? ''],
        ['repositoryName', o.repoName],
        ['workingDirectory', '.'],
        ['suiteConfig', o.suiteConfig],
        ['targetEnv', env],
        ['suiteMode', '${{ parameters.suiteMode }}'],
        ['tags', '${{ parameters.tags }}'],
        ['emailTo', o.template.emailTo ?? ''],
        ['secretsVariableGroup', group],
        ['secretNames', o.secretNames.filter((n) => NAME_RE.test(n))],
    ];
    const declared = o.info.parameters;
    const passed: string[] = [], left: string[] = [];
    const lines: string[] = [];
    for (const [k, v] of wanted) {
        const empty = Array.isArray(v) ? v.length === 0 : v === '';
        if (empty) continue;
        if (declared && !declared.includes(k)) { left.push(k); continue; }
        passed.push(k);
        if (Array.isArray(v)) lines.push(`    ${k}:`, ...v.map((n) => `    - ${n}`));
        else lines.push(`    ${k}: ${v.startsWith('${{') ? v : q(v)}`);
    }
    if (declared === null) warnings.push(`The template could not be read: the usual parameters are passed. If Azure DevOps reports an unexpected parameter, remove that line.`);
    if (left.includes('secretsVariableGroup') || left.includes('secretNames')) warnings.push(`This version of the template takes no secrets (secretsVariableGroup / secretNames): ${o.secretNames.join(', ')} will not reach the tests. Update the template (two optional parameters), then write the pipeline again.`);
    for (const k of left.filter((x) => !['secretsVariableGroup', 'secretNames'].includes(x))) warnings.push(`The template has no "${k}" parameter: left out.`);
    if (o.info.stages) {
        const ok = new Set(o.info.stages.map((s) => s.toLowerCase()));
        const skipped = o.envs.filter((e) => !ok.has(e.toLowerCase()));
        if (skipped.length) warnings.push(`The template runs the tests only for the stages ${o.info.stages.join(', ')}: for ${skipped.join(', ')} the test stage would be skipped. Name the environments like the stages (Environments → New environment), or ask for the template to accept them.`);
    }
    const branch = o.branch || 'main';
    // Azure DevOps refuses an empty choice: "none" is the templates' word for no tag filter.
    const tagValues = [...new Set(['none', ...(o.tags ? [o.tags] : []), '@smoke', '@regression'])];
    const yaml = [
        `# ${o.name}: the ${o.project} tests, run by the team's shared pipeline template`,
        `# (${o.template.path} in ${o.template.repository}). Made with CS Test Studio.`,
        'trigger: none',
        o.prValidation ? `pr:\n  branches:\n    include:\n    - ${branch}` : 'pr: none',
        ...(o.schedule ? [`schedules:\n- cron: ${q(o.schedule)}\n  displayName: ${q(`${o.name} (scheduled)`)}\n  branches:\n    include:\n    - ${branch}\n  always: true`] : []),
        '',
        'parameters:',
        '- name: environment',
        '  displayName: Environment',
        '  type: string',
        `  default: ${o.envs[0]}`,
        `  values: [${o.envs.join(', ')}]`,
        '- name: suiteMode',
        '  displayName: Suite mode',
        '  type: string',
        '  default: all',
        '  values: [all, api-only, ui-only]',
        '- name: tags',
        '  displayName: Tags (optional)',
        '  type: string',
        `  default: ${q(o.tags || 'none')}`,
        '  values:',
        ...tagValues.map((t) => `  - ${q(t)}`),
        '',
        'resources:',
        '  repositories:',
        '  # The team\'s pipeline templates (the templates check it out by this alias).',
        '  - repository: ado-playwright-shared',
        `    name: ${o.template.repository}`,
        '    type: git',
        `    ref: ${o.template.ref}`,
        '  # These tests (checked out by the templates as automationRepo).',
        '  - repository: automationRepo',
        `    name: ${o.repoName}`,
        '    type: git',
        `    ref: ${branch}`,
        '',
        'stages:',
        `- template: ${o.template.path}@ado-playwright-shared`,
        '  parameters:',
        ...lines,
        '',
    ].join('\n');
    return { yaml, warnings, passed, left };
}

/** The suite file for a project: an existing one that runs it, else a new one (test-suite.yaml, or test-suite-<project>.yaml beside another). */
export function suiteFor(repoRoot: string, project: string): { file: string; exists: boolean; text?: string } {
    const has = (f: string) => {
        try {
            const d = parse(fs.readFileSync(path.join(repoRoot, f), 'utf8')) as { projects?: Array<{ project?: string; enabled?: boolean }> };
            return Array.isArray(d?.projects) && d.projects.some((p) => p?.project === project && p.enabled !== false);
        } catch { return false; }
    };
    const files = (() => { try { return fs.readdirSync(repoRoot).filter((f) => /^test-suite.*\.ya?ml$/.test(f)).sort(); } catch { return []; } })();
    const own = `test-suite-${project}.yaml`;
    for (const f of [own, 'test-suite.yaml', ...files]) if (files.includes(f) && has(f)) return { file: f, exists: true };
    const file = files.includes('test-suite.yaml') ? own : 'test-suite.yaml';
    return { file, exists: false, text: suiteText(project, repoRoot) };
}

function suiteText(project: string, repoRoot: string): string {
    const features = fs.existsSync(path.join(repoRoot, 'test', project, 'features')) ? `test/${project}/features` : `test/${project}`;
    return [
        '# The suite the pipeline runs: npx cs-playwright-test --suite=multi-project --suite-config=<this file>.',
        '# The environment comes from the pipeline (--environment); add more projects below to run them together.',
        'version: "1.0"',
        `name: ${JSON.stringify(`${project} tests`)}`,
        'defaults:',
        '  headless: true',
        '  browser: chromium',
        '  parallel: 1',
        '  retry: 0',
        'execution:',
        '  mode: sequential',
        '  stopOnFailure: false',
        'reporting:',
        '  consolidated: true',
        '  formats:',
        '    - html',
        '    - json',
        'projects:',
        `  - name: ${project}`,
        '    type: hybrid',
        `    project: ${project}`,
        `    features: ${features}`,
        '    enabled: true',
        '',
    ].join('\n');
}

/** The test repository's name in Azure DevOps, from the origin remote (…/_git/<name>), else the folder's name. */
export function repoNameOf(remoteUrl: string | null, repoRoot: string): string {
    const m = remoteUrl ? /\/_git\/([^/?#]+)/.exec(remoteUrl) : null;
    return decodeURIComponent(m?.[1] ?? path.basename(repoRoot)).replace(/\.git$/, '');
}
