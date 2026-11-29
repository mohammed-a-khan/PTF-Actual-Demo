import React from 'react';
import { Alert, App, Badge, Button, Collapse, Drawer, Dropdown, Empty, Form, Input, List, Modal, Popover, Radio, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import { DiffOutlined, DownOutlined, EditOutlined, SearchOutlined, LockOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { api, EffectiveEntry, Problem, ResolveResult } from '../api';
import { errText, filesChanged, useStudio } from '../state';
import { NewProjectWizard } from '../components/NewProjectWizard';
import { askStaleSave, useRouteTab } from '../datagit-common';
import { datagitApi } from '../datagit-api';

const SEV_COLOR = { error: 'red', warning: 'gold', info: 'default' } as const;

/**
 * Where a setting applies, from the file it is in (the framework's layers, most specific first):
 *   config/<project>/environments/<env>.env   this project, this environment
 *   config/<project>/common/…                 this project, every environment
 *   config/common/environments/<env>.env      every project, this environment
 *   config/global.env, config/common/…        every project, every environment
 *   environment variables, secret store, command line: this computer / this run
 */
export type ScopeKey = 'env' | 'project' | 'shared-env' | 'shared' | 'run';
export const SCOPE_ORDER: ScopeKey[] = ['env', 'project', 'shared-env', 'shared', 'run'];
export function scopeOfSource(source: string, project: string, env: string): ScopeKey {
    const s = source.replace(/\\/g, '/');
    if (!s.startsWith('config/')) return 'run';
    if (s === `config/${project}/environments/${env}.env` || s.startsWith(`config/${project}/environments/`)) return 'env';
    if (s.startsWith(`config/${project}/`)) return 'project';
    if (s.startsWith('config/common/environments/')) return 'shared-env';
    return 'shared';
}
export const scopeLabel = (k: ScopeKey, project: string, env: string) => ({
    env: `${project} · ${env} only`, project: `${project} · every environment`, 'shared-env': `Every project · ${env} only`, shared: 'Every project · every environment', run: 'This computer / this run',
}[k]);
/** The file a new setting goes in for each place it can apply. */
export const scopeFile = (k: Exclude<ScopeKey, 'run'>, project: string, env: string) => ({
    env: `config/${project}/environments/${env}.env`, project: `config/${project}/common/common.env`, 'shared-env': `config/common/environments/${env}.env`, shared: 'config/global.env',
}[k]);

/** File the user most likely wants to change for a key: where it currently wins, else the environment file. */
function defaultTarget(e: EffectiveEntry | null, project: string, env: string) {
    const f = e ? definedIn(e) : null;
    return f ?? `config/${project}/environments/${env}.env`;
}
/** The configuration file that defines a setting: where it wins, or the file under a value given at run time (the secret store, an environment variable). */
export function definedIn(e: EffectiveEntry): string | null {
    if (e.from.source.startsWith('config/')) return e.from.source;
    return e.overrides.find((o) => o.source.startsWith('config/'))?.source ?? null;
}

/** Why the server would refuse this setting name (the framework's rule), or null. */
export function settingNameProblem(raw: string): string | null {
    const k = raw.trim();
    if (!raw) return null;
    if (!k) return 'Give the setting a name, for example BASE_URL.';
    if (k.length > 200) return `At most 200 characters (this one has ${k.length}).`;
    if (/\s/.test(k)) return 'No spaces: use _ (for example BASE_URL).';
    if (!/^[A-Za-z_]/.test(k)) return 'Start with a Latin letter or _ (for example BASE_URL).';
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k)) return 'Only Latin letters, digits, _ . and - (for example BASE_URL).';
    return null;
}
const secretNameProblem = (n: string): string | null => (!n ? null : /^[A-Z][A-Z0-9_]{0,63}$/.test(n) ? null : 'Capital letters, digits and _, starting with a letter (at most 64).');

function EditModal({ project, env, entry, keyName, existing = [], target, onClose, onSaved }: { project: string; env: string; entry: EffectiveEntry | null; keyName?: string; existing?: EffectiveEntry[]; /** Where a new setting goes (the section it was added from). */ target?: string; onClose: () => void; onSaved: () => void }) {
    const { message, modal } = App.useApp();
    const [key, setKey] = React.useState(entry?.key ?? keyName ?? '');
    const sensitiveGuess = /(PASSWORD|PASSWD|PWD|PASSPHRASE|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|_PAT|CREDENTIALS?)(_?\d+)?$/i.test(key);
    const [mode, setMode] = React.useState<'value' | 'secret'>(sensitiveGuess ? 'secret' : 'value');
    const [file, setFile] = React.useState(entry ? defaultTarget(entry, project, env) : target ?? defaultTarget(null, project, env));
    const [value, setValue] = React.useState(entry && !entry.sensitive ? (entry.from.raw ?? '') : '');
    // Reuse the name the file already refers to ({env:NAME}); otherwise suggest one from the key.
    const existingRef = entry ? /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(entry.from.raw)?.[1] : undefined;
    const nameFromKey = (k: string) => k.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    const [secretName, setSecretName] = React.useState(existingRef ?? (key ? nameFromKey(key) : ''));
    // A new setting: the secret name follows the setting name until the person types their own.
    const [nameTyped, setNameTyped] = React.useState(!!existingRef);
    React.useEffect(() => { if (!nameTyped) setSecretName(key ? nameFromKey(key) : ''); }, [key, nameTyped]);
    const [busy, setBusy] = React.useState(false);
    // "Keep editing" after a refusal: the next Save goes over what the file holds now.
    const [force, setForce] = React.useState(false);
    React.useEffect(() => { if (sensitiveGuess) setMode('secret'); }, [sensitiveGuess]);

    // Where it applies, said as project and environment (the file under it): most specific first.
    const files = React.useMemo(() => {
        const s = new Set<string>((['env', 'project', 'shared-env', 'shared'] as const).map((k) => scopeFile(k, project, env)));
        if (target) s.add(target);
        if (entry) { if (entry.from.source.startsWith('config/')) s.add(entry.from.source); entry.overrides.forEach((o) => o.source.startsWith('config/') && s.add(o.source)); }
        return [...s].sort((a, b) => SCOPE_ORDER.indexOf(scopeOfSource(a, project, env)) - SCOPE_ORDER.indexOf(scopeOfSource(b, project, env)))
            .map((f) => ({ value: f, label: <Space size={6}><span>{scopeLabel(scopeOfSource(f, project, env), project, env)}</span><Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>{f}</Typography.Text></Space>, search: `${scopeLabel(scopeOfSource(f, project, env), project, env)} ${f}` }));
    }, [entry, project, env, target]);
    const fileScope = scopeOfSource(file, project, env);

    const keyProblem = entry ? null : settingNameProblem(key);
    const nameProblem = mode === 'secret' ? secretNameProblem(secretName) : null;
    const canSave = !!key.trim() && !!file && !keyProblem && !(mode === 'secret' && (!secretName || !value || nameProblem));
    const save = async (confirmed = false, overwrite = false): Promise<void> => {
        if (!canSave || (busy && !overwrite)) return;
        // A new setting whose name is set already: say where, and replace or override only when asked.
        const there = !entry && existing.find((x) => x.key === key.trim());
        const caseTwin = !entry && !there && existing.find((x) => x.key.toLowerCase() === key.trim().toLowerCase());
        if (caseTwin && !confirmed) {
            modal.confirm({ title: `${caseTwin.key} is set already`, okText: 'Add anyway', cancelText: 'Cancel',
                content: `${key.trim()} differs from ${caseTwin.key} only in upper and lower case. On Windows they are the same setting; on Linux build agents they are two. Use ${caseTwin.key} (Change) unless you mean a separate setting.`,
                onOk: () => save(true) });
            return;
        }
        if (there && !confirmed) {
            const same = [there.from, ...there.overrides].some((d) => d.source === file);
            modal.confirm({ title: `${there.key} is set already`, okText: same ? 'Replace' : 'Save', okButtonProps: same ? { danger: true } : {},
                content: same ? `${file} already has ${there.key}. Replace its value?` : `${there.key} comes from ${there.from.source} now. Saving it in ${file} ${file.includes('/environments/') ? 'overrides it for this environment' : 'adds another definition'}.`,
                onOk: () => save(true) });
            return;
        }
        setBusy(true);
        const key2 = key.trim();
        // What this screen showed for the setting in that file (null: not set there). The file holding something else
        // now (another tab, someone else) → the save is refused and asked about, never silently replaced.
        const shown = entry ?? existing.find((x) => x.key === key2);
        const was = shown ? ([shown.from, ...shown.overrides].find((d) => d.source === file)?.raw ?? null) : null;
        const go = force || overwrite;
        try {
            if (mode === 'secret') {
                const r = await datagitApi.envSecret({ file, key: key2, secretName, value, env, was, ...(go ? { force: true } : {}) });
                message.success(`${key} now uses ${r.reference}; the value is in your secret store`);
            } else {
                await datagitApi.envSet(file, key2, value, was, go);
                message.success(`${key} saved in ${file}`);
            }
            filesChanged();
            onSaved();
        } catch (e) {
            askStaleSave({ message, modal }, e, `${key2} in ${file}`, {
                reload: onSaved,
                overwrite: () => { setBusy(false); return save(true, true); },
                keep: () => setForce(true),
            });
        }
        finally { setBusy(false); }
    };

    return (
        <Modal open title={entry ? `Change ${entry.key}` : 'Add a setting'} onCancel={onClose} onOk={() => void save()} okText="Save" confirmLoading={busy}
            footer={(_, { OkBtn, CancelBtn }) => <>
                {entry && entry.from.source.startsWith('config/') && <Button danger style={{ float: 'left' }} onClick={() => modal.confirm({
                    title: `Delete ${entry.key} from ${entry.from.source}?`, okText: 'Delete', okButtonProps: { danger: true },
                    content: entry.overrides.length ? `Then ${entry.overrides[entry.overrides.length - 1].source} gives its value.` : 'Nothing else sets it: tests that read it get no value.',
                    onOk: async () => {
                        const del = async (force: boolean) => { await datagitApi.envRemove(entry.from.source, entry.key, entry.from.raw, force); filesChanged(); message.success(`Deleted ${entry.key} from ${entry.from.source}`); onSaved(); };
                        try { await del(false); }
                        catch (e) { askStaleSave({ message, modal }, e, `${entry.key} in ${entry.from.source}`, { reload: onSaved, overwrite: () => del(true).catch((x) => message.error(errText(x))), keep: () => undefined, keepOverwrites: false }); }
                    },
                })}>Delete</Button>}
                <CancelBtn /><OkBtn />
            </>}
            okButtonProps={{ disabled: !canSave }} width={620}>
            <Form layout="vertical">
                {!entry && <Form.Item label="Setting name" htmlFor="cs-environments-setting-name" validateStatus={keyProblem ? 'error' : undefined} help={keyProblem ?? 'Latin letters, digits, _ . and -, for example BASE_URL'}><Input id="cs-environments-setting-name" value={key} onChange={(e) => setKey(e.target.value)} onPressEnter={() => void save()} placeholder="BASE_URL" /></Form.Item>}
                <Form.Item label="Applies to" htmlFor="cs-environments-file" help="A setting for one project or one environment wins over a wider one (the list goes from narrowest to widest).">
                    <Select id="cs-environments-file" value={file} onChange={setFile} options={files} showSearch optionFilterProp="search" />
                </Form.Item>
                <Form.Item label="What kind of value?">
                    <Radio.Group value={mode} onChange={(e) => setMode(e.target.value)}>
                        <Radio.Button value="value">Normal value</Radio.Button>
                        <Radio.Button value="secret"><LockOutlined /> Secret (password, token…)</Radio.Button>
                    </Radio.Group>
                </Form.Item>
                {mode === 'value' ? (
                    <Form.Item label="Value" htmlFor="cs-environments-value"><Input id="cs-environments-value" value={value} onChange={(e) => setValue(e.target.value)} className="mono" /></Form.Item>
                ) : (
                    <>
                        <Form.Item label="Secret value" htmlFor="cs-environments-secret-value" help={`Encrypted on this computer, kept for ${fileScope === 'env' ? `${project} in ${env}` : fileScope === 'project' ? `${project} in every environment` : fileScope === 'shared-env' ? `every project in ${env}` : 'every project and environment'}. It is never written to the file.`}>
                            <Input.Password id="cs-environments-secret-value" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="new-password" />
                        </Form.Item>
                        <Form.Item label="Secret name" htmlFor="cs-environments-secret-name" validateStatus={nameProblem ? 'error' : undefined} help={nameProblem ?? <>The file will contain <Typography.Text code>{`${key || 'KEY'}={env:${secretName || 'NAME'}}`}</Typography.Text>. In ADO pipelines the same name comes from the environment&apos;s secret variables.</>}>
                            <Input id="cs-environments-secret-name" value={secretName} onChange={(e) => { setNameTyped(true); setSecretName(e.target.value.toUpperCase()); }} className="mono" />
                        </Form.Item>
                    </>
                )}
            </Form>
        </Modal>
    );
}

function Provenance({ e }: { e: EffectiveEntry }) {
    const chain = [...e.overrides, e.from];
    return (
        <div style={{ maxWidth: 520 }}>
            <Typography.Text strong>Where {e.key} comes from (last one wins)</Typography.Text>
            <List size="small" dataSource={chain.map((d, i) => ({ d, win: i === chain.length - 1 }))} renderItem={({ d, win }) => (
                <List.Item style={{ opacity: win ? 1 : .6 }}>
                    <Space direction="vertical" size={0}>
                        <Typography.Text className="mono" strong={win}>{d.source}{d.line ? `:${d.line}` : ''} {win && <Tag color="green">used</Tag>}</Typography.Text>
                        <Typography.Text type="secondary" className="mono">{d.raw || '(empty)'}</Typography.Text>
                    </Space>
                </List.Item>
            )} />
        </div>
    );
}

const ENV_TABS = ['settings', 'problems', 'files'] as const;
type EnvTab = typeof ENV_TABS[number];

export function Environments() {
    const { message } = App.useApp();
    const { env: disc, refresh: refreshStudio } = useStudio();
    const projects = disc?.projects ?? [];
    // The list of things to fix can be long: shown on demand (remembered), the count always.
    // The tab is in the address (#/env/files): Back and Forward move between tabs, a link opens one.
    const [tab, setTab] = useRouteTab<EnvTab>('env', 'environments', ENV_TABS, 'settings', { setting: 'settings', values: 'settings', problem: 'problems', issues: 'problems', file: 'files' });
    const [project, setProject] = React.useState<string>('');
    const [env, setEnv] = React.useState<string>('');
    const [data, setData] = React.useState<ResolveResult | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [filter, setFilter] = React.useState('');
    // Sections the person closed (the wide "every project" one starts closed: it holds the framework's defaults).
    const [closed, setClosed] = React.useState<string[]>(['shared', 'run']);
    const [editing, setEditing] = React.useState<{ entry: EffectiveEntry | null; key?: string; target?: string } | null>(null);
    const [compare, setCompare] = React.useState<string | null>(null);
    const [diffRows, setDiffRows] = React.useState<Array<{ key: string; a?: string; b?: string; aFrom?: string; bFrom?: string }>>([]);
    const [creating, setCreating] = React.useState(false);
    const [creatingBusy, setCreatingBusy] = React.useState(false);
    const [newProject, setNewProject] = React.useState(false);
    const [newEnv, setNewEnv] = React.useState({ name: '', copyFrom: '' });

    React.useEffect(() => { if (!project && projects.length) setProject(projects[0]); }, [projects, project]);
    const envs = project ? (disc?.environments[project] ?? []) : [];
    const envChoices = envs.length ? envs : ['dev'];
    React.useEffect(() => { if (project && (!env || !envChoices.includes(env))) setEnv(envChoices[0]); }, [project, envChoices.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

    const load = React.useCallback(async () => {
        if (!project || !env) return;
        setLoading(true);
        try { setData(await api.envResolve(project, env)); } catch (e) { message.error(errText(e)); }
        finally { setLoading(false); }
    }, [project, env, message]);
    React.useEffect(() => { void load(); }, [load]);

    React.useEffect(() => {
        if (!compare || !project || !env) return;
        api.envCompare(project, env, compare).then((r) => setDiffRows(r.differences)).catch((e) => message.error(errText(e)));
    }, [compare, project, env, message]);

    if (projects.length === 0) {
        // A new repository: the first project is made here (its settings, environments and test folders).
        return <>
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 80 }} description={<>No project yet.<br /><Typography.Text type="secondary">A project has its settings in <Typography.Text code>config/&lt;project&gt;/</Typography.Text>, one file per environment, and its tests in <Typography.Text code>test/&lt;project&gt;/</Typography.Text>.</Typography.Text></>}>
                <Button type="primary" icon={<PlusOutlined />} onClick={() => setNewProject(true)}>Create the first project</Button>
            </Empty>
            <NewProjectWizard open={newProject} onClose={() => setNewProject(false)} onCreated={async (slug, first) => { await refreshStudio(); setProject(slug); setEnv(first); }} />
        </>;
    }

    const q = filter.trim().toLowerCase();
    const rows = (data?.entries ?? []).filter((e) => !q || e.key.toLowerCase().includes(q) || e.value.toLowerCase().includes(q));
    // Each setting under where it applies (the file whose value wins): this environment, this project, every project, this run.
    const sections = SCOPE_ORDER.map((k) => ({ key: k, rows: rows.filter((e) => scopeOfSource(definedIn(e) ?? e.from.source, project, env) === k) }))
        .filter((g) => g.rows.length || g.key === 'env' || g.key === 'project');
    const problems = data?.problems.filter((p) => p.severity !== 'info') ?? [];

    const envNameOk = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(newEnv.name) && !envs.includes(newEnv.name);
    const createEnv = async () => {
        if (!envNameOk || creatingBusy) return;
        setCreatingBusy(true);
        try {
            const r = await api.envCreate(project, newEnv.name, newEnv.copyFrom || undefined);
            message.success(`Created ${r.file}${r.secretKeys.length ? ` — set ${r.secretKeys.length} secret(s) for it` : ''}`);
            setCreating(false); await refreshStudio(); setEnv(newEnv.name);
        } catch (e) { message.error(errText(e)); }
        finally { setCreatingBusy(false); }
    };
    const fixProblem = (p: Problem) => {
        const entry = data?.entries.find((e) => e.key === p.key) ?? null;
        setEditing({ entry, key: p.key });
    };

    return (
        <div>
            <div className="dg-toolbar">
                <Select aria-label="Project" value={project} onChange={(v) => { setProject(v); setEnv(''); }} options={projects.map((p) => ({ value: p, label: p }))} style={{ width: 180 }} prefix={<Typography.Text type="secondary">Project</Typography.Text>} />
                <Select aria-label="Environment" value={env} onChange={setEnv} options={envChoices.map((e) => ({ value: e, label: e }))} style={{ width: 170 }} prefix={<Typography.Text type="secondary">Env</Typography.Text>} />
                <Tooltip title="Read the settings again"><Button aria-label="Read the settings again" icon={<ReloadOutlined />} loading={loading} onClick={load} /></Tooltip>
                <Tooltip title={envChoices.length < 2 ? 'Only one environment: nothing to compare with' : `Compare ${env} with another environment`}><Button icon={<DiffOutlined />} disabled={envChoices.length < 2} onClick={() => setCompare(envChoices.find((e) => e !== env) ?? null)}>Compare…</Button></Tooltip>
                <span className="dg-spacer" />
                <Dropdown menu={{ items: [{ key: 'env', label: `New environment for ${project}` }, { key: 'project', label: 'New project' }], onClick: ({ key }) => {
                    if (key === 'env') { setNewEnv({ name: '', copyFrom: envs.includes(env) ? env : '' }); setCreating(true); } else setNewProject(true);
                } }}><Button icon={<PlusOutlined />}>New <DownOutlined /></Button></Dropdown>
                <Button type="primary" icon={<PlusOutlined />} onClick={() => setEditing({ entry: null })}>Add setting</Button>
            </div>

            {problems.length > 0 && tab === 'settings' && <Alert type={problems.some((p) => p.severity === 'error') ? 'error' : 'warning'} showIcon style={{ marginBottom: 12, padding: '4px 12px' }}
                message={<Space>{`${problems.length} setting${problems.length === 1 ? ' needs' : 's need'} attention in ${project} / ${env}`}
                    <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setTab('problems')}>Show</Button></Space>} />}
            <Tabs size="small" className="dg-tabs" activeKey={tab} onChange={(k) => setTab(k as EnvTab)} items={[
                {
                    key: 'settings', label: `Settings${data ? ` (${rows.length})` : ''}`, children: <>
            <Space wrap style={{ marginBottom: 8 }}>
                <Input allowClear prefix={<SearchOutlined />} placeholder="Find a setting or value" aria-label="Find a setting or value" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 280 }} />
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>{project} / {env}: what a run sees, grouped by where each value is set.</Typography.Text>
            </Space>
            {loading && !data ? <Spin /> : <Collapse size="small" className="env-scopes"
                activeKey={q ? sections.filter((g) => g.rows.length).map((g) => g.key) : sections.map((g) => g.key).filter((k) => !closed.includes(k))}
                onChange={(keys) => { if (!q) { const open = Array.isArray(keys) ? keys : [keys]; setClosed(sections.map((g) => g.key).filter((k) => !open.includes(k))); } }}
                items={sections.map((g) => ({
                    key: g.key,
                    label: <Space size={6} wrap><strong>{scopeLabel(g.key, project, env)}</strong><Tag bordered={false}>{g.rows.length}</Tag>
                        {g.key !== 'run' && <Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>{g.key === 'shared' ? 'config/global.env, config/common' : scopeFile(g.key, project, env)}</Typography.Text>}</Space>,
                    extra: g.key !== 'run' ? <Tooltip title={`Add a setting for ${scopeLabel(g.key, project, env).toLowerCase()}`}><Button size="small" type="text" icon={<PlusOutlined />} aria-label={`Add a setting for ${scopeLabel(g.key, project, env)}`}
                        onClick={(ev) => { ev.stopPropagation(); setEditing({ entry: null, target: scopeFile(g.key as Exclude<ScopeKey, 'run'>, project, env) }); }} /></Tooltip> : undefined,
                    children: g.rows.length === 0 ? <Typography.Text type="secondary">{q ? 'No setting matches here.' : 'Nothing set here.'}</Typography.Text> :
            <Table<EffectiveEntry> className="surface" size="small" rowKey="key" dataSource={g.rows} pagination={{ pageSize: 100, hideOnSinglePage: true, showSizeChanger: false }}
                columns={[
                    { title: 'Setting', dataIndex: 'key', width: 240, render: (k: string, e) => <Space><Typography.Text className="mono" strong>{k}</Typography.Text>{e.sensitive && <Tooltip title="Secret: value hidden"><LockOutlined /></Tooltip>}{!e.from.source.startsWith('config/') && definedIn(e) && <Tooltip title={`Set in ${definedIn(e)}; the value comes from ${e.from.source.replace(/[()]/g, '')} when tests run.`}><Tag bordered={false}>{e.from.source === '(secret store)' ? 'value from secret store' : `value from ${e.from.source.replace(/[()]/g, '')}`}</Tag></Tooltip>}</Space> },
                    { title: 'Value', dataIndex: 'value', ellipsis: true, render: (v: string, e) => (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                            <Typography.Text className="mono" type={e.sensitive ? 'secondary' : undefined} ellipsis={{ tooltip: v }} style={{ minWidth: 0 }}>{v || <Typography.Text type="secondary">(empty)</Typography.Text>}</Typography.Text>
                            {e.runtimePlaceholders && <Tag>set at run time</Tag>}
                            {!e.runtimePlaceholders && /<[^<>\s]+>/.test(e.from.raw ?? '') && <Tooltip title={`The framework reads <…> in a value as a placeholder filled when tests run, so "${e.from.raw}" shows as "${v}". Use the value without < > if it is meant literally.`}><Tag color="gold">placeholder</Tag></Tooltip>}
                        </div>) },
                    { title: 'Comes from', width: '32%', render: (_: unknown, e) => (
                        <Popover content={<Provenance e={e} />} placement="left">
                            <Typography.Text className="mono" style={{ cursor: 'help', overflowWrap: 'break-word', wordBreak: 'normal' }}>{(() => { const parts = e.from.source.split('/'); const last = parts.pop(); return <>{parts.map((part, i) => <React.Fragment key={i}>{part}/<wbr /></React.Fragment>)}<span style={{ whiteSpace: 'nowrap' }}>{last}{e.from.line ? `:${e.from.line}` : ''}</span></>; })()}</Typography.Text>
                            {e.overrides.length > 0 && <Tag style={{ marginLeft: 6 }}>overrides {e.overrides.length}</Tag>}
                        </Popover>) },
                    { title: '', width: 48, render: (_: unknown, e) => <Tooltip title="Change"><Button aria-label="Change" size="small" type="text" icon={<EditOutlined />} onClick={() => setEditing({ entry: e })} /></Tooltip> },
                ]} />,
                }))} />}

                    </>,
                },
                {
                    key: 'problems', label: <span>Needs attention {problems.length > 0 && <Badge count={problems.length} size="small" color={problems.some((p) => p.severity === 'error') ? '#cf222e' : '#d48806'} />}</span>, children: problems.length === 0
                        ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`Nothing needs attention in ${project} / ${env}.`} />
                        : <div className="panel" style={{ padding: '0 12px' }}>
                        <List size="small" aria-label="Settings that need attention" dataSource={problems} renderItem={(p) => (
                            <List.Item actions={p.key ? [<Button key="f" size="small" onClick={() => fixProblem(p)}>{p.code === 'legacy-encrypted-value' || p.code === 'literal-secret-in-config' || p.code === 'missing-env-reference' ? 'Store as secret' : 'Edit'}</Button>] : []}>
                                <Space direction="vertical" size={0}>
                                    <span>{p.severity === 'error' && <Tag bordered={false} color={SEV_COLOR[p.severity]}>error</Tag>}{p.message}</span>
                                    {p.source && <Typography.Text type="secondary" className="mono">{p.source}{p.line ? `:${p.line}` : ''}</Typography.Text>}
                                </Space>
                            </List.Item>
                        )} />
                        </div>,
                },
                {
                    key: 'files', label: `Files${data ? ` (${data.layers.filter((l) => l.exists && l.keys > 0).length})` : ''}`, children: data ? <div className="panel" style={{ padding: 12, maxWidth: 820 }}>
                        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 0 }}>What a run with PROJECT={project} ENVIRONMENT={env} sees, built like the framework does: each file overrides the ones before it.</Typography.Paragraph>
                    {data.layers.filter((l) => l.exists && l.keys > 0).map((l, i) => <div key={l.source} className="mono" style={{ padding: '2px 0' }}>{i + 1}. {l.source} <Typography.Text type="secondary">({l.keys})</Typography.Text></div>)}
                    </div> : <Spin />,
                },
            ]} />

            {editing && <EditModal project={project} env={env} entry={editing.entry} keyName={editing.key} target={editing.target} existing={data?.entries ?? []} onClose={() => setEditing(null)}
                onSaved={() => { setEditing(null); void load(); void refreshStudio(); }} />}

            <Drawer open={!!compare} onClose={() => setCompare(null)} width={820} title={
                <Space>Compare <Tag>{env}</Tag> with
                    <Select aria-label="Compare with environment" size="small" value={compare ?? undefined} onChange={setCompare} options={envChoices.filter((e) => e !== env).map((e) => ({ value: e, label: e }))} style={{ width: 140 }} />
                </Space>}>
                <Table size="small" rowKey="key" dataSource={diffRows} pagination={false}
                    locale={{ emptyText: 'These environments have the same settings.' }}
                    columns={[
                        { title: 'Setting', dataIndex: 'key', render: (k: string) => <Typography.Text className="mono">{k}</Typography.Text> },
                        { title: env, dataIndex: 'a', render: (v?: string) => v === undefined ? <Tag>not set</Tag> : <Typography.Text className="mono">{v}</Typography.Text> },
                        { title: compare ?? '', dataIndex: 'b', render: (v?: string) => v === undefined ? <Tag>not set</Tag> : <Typography.Text className="mono">{v}</Typography.Text> },
                    ]} />
            </Drawer>

            <NewProjectWizard open={newProject} onClose={() => setNewProject(false)} onCreated={async (slug, first) => { await refreshStudio(); setProject(slug); setEnv(first); }} />
            <Modal open={creating} title={`New environment for ${project}`} onCancel={() => setCreating(false)} okText="Create"
                okButtonProps={{ disabled: !envNameOk }} destroyOnClose
                confirmLoading={creatingBusy} onOk={() => void createEnv()}>
                <Form layout="vertical">
                    {(() => {
                        // Why Create is off, said under the name (a file name: letters, digits, - and _).
                        const n = newEnv.name;
                        const why = !n ? null : /\s/.test(n) ? 'No spaces: use - or _ (for example uat-2).' : !/^[A-Za-z0-9]/.test(n) ? 'Start with a letter or a digit.' : !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(n) ? 'Only Latin letters, digits, - and _ (it becomes a file name and the --env value).' : envs.includes(n) ? `${n} exists already.` : null;
                        return <Form.Item label="Name" validateStatus={why ? 'error' : undefined} help={why ?? 'For example sit, uat or perf'} htmlFor="cs-environments-name"><Input id="cs-environments-name" autoFocus value={n} maxLength={40} onPressEnter={() => void createEnv()} onChange={(e) => setNewEnv({ ...newEnv, name: e.target.value })} /></Form.Item>;
                    })()}
                    <Form.Item label="Start from" htmlFor="cs-environments-start-from" help="Settings are copied; secret values are never copied — they become references you fill in.">
                        <Select id="cs-environments-start-from" value={newEnv.copyFrom} onChange={(v) => setNewEnv({ ...newEnv, copyFrom: v })}
                            options={[{ value: '', label: 'Empty file' }, ...envs.map((e) => ({ value: e, label: `Copy of ${e}` }))]} />
                    </Form.Item>
                </Form>
            </Modal>
        </div>
    );
}
