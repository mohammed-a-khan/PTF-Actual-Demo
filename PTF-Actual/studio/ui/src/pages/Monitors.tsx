/**
 * Production monitors: a page check or framework scenarios on a schedule against a live environment. The board
 * shows each monitor's state, uptime and response times; a monitor's history shows its checks, incidents and the
 * screenshots of failed page checks. Alerts go to Teams / Slack / a webhook after failures in a row.
 */
import React from 'react';
import { Alert, App, Button, Descriptions, Drawer, Empty, Form, Input, InputNumber, Modal, Popconfirm, Radio, Select, Space, Statistic, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import { DeleteOutlined, EditOutlined, PlayCircleOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { api, MonitorCheckDef, MonitorDefIn, MonitorStatsDef, MonitorViewDef } from '../api';
import { errText, useStudio } from '../state';
import { navigate, useRoute } from '../route';
import { SlowLoading } from '../components/SlowLoading';
import '../styles-tests.css';

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '–');
const ms = (n?: number) => (n === undefined || n === null ? '–' : n >= 10_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);

function State({ m }: { m: MonitorViewDef }) {
    if (m.busy) return <Tag bordered={false} color="processing">Checking</Tag>;
    if (!m.enabled) return <Tag bordered={false}>Off</Tag>;
    if (!m.last) return <Tag bordered={false}>No check yet</Tag>;
    if (m.last.ok) return <Tag bordered={false} color="success">Up</Tag>;
    return <Tooltip title={m.last.error}><Tag bordered={false} color="error">Down{m.streak > 1 ? ` (${m.streak}×)` : ''}</Tag></Tooltip>;
}

/** The last checks as bars: height = time, colour = pass or fail. */
function Bars({ checks, height = 28, width = 160 }: { checks: Array<{ ok: boolean; ms: number; at: string }>; height?: number; width?: number }) {
    if (!checks.length) return <Typography.Text type="secondary">–</Typography.Text>;
    const max = Math.max(...checks.map((c) => c.ms), 1);
    const w = width / Math.max(checks.length, 20);
    return (
        <svg width={width} height={height} role="img" aria-label={`${checks.filter((c) => !c.ok).length} of the last ${checks.length} checks failed`}>
            {checks.map((c, i) => { const h = c.ok ? Math.max(2, (c.ms / max) * (height - 2)) : height; return <rect key={i} x={i * w} y={height - h} width={Math.max(1, w - 1)} height={h} fill={c.ok ? 'var(--ok, #12b76a)' : 'var(--bad, #f04438)'}><title>{`${when(c.at)}: ${c.ok ? 'ok' : 'failed'}, ${ms(c.ms)}`}</title></rect>; })}
        </svg>
    );
}

function Editor({ open, init, onClose, onSaved }: { open: boolean; init: MonitorDefIn | null; onClose: () => void; onSaved: () => void }) {
    const { message } = App.useApp();
    const { env: disc } = useStudio();
    const [m, setM] = React.useState<MonitorDefIn | null>(null);
    React.useEffect(() => {
        if (!open) return;
        const project = init?.project ?? disc?.projects[0] ?? '';
        setM(init ?? { name: '', kind: 'page', project, env: (disc?.environments[project] ?? [])[0] ?? '', everyMinutes: 5, enabled: true, page: { url: '' } });
    }, [open, init, disc]);
    if (!m) return null;
    const set = (x: Partial<MonitorDefIn>) => setM({ ...m, ...x });
    const save = async () => { try { await api.monitorSave(m); message.success(`Saved ${m.name}. The monitors are in .cs-studio/monitors.json: commit it to share them.`); onSaved(); onClose(); } catch (e) { message.error(errText(e)); } };
    return (
        <Modal open={open} onCancel={onClose} title={init?.id ? `Edit ${init.name}` : 'New monitor'} okText="Save" onOk={() => void save()} width={640} destroyOnClose>
            <Form layout="vertical" size="small">
                <Form.Item label="Name" required><Input value={m.name} onChange={(e) => set({ name: e.target.value })} placeholder="Shop home page" aria-label="Monitor name" /></Form.Item>
                <Form.Item label="What it checks"><Radio.Group value={m.kind} onChange={(e) => set({ kind: e.target.value, ...(e.target.value === 'page' ? { page: m.page ?? { url: '' } } : { scenarios: m.scenarios ?? { tags: '@monitor' }, everyMinutes: Math.max(5, m.everyMinutes) }) })} optionType="button"
                    options={[{ value: 'page', label: 'A page' }, { value: 'scenarios', label: 'Test scenarios' }]} /></Form.Item>
                <Space wrap>
                    <Form.Item label="Project"><Select style={{ width: 160 }} value={m.project} onChange={(v) => set({ project: v, env: (disc?.environments[v] ?? [])[0] ?? '' })} options={(disc?.projects ?? []).map((p) => ({ value: p, label: p }))} aria-label="Project" /></Form.Item>
                    <Form.Item label="Environment"><Select style={{ width: 130 }} value={m.env} onChange={(v) => set({ env: v })} options={(disc?.environments[m.project] ?? []).map((e) => ({ value: e, label: e }))} aria-label="Environment" /></Form.Item>
                    <Form.Item label="Every (minutes)"><InputNumber min={m.kind === 'scenarios' ? 5 : 1} max={10080} value={m.everyMinutes} onChange={(v) => set({ everyMinutes: Number(v) || 5 })} aria-label="Every (minutes)" /></Form.Item>
                    <Form.Item label="On"><Switch checked={m.enabled} onChange={(v) => set({ enabled: v })} aria-label="Monitor on" /></Form.Item>
                </Space>
                {m.kind === 'page' ? <>
                    <Form.Item label="Address" required><Input value={m.page?.url} onChange={(e) => set({ page: { ...m.page!, url: e.target.value } })} placeholder="https://shop.example.com/" aria-label="Page address" /></Form.Item>
                    <Space wrap>
                        <Form.Item label="Text on the page"><Input value={m.page?.expectText} onChange={(e) => set({ page: { ...m.page!, expectText: e.target.value } })} placeholder="e.g. Sign in" aria-label="Text on the page" /></Form.Item>
                        <Form.Item label="Status"><InputNumber value={m.page?.expectStatus} onChange={(v) => set({ page: { ...m.page!, expectStatus: v ? Number(v) : undefined } })} placeholder="2xx/3xx" aria-label="Expected status" /></Form.Item>
                        <Form.Item label="At most (ms)"><InputNumber value={m.page?.maxMs} min={100} onChange={(v) => set({ page: { ...m.page!, maxMs: v ? Number(v) : undefined } })} aria-label="At most milliseconds" /></Form.Item>
                    </Space>
                </> : <>
                    <Form.Item label="Tags" extra="The scenarios with these tags run (as in Run tests), e.g. @monitor. Keep them short and read-only: they run on a live environment."><Input value={m.scenarios?.tags} onChange={(e) => set({ scenarios: { ...m.scenarios, tags: e.target.value } })} aria-label="Tags" /></Form.Item>
                    <Form.Item label="Feature files (optional)"><Select mode="tags" value={m.scenarios?.features ?? []} onChange={(v) => set({ scenarios: { ...m.scenarios, features: v } })} placeholder="test/shop/features/login.feature" aria-label="Feature files" /></Form.Item>
                </>}
                <Form.Item label="Alert" extra="A Studio secret (or {env:NAME}) holding the Teams / Slack / webhook address. Sent after the failures in a row, and when it recovers.">
                    <Space wrap>
                        <Select style={{ width: 120 }} value={m.alert?.kind ?? 'teams'} onChange={(v) => set({ alert: { kind: v, secret: m.alert?.secret ?? '', after: m.alert?.after ?? 2 } })} options={[{ value: 'teams', label: 'Teams' }, { value: 'slack', label: 'Slack' }, { value: 'webhook', label: 'Webhook' }]} aria-label="Alert kind" />
                        <Input style={{ width: 220 }} value={m.alert?.secret ?? ''} onChange={(e) => set({ alert: e.target.value ? { kind: m.alert?.kind ?? 'teams', secret: e.target.value, after: m.alert?.after ?? 2 } : undefined })} placeholder="MONITOR_WEBHOOK" aria-label="Alert secret" />
                        <span><Typography.Text type="secondary">after </Typography.Text><InputNumber min={1} max={10} value={m.alert?.after ?? 2} disabled={!m.alert} onChange={(v) => m.alert && set({ alert: { ...m.alert, after: Number(v) || 2 } })} aria-label="Failures before the alert" style={{ width: 64 }} /><Typography.Text type="secondary"> failures in a row</Typography.Text></span>
                    </Space>
                </Form.Item>
            </Form>
        </Modal>
    );
}

function Stats({ title, s }: { title: string; s: MonitorStatsDef }) {
    return <div style={{ minWidth: 150 }}><Statistic title={title} value={s.uptime ?? '–'} suffix={s.uptime !== null ? '%' : ''} precision={s.uptime !== null && s.uptime < 100 ? 2 : 0} /><Typography.Text type="secondary" style={{ fontSize: 12 }}>{s.checks} checks · p95 {ms(s.p95)}{s.lcpP75 ? ` · LCP p75 ${ms(s.lcpP75)}` : ''}</Typography.Text></div>;
}

function Shot({ id, file }: { id: string; file: string }) {
    const [src, setSrc] = React.useState<string | null>(null);
    React.useEffect(() => { let u: string | null = null; api.monitorShot(id, file).then((x) => { u = x; setSrc(x); }).catch(() => undefined); return () => { if (u) URL.revokeObjectURL(u); }; }, [id, file]);
    return src ? <img src={src} alt="The page when the check failed" style={{ maxWidth: '100%', border: '1px solid var(--panel-border)' }} /> : null;
}

export function Monitors() {
    const { message } = App.useApp();
    const route = useRoute();
    const here = route[0] === 'monitors';
    const openId = here ? route[1] : undefined;
    const [data, setData] = React.useState<{ monitors: MonitorViewDef[]; background: { pid: number; since: string } | null; file: string } | null>(null);
    const [detail, setDetail] = React.useState<(MonitorViewDef & { checks: MonitorCheckDef[]; month: MonitorStatsDef }) | null>(null);
    const [edit, setEdit] = React.useState<{ open: boolean; init: MonitorDefIn | null }>({ open: false, init: null });
    const [running, setRunning] = React.useState<string | null>(null);
    const load = React.useCallback(async () => { try { setData(await api.monitors()); } catch (e) { message.error(errText(e)); } }, [message]);
    React.useEffect(() => { if (!here) return; void load(); const t = window.setInterval(() => void load(), 15_000); return () => window.clearInterval(t); }, [here, load]);
    React.useEffect(() => { if (!openId) { setDetail(null); return; } api.monitor(openId).then(setDetail).catch((e) => message.error(errText(e))); }, [openId, data, message]);
    const runNow = async (m: MonitorViewDef) => {
        setRunning(m.id);
        try { const r = await api.monitorRun(m.id); if (r.ok) message.success(`${m.name}: ok in ${ms(r.ms)}.`); else message.warning(`${m.name}: ${r.error}`); await load(); }
        catch (e) { message.error(errText(e)); } finally { setRunning(null); }
    };
    if (!data) return <SlowLoading what="the monitors" />;
    return (
        <div className="panel" style={{ height: 'calc(100vh - var(--chrome))', display: 'flex', flexDirection: 'column' }}>
            <div className="toolbar">
                <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setEdit({ open: true, init: null })}>New monitor</Button>
                {data.background && <Tag bordered={false} color="processing">Run by cs-test-studio monitor (pid {data.background.pid}) since {when(data.background.since)}</Tag>}
                <span style={{ flex: 1 }} />
                <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} aria-label="Refresh" />
            </div>
            <div style={{ flex: 1, overflow: 'auto' }}>
                {!data.monitors.length
                    ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 60 }} description={<span>No monitors. Check a page or run a few read-only scenarios on a live environment every few minutes, with an alert when they fail.<br /><Button type="link" onClick={() => setEdit({ open: true, init: null })}>New monitor</Button></span>} />
                    : <Table<MonitorViewDef> size="small" rowKey="id" pagination={false} dataSource={data.monitors} onRow={(m) => ({ onClick: () => navigate(['monitors', m.id]), style: { cursor: 'pointer' } })}
                        columns={[
                            { title: 'Monitor', key: 'n', render: (_, m) => <div className="q-name"><span>{m.name}</span><Typography.Text type="secondary" style={{ fontSize: 12 }}>{m.kind === 'page' ? m.page?.url : `scenarios ${[m.scenarios?.tags, ...(m.scenarios?.features ?? [])].filter(Boolean).join(', ')}`} · {m.project}/{m.env} · every {m.everyMinutes} min</Typography.Text></div> },
                            { title: 'State', key: 's', width: 120, render: (_, m) => <State m={m} /> },
                            { title: 'Last 24 h', key: 'u', width: 130, render: (_, m) => m.day.uptime === null ? '–' : <span>{m.day.uptime}% up<br /><Typography.Text type="secondary" style={{ fontSize: 12 }}>p95 {ms(m.day.p95)}</Typography.Text></span> },
                            { title: 'Recent checks', key: 'r', width: 180, render: (_, m) => <Bars checks={m.recent} /> },
                            { title: 'Last check', key: 'l', width: 150, render: (_, m) => when(m.last?.at) },
                            { title: '', key: 'a', width: 130, render: (_, m) => <Space onClick={(e) => e.stopPropagation()}>
                                <Tooltip title="Check now"><Button size="small" icon={<PlayCircleOutlined />} loading={running === m.id || m.busy} onClick={() => void runNow(m)} aria-label={`Check ${m.name} now`} /></Tooltip>
                                <Button size="small" icon={<EditOutlined />} onClick={() => setEdit({ open: true, init: m })} aria-label={`Edit ${m.name}`} />
                                <Popconfirm title={`Delete ${m.name} and its history?`} onConfirm={() => void api.monitorDelete(m.id).then(load).catch((e) => message.error(errText(e)))}><Button size="small" type="text" icon={<DeleteOutlined />} aria-label={`Delete ${m.name}`} /></Popconfirm>
                            </Space> },
                        ]} />}
            </div>
            <Drawer open={!!openId} onClose={() => navigate(['monitors'])} width={860} title={detail?.name ?? 'Monitor'} destroyOnClose
                extra={detail && <Button size="small" icon={<PlayCircleOutlined />} loading={running === detail.id || detail.busy} onClick={() => void runNow(detail)}>Check now</Button>}>
                {detail && <Space direction="vertical" style={{ width: '100%' }} size={16}>
                    <Space size={32} wrap><Stats title="Uptime, 24 hours" s={detail.day} /><Stats title="7 days" s={detail.week} /><Stats title="30 days" s={detail.month} /></Space>
                    <Bars checks={detail.checks.slice(-120)} width={800} height={60} />
                    {detail.last?.vitals && <Descriptions size="small" column={4} items={[{ key: 't', label: 'Time to first byte', children: ms(detail.last.vitals.ttfb) }, { key: 'f', label: 'First paint', children: ms(detail.last.vitals.fcp) }, { key: 'l', label: 'Largest paint', children: ms(detail.last.vitals.lcp) }, { key: 'c', label: 'Layout shift', children: detail.last.vitals.cls ?? '–' }]} />}
                    <div>
                        <Typography.Title level={5}>Incidents (7 days)</Typography.Title>
                        {!detail.week.incidents.length ? <Typography.Text type="secondary">None.</Typography.Text>
                            : <Table size="small" pagination={false} rowKey="from" dataSource={detail.week.incidents} columns={[
                                { title: 'From', dataIndex: 'from', render: when }, { title: 'To', dataIndex: 'to', render: (v?: string) => v ? when(v) : <Tag color="error" bordered={false}>ongoing</Tag> },
                                { title: 'Failed checks', dataIndex: 'checks', width: 110 }, { title: 'Why', dataIndex: 'error', ellipsis: true }]} />}
                    </div>
                    <div>
                        <Typography.Title level={5}>Failed checks</Typography.Title>
                        {detail.checks.filter((c) => !c.ok).slice(-5).reverse().map((c) => <div key={c.at} style={{ marginBottom: 12 }}>
                            <Alert type="error" showIcon message={`${when(c.at)}: ${c.error}`} description={c.alert} />
                            {c.shot && <div style={{ marginTop: 8 }}><Shot id={detail.id} file={c.shot} /></div>}
                        </div>)}
                        {!detail.checks.some((c) => !c.ok) && <Typography.Text type="secondary">None in 7 days.</Typography.Text>}
                    </div>
                </Space>}
            </Drawer>
            <Editor open={edit.open} init={edit.init} onClose={() => setEdit({ open: false, init: null })} onSaved={() => void load()} />
        </div>
    );
}
