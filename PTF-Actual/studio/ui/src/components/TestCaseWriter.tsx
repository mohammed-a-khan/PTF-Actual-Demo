/**
 * Test case writer: the feature's scenarios as Azure DevOps test cases a person would have written.
 * Left: the scenarios (ticked to write), each with what Azure DevOps has (new / update #id / changed there /
 * up to date). Right: the chosen one's test case to edit: title, steps (action and expected result), its
 * parameters (one row per data row), the description, and the scenario it comes from (SQL per step).
 * Below: plan and suite, tags back into the feature, then Write. Nothing reaches Azure DevOps before Write.
 */
import React from 'react';
import { Alert, App, Button, Checkbox, Empty, Input, Modal, Select, Space, Spin, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, PlusOutlined, RobotOutlined } from '@ant-design/icons';
import { api, TcDraftDef, TcDraftItemDef, TcPublishResultDef, TestPlanDef } from '../api';
import { errText } from '../state';
import { suitePaths } from './PublishToAdo';
import { Split } from './Split';

type Item = TcDraftItemDef & { pick: boolean; overwrite: boolean };

/** What Azure DevOps has for a scenario. */
export function statusOf(it: Pick<TcDraftItemDef, 'existing'>): { label: string; color: string; tip: string } {
    const e = it.existing;
    if (!e) return { label: 'new', color: 'green', tip: 'No test case yet: one is created.' };
    if (e.changedInAdo) return { label: `#${e.id} changed in ADO`, color: 'orange', tip: `Changed in Azure DevOps since the Studio wrote it (${e.changedBy ?? 'someone'}, ${e.changedDate?.slice(0, 10) ?? ''}). It is only replaced if you tick Overwrite.` };
    if (e.samePublished) return { label: `#${e.id} up to date`, color: 'default', tip: 'Azure DevOps already has exactly this.' };
    return { label: `update #${e.id}`, color: 'blue', tip: `Test case ${e.id}${e.title ? ` "${e.title}"` : ''} is updated.` };
}

export function TestCaseWriter({ file, lines, onClose }: { file: string; lines?: number[]; onClose: () => void }) {
    const { message } = App.useApp();
    const [items, setItems] = React.useState<Item[] | null>(null);
    const [meta, setMeta] = React.useState<{ project: string; env: string; adoProblem?: string } | null>(null);
    const [sel, setSel] = React.useState(0);
    const [copilot, setCopilot] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [err, setErr] = React.useState<string | null>(null);
    const [plans, setPlans] = React.useState<TestPlanDef[] | null>(null);
    const [plan, setPlan] = React.useState<number | null>(null);
    const [suites, setSuites] = React.useState<Array<{ id: number; path: string }>>([]);
    const [suite, setSuite] = React.useState<number | null>(null);
    const [writeTags, setWriteTags] = React.useState(true);
    /** The suite the scenarios' tags or the configuration name (chosen once the plan's suites are there). */
    const wantSuite = React.useRef<number | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [done, setDone] = React.useState<TcPublishResultDef[] | null>(null);

    const draft = React.useCallback((withCopilot: boolean) => {
        setLoading(true); setErr(null);
        api.testcaseDraft({ file, ...(lines?.length ? { lines } : {}), copilot: withCopilot })
            .then((r) => {
                setItems(r.items.map((it) => ({ ...it, pick: !it.existing?.samePublished, overwrite: false }))); setMeta({ project: r.project, env: r.env, adoProblem: r.adoProblem }); setSel(0);
                if (r.defaults?.plan) { setPlan((p) => p ?? r.defaults!.plan!); wantSuite.current = r.defaults.suite ?? null; }
            })
            .catch((e) => setErr(errText(e))).finally(() => setLoading(false));
    }, [file, lines]);
    // Copilot words the test cases whenever it is ready (signed in, or a key / token set); the rules only when it is not.
    React.useEffect(() => {
        let live = true;
        api.agentStatus().then((st) => { const ready = !!st.sdk?.installed && (!!st.auth?.isAuthenticated || st.providerKeySet || st.copilotTokenSet); if (live) { setCopilot(ready); draft(ready); } })
            .catch(() => live && draft(false));
        return () => { live = false; };
    }, [draft]);
    React.useEffect(() => {
        if (!meta) return;
        api.testPlans({ project: meta.project, env: meta.env }).then((r) => { setPlans(r.plans); }).catch((e) => { setPlans([]); setErr(errText(e)); });
    }, [meta?.project, meta?.env]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => {
        setSuites([]); setSuite(null);
        if (!plan || !meta) return;
        let live = true;
        const p = plans?.find((x) => x.id === plan);
        api.testSuites(plan, { project: meta.project, env: meta.env }).then((r) => { if (!live) return; const s = suitePaths(r.suites); setSuites(s); const w = wantSuite.current; wantSuite.current = null; setSuite(w && s.some((x) => x.id === w) ? w : p?.rootSuite ?? s[0]?.id ?? null); }).catch((e) => live && setErr(errText(e)));
        return () => { live = false; };
    }, [plan, meta?.project]); // eslint-disable-line react-hooks/exhaustive-deps

    const cur = items?.[sel];
    const setDraft = (fn: (d: TcDraftDef) => TcDraftDef) => setItems((xs) => xs && xs.map((x, i) => (i === sel ? { ...x, draft: fn(x.draft) } : x)));
    const setStep = (i: number, k: 'action' | 'expected', v: string) => setDraft((d) => ({ ...d, steps: d.steps.map((s, j) => (j === i ? { ...s, [k]: v } : s)) }));
    const moveStep = (i: number, by: -1 | 1) => setDraft((d) => { const st = [...d.steps]; const j = i + by; if (j < 0 || j >= st.length) return d; [st[i], st[j]] = [st[j], st[i]]; return { ...d, steps: st }; });
    const picked = (items ?? []).filter((x) => x.pick);
    const blocked = picked.filter((x) => x.existing?.changedInAdo && !x.overwrite);

    const write = async () => {
        if (!plan || !suite || !items) return;
        setBusy(true); setErr(null);
        try {
            const r = await api.testcasePublish({ file, plan, suite, writeTags, project: meta?.project, env: meta?.env, items: picked.map((x) => ({ line: x.line, name: x.name, draft: x.draft, ...(x.existing ? { testCaseId: x.existing.id } : {}), overwrite: x.overwrite })) });
            setDone(r.results);
            const ok = r.results.filter((x) => x.action).length;
            message.success(`${ok} test case${ok === 1 ? '' : 's'} written to Azure DevOps`);
        } catch (e) { setErr(errText(e)); } finally { setBusy(false); }
    };

    const left = (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, height: '100%', overflow: 'auto', paddingRight: 6 }}>
            {(items ?? []).map((it, i) => {
                const st = statusOf(it);
                return (
                    <div key={it.line} className={`item-row${i === sel ? ' active' : ''}`} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }} onClick={() => setSel(i)}>
                        <Checkbox checked={it.pick} onClick={(e) => e.stopPropagation()} onChange={(e) => setItems((xs) => xs && xs.map((x, j) => (j === i ? { ...x, pick: e.target.checked } : x)))} aria-label={`Write ${it.name}`} />
                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={it.name}>{it.name}</span>
                        <Tooltip title={st.tip}><Tag color={st.color} bordered={false} style={{ marginInlineEnd: 0 }}>{st.label}</Tag></Tooltip>
                    </div>
                );
            })}
        </div>
    );

    const right = cur && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, height: '100%', overflow: 'auto', paddingLeft: 6 }}>
            {cur.existing?.changedInAdo && (
                <Alert type="warning" showIcon message={`Test case ${cur.existing.id} was changed in Azure DevOps since the Studio wrote it`}
                    description={<Checkbox checked={cur.overwrite} onChange={(e) => setItems((xs) => xs && xs.map((x, j) => (j === sel ? { ...x, overwrite: e.target.checked } : x)))}>Overwrite it with this version ({cur.existing.changedBy ?? 'someone'} changed it {cur.existing.changedDate?.slice(0, 10) ?? ''})</Checkbox>} />
            )}
            {cur.draft.notes.map((n, i) => <Alert key={i} type="info" showIcon message={n} />)}
            <Space size={6} wrap>
                <Typography.Text strong>Title</Typography.Text>
                <Tag bordered={false} color={cur.draft.wording === 'copilot' ? 'purple' : 'default'}>{cur.draft.wording === 'copilot' ? 'Worded by Copilot (checked)' : 'Worded by the rules'}</Tag>
                {cur.facts.rows > 0 && <Tag bordered={false}>{cur.facts.rows} data row{cur.facts.rows === 1 ? '' : 's'}{cur.facts.rowsTotal > cur.facts.rows ? ` of ${cur.facts.rowsTotal}` : ''}</Tag>}
            </Space>
            <Input value={cur.draft.title} maxLength={255} onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))} aria-label="Test case title" />
            <Typography.Text strong>Steps</Typography.Text>
            <table className="tc-steps">
                <thead><tr><th style={{ width: 28 }}>#</th><th>Action</th><th>Expected result</th><th style={{ width: 84 }} /></tr></thead>
                <tbody>
                    {cur.draft.steps.map((s, i) => (
                        <tr key={i}>
                            <td>{i + 1}</td>
                            <td><Input.TextArea autoSize={{ minRows: 1, maxRows: 6 }} value={s.action} onChange={(e) => setStep(i, 'action', e.target.value)} aria-label={`Step ${i + 1} action`} /></td>
                            <td><Input.TextArea autoSize={{ minRows: 1, maxRows: 6 }} value={s.expected} onChange={(e) => setStep(i, 'expected', e.target.value)} aria-label={`Step ${i + 1} expected result`} /></td>
                            <td>
                                <Space size={0}>
                                    <Button size="small" type="text" icon={<ArrowUpOutlined />} aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => moveStep(i, -1)} />
                                    <Button size="small" type="text" icon={<ArrowDownOutlined />} aria-label={`Move step ${i + 1} down`} disabled={i === cur.draft.steps.length - 1} onClick={() => moveStep(i, 1)} />
                                    <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`Remove step ${i + 1}`} disabled={cur.draft.steps.length === 1} onClick={() => setDraft((d) => ({ ...d, steps: d.steps.filter((_x, j) => j !== i) }))} />
                                </Space>
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
            <Button size="small" icon={<PlusOutlined />} style={{ alignSelf: 'flex-start' }} onClick={() => setDraft((d) => ({ ...d, steps: [...d.steps, { action: '', expected: '' }] }))}>Add a step</Button>
            {cur.draft.parameters && (
                <>
                    <Typography.Text strong>Parameters <Typography.Text type="secondary" style={{ fontSize: 12 }}>(each row is one run of the test case; the steps use them as @name)</Typography.Text></Typography.Text>
                    <Table size="small" pagination={cur.draft.parameters.rows.length > 8 ? { pageSize: 8, size: 'small' } : false} rowKey={(_r, i) => String(i)} dataSource={cur.draft.parameters.rows}
                        columns={cur.draft.parameters.names.map((n) => ({ title: `@${n}`, dataIndex: n, key: n }))} scroll={{ x: 'max-content' }} />
                </>
            )}
            <details>
                <summary><Typography.Text strong>Description</Typography.Text> <Typography.Text type="secondary" style={{ fontSize: 12 }}>(objective, preconditions, test data, technical details)</Typography.Text></summary>
                <div className="tc-description" dangerouslySetInnerHTML={{ __html: cur.draft.description }} />
            </details>
            <details>
                <summary><Typography.Text strong>From the scenario</Typography.Text> <Typography.Text type="secondary" style={{ fontSize: 12 }}>line {cur.line}{cur.facts.data ? ` · data ${cur.facts.data.source}` : ''}</Typography.Text></summary>
                <pre className="code-box" style={{ maxHeight: 260 }}>{cur.facts.steps.map((s) => `${s.background ? '(Background) ' : ''}${s.keyword} ${s.text}${s.sql.length ? `    ← SQL: ${s.sql.join(', ')}` : ''}`).join('\n')}</pre>
            </details>
        </div>
    );

    return (
        <Modal open title="Write test cases in Azure DevOps" width="min(1200px, 96vw)" onCancel={onClose} destroyOnClose maskClosable={false}
            styles={{ body: { height: '70vh', display: 'flex', flexDirection: 'column', gap: 8 } }}
            footer={done ? <Button type="primary" onClick={onClose}>Close</Button> : (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <Select style={{ minWidth: 200 }} placeholder="Test plan" loading={plans === null && !!meta} value={plan ?? undefined} onChange={(v) => setPlan(v)} aria-label="Test plan"
                        options={(plans ?? []).map((p) => ({ value: p.id, label: `${p.name} (${p.id})` }))} showSearch optionFilterProp="label" />
                    <Select style={{ minWidth: 240 }} placeholder="Suite" value={suite ?? undefined} onChange={(v) => setSuite(v)} disabled={!plan} aria-label="Suite"
                        options={suites.map((s) => ({ value: s.id, label: s.path }))} showSearch optionFilterProp="label" />
                    <Tooltip title="Tag each scenario with its @TestCaseId (and the plan and suite when its results would otherwise go elsewhere)."><Checkbox checked={writeTags} onChange={(e) => setWriteTags(e.target.checked)}>Tag the scenarios</Checkbox></Tooltip>
                    <span style={{ flex: 1 }} />
                    {blocked.length > 0 && <Typography.Text type="warning" style={{ fontSize: 12 }}>{blocked.length} changed in Azure DevOps: skipped unless you tick Overwrite</Typography.Text>}
                    <Button onClick={onClose}>Cancel</Button>
                    <Button type="primary" loading={busy} disabled={!plan || !suite || !picked.length} onClick={() => void write()}>Write {picked.length} test case{picked.length === 1 ? '' : 's'}</Button>
                </div>
            )}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Typography.Text className="mono" style={{ fontSize: 12 }}>{file}</Typography.Text>
                {meta && <Tag bordered={false}>{meta.project} · {meta.env}</Tag>}
                <span style={{ flex: 1 }} />
                <Tooltip title="Copilot writes each test case from what the scenario's code really does and checks (its step definitions, page methods and elements), its data and its SQL. Its answer is checked (no Gherkin, no code, parameters kept, no secrets); simple rules write it when Copilot is not set up.">
                    <Space size={6}><RobotOutlined /><span>Word with Copilot</span><Switch size="small" checked={copilot} disabled={loading} onChange={(v) => { setCopilot(v); draft(v); }} /></Space>
                </Tooltip>
            </div>
            {meta?.adoProblem && <Alert type="warning" showIcon message="Azure DevOps could not be checked for existing test cases" description={meta.adoProblem} />}
            {err && <Alert type="error" showIcon message={err} closable onClose={() => setErr(null)} />}
            {done ? (
                <Table size="small" rowKey="line" pagination={false} dataSource={done} columns={[
                    { title: 'Scenario', dataIndex: 'name' },
                    { title: 'Test case', render: (_v, r: TcPublishResultDef) => (r.id ? `#${r.id}` : '') },
                    { title: 'Result', render: (_v, r: TcPublishResultDef) => r.action ? <span><Tag color={r.action === 'created' ? 'green' : r.action === 'updated' ? 'blue' : 'default'} bordered={false}>{r.action}</Tag>{r.note && <Typography.Text type="warning" style={{ fontSize: 12 }}>{r.note}</Typography.Text>}</span> : r.skipped ? <Typography.Text type="warning">{r.skipped}</Typography.Text> : <Typography.Text type="danger">{r.error}</Typography.Text> },
                ]} />
            ) : loading || !items ? <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}><Spin tip={copilot ? 'Copilot is wording the test cases…' : 'Reading the scenarios…'}><div style={{ width: 200, height: 40 }} /></Spin></div>
                : !items.length ? <Empty description="No scenario in this file" />
                    : <div style={{ flex: 1, minHeight: 0 }}><Split id="tc-writer" initial={280} min={200} style={{ height: "100%" }}>{left}{right}</Split></div>}
        </Modal>
    );
}
