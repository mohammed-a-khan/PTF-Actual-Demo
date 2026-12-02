/**
 * Azure DevOps → Rules: when something happens (a work item moves into a state, an application is deployed, a pull
 * request is opened, a scenario keeps failing), do something (run tests, start a mission, comment, notify) — asking
 * first in the inbox unless the rule runs at once. Rules live in the repository (.cs-studio/rules.json); what fired,
 * and what came of it, is the activity below.
 */
import React from 'react';
import { App, Alert, Button, Drawer, Dropdown, Empty, Form, Input, InputNumber, Popconfirm, Radio, Select, Skeleton, Space, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import { CheckOutlined, CloseOutlined, DeleteOutlined, DownOutlined, EditOutlined, ExperimentOutlined, PlusOutlined, ReloadOutlined, SyncOutlined } from '@ant-design/icons';
import { api, ApiError, RuleActionDef, RuleDef, RuleEventDef, RuleFiringDef, RulesView } from '../api';
import { errText, useStudio } from '../state';
import { navigate } from '../route';
import { ago } from '../format';

const EVENT_LABEL: Record<RuleEventDef['on'], string> = {
    'work-item-state': 'A work item moves into a state',
    deployed: 'An application is deployed to an environment',
    'pull-request': 'A pull request is opened',
    'keeps-failing': 'A scenario keeps failing',
};
const ACTION_LABEL: Record<RuleActionDef['do'], string> = { 'run-tests': 'Run tests', mission: 'Start a mission', comment: 'Comment in Azure DevOps', notify: 'Notify the team', 'ui-check': 'Check the UI for changes' };
const STATUS: Record<RuleFiringDef['status'], { color: string; label: string }> = {
    waiting: { color: 'gold', label: 'Waiting for approval' }, running: { color: 'processing', label: 'Running' }, done: { color: 'success', label: 'Done' },
    failed: { color: 'error', label: 'Failed' }, rejected: { color: 'default', label: 'Rejected' }, skipped: { color: 'default', label: 'Skipped' },
};

export function describeWhen(e: RuleEventDef): string {
    switch (e.on) {
        case 'work-item-state': return `${e.types?.length ? e.types.join(' or ') : 'A work item'} moves to "${e.state}"${e.tag ? ` with tag ${e.tag}` : ''}${e.areaPath ? ` under ${e.areaPath}` : ''}`;
        case 'deployed': return `${e.pipeline} deploys to ${e.environment}`;
        case 'pull-request': return `A pull request is opened${e.repository ? ` in ${e.repository}` : ''}${e.target ? ` into ${e.target}` : ''}`;
        case 'keeps-failing': return `A scenario${e.project ? ` of ${e.project}` : ''} fails ${e.runs} runs in a row`;
    }
}
export function describeThen(a: RuleActionDef, agents: RulesView['agents']): string {
    switch (a.do) {
        case 'run-tests': return `Run ${a.tags || 'all tests'} of ${a.project} on ${a.env}`;
        case 'mission': return `Start "${agents.find((x) => x.key === a.agent)?.title ?? a.agent}"`;
        case 'comment': return `Comment: "${a.text.length > 60 ? `${a.text.slice(0, 59)}…` : a.text}"`;
        case 'notify': return 'Notify the team';
        case 'ui-check': return `Check the UI of ${a.project} on ${a.env}`;
    }
}

/** Ready-made rules for the usual cases (filled in the editor, saved only when the person saves). */
function starters(project: string, env: string): Array<{ key: string; label: string; rule: Omit<RuleDef, 'id'> }> {
    return [
        { key: 'qa', label: 'Story moves to Ready for QA → automate it', rule: { name: 'Story ready for QA: automate it', enabled: true, approval: 'ask', maxPerDay: 5,
            when: { on: 'work-item-state', state: 'Ready for QA', types: ['User Story'] },
            then: [{ do: 'mission', agent: 'automate-story', inputs: { project, env, story: '{workItem}' } }, { do: 'comment', text: 'Test automation has started for this story ({title}).' }] } },
        { key: 'deploy', label: 'App deployed to SIT → run the smoke tests', rule: { name: 'Smoke tests after a SIT deployment', enabled: true, approval: 'auto', maxPerDay: 10,
            when: { on: 'deployed', pipeline: 'deploy', environment: 'SIT' },
            then: [{ do: 'run-tests', project, env: env || 'sit', tags: '@smoke' }, { do: 'notify', text: '{pipeline} {build} is on {env}: smoke tests started.' }] } },
        { key: 'ui', label: 'App deployed to SIT → check the UI for changes', rule: { name: 'UI changes after a SIT deployment', enabled: true, approval: 'auto', maxPerDay: 5,
            when: { on: 'deployed', pipeline: 'deploy', environment: 'SIT' },
            then: [{ do: 'ui-check', project, env: env || 'sit' }, { do: 'notify', text: '{pipeline} {build} is on {env}: UI checked for changes (Tests → UI changes).' }] } },
        { key: 'pr', label: 'App pull request opened → review its tests', rule: { name: 'Review the tests of new pull requests', enabled: true, approval: 'ask', maxPerDay: 10,
            when: { on: 'pull-request', target: 'main' },
            then: [{ do: 'mission', agent: 'review-pr', inputs: { repository: '{repository}', pr: '{pr}' } }] } },
        { key: 'fail', label: 'Scenario fails 3 runs in a row → fix it', rule: { name: 'Fix scenarios that keep failing', enabled: true, approval: 'ask', maxPerDay: 3,
            when: { on: 'keeps-failing', runs: 3 },
            then: [{ do: 'notify', text: '{scenario} ({feature}) has failed {runs} runs in a row.' }, { do: 'mission', agent: 'fix-failing', inputs: { run: '{lastRun}' } }] } },
    ];
}
const slug = (s: string, taken: string[]) => {
    const b = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34) || 'rule';
    let id = b, n = 2;
    while (taken.includes(id)) id = `${b}-${n++}`;
    return id;
};

// ---------------------------------------------------------------- editor
function RuleEditor({ view, rule, isNew, onClose, onSave }: { view: RulesView; rule: RuleDef; isNew: boolean; onClose: () => void; onSave: (r: RuleDef) => Promise<void> }) {
    const { env: disc } = useStudio();
    const { message } = App.useApp();
    const [r, setR] = React.useState<RuleDef>(rule);
    const [saving, setSaving] = React.useState(false);
    const [preview, setPreview] = React.useState<{ busy?: boolean; error?: string; matches?: Array<{ title: string; url?: string }>; total?: number } | null>(null);
    const projects = disc?.projects ?? [];
    const envsOf = (p: string) => disc?.environments[p] ?? disc?.commonEnvironments ?? [];
    const vars = view.events[r.when.on] ?? [];
    const setWhen = (w: Partial<RuleEventDef>) => setR((x) => ({ ...x, when: { ...x.when, ...w } as RuleEventDef }));
    const setAct = (i: number, a: Partial<RuleActionDef>) => setR((x) => ({ ...x, then: x.then.map((y, j) => (j === i ? ({ ...y, ...a } as RuleActionDef) : y)) }));
    const newWhen = (on: RuleEventDef['on']): RuleEventDef => (on === 'work-item-state' ? { on, state: 'Ready for QA' } : on === 'deployed' ? { on, pipeline: '', environment: 'SIT' } : on === 'pull-request' ? { on } : { on, runs: 3 });
    const newAct = (d: RuleActionDef['do']): RuleActionDef => (d === 'run-tests' ? { do: d, project: projects[0] ?? '', env: envsOf(projects[0] ?? '')[0] ?? '', tags: '@smoke' } : d === 'mission' ? { do: d, agent: view.agents[0]?.key ?? '' } : d === 'comment' ? { do: d, text: '' } : d === 'ui-check' ? { do: d, project: projects[0] ?? '', env: envsOf(projects[0] ?? '')[0] ?? '' } : { do: 'notify' });
    const hasComment = r.then.some((a) => a.do === 'comment');
    const save = async () => { setSaving(true); try { await onSave(r); } catch { /* said by the save (message) */ } finally { setSaving(false); } };
    const tryIt = async () => {
        setPreview({ busy: true });
        try { const p = await api.previewRule(r); setPreview(p); } catch (e) { setPreview({ error: errText(e) }); }
    };
    const varHint = <Typography.Text type="secondary" style={{ fontSize: 12 }}>Values from the event: {vars.map((v) => <Tag key={v} style={{ marginInlineEnd: 4, cursor: 'copy' }} onClick={() => { void navigator.clipboard?.writeText(`{${v}}`).then(() => message.success(`Copied {${v}}`), () => undefined); }}>{`{${v}}`}</Tag>)}</Typography.Text>;

    return <Drawer open onClose={onClose} width={640} title={isNew ? 'New rule' : `Edit rule: ${rule.name}`} destroyOnClose
        extra={<Space><Button icon={<ExperimentOutlined />} onClick={() => void tryIt()} loading={preview?.busy}>Try it</Button><Button type="primary" loading={saving} onClick={() => void save()}>Save</Button></Space>}>
        <Form layout="vertical" requiredMark={false}>
            <Form.Item label="Name"><Input value={r.name} maxLength={120} onChange={(e) => setR({ ...r, name: e.target.value })} aria-label="Rule name" /></Form.Item>

            <Typography.Title level={5} style={{ marginTop: 0 }}>When</Typography.Title>
            <Form.Item label="What happens">
                <Select value={r.when.on} onChange={(on) => setR({ ...r, when: newWhen(on) })} options={(Object.keys(EVENT_LABEL) as RuleEventDef['on'][]).map((k) => ({ value: k, label: EVENT_LABEL[k] }))} aria-label="When" />
            </Form.Item>
            {r.when.on === 'work-item-state' && <>
                <Form.Item label="State it moves into" extra="The state's name as Azure DevOps shows it, e.g. Ready for QA, Resolved, Active."><Input value={r.when.state} onChange={(e) => setWhen({ state: e.target.value })} aria-label="State" /></Form.Item>
                <Space wrap style={{ width: '100%' }} align="start">
                    <Form.Item label="Work item types" style={{ minWidth: 260 }}><Select mode="tags" value={r.when.types ?? []} onChange={(v) => setWhen({ types: v.length ? v : undefined })} placeholder="Any type" options={['User Story', 'Product Backlog Item', 'Bug', 'Task', 'Feature'].map((t) => ({ value: t, label: t }))} aria-label="Work item types" /></Form.Item>
                    <Form.Item label="With the tag"><Input value={r.when.tag ?? ''} onChange={(e) => setWhen({ tag: e.target.value || undefined })} placeholder="Any" aria-label="Tag" /></Form.Item>
                </Space>
                <Form.Item label="Under the area path"><Input value={r.when.areaPath ?? ''} onChange={(e) => setWhen({ areaPath: e.target.value || undefined })} placeholder="Any area, e.g. Shop\Checkout" aria-label="Area path" /></Form.Item>
            </>}
            {r.when.on === 'deployed' && <Space wrap style={{ width: '100%' }} align="start">
                <Form.Item label="Deployment pipeline" extra="Its name or folder (a pattern: shop-deploy, payments|orders)." style={{ minWidth: 300 }}><Input value={r.when.pipeline} onChange={(e) => setWhen({ pipeline: e.target.value })} aria-label="Deployment pipeline" /></Form.Item>
                <Form.Item label="Environment" extra="Its deploy stage succeeded (DEV, SIT, UAT…)."><Input value={r.when.environment} onChange={(e) => setWhen({ environment: e.target.value })} aria-label="Environment" /></Form.Item>
            </Space>}
            {r.when.on === 'pull-request' && <Space wrap style={{ width: '100%' }} align="start">
                <Form.Item label="Repository" extra="The application's repository (any when empty)." style={{ minWidth: 260 }}><Input value={r.when.repository ?? ''} onChange={(e) => setWhen({ repository: e.target.value || undefined })} placeholder="Any repository" aria-label="Repository" /></Form.Item>
                <Form.Item label="Into the branch"><Input value={r.when.target ?? ''} onChange={(e) => setWhen({ target: e.target.value || undefined })} placeholder="Any branch" aria-label="Target branch" /></Form.Item>
            </Space>}
            {r.when.on === 'keeps-failing' && <Space wrap style={{ width: '100%' }} align="start">
                <Form.Item label="Runs in a row" extra="Nightly, scheduled or any runs of the Studio."><InputNumber min={2} max={30} value={r.when.runs} onChange={(v) => setWhen({ runs: Number(v) || 2 })} aria-label="Runs in a row" /></Form.Item>
                <Form.Item label="Project" style={{ minWidth: 200 }}><Select allowClear value={r.when.project} onChange={(v) => setWhen({ project: v || undefined })} placeholder="Any project" options={projects.map((p) => ({ value: p, label: p }))} aria-label="Project" /></Form.Item>
            </Space>}

            <Typography.Title level={5}>Then</Typography.Title>
            {varHint}
            {r.then.map((a, i) => <div key={i} className="rule-action">
                <div className="rule-action-head">
                    <span className="rule-step">{i + 1}</span>
                    <Select value={a.do} style={{ width: 240 }} onChange={(d) => setR({ ...r, then: r.then.map((y, j) => (j === i ? newAct(d) : y)) })} options={(Object.keys(ACTION_LABEL) as RuleActionDef['do'][]).map((k) => ({ value: k, label: ACTION_LABEL[k], disabled: k === 'comment' && (r.when.on === 'deployed' || r.when.on === 'keeps-failing') }))} aria-label={`Action ${i + 1}`} />
                    <span style={{ flex: 1 }} />
                    <Button size="small" type="text" icon={<DeleteOutlined />} disabled={r.then.length < 2} onClick={() => setR({ ...r, then: r.then.filter((_, j) => j !== i) })} aria-label={`Remove action ${i + 1}`} />
                </div>
                {a.do === 'run-tests' && <Space wrap align="start">
                    <Form.Item label="Project" style={{ minWidth: 180, marginBottom: 8 }}><Select value={a.project} onChange={(v) => setAct(i, { project: v })} options={projects.map((p) => ({ value: p, label: p }))} aria-label="Tests project" /></Form.Item>
                    <Form.Item label="Environment" style={{ minWidth: 160, marginBottom: 8 }}><Select showSearch value={a.env} onChange={(v) => setAct(i, { env: v })} options={[...(r.when.on === 'deployed' ? [{ value: '{env}', label: 'The deployed one ({env})' }] : []), ...envsOf(a.project).map((e) => ({ value: e, label: e }))]} aria-label="Tests environment" /></Form.Item>
                    <Form.Item label="Tags" style={{ marginBottom: 8 }}><Input value={a.tags ?? ''} onChange={(e) => setAct(i, { tags: e.target.value || undefined })} placeholder="All tests" aria-label="Tests tags" /></Form.Item>
                </Space>}
                {a.do === 'mission' && <>
                    <Form.Item label="Mission" style={{ marginBottom: 8 }}><Select showSearch optionFilterProp="label" value={a.agent} onChange={(v) => setAct(i, { agent: v, inputs: {} })} options={view.agents.map((x) => ({ value: x.key, label: x.title }))} aria-label="Mission" /></Form.Item>
                    {(view.agents.find((x) => x.key === a.agent)?.inputs ?? []).map((inp) => <Form.Item key={inp.key} label={`${inp.label}${inp.required ? '' : ' (optional)'}`} style={{ marginBottom: 8 }}>
                        {inp.key === 'project' ? <Select allowClear value={a.inputs?.project} onChange={(v) => setAct(i, { inputs: { ...(a.inputs ?? {}), project: v ?? '' } })} options={[...(vars.includes('project') ? [{ value: '{project}', label: 'From the event ({project})' }] : []), ...projects.map((p) => ({ value: p, label: p }))]} aria-label="Mission project" />
                            : <Input value={a.inputs?.[inp.key] ?? ''} onChange={(e) => setAct(i, { inputs: { ...(a.inputs ?? {}), [inp.key]: e.target.value } })} placeholder={vars.length ? `e.g. {${vars[0]}}` : ''} aria-label={`Mission input ${inp.label}`} />}
                    </Form.Item>)}
                </>}
                {a.do === 'ui-check' && <Space wrap align="start">
                    <Form.Item label="Project" extra="Its page objects are checked." style={{ minWidth: 180, marginBottom: 8 }}><Select value={a.project} onChange={(v) => setAct(i, { project: v })} options={projects.map((p) => ({ value: p, label: p }))} aria-label="UI check project" /></Form.Item>
                    <Form.Item label="Environment" extra="Its BASE_URL is opened." style={{ minWidth: 160, marginBottom: 8 }}><Select showSearch value={a.env} onChange={(v) => setAct(i, { env: v })} options={envsOf(a.project).map((e) => ({ value: e, label: e }))} aria-label="UI check environment" /></Form.Item>
                </Space>}
                {a.do === 'comment' && <Form.Item label="Comment" extra="Posted on the work item or pull request of the event (always asks first)." style={{ marginBottom: 8 }}><Input.TextArea autoSize={{ minRows: 2 }} value={a.text} onChange={(e) => setAct(i, { text: e.target.value })} aria-label="Comment text" /></Form.Item>}
                {a.do === 'notify' && <Form.Item label="Message" extra="Sent to the notification channels (Settings → Notifications)." style={{ marginBottom: 8 }}><Input value={a.text ?? ''} onChange={(e) => setAct(i, { text: e.target.value || undefined })} placeholder="What happened (the default)" aria-label="Notify message" /></Form.Item>}
            </div>)}
            <Button icon={<PlusOutlined />} disabled={r.then.length >= 5} onClick={() => setR({ ...r, then: [...r.then, newAct('notify')] })} style={{ marginBottom: 16 }}>Add an action</Button>

            <Typography.Title level={5}>Approval</Typography.Title>
            <Radio.Group value={hasComment ? 'ask' : r.approval} onChange={(e) => setR({ ...r, approval: e.target.value })}>
                <Space direction="vertical">
                    <Radio value="ask">Ask first: each event waits in the inbox for someone to approve it</Radio>
                    <Radio value="auto" disabled={hasComment}>Run at once{hasComment ? ' (not with a comment: posting to Azure DevOps always asks)' : ' (tests on a protected environment still ask)'}</Radio>
                </Space>
            </Radio.Group>
            <Space wrap style={{ marginTop: 16 }} align="start">
                <Form.Item label="At most, a day" extra="More are recorded as skipped."><InputNumber min={1} max={50} value={r.maxPerDay} onChange={(v) => setR({ ...r, maxPerDay: Number(v) || 1 })} aria-label="At most a day" /></Form.Item>
                {projects.length > 1 && <Form.Item label="Azure DevOps settings from" style={{ minWidth: 200 }}><Select allowClear value={r.project} onChange={(v) => setR({ ...r, project: v || undefined })} placeholder={projects[0]} options={projects.map((p) => ({ value: p, label: p }))} aria-label="Azure DevOps settings project" /></Form.Item>}
            </Space>
        </Form>
        {preview && !preview.busy && <div className="rule-preview">
            {preview.error ? <Alert type="error" showIcon message="Could not check" description={preview.error} />
                : <Alert type={preview.total ? 'info' : 'success'} showIcon message={preview.total ? `Matches ${preview.total} now` : 'Nothing matches now'}
                    description={<>{preview.total ? <ul style={{ margin: '4px 0', paddingLeft: 18 }}>{preview.matches!.map((m, i) => <li key={i}>{m.url ? <a href={m.url} target="_blank" rel="noreferrer">{m.title}</a> : m.title}</li>)}</ul> : null}
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>What matches when the rule is turned on is recorded, not acted on: the rule fires for what happens after.</Typography.Text></>} />}
        </div>}
    </Drawer>;
}

// ---------------------------------------------------------------- page
export function Rules() {
    const { message, modal } = App.useApp();
    const { env: disc } = useStudio();
    const [view, setView] = React.useState<RulesView | null>(null);
    const [error, setError] = React.useState<string>();
    const [editing, setEditing] = React.useState<{ rule: RuleDef; isNew: boolean } | null>(null);
    const [checking, setChecking] = React.useState(false);
    const [deciding, setDeciding] = React.useState<string | null>(null);
    const load = React.useCallback(() => api.rules().then((v) => { setView(v); setError(undefined); }, (e) => setError(errText(e))), []);
    React.useEffect(() => { void load(); const t = setInterval(() => void load(), 15_000); return () => clearInterval(t); }, [load]);

    const persist = async (rules: RuleDef[], done?: string) => {
        if (!view) return;
        try { setView(await api.saveRules(rules, view.version)); if (done) message.success(done); }
        catch (e) {
            if (e instanceof ApiError && e.code === 'stale') {
                modal.confirm({ title: 'The rules changed elsewhere', content: 'Someone (or another tab) saved the rules since this screen loaded them. Save yours over them, or reload to see theirs?', okText: 'Save mine', cancelText: 'Reload',
                    onOk: async () => { setView(await api.saveRules(rules, undefined, true)); if (done) message.success(done); }, onCancel: () => void load() });
            } else { message.error(errText(e)); throw e; }
        }
    };
    const saveRule = async (r: RuleDef, isNew: boolean) => {
        const list = view!.rules;
        await persist(isNew ? [...list, r] : list.map((x) => (x.id === r.id ? r : x)), isNew ? 'Rule added.' : 'Rule saved.');
        setEditing(null);
    };
    const project = disc?.projects[0] ?? '';
    const env = (disc?.environments[project] ?? [])[0] ?? '';
    const startNew = (from?: Omit<RuleDef, 'id'>) => {
        const base: Omit<RuleDef, 'id'> = from ?? { name: 'New rule', enabled: true, approval: 'ask', maxPerDay: 5, when: { on: 'work-item-state', state: 'Ready for QA' }, then: [{ do: 'notify' }] };
        setEditing({ rule: { ...base, id: slug(base.name, view?.rules.map((r) => r.id) ?? []) }, isNew: true });
    };
    const decide = async (f: RuleFiringDef, action: 'approve' | 'reject') => {
        setDeciding(f.id);
        try { setView(await api.decideRuleEvent(f.id, action)); message.success(action === 'approve' ? 'Approved: its actions ran.' : 'Rejected.'); } catch (e) { message.error(errText(e)); } finally { setDeciding(null); }
    };
    const check = async () => {
        setChecking(true);
        try { const r = await api.checkRules(); setView(r); message.info(r.fired ? `${r.fired} new event${r.fired === 1 ? '' : 's'}.` : 'Nothing new since the last check.'); } catch (e) { message.error(errText(e)); } finally { setChecking(false); }
    };

    if (error && !view) return <Alert type="error" showIcon message="Could not read the rules" description={error} action={<Button onClick={() => void load()}>Try again</Button>} />;
    if (!view) return <Skeleton active />;
    const waiting = view.firings.filter((f) => f.status === 'waiting').length;

    return <div className="rules-page">
        <div className="rules-bar">
            <Typography.Text type="secondary">Kept in <code>{view.file}</code> and shared with the team. This Studio checks them every 5 minutes (a failing scenario after each run).</Typography.Text>
            <span style={{ flex: 1 }} />
            <Button icon={<SyncOutlined />} loading={checking} onClick={() => void check()}>Check now</Button>
            <Dropdown.Button type="primary" icon={<DownOutlined />} onClick={() => startNew()} menu={{ items: starters(project, env).map((s) => ({ key: s.key, label: s.label })), onClick: ({ key }) => startNew(starters(project, env).find((s) => s.key === key)!.rule) }}>
                <PlusOutlined /> New rule
            </Dropdown.Button>
        </div>
        {view.problems.map((p) => <Alert key={p} type="warning" showIcon message={p} style={{ marginBottom: 8 }} />)}
        {!view.rules.length ? <Empty style={{ margin: '32px 0' }} description="No rules yet. Start from one of the usual cases:">
            <Space wrap style={{ justifyContent: 'center' }}>{starters(project, env).map((s) => <Button key={s.key} onClick={() => startNew(s.rule)}>{s.label}</Button>)}</Space>
        </Empty>
            : <div className="rules-list">{view.rules.map((r) => <section key={r.id} className={`rule-card ${r.enabled ? '' : 'rule-off'}`} aria-label={r.name}>
                <div className="rule-card-head">
                    <Switch size="small" checked={r.enabled} onChange={(on) => void persist(view.rules.map((x) => (x.id === r.id ? { ...x, enabled: on } : x)), on ? `${r.name}: on.` : `${r.name}: off.`)} aria-label={`${r.name} on or off`} />
                    <b className="rule-name">{r.name}</b>
                    <Tag color={r.approval === 'ask' ? 'gold' : 'green'}>{r.approval === 'ask' ? 'Asks first' : 'Runs at once'}</Tag>
                    <span style={{ flex: 1 }} />
                    <Button size="small" icon={<EditOutlined />} onClick={() => setEditing({ rule: r, isNew: false })}>Edit</Button>
                    <Popconfirm title={`Delete the rule "${r.name}"?`} okText="Delete" okButtonProps={{ danger: true }} onConfirm={() => void persist(view.rules.filter((x) => x.id !== r.id), 'Rule deleted.')}>
                        <Button size="small" type="text" icon={<DeleteOutlined />} aria-label={`Delete ${r.name}`} />
                    </Popconfirm>
                </div>
                <div className="rule-flow">
                    <span className="rule-when"><span className="rule-kw">When</span>{describeWhen(r.when)}</span>
                    <span className="rule-arrow" aria-hidden="true">→</span>
                    <span className="rule-then"><span className="rule-kw">Then</span>{r.then.map((a, i) => <span key={i} className="rule-chip">{describeThen(a, view.agents)}</span>)}</span>
                </div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>At most {r.maxPerDay} a day{r.updatedBy ? ` · changed by ${r.updatedBy} ${r.updatedAt ? ago(r.updatedAt) : ''}` : ''}</Typography.Text>
            </section>)}</div>}

        <div className="rules-activity-head"><Typography.Title level={5} style={{ margin: 0 }}>Activity</Typography.Title>{waiting > 0 && <Tag color="gold">{waiting} waiting for approval</Tag>}<span style={{ flex: 1 }} /><Button size="small" icon={<ReloadOutlined />} onClick={() => void load()}>Refresh</Button></div>
        <Table<RuleFiringDef> size="small" rowKey="id" dataSource={view.firings} pagination={{ pageSize: 15, hideOnSinglePage: true }}
            locale={{ emptyText: 'Nothing has fired yet. A rule fires for what happens after it is turned on.' }}
            columns={[
                { title: 'When', dataIndex: 'at', width: 120, render: (v: string) => <Tooltip title={new Date(v).toLocaleString()}>{ago(v)}</Tooltip> },
                { title: 'Rule', dataIndex: 'ruleName', width: 220 },
                { title: 'What happened', dataIndex: 'title', render: (v: string, f) => <Space direction="vertical" size={2}>{f.url ? <a href={f.url} target="_blank" rel="noreferrer">{v}</a> : v}
                    {f.actions.map((a, i) => <Typography.Text key={i} type={a.status === 'failed' ? 'danger' : 'secondary'} style={{ fontSize: 12 }}>
                        {a.status === 'failed' ? '✗' : a.status === 'waiting' ? '…' : '✓'} {a.detail}{a.ref && <> · <a onClick={() => navigate(a.ref!.kind === 'run' ? ['runs', a.ref!.id] : a.ref!.kind === 'ui-check' ? ['uichanges'] : ['missions', a.ref!.id])}>Open {a.ref.kind === 'run' ? 'the run' : a.ref.kind === 'ui-check' ? 'the UI check' : 'the mission'}</a></>}
                    </Typography.Text>)}
                    {f.note && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{f.note}</Typography.Text>}</Space> },
                { title: 'Status', dataIndex: 'status', width: 230, render: (s: RuleFiringDef['status'], f) => s === 'waiting'
                    ? <Space><Button size="small" type="primary" icon={<CheckOutlined />} loading={deciding === f.id} onClick={() => void decide(f, 'approve')}>Approve</Button><Button size="small" icon={<CloseOutlined />} disabled={deciding === f.id} onClick={() => void decide(f, 'reject')}>Reject</Button></Space>
                    : <Tooltip title={f.decidedBy ? `${s === 'rejected' ? 'Rejected' : 'Approved'} by ${f.decidedBy}` : undefined}><Tag color={STATUS[s].color}>{STATUS[s].label}</Tag></Tooltip> },
            ]} />
        {editing && <RuleEditor view={view} rule={editing.rule} isNew={editing.isNew} onClose={() => setEditing(null)} onSave={(r) => saveRule(r, editing.isNew)} />}
    </div>;
}
