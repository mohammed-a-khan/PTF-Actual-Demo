/**
 * NeoLoad-style user path tools of the Performance screen:
 *  - BaselineNote: the industry-standard baselines a scenario starts with, why each value, what was changed, put back.
 *  - CheckUserPath: one virtual user runs the path once ("Check user path"), every request shown in full, with
 *    the values filled in and where each came from; dynamic values found and correlated in one click.
 *  - RequestEditor: edit a recorded request in place (URL, headers, body), its validations, the values it saves
 *    for later requests (correlation) and the test data / saved values it uses.
 */
import React from 'react';
import { Alert, App, Button, Checkbox, Collapse, Descriptions, Drawer, Empty, Input, Modal, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import { CheckCircleFilled, CloseCircleFilled, EditOutlined, ExperimentOutlined, LinkOutlined, PlusOutlined, ReloadOutlined, SafetyCertificateOutlined, DeleteOutlined } from '@ant-design/icons';
import { api, ApiCollectionDef, ApiItemDef, ApiKV, ApiRequestDef, CorrelationCandidateDef, LoadCheckDef, LoadCheckStepDef, LoadScenarioDef } from '../api';
import { errText } from '../state';
import { ChecksEditor, ExtractEditor } from './ApiValidation';
import { BASELINES, BASELINE_SOURCES, baselineChanges, baselineSettings, type BaselineKind } from '../../../src/load/baselines';

// ---------------------------------------------------------------- baselines

const EVIDENCE_COLOR: Record<string, string> = { standard: 'green', 'published example': 'blue', 'rule of thumb': 'default' };

export function BaselineWhy({ kind, open, onClose }: { kind: BaselineKind; open: boolean; onClose: () => void }) {
    const b = BASELINES[kind];
    return (
        <Modal open={open} onCancel={onClose} footer={<Button onClick={onClose}>Close</Button>} width={820} title={`Industry-standard baselines — ${b.label}`}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>
                New scenarios start with these values. Each says where it comes from: a <Tag color="green" bordered={false}>standard</Tag> (Google Web Vitals, RAIL, Apdex, TPC-C),
                a <Tag color="blue" bordered={false}>published example</Tag> (Google SRE, AWS, Azure Well-Architected, Grafana k6) or a <Tag bordered={false}>rule of thumb</Tag> where no standard exists.
                Load-test tools such as NeoLoad and LoadRunner publish no default service levels: set your own when your team has agreed targets.
            </Typography.Paragraph>
            <Table size="small" pagination={false} rowKey="what" dataSource={b.why} columns={[
                { title: 'Setting', dataIndex: 'what', width: 190 },
                { title: 'Baseline', dataIndex: 'value', width: 230 },
                { title: 'Why', dataIndex: 'basis', render: (v: string, r) => <span>{v} <Tag bordered={false} color={EVIDENCE_COLOR[r.evidence]}>{r.evidence}</Tag></span> },
            ]} />
            <Typography.Title level={5} style={{ marginTop: 16 }}>Sources</Typography.Title>
            <ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 13 }}>{BASELINE_SOURCES.map((s) => <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer">{s.name}</a></li>)}</ul>
        </Modal>
    );
}

/** "Industry-standard baselines applied by default": shown in the scenario editor, with what was changed and a way back. */
export function BaselineNote({ sc, set, kind }: { sc: LoadScenarioDef; set: (p: Partial<LoadScenarioDef>) => void; kind: BaselineKind }) {
    const [why, setWhy] = React.useState(false);
    const { modal } = App.useApp();
    const changed = baselineChanges(sc as never);
    const reset = () => modal.confirm({
        title: 'Put the industry baseline back?', okText: 'Put back',
        content: `Service levels, think time, timeout and early stop go back to the ${BASELINES[kind].label.toLowerCase()} baseline. The number of users and the duration stay as they are.`,
        onOk: () => { const b = baselineSettings(kind); set({ slas: b.slas, thinkTime: b.thinkTime, pacing: b.pacing, timeout: b.timeout, stopOnErrorRate: b.stopOnErrorRate, baseline: b.baseline, slaProfile: undefined }); },
    });
    return (
        <>
            <Alert type={sc.baseline && !changed.length ? 'success' : 'info'} showIcon icon={<SafetyCertificateOutlined />} className="baseline-note"
                message={sc.baseline
                    ? (changed.length ? <span><b>Industry-standard baselines</b> were applied by default; you changed: {changed.join(', ')}.</span>
                        : <span><b>Industry-standard baselines are applied by default</b> ({BASELINES[sc.baseline.kind].label}). Change any value; the run is checked against what is here.</span>)
                    : <span>This scenario sets its own levels (it was made before industry baselines, or without them).</span>}
                action={<Space size={4} wrap>
                    <Button size="small" type="link" onClick={() => setWhy(true)}>Why these values</Button>
                    {(!sc.baseline || changed.length > 0) && <Button size="small" onClick={reset}>{sc.baseline ? 'Put the baseline back' : 'Apply the industry baseline'}</Button>}
                </Space>} />
            <BaselineWhy kind={sc.baseline?.kind ?? kind} open={why} onClose={() => setWhy(false)} />
        </>
    );
}

// ---------------------------------------------------------------- collection helpers

export const findRequest = (items: ApiItemDef[], id: string): ApiRequestDef | null => {
    for (const it of items) {
        if (it.kind === 'request' && it.id === id) return it;
        if (it.kind === 'folder') { const r = findRequest(it.items, id); if (r) return r; }
    }
    return null;
};
const replaceRequest = (items: ApiItemDef[], r: ApiRequestDef): ApiItemDef[] => items.map((it) => (it.kind === 'request' ? (it.id === r.id ? r : it) : { ...it, items: replaceRequest(it.items, r) }));
const allRequests = (items: ApiItemDef[]): ApiRequestDef[] => items.flatMap((it) => (it.kind === 'request' ? [it] : allRequests(it.items)));

// ---------------------------------------------------------------- request editor

function KvList({ list, onChange, what }: { list: ApiKV[]; onChange: (l: ApiKV[]) => void; what: string }) {
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={4}>
            {list.map((h, i) => (
                <Space.Compact key={i} style={{ width: '100%' }}>
                    <Checkbox checked={h.enabled !== false} onChange={(e) => onChange(list.map((x, j) => (j === i ? { ...x, enabled: e.target.checked ? undefined : false } : x)))} style={{ paddingInline: 6, alignSelf: 'center' }} aria-label={`Send ${h.key}`} />
                    <Input size="small" style={{ width: '35%' }} value={h.key} placeholder="name" onChange={(e) => onChange(list.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} aria-label={`${what} name`} />
                    <Input size="small" className="mono" value={h.value} placeholder="value or {{name}}" onChange={(e) => onChange(list.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} aria-label={`${what} value`} />
                    <Button size="small" icon={<DeleteOutlined />} onClick={() => onChange(list.filter((_, j) => j !== i))} aria-label={`Remove ${what}`} />
                </Space.Compact>
            ))}
            <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={() => onChange([...list, { key: '', value: '' }])}>Add {what}</Button>
        </Space>
    );
}

/**
 * One request of the user path, edited in place: what it sends, its validations, the values it saves for later
 * requests. Saved into the API collection (the user path's requests live there; scenarios using it see the change).
 */
export function RequestEditor({ project, collectionFile, requestId, columns, onClose, onSaved }: { project: string; collectionFile: string; requestId: string | null; columns: string[]; onClose: () => void; onSaved: () => void }) {
    const { message } = App.useApp();
    const [col, setCol] = React.useState<ApiCollectionDef | null>(null);
    const [req, setReq] = React.useState<ApiRequestDef | null>(null);
    const [dirty, setDirty] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    const [err, setErr] = React.useState<string | null>(null);
    const urlRef = React.useRef<HTMLInputElement | null>(null);
    React.useEffect(() => {
        setCol(null); setReq(null); setDirty(false); setErr(null);
        if (!requestId) return;
        api.apiCollection(collectionFile).then((r) => { setCol(r.collection); setReq(findRequest(r.collection.items, requestId)); }).catch((e) => setErr(errText(e)));
    }, [collectionFile, requestId]);
    const set = (p: Partial<ApiRequestDef>) => { if (req) { setReq({ ...req, ...p }); setDirty(true); } };
    // Values a request can use: test data columns, values saved by the requests before it, collection variables.
    const before = col && req ? allRequests(col.items).slice(0, allRequests(col.items).findIndex((r) => r.id === req.id)) : [];
    const saved = [...new Set(before.flatMap((r) => r.extract.map((x) => x.variable)).filter(Boolean))];
    const vars = (col?.variables ?? []).map((v) => v.key).filter(Boolean);
    const insert = (name: string) => {
        if (!req) return;
        const t = `{{${name}}}`;
        const el = urlRef.current;
        if (el && document.activeElement === el) { const a = el.selectionStart ?? req.url.length, b = el.selectionEnd ?? a; set({ url: req.url.slice(0, a) + t + req.url.slice(b) }); }
        else { void navigator.clipboard?.writeText(t).catch(() => undefined); message.info(`${t} copied: paste it where the value goes (URL, a header, the body).`); }
    };
    const save = async () => {
        if (!col || !req) return;
        setSaving(true);
        try {
            const next = { ...col, items: replaceRequest(col.items, req) };
            await api.apiSaveCollection(project, next, collectionFile);
            setCol(next); setDirty(false); message.success(`Saved to ${collectionFile}`); onSaved();
        } catch (e) { message.error(errText(e)); } finally { setSaving(false); }
    };
    const close = () => { if (dirty && !window.confirm('Close without saving the changes to this request?')) return; onClose(); };
    const chip = (name: string, from: string, color?: string) => <Tooltip key={from + name} title={`${from}: click to insert {{${name}}} into the URL (or copy it)`}><Tag color={color} style={{ cursor: 'pointer' }} onMouseDown={(e) => e.preventDefault()} onClick={() => insert(name)}>{`{{${name}}}`}</Tag></Tooltip>;
    return (
        <Drawer open={!!requestId} onClose={close} width={Math.min(900, window.innerWidth - 40)} destroyOnClose
            title={req ? <span>Edit request: {req.name}</span> : 'Edit request'}
            extra={<Space><Typography.Text type="secondary" style={{ fontSize: 12 }}>Stored in {collectionFile}</Typography.Text><Button type="primary" loading={saving} disabled={!dirty} onClick={() => void save()}>Save</Button></Space>}>
            {err ? <Alert type="error" message={err} /> : !col ? <Spin /> : !req ? <Empty description="This request is no longer in the collection." /> : (
                <Space direction="vertical" style={{ width: '100%' }} size={12}>
                    <Space.Compact style={{ width: '100%' }}>
                        <Select style={{ width: 110 }} value={req.method} onChange={(m) => set({ method: m })} aria-label="Method" options={['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map((m) => ({ value: m, label: m }))} />
                        <Input ref={(x) => { urlRef.current = x?.input ?? null; }} className="mono" value={req.url} onChange={(e) => set({ url: e.target.value })} aria-label="URL" />
                    </Space.Compact>
                    <div className="up-values">
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>Use a value: </Typography.Text>
                        {columns.map((c) => chip(c, 'Test data column', 'purple'))}
                        {saved.map((c) => chip(c, 'Saved by an earlier request', 'blue'))}
                        {vars.map((c) => chip(c, 'Collection variable'))}
                        {!columns.length && !saved.length && !vars.length && <Typography.Text type="secondary" style={{ fontSize: 12 }}>none yet — add test data to the scenario, or save a value from an earlier request.</Typography.Text>}
                    </div>
                    <Tabs size="small" items={[
                        { key: 'checks', label: <span>Validations <Tag bordered={false}>{req.checks.length}</Tag></span>, children: <ChecksEditor checks={req.checks} columns={columns} onChange={(checks) => set({ checks })} /> },
                        { key: 'extract', label: <span>Save values (correlation) <Tag bordered={false}>{req.extract.length}</Tag></span>, children: <ExtractEditor rules={req.extract} onChange={(extract) => set({ extract })} /> },
                        { key: 'headers', label: <span>Headers <Tag bordered={false}>{req.headers.length}</Tag></span>, children: <KvList list={req.headers} what="header" onChange={(headers) => set({ headers })} /> },
                        { key: 'query', label: <span>Query <Tag bordered={false}>{req.query.length}</Tag></span>, children: <KvList list={req.query} what="parameter" onChange={(query) => set({ query })} /> },
                        { key: 'body', label: 'Body', children: req.body.mode === 'form' || req.body.mode === 'multipart'
                            ? <KvList list={req.body.form ?? []} what="field" onChange={(form) => set({ body: { ...req.body, form } })} />
                            : <Space direction="vertical" style={{ width: '100%' }}>
                                <Select size="small" style={{ width: 160 }} value={req.body.mode} onChange={(mode) => set({ body: { ...req.body, mode } })} aria-label="Body type" options={[{ value: 'none', label: 'No body' }, { value: 'json', label: 'JSON' }, { value: 'text', label: 'Text' }, { value: 'xml', label: 'XML' }]} />
                                {req.body.mode !== 'none' && <Input.TextArea className="mono" autoSize={{ minRows: 6, maxRows: 24 }} value={req.body.text ?? ''} onChange={(e) => set({ body: { ...req.body, text: e.target.value } })} aria-label="Body" />}
                            </Space> },
                    ]} />
                </Space>
            )}
        </Drawer>
    );
}

// ---------------------------------------------------------------- check user path

const FROM: Record<string, { label: string; color: string }> = { saved: { label: 'saved earlier', color: 'blue' }, data: { label: 'test data', color: 'purple' }, configuration: { label: 'configuration', color: 'default' }, missing: { label: 'not set', color: 'error' } };
/** Web Vitals rated as Google does (good / needs improvement / poor), from the browser baseline's levels. */
const VITAL_NAME: Record<string, string> = { lcp: 'LCP', fcp: 'FCP', ttfb: 'TTFB', inp: 'INP', cls: 'CLS' };
const VITAL_HELP: Record<string, string> = { lcp: 'Largest Contentful Paint: the main content shown', fcp: 'First Contentful Paint: anything shown', ttfb: 'Time to First Byte: the server answered', inp: 'Interaction to Next Paint: the page answered a click or key', cls: 'Cumulative Layout Shift: how much the page jumped' };
const rateVital = (metric: string, value: number): { label: string; color: string } => {
    const l = BASELINES.browser.slas.find((x) => x.target === `cwv:${metric}:*`);
    const good = (l?.warn?.p75 ?? Infinity) / (metric === 'cls' ? 1000 : 1), poor = (l?.p75 ?? Infinity) / (metric === 'cls' ? 1000 : 1);
    return value <= good ? { label: 'good', color: 'success' } : value <= poor ? { label: 'needs improvement', color: 'warning' } : { label: 'poor', color: 'error' };
};
const vitalText = (metric: string, value: number) => (metric === 'cls' ? value.toFixed(3) : value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`);
export function VitalTags({ vitals }: { vitals: NonNullable<LoadCheckStepDef['vitals']> }) {
    return <span className="up-vitals">{vitals.map((v) => { const r = rateVital(v.metric, v.value); return (
        <Tooltip key={v.metric} title={`${VITAL_HELP[v.metric]} — ${r.label} (one user: the load test judges the 75th percentile of all users)`}>
            <Tag bordered={false} color={r.color}>{VITAL_NAME[v.metric]} {vitalText(v.metric, v.value)}</Tag>
        </Tooltip>); })}</span>;
}
const pretty = (body: string) => { try { return JSON.stringify(JSON.parse(body), null, 2); } catch { return body; } };
const clip = (s: string, n = 20_000) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);

function StepDetail({ s, onEdit }: { s: LoadCheckStepDef; onEdit?: () => void }) {
    const headers = (h: Record<string, string>) => <pre className="up-pre">{Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\n') || '(none)'}</pre>;
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={8}>
            {s.error && <Alert type="error" showIcon message={s.error} />}
            {(s.missing?.length ?? 0) > 0 && <Alert type="warning" showIcon message={<>Not set: {s.missing!.map((m) => <Typography.Text code key={m}>{`{{${m}}}`}</Typography.Text>)} — save it from an earlier response (Save values), add a test data column, or set it in the environment.</>} />}
            {s.used && s.used.length > 0 && <div>
                <Typography.Text strong style={{ fontSize: 12 }}>Values filled in</Typography.Text>
                <Table size="small" pagination={false} rowKey="name" dataSource={s.used} columns={[
                    { title: 'Name', dataIndex: 'name', render: (v: string) => <Typography.Text code>{`{{${v}}}`}</Typography.Text>, width: 200 },
                    { title: 'Value', dataIndex: 'value', render: (v: string) => <span className="mono" style={{ wordBreak: 'break-all' }}>{v}</span> },
                    { title: 'From', dataIndex: 'from', width: 130, render: (v: string) => <Tag bordered={false} color={FROM[v]?.color}>{FROM[v]?.label ?? v}</Tag> },
                ]} />
            </div>}
            <Tabs size="small" items={[
                ...(s.request ? [{ key: 'sent', label: 'Sent', children: <>
                    <div className="mono" style={{ wordBreak: 'break-all', marginBottom: 6 }}><b>{s.request.method}</b> {s.request.url}</div>
                    {headers(s.request.headers)}
                    {s.request.body && <pre className="up-pre">{clip(pretty(s.request.body))}</pre>}
                </> }] : []),
                ...(s.response ? [{ key: 'received', label: <span>Received <Tag bordered={false} color={s.response.status < 400 ? 'success' : 'error'}>{s.response.status}</Tag></span>, children: <>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>{s.response.status} {s.response.statusText} · {s.response.timeMs} ms · {s.response.size} bytes</Typography.Text>
                    {headers(s.response.headers)}
                    <pre className="up-pre">{clip(pretty(s.response.body)) || '(empty)'}</pre>
                </> }] : []),
                ...(s.checks?.length ? [{ key: 'checks', label: <span>Validations <Tag bordered={false} color={s.checks.every((c) => c.pass) ? 'success' : 'error'}>{s.checks.filter((c) => c.pass).length}/{s.checks.length}</Tag></span>, children:
                    <Space direction="vertical" size={2}>{s.checks.map((c, i) => <span key={i}>{c.pass ? <CheckCircleFilled style={{ color: 'var(--ok, #1a7f37)' }} /> : <CloseCircleFilled style={{ color: 'var(--bad, #cf222e)' }} />} {c.message}{!c.pass && c.actual !== undefined && <Typography.Text type="secondary"> (got {c.actual})</Typography.Text>}</span>)}</Space> }] : []),
                ...(s.extracted?.length ? [{ key: 'saved', label: <span>Values saved <Tag bordered={false} color={s.extracted.every((x) => x.found) ? 'blue' : 'warning'}>{s.extracted.length}</Tag></span>, children:
                    <Descriptions size="small" column={1} bordered items={s.extracted.map((x) => ({ key: x.variable, label: <Typography.Text code>{`{{${x.variable}}}`}</Typography.Text>, children: x.found ? <span className="mono" style={{ wordBreak: 'break-all' }}>{x.value}</span> : <Typography.Text type="danger">not found in the response</Typography.Text> }))} /> }] : []),
            ]} />
            {onEdit && <Button size="small" icon={<EditOutlined />} onClick={onEdit}>Edit this request (validations, saved values, data)</Button>}
        </Space>
    );
}

/**
 * Check user path: one virtual user runs the path once and every request is shown — sent, received, validations,
 * values saved and used. Dynamic values (ids, tokens) a recording kept as fixed text are found by replaying the
 * path twice and correlated in one click.
 */
export function CheckUserPath({ open, onClose, project, env, file, sc, population, onEdit, onCollectionChanged }: {
    open: boolean; onClose: () => void; project: string; env?: string; file: string | null; sc: LoadScenarioDef; population?: string;
    onEdit?: (requestId: string) => void; onCollectionChanged?: () => void;
}) {
    const { message } = App.useApp();
    const [res, setRes] = React.useState<LoadCheckDef | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [err, setErr] = React.useState<string | null>(null);
    const [corr, setCorr] = React.useState<{ busy: boolean; list: CorrelationCandidateDef[] | null; pick: Set<number>; err?: string }>({ busy: false, list: null, pick: new Set() });
    const run = React.useCallback(async () => {
        setBusy(true); setErr(null); setRes(null);
        try { setRes(await api.loadCheck({ project, env, ...(file ? { file } : {}), scenario: sc, ...(population ? { population } : {}) })); }
        catch (e) { setErr(errText(e)); } finally { setBusy(false); }
    }, [project, env, file, sc, population]);
    React.useEffect(() => { if (open) { void run(); setCorr({ busy: false, list: null, pick: new Set() }); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
    const findDynamic = async () => {
        setCorr({ busy: true, list: null, pick: new Set() });
        try {
            const c = await api.apiCollection(sc.collection);
            const r = await api.apiCorrelate({ project, env, collection: c.collection });
            setCorr({ busy: false, list: r.candidates, pick: new Set(r.candidates.map((_, i) => i)) });
        } catch (e) { setCorr({ busy: false, list: null, pick: new Set(), err: errText(e) }); }
    };
    const applyCorr = async () => {
        if (!corr.list) return;
        setCorr({ ...corr, busy: true });
        try {
            const c = await api.apiCollection(sc.collection);
            const r = await api.apiCorrelateApply({ collection: c.collection, candidates: corr.list.filter((_, i) => corr.pick.has(i)) });
            await api.apiSaveCollection(project, r.collection, sc.collection);
            message.success(`Correlated ${r.changed} value${r.changed === 1 ? '' : 's'}; saved to ${sc.collection}. Checking again…`);
            setCorr({ busy: false, list: null, pick: new Set() });
            onCollectionChanged?.();
            await run();
        } catch (e) { setCorr({ ...corr, busy: false, err: errText(e) }); }
    };
    const failed = res?.steps.filter((s) => !s.ok).length ?? 0;
    const poorPages = (res?.steps ?? []).map((x) => ({ id: x.id, name: x.name, poor: (x.vitals ?? []).filter((v) => rateVital(v.metric, v.value).label === 'poor') })).filter((x) => x.poor.length);
    const api_ = !sc.browserPath && !population;
    return (
        <Drawer open={open} onClose={onClose} width={Math.min(1000, window.innerWidth - 40)} destroyOnClose
            title={<span><ExperimentOutlined /> Check user path{res ? ` — ${res.path}` : ''}</span>}
            extra={<Button icon={<ReloadOutlined />} loading={busy} onClick={() => void run()}>Check again</Button>}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>
                One virtual user runs the path once{env ? <> against <b>{env}</b></> : ''}{sc.data ? ', with the first test data row' : ''}, without think time{sc.browserPath ? ', in a real browser (Web Vitals rated as Google does)' : ''}. Nothing is load-tested; use it after recording or editing, before the run.
            </Typography.Paragraph>
            {busy && !res && <div style={{ textAlign: 'center', padding: 40 }}><Spin /><div style={{ marginTop: 8 }}><Typography.Text type="secondary">Running the user path once…</Typography.Text></div></div>}
            {err && <Alert type="error" showIcon message="The check could not run" description={err} />}
            {res && <Space direction="vertical" style={{ width: '100%' }} size={12}>
                {res.ok && poorPages.length > 0 && <Alert type="warning" showIcon message={`Works, but Web Vitals are poor on ${poorPages.length} page${poorPages.length === 1 ? '' : 's'}: the industry baseline would fail it under load if most users see this.`}
                    description={<ul style={{ margin: 0, paddingInlineStart: 18 }}>{poorPages.map((x) => <li key={x.id}>{x.name}: {x.poor.map((v) => `${VITAL_NAME[v.metric]} ${vitalText(v.metric, v.value)}`).join(', ')}</li>)}</ul>} />}
                <Alert type={res.ok ? 'success' : 'error'} showIcon
                    message={res.ok ? `The user path works: ${res.steps.filter((s) => s.kind !== 'transaction').length} ${sc.browserPath ? 'browser steps' : 'requests'} passed in ${(res.durationMs / 1000).toFixed(1)} s.` : `${failed} step${failed === 1 ? '' : 's'} failed. Open ${failed === 1 ? 'it' : 'them'} below to see what was sent and received.`}
                    description={res.notes.length ? <ul style={{ margin: 0, paddingInlineStart: 18 }}>{res.notes.map((n) => <li key={n}>{n}</li>)}</ul> : undefined} />
                {api_ && res.steps.some((s) => s.response && (s.response.status === 401 || s.response.status === 403)) && <Alert type="warning" showIcon
                    message="Refused (401 / 403): often a token or session id the recording kept as fixed text."
                    action={<Button size="small" onClick={() => void findDynamic()} loading={corr.busy && !corr.list}>Find dynamic values</Button>} />}
                {res.row && <Collapse size="small" items={[{ key: 'r', label: <span>Test data row used <Tag bordered={false}>1 of {res.rows}</Tag></span>, children:
                    <Descriptions size="small" column={2} items={Object.entries(res.row).map(([k, v]) => ({ key: k, label: k, children: <span className="mono">{v}</span> }))} /> }]} />}
                <Collapse size="small" defaultActiveKey={res.steps.map((s, i) => (s.ok ? null : `${i}:${s.id}`)).filter((k): k is string => !!k).slice(0, 1)} items={res.steps.map((s, i) => ({
                    key: `${i}:${s.id}`,
                    label: <span className={s.kind === 'transaction' ? 'up-tx' : undefined}>
                        {s.ok ? <CheckCircleFilled style={{ color: 'var(--ok, #1a7f37)' }} /> : <CloseCircleFilled style={{ color: 'var(--bad, #cf222e)' }} />}{' '}
                        {s.request && !s.name.toUpperCase().startsWith(`${s.request.method} `) && <b className="mono" style={{ fontSize: 11 }}>{s.request.method} </b>}{s.name}
                        {s.response && <Tag bordered={false} color={s.response.status < 400 ? 'success' : 'error'} style={{ marginInlineStart: 8 }}>{s.response.status}</Tag>}
                        {(s.missing?.length ?? 0) > 0 && <Tag bordered={false} color="warning">value not set</Tag>}
                        <Typography.Text type="secondary" style={{ marginInlineStart: 8, fontSize: 12 }}>{s.ms >= 1000 ? `${(s.ms / 1000).toFixed(2)} s` : `${Math.round(s.ms)} ms`}</Typography.Text>
                        {s.vitals && <VitalTags vitals={s.vitals} />}
                    </span>,
                    children: s.kind === 'transaction' ? <Typography.Text type="secondary">A transaction of the path: the requests in it are listed after it.</Typography.Text>
                        : s.kind === 'step' && !s.request ? (s.error ? <Alert type="error" showIcon message={s.error} /> : <Space direction="vertical" size={4}>
                            <Typography.Text type="secondary">A browser step: done in {Math.round(s.ms)} ms.</Typography.Text>
                            {s.vitals && <span>Web Vitals of the page: <VitalTags vitals={s.vitals} /></span>}
                        </Space>)
                        : <StepDetail s={s} onEdit={api_ && s.kind === 'request' && onEdit ? () => onEdit(s.id) : undefined} />,
                }))} />
                {api_ && <div className="ap-card">
                    <Space wrap>
                        <Typography.Text strong><LinkOutlined /> Dynamic values</Typography.Text>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>Ids, tokens and keys the server makes new each time, which the recording kept as fixed text. The path is replayed twice to find them.</Typography.Text>
                        <Button size="small" loading={corr.busy && !corr.list} onClick={() => void findDynamic()}>Find dynamic values</Button>
                    </Space>
                    {corr.err && <Alert style={{ marginTop: 8 }} type="error" message={corr.err} />}
                    {corr.list && (corr.list.length === 0 ? <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>None found: every value that changed between the two replays is already saved and reused.</Typography.Paragraph> : <>
                        <Table<CorrelationCandidateDef & { i: number }> size="small" style={{ marginTop: 8 }} pagination={false} rowKey={(r) => `${r.from}:${r.variable}`} dataSource={corr.list.map((c, i) => ({ ...c, i }))} columns={[
                            { title: '', width: 36, render: (_: unknown, r: CorrelationCandidateDef & { i: number }) => <Checkbox checked={corr.pick.has(r.i)} onChange={(e) => { const p = new Set(corr.pick); if (e.target.checked) p.add(r.i); else p.delete(r.i); setCorr({ ...corr, pick: p }); }} aria-label={`Correlate ${r.variable}`} /> },
                            { title: 'Save', render: (_: unknown, r: CorrelationCandidateDef) => <span><Typography.Text code>{`{{${r.variable}}}`}</Typography.Text> from {r.fromName} ({r.source} {r.path})</span> },
                            { title: 'Use in', render: (_: unknown, r: CorrelationCandidateDef) => r.to.map((t) => `${t.requestName} (${t.where} ${t.field})`).join(', ') },
                            { title: 'Seen', render: (_: unknown, r: CorrelationCandidateDef) => <span className="mono" style={{ fontSize: 11 }}>{r.samples[0]} → {r.samples[1]}</span> },
                        ]} />
                        <Button type="primary" size="small" style={{ marginTop: 8 }} disabled={!corr.pick.size} loading={corr.busy} onClick={() => void applyCorr()}>Correlate {corr.pick.size} and save the collection</Button>
                    </>)}
                </div>}
            </Space>}
        </Drawer>
    );
}
