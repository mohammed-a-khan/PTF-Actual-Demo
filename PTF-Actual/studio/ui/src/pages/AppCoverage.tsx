/**
 * Application coverage: which code of the application (a Node.js service run with its inspector open) each test
 * runs. Start recording, run the tests (one worker), and the Studio splits what ran by scenario: files and lines
 * run or never run, the tests behind each line, and the tests to run for a change of the application.
 */
import React from 'react';
import { Alert, App, Button, Drawer, Empty, Form, Input, Popconfirm, Progress, Space, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import { DeleteOutlined, PlayCircleOutlined, StopOutlined, AimOutlined } from '@ant-design/icons';
import { api, AppCovDef, AppCovFileDef, AppCovRowDef, AppCovSessionDef } from '../api';
import { errText } from '../state';
import { navigate, useRoute } from '../route';
import { useKept } from '../kept';
import { SlowLoading } from '../components/SlowLoading';
import '../styles-tests.css';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
const pctColor = (p: number) => (p >= 80 ? '#12b76a' : p >= 50 ? '#f79009' : '#f04438');

function Source({ id, file }: { id: string; file: string }) {
    const [d, setD] = React.useState<Awaited<ReturnType<typeof api.appCovFile>> | null>(null);
    const [err, setErr] = React.useState<string | null>(null);
    React.useEffect(() => { setD(null); api.appCovFile(id, file).then(setD).catch((e) => setErr(errText(e))); }, [id, file]);
    if (err) return <Alert type="error" message={err} />;
    if (!d) return <SlowLoading what="the coverage results" panel={false} />;
    if (!d.source) return <Alert type="info" showIcon message="The source of this file was not kept (mapped from a source map): lines run" description={<span className="mono">{d.lines.join(', ')}</span>} />;
    const ran = new Set(d.lines), known = new Set(d.knownLines);
    return (
        <pre className="mono" style={{ fontSize: 12, margin: 0, overflow: 'auto' }}>
            {d.source.split('\n').map((l, i) => {
                const n = i + 1, by = d.byLine[n];
                const bg = ran.has(n) ? 'rgba(18,183,106,0.15)' : known.has(n) ? 'rgba(240,68,56,0.15)' : undefined;
                return <Tooltip key={n} title={by ? `Run by: ${by.join(', ')}` : known.has(n) ? 'No test runs this line' : ''} placement="left">
                    <div style={{ background: bg, display: 'flex' }}><span style={{ flex: 'none', width: 44, color: 'var(--text-faint, #98a2b3)', textAlign: 'right', paddingRight: 8, userSelect: 'none' }}>{n}</span><span style={{ whiteSpace: 'pre' }}>{l || ' '}</span></div>
                </Tooltip>;
            })}
        </pre>
    );
}

export function AppCoverage() {
    const { message } = App.useApp();
    const route = useRoute();
    const here = route[0] === 'appcoverage';
    const openId = here ? route[1] : undefined;
    const [session, setSession] = React.useState<AppCovSessionDef | null>(null);
    const [list, setList] = React.useState<AppCovRowDef[]>([]);
    const [cov, setCov] = React.useState<AppCovDef | null>(null);
    const [file, setFile] = React.useState<string | null>(null);
    const [inspector, setInspector] = useKept('appcov.inspector', 'http://127.0.0.1:9229');
    const [include, setInclude] = useKept('appcov.include', '');
    const [appRoot, setAppRoot] = useKept('appcov.root', '');
    const [changed, setChanged] = React.useState('');
    const [tests, setTests] = React.useState<{ tests: Array<{ name: string; feature: string; files: string[] }>; coverages: number } | null>(null);
    const [busy, setBusy] = React.useState(false);
    const load = React.useCallback(async () => { try { const [s, l] = await Promise.all([api.appCovSession(), api.appCovList()]); setSession(s); setList(l); } catch (e) { message.error(errText(e)); } }, [message]);
    React.useEffect(() => { if (!here) return; void load(); const t = window.setInterval(() => void load(), 4000); return () => window.clearInterval(t); }, [here, load]);
    React.useEffect(() => { setFile(null); if (!openId) { setCov(null); return; } api.appCov(openId).then(setCov).catch((e) => message.error(errText(e))); }, [openId, message]);
    const start = async () => {
        setBusy(true);
        try { setSession(await api.appCovStart({ inspector, include: include.split(',').map((x) => x.trim()).filter(Boolean), ...(appRoot.trim() ? { appRoot: appRoot.trim() } : {}) })); message.success('Recording. Run the tests now (one worker): the coverage is split by scenario when the run ends.'); }
        catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    const findTests = async () => { try { setTests(await api.appCovTests(changed.split(/[\n,]/).map((x) => x.trim()).filter(Boolean))); } catch (e) { message.error(errText(e)); } };
    const runTests = async () => {
        const latest = list[0];
        if (!tests?.tests.length || !latest) return;
        try { const run = await api.startRun({ project: latest.project, env: latest.env, scenarios: [...new Set(tests.tests.map((t) => t.name))] }); navigate(['runs', run.id]); } catch (e) { message.error(errText(e)); }
    };
    return (
        <div className="panel" style={{ height: 'calc(100vh - var(--chrome))', display: 'flex', flexDirection: 'column', overflow: 'auto', padding: 12, gap: 12 }}>
            {session?.active
                ? <Alert type="info" showIcon message={`Recording the application at ${session.inspector} since ${when(session.startedAt!)} (${session.slices} slices so far)`}
                    description="Run the tests now, with one worker. When the run ends, its coverage appears below, split by scenario."
                    action={<Space direction="vertical"><Button size="small" type="primary" icon={<PlayCircleOutlined />} onClick={() => navigate(['runs'])}>Run tests</Button><Button size="small" icon={<StopOutlined />} onClick={() => void api.appCovStop().then(load)}>Stop</Button></Space>} />
                : <Form layout="inline" size="small">
                    <Form.Item label="Application inspector" tooltip="The application runs with node --inspect=host:port (on a test environment). Its address: http://host:port"><Input style={{ width: 220 }} value={inspector} onChange={(e) => setInspector(e.target.value)} aria-label="Inspector address" /></Form.Item>
                    <Form.Item label="Its code" tooltip="A folder or part of the path of the application's own files (empty: every file outside node_modules)"><Input style={{ width: 200 }} value={include} onChange={(e) => setInclude(e.target.value)} placeholder="/srv/shop/src" aria-label="Application code folder" /></Form.Item>
                    <Form.Item label="Names from" tooltip="Shown relative to this folder"><Input style={{ width: 160 }} value={appRoot} onChange={(e) => setAppRoot(e.target.value)} placeholder="/srv/shop" aria-label="Application folder" /></Form.Item>
                    <Form.Item><Button type="primary" icon={<AimOutlined />} loading={busy} onClick={() => void start()}>Start recording</Button></Form.Item>
                </Form>}
            {!list.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No coverage yet. Start recording, then run the tests." />
                : <Table<AppCovRowDef> size="small" rowKey="id" pagination={false} dataSource={list} onRow={(r) => ({ onClick: () => navigate(['appcoverage', r.id]), style: { cursor: 'pointer' } })}
                    columns={[
                        { title: 'Run', key: 'r', render: (_, r) => <div className="q-name"><span>{when(r.at)} · {r.project}/{r.env}</span><Typography.Text type="secondary" style={{ fontSize: 12 }}>{r.app}{r.errors.length ? ` · ${r.errors[0]}` : ''}</Typography.Text></div> },
                        { title: 'Lines run', key: 'p', width: 220, render: (_, r) => <Progress percent={r.total.percent} size="small" strokeColor={pctColor(r.total.percent)} format={() => `${r.total.percent}% of ${r.total.known}`} /> },
                        { title: 'Files', dataIndex: 'files', width: 70 }, { title: 'Scenarios', dataIndex: 'scenarios', width: 90 },
                        { title: '', key: 'x', width: 50, render: (_, r) => <Popconfirm title="Delete this coverage?" onConfirm={(e) => { e?.stopPropagation(); void api.appCovDelete(r.id).then(load); }} onCancel={(e) => e?.stopPropagation()}><Button size="small" type="text" icon={<DeleteOutlined />} onClick={(e) => e.stopPropagation()} aria-label="Delete the coverage" /></Popconfirm> },
                    ]} />}
            <div>
                <Typography.Title level={5}>Tests for a change of the application</Typography.Title>
                <Space align="start" wrap>
                    <Input.TextArea style={{ width: 420 }} rows={3} value={changed} onChange={(e) => setChanged(e.target.value)} placeholder={'The changed files, one a line\nsrc/price.js'} aria-label="Changed application files" />
                    <Space direction="vertical"><Button onClick={() => void findTests()} disabled={!changed.trim()}>Find the tests</Button>{!!tests?.tests.length && <Button type="primary" icon={<PlayCircleOutlined />} onClick={() => void runTests()}>Run these {new Set(tests.tests.map((t) => t.name)).size}</Button>}</Space>
                </Space>
                {tests && (tests.tests.length ? <Table size="small" style={{ marginTop: 8 }} pagination={false} rowKey={(t) => `${t.feature}/${t.name}`} dataSource={tests.tests} columns={[{ title: 'Scenario', dataIndex: 'name' }, { title: 'Feature', dataIndex: 'feature' }, { title: 'Runs', dataIndex: 'files', render: (f: string[]) => <span className="mono" style={{ fontSize: 12 }}>{f.join(', ')}</span> }]} />
                    : <Alert style={{ marginTop: 8 }} type="warning" showIcon message={`No recorded test runs these files (${tests.coverages} coverage run${tests.coverages === 1 ? '' : 's'} read).`} />)}
            </div>
            <Drawer open={!!openId} onClose={() => navigate(['appcoverage'])} width={960} title={cov ? `Coverage of ${when(cov.at)} · ${cov.total.percent}% of ${cov.total.known} lines` : 'Coverage'} destroyOnClose>
                {cov && <>
                    {cov.errors?.map((e) => <Alert key={e} type="warning" showIcon message={e} style={{ marginBottom: 8 }} />)}
                    <Tabs items={[
                        { key: 'files', label: `Files (${cov.files.length})`, children: file ? <><Button size="small" onClick={() => setFile(null)} style={{ marginBottom: 8 }}>All files</Button><Typography.Text strong className="mono" style={{ marginLeft: 8 }}>{file}</Typography.Text><Source id={cov.id} file={file} /></>
                            : <Table<AppCovFileDef> size="small" rowKey="file" pagination={false} dataSource={cov.files} onRow={(f) => ({ onClick: () => setFile(f.file), style: { cursor: 'pointer' } })}
                                columns={[
                                    { title: 'File', dataIndex: 'file', render: (v: string) => <span className="mono">{v}</span> },
                                    { title: 'Lines run', key: 'p', width: 220, render: (_, f) => <Progress percent={f.percent} size="small" strokeColor={pctColor(f.percent)} format={() => `${f.ran}/${f.known}`} /> },
                                    { title: 'Tests', key: 's', width: 260, ellipsis: true, render: (_, f) => f.scenarios.length ? f.scenarios.join(', ') : <Tag bordered={false} color="error">no test</Tag> },
                                ]} /> },
                        { key: 'scenarios', label: `Scenarios (${cov.scenarios.length})`, children: <Table size="small" rowKey={(s) => `${s.feature}/${s.name}`} pagination={false} dataSource={cov.scenarios}
                            columns={[{ title: 'Scenario', dataIndex: 'name' }, { title: 'Feature', dataIndex: 'feature' }, { title: 'Status', dataIndex: 'status', width: 90 },
                                { title: 'Application code', key: 'f', render: (_, s) => Object.keys(s.files).length ? <span className="mono" style={{ fontSize: 12 }}>{Object.entries(s.files).map(([f, l]) => `${f} (${l.length})`).join(', ')}</span> : <Typography.Text type="secondary">none</Typography.Text> }]} /> },
                    ]} />
                    {cov.outside > 0 && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{cov.outside} slices of code ran outside the scenarios (start-up, timers): not given to a test.</Typography.Text>}
                </>}
            </Drawer>
        </div>
    );
}
