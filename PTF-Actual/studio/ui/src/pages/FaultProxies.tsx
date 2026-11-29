/**
 * Fault proxies: a real service made slow or unreliable on purpose. Point the application (or the tests) at the
 * proxy's address instead of the service; rules decide what happens to each request (delay, error, cut, hang,
 * slow answer). Watch how the application copes: timeouts, retries, error pages.
 */
import React from 'react';
import { App, Button, Empty, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { DeleteOutlined, EditOutlined, MinusCircleOutlined, PauseCircleOutlined, PlayCircleOutlined, PlusOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { api, FaultProxyViewDef, FaultRuleDef } from '../api';
import { errText } from '../state';
import '../styles-apiperf.css';

const describe = (r: FaultRuleDef) => [
    r.latencyMs ? `+${r.latencyMs}${r.jitterMs ? `–${r.latencyMs + r.jitterMs}` : ''} ms` : '',
    r.error ? `${Math.round(r.error.rate * 100)}% → ${r.error.status ?? 503}` : '',
    r.resetRate ? `${Math.round(r.resetRate * 100)}% cut` : '',
    r.hangRate ? `${Math.round(r.hangRate * 100)}% never answer` : '',
    r.bandwidthKbps ? `${r.bandwidthKbps} KB/s` : '',
].filter(Boolean).join(', ') || 'passed on as it is';

function Editor({ open, init, onClose, onSaved }: { open: boolean; init: FaultProxyViewDef | null; onClose: () => void; onSaved: () => void }) {
    const { message } = App.useApp();
    const [name, setName] = React.useState('');
    const [target, setTarget] = React.useState('');
    const [port, setPort] = React.useState(0);
    const [rules, setRules] = React.useState<FaultRuleDef[]>([]);
    React.useEffect(() => { if (open) { setName(init?.name ?? ''); setTarget(init?.target ?? ''); setPort(init?.port ?? 0); setRules(init?.rules ?? [{ path: '*', latencyMs: 500 }]); } }, [open, init]);
    const set = (i: number, x: Partial<FaultRuleDef>) => setRules(rules.map((r, k) => (k === i ? { ...r, ...x } : r)));
    const pct = (v?: number) => (v === undefined ? undefined : Math.round(v * 100));
    const save = async () => { try { await api.faultSave({ ...(init ? { id: init.id } : {}), name, target, port, rules }); message.success(`Saved ${name}.`); onSaved(); onClose(); } catch (e) { message.error(errText(e)); } };
    return (
        <Modal open={open} onCancel={onClose} title={init ? `Edit ${init.name}` : 'New fault proxy'} okText="Save" onOk={() => void save()} width={900} destroyOnClose>
            <Form layout="vertical" size="small">
                <Space wrap>
                    <Form.Item label="Name" required><Input style={{ width: 200 }} value={name} onChange={(e) => setName(e.target.value)} placeholder="Payments slow" aria-label="Proxy name" /></Form.Item>
                    <Form.Item label="The service" required><Input style={{ width: 300 }} value={target} onChange={(e) => setTarget(e.target.value)} placeholder="https://payments.test.example.com" aria-label="Service address" /></Form.Item>
                    <Form.Item label="Port" tooltip="0: any free port"><InputNumber min={0} max={65535} value={port} onChange={(v) => setPort(Number(v) || 0)} aria-label="Proxy port" /></Form.Item>
                </Space>
                <Typography.Text type="secondary">Rules, the first that matches a request decides (shares are % of the matching requests):</Typography.Text>
                <Table size="small" pagination={false} rowKey={(_, i) => String(i)} dataSource={rules} style={{ marginTop: 8 }}
                    columns={[
                        { title: 'Method', key: 'm', width: 100, render: (_, r, i) => <Select size="small" style={{ width: 90 }} value={r.method ?? '*'} onChange={(v) => set(i, { method: v === '*' ? undefined : v })} options={['*', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => ({ value: m, label: m }))} aria-label="Method" /> },
                        { title: 'Path', key: 'p', render: (_, r, i) => <Input size="small" value={r.path} onChange={(e) => set(i, { path: e.target.value || undefined })} placeholder="/pay/*" aria-label="Path" /> },
                        { title: 'Delay ms', key: 'l', width: 90, render: (_, r, i) => <InputNumber size="small" min={0} value={r.latencyMs} onChange={(v) => set(i, { latencyMs: v ? Number(v) : undefined })} aria-label="Delay" /> },
                        { title: '+ up to', key: 'j', width: 90, render: (_, r, i) => <InputNumber size="small" min={0} value={r.jitterMs} onChange={(v) => set(i, { jitterMs: v ? Number(v) : undefined })} aria-label="Jitter" /> },
                        { title: 'Error %', key: 'e', width: 80, render: (_, r, i) => <InputNumber size="small" min={0} max={100} value={pct(r.error?.rate)} onChange={(v) => set(i, { error: v ? { rate: Number(v) / 100, status: r.error?.status ?? 503 } : undefined })} aria-label="Error share" /> },
                        { title: 'Status', key: 's', width: 80, render: (_, r, i) => <InputNumber size="small" min={400} max={599} value={r.error?.status ?? 503} disabled={!r.error} onChange={(v) => r.error && set(i, { error: { ...r.error, status: Number(v) || 503 } })} aria-label="Error status" /> },
                        { title: 'Cut %', key: 'c', width: 75, render: (_, r, i) => <InputNumber size="small" min={0} max={100} value={pct(r.resetRate)} onChange={(v) => set(i, { resetRate: v ? Number(v) / 100 : undefined })} aria-label="Cut share" /> },
                        { title: 'Hang %', key: 'h', width: 75, render: (_, r, i) => <InputNumber size="small" min={0} max={100} value={pct(r.hangRate)} onChange={(v) => set(i, { hangRate: v ? Number(v) / 100 : undefined })} aria-label="Hang share" /> },
                        { title: 'KB/s', key: 'b', width: 80, render: (_, r, i) => <InputNumber size="small" min={1} value={r.bandwidthKbps} onChange={(v) => set(i, { bandwidthKbps: v ? Number(v) : undefined })} aria-label="Bandwidth" /> },
                        { title: '', key: 'x', width: 40, render: (_, _r, i) => <Button size="small" type="text" icon={<MinusCircleOutlined />} onClick={() => setRules(rules.filter((_x, k) => k !== i))} aria-label="Remove the rule" /> },
                    ]} />
                <Button size="small" icon={<PlusOutlined />} style={{ marginTop: 8 }} onClick={() => setRules([...rules, { path: '*' }])}>Rule</Button>
            </Form>
        </Modal>
    );
}

export function FaultProxies() {
    const { message } = App.useApp();
    const [data, setData] = React.useState<{ proxies: FaultProxyViewDef[]; file: string } | null>(null);
    const [edit, setEdit] = React.useState<{ open: boolean; init: FaultProxyViewDef | null }>({ open: false, init: null });
    const load = React.useCallback(async () => { try { setData(await api.faults()); } catch (e) { message.error(errText(e)); } }, [message]);
    React.useEffect(() => { void load(); const t = window.setInterval(() => void load(), 3000); return () => window.clearInterval(t); }, [load]);
    const act = async (f: () => Promise<unknown>) => { try { await f(); await load(); } catch (e) { message.error(errText(e)); } };
    return (
        <div className="panel" style={{ height: 'calc(100vh - var(--chrome))', display: 'flex', flexDirection: 'column' }}>
            <div className="toolbar"><Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => setEdit({ open: true, init: null })}>New fault proxy</Button></div>
            <div style={{ flex: 1, overflow: 'auto' }}>
                {!data?.proxies.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 60 }} description="No fault proxies. Put one in front of a service the application calls, point the application at the proxy, and make the service slow or failing on purpose." />
                    : <Table<FaultProxyViewDef> size="small" rowKey="id" pagination={false} dataSource={data.proxies}
                        columns={[
                            { title: 'Proxy', key: 'n', render: (_, p) => <div className="q-name"><span>{p.name}</span><Typography.Text type="secondary" style={{ fontSize: 12 }}>{p.running ? <><b className="mono">{p.address}</b> → </> : ''}{p.target}</Typography.Text></div> },
                            { title: 'Rules', key: 'r', render: (_, p) => p.rules.map((r, i) => <div key={i} style={{ fontSize: 12 }}><span className="mono">{r.method ?? '*'} {r.path ?? '*'}</span>: {describe(r)}</div>) },
                            { title: 'Since started', key: 's', width: 260, render: (_, p) => p.stats ? <span style={{ fontSize: 12 }}>{p.stats.requests} requests · {p.stats.delayed} delayed · {p.stats.errors} errors · {p.stats.resets} cut · {p.stats.hangs} hung{p.stats.upstreamErrors ? ` · ${p.stats.upstreamErrors} service unreachable` : ''}</span> : <Tag bordered={false}>stopped</Tag> },
                            { title: '', key: 'a', width: 140, render: (_, p) => <Space>
                                {p.running ? <Tooltip title="Stop"><Button size="small" icon={<PauseCircleOutlined />} onClick={() => void act(() => api.faultStop(p.id))} aria-label={`Stop ${p.name}`} /></Tooltip>
                                    : <Tooltip title="Start"><Button size="small" type="primary" icon={<PlayCircleOutlined />} onClick={() => void act(() => api.faultStart(p.id))} aria-label={`Start ${p.name}`} /></Tooltip>}
                                <Button size="small" icon={<EditOutlined />} onClick={() => setEdit({ open: true, init: p })} aria-label={`Edit ${p.name}`} />
                                <Popconfirm title={`Delete ${p.name}?`} onConfirm={() => void act(() => api.faultDelete(p.id))}><Button size="small" type="text" icon={<DeleteOutlined />} aria-label={`Delete ${p.name}`} /></Popconfirm>
                            </Space> },
                        ]} />}
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: 12 }}><ThunderboltOutlined /> Kept in {data?.file ?? '.cs-studio/fault-proxies.json'} (commit it to share). In a pipeline: cs-test-studio fault-proxy --target … --latency 500 --error-rate 0.1</Typography.Paragraph>
            </div>
            <Editor open={edit.open} init={edit.init} onClose={() => setEdit({ open: false, init: null })} onSaved={() => void load()} />
        </div>
    );
}
