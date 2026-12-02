/**
 * Security checks: the traffic the tests already make (a UI run's traces, an API run, a HAR file) or a site opened
 * link by link, read by passive rules (headers, cookies, CORS, secrets and error details in answers…), and ZAP's
 * alerts when the team has a ZAP. Findings say why they matter and how to fix them; the team can accept a risk with
 * a reason (kept in .cs-studio/security.json). Reports: HTML, SARIF, JUnit, Markdown.
 */
import React from 'react';
import { Alert, App, Button, Checkbox, Collapse, Drawer, Empty, Form, Input, InputNumber, Modal, Popconfirm, Radio, Segmented, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { CheckOutlined, DeleteOutlined, DownloadOutlined, FileTextOutlined, PlusOutlined, ReloadOutlined, SafetyOutlined, SettingOutlined, StopOutlined, UndoOutlined } from '@ant-design/icons';
import { api, SecurityFindingDef, SecurityKind, SecurityScanDef, SecurityScanRow, SecuritySettingsDef, SecuritySeverity, SecuritySourcesDef, SecurityStartBody } from '../api';
import { errText, useStudio } from '../state';
import { navigate, useRoute } from '../route';
import { useKept } from '../kept';
import { SlowLoading } from '../components/SlowLoading';
import '../styles-tests.css';

const SEV: Record<SecuritySeverity, { color: string; label: string }> = {
    high: { color: 'red', label: 'High' }, medium: { color: 'orange', label: 'Medium' }, low: { color: 'blue', label: 'Low' }, info: { color: 'default', label: 'Info' },
};
const SEVS: SecuritySeverity[] = ['high', 'medium', 'low', 'info'];
const KIND: Record<SecurityKind, string> = { page: 'Site', 'ui-run': 'UI run', 'api-run': 'API run', har: 'HAR file', zap: 'ZAP' };
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

function Counts({ c, accepted }: { c: Record<SecuritySeverity, number>; accepted?: number }) {
    return <Space size={4} wrap>{SEVS.map((s) => <Tag key={s} bordered={false} color={c[s] ? SEV[s].color : 'default'} style={c[s] ? undefined : { opacity: 0.5 }}>{c[s]} {SEV[s].label.toLowerCase()}</Tag>)}{accepted ? <Tag bordered={false}>{accepted} accepted</Tag> : null}</Space>;
}

function NewScan({ open, onClose, onStarted, sources, settings }: { open: boolean; onClose: () => void; onStarted: (id: string) => void; sources: SecuritySourcesDef | null; settings: SecuritySettingsDef | null }) {
    const { message } = App.useApp();
    const { env: disc } = useStudio();
    const [kind, setKind] = useKept<SecurityKind>('security.kind', 'page');
    const [url, setUrl] = useKept('security.url', '');
    const [maxPages, setMaxPages] = useKept('security.maxPages', 20);
    const [probeCors, setProbeCors] = useKept('security.probeCors', true);
    const [insecure, setInsecure] = React.useState(false);
    const [run, setRun] = React.useState<string | undefined>();
    const [har, setHar] = React.useState('');
    const [active, setActive] = React.useState(false);
    const [confirmActive, setConfirmActive] = React.useState(false);
    const [project, setProject] = React.useState<string | undefined>();
    const [envName, setEnvName] = React.useState<string | undefined>();
    const [busy, setBusy] = React.useState(false);
    const projects = disc?.projects ?? [];
    React.useEffect(() => { setRun(undefined); }, [kind]);
    const start = async () => {
        let b: SecurityStartBody;
        if (kind === 'page') b = { kind, url: url.trim(), maxPages, probeCors, ignoreHttpsErrors: insecure, ...(project ? { project } : {}) };
        else if (kind === 'ui-run' || kind === 'api-run') { if (!run) { message.warning('Choose a run.'); return; } b = { kind, run }; }
        else if (kind === 'har') b = { kind, file: har.trim(), ...(project ? { project } : {}) };
        else b = { kind: 'zap', url: url.trim(), active, confirmActive, ...(project ? { project } : {}), ...(envName ? { env: envName } : {}) };
        setBusy(true);
        try { const r = await api.securityStart(b); onStarted(r.id); onClose(); } catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    return (
        <Modal open={open} onCancel={onClose} title="New security check" okText="Start" onOk={() => void start()} confirmLoading={busy} width={620} destroyOnClose>
            <Space direction="vertical" style={{ width: '100%' }} size={12}>
                <Segmented block value={kind} onChange={(v) => setKind(v as SecurityKind)} options={(['page', 'ui-run', 'api-run', 'har', 'zap'] as SecurityKind[]).map((k) => ({ value: k, label: KIND[k] }))} />
                {kind === 'page' && <Typography.Text type="secondary">Opens the site in a browser and follows its links (same site only), reading every answer. Nothing is attacked.</Typography.Text>}
                {kind === 'ui-run' && <Typography.Text type="secondary">Reads the traffic in the run's traces and HAR files: every request the tests made.</Typography.Text>}
                {kind === 'api-run' && <Typography.Text type="secondary">Reads the requests and answers an API run kept (its first 200 steps).</Typography.Text>}
                {kind === 'zap' && <Typography.Text type="secondary">Drives the team's ZAP: spider, ZAP's passive rules and, only if you choose, the active scan.</Typography.Text>}
                <Form layout="vertical" size="small">
                    {(kind === 'page' || kind === 'zap') && <Form.Item label="Address" required><Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://test.example.com/" aria-label="Address" /></Form.Item>}
                    {kind === 'page' && <Space size={16} wrap>
                        <Form.Item label="Pages at most"><InputNumber min={1} max={200} value={maxPages} onChange={(v) => setMaxPages(Number(v) || 20)} aria-label="Pages at most" /></Form.Item>
                        <Form.Item label=" "><Checkbox checked={probeCors} onChange={(e) => setProbeCors(e.target.checked)}>Ask whether the sites trust another origin (CORS)</Checkbox></Form.Item>
                        <Form.Item label=" "><Checkbox checked={insecure} onChange={(e) => setInsecure(e.target.checked)}>Accept certificate errors</Checkbox></Form.Item>
                    </Space>}
                    {kind === 'ui-run' && <Form.Item label="Run" required>
                        <Select value={run} onChange={setRun} placeholder={sources?.uiRuns.length ? 'Choose a run' : 'No finished runs'} aria-label="Run" options={(sources?.uiRuns ?? []).map((r) => ({ value: r.id, label: `${when(r.startedAt)} · ${r.project ?? ''}${r.env ? `/${r.env}` : ''} · ${r.scenarios} scenarios · ${r.state}${r.features.length ? ` · ${r.features.slice(0, 2).join(', ')}` : ''}` }))} />
                    </Form.Item>}
                    {kind === 'api-run' && <Form.Item label="API run" required>
                        <Select value={run} onChange={setRun} placeholder={sources?.apiRuns.length ? 'Choose a run' : 'No API runs kept'} aria-label="API run" options={(sources?.apiRuns ?? []).map((r) => ({ value: r.id, label: `${when(r.startedAt)} · ${r.name} · ${r.project}/${r.env} · ${r.requests} requests` }))} />
                    </Form.Item>}
                    {kind === 'har' && <Form.Item label="HAR file in the repository" required><Input value={har} onChange={(e) => setHar(e.target.value)} placeholder="test/shop/data/checkout.har" aria-label="HAR file" /></Form.Item>}
                    {kind === 'zap' && !settings?.zap && <Alert type="info" showIcon message="Set ZAP's address in Settings (the gear) first." />}
                    {kind === 'zap' && settings?.zap && <>
                        <Typography.Text type="secondary">ZAP at {settings.zap.api}{settings.zap.key ? `, key from ${settings.zap.key}` : ', no API key'}</Typography.Text>
                        <Form.Item style={{ marginTop: 8 }}><Checkbox checked={active} onChange={(e) => { setActive(e.target.checked); setConfirmActive(false); }}>Active scan too (sends attacks: SQL injection, XSS…)</Checkbox></Form.Item>
                        {active && <Alert type="warning" showIcon message="The active scan attacks the site and may change or delete its data."
                            description={<Space direction="vertical">
                                <span>Only on a test environment you are allowed to attack. Choose its project and environment: protected ones are refused.</span>
                                <Space wrap>
                                    <Select size="small" style={{ width: 160 }} value={project} onChange={(v) => { setProject(v); setEnvName(undefined); }} placeholder="Project" aria-label="Project" options={projects.map((p) => ({ value: p, label: p }))} />
                                    <Select size="small" style={{ width: 140 }} value={envName} onChange={setEnvName} placeholder="Environment" aria-label="Environment" options={(project ? disc?.environments[project] ?? [] : []).map((e) => ({ value: e, label: e }))} />
                                </Space>
                                <Checkbox checked={confirmActive} onChange={(e) => setConfirmActive(e.target.checked)}>I may attack this environment</Checkbox>
                            </Space>} />}
                    </>}
                    {(kind === 'page' || kind === 'har') && projects.length > 0 && <Form.Item label="Project (optional)"><Select allowClear value={project} onChange={setProject} style={{ width: 200 }} aria-label="Project" options={projects.map((p) => ({ value: p, label: p }))} /></Form.Item>}
                </Form>
            </Space>
        </Modal>
    );
}

function SettingsDrawer({ open, onClose, settings, onSaved }: { open: boolean; onClose: () => void; settings: SecuritySettingsDef | null; onSaved: (s: SecuritySettingsDef) => void }) {
    const { message } = App.useApp();
    const [failOn, setFailOn] = React.useState<SecuritySeverity | 'none'>('high');
    const [disabled, setDisabled] = React.useState<string[]>([]);
    const [zapApi, setZapApi] = React.useState('');
    const [zapKey, setZapKey] = React.useState('');
    React.useEffect(() => { if (open && settings) { setFailOn(settings.failOn); setDisabled(settings.disabled); setZapApi(settings.zap?.api ?? ''); setZapKey(settings.zap?.key ?? ''); } }, [open, settings]);
    const save = async () => {
        try { onSaved(await api.securitySaveSettings({ failOn, disabled, zap: zapApi.trim() ? { api: zapApi.trim(), ...(zapKey.trim() ? { key: zapKey.trim() } : {}) } : null })); message.success(`Saved ${settings?.file ?? '.cs-studio/security.json'}: commit it to share with the team and the pipeline.`); onClose(); }
        catch (e) { message.error(errText(e)); }
    };
    return (
        <Drawer open={open} onClose={onClose} width={640} title="Security settings" extra={<Button type="primary" size="small" onClick={() => void save()}>Save</Button>}>
            <Form layout="vertical" size="small">
                <Form.Item label="A scan fails at" extra="Used by the Studio's verdict, the JUnit report and the security-scan command in pipelines. Accepted risks do not count.">
                    <Radio.Group value={failOn} onChange={(e) => setFailOn(e.target.value)} options={[...SEVS.map((s) => ({ value: s, label: `${SEV[s].label}${s === 'info' ? '' : ' or worse'}` })), { value: 'none', label: 'Never' }]} optionType="button" />
                </Form.Item>
                <Form.Item label="ZAP API address" extra="A ZAP the team runs (desktop or the zaproxy container), e.g. http://127.0.0.1:8080"><Input value={zapApi} onChange={(e) => setZapApi(e.target.value)} placeholder="http://127.0.0.1:8080" aria-label="ZAP API address" /></Form.Item>
                <Form.Item label="ZAP API key" extra="The name of a Studio secret, or {env:NAME}. Never the key itself: this file is committed."><Input value={zapKey} onChange={(e) => setZapKey(e.target.value)} placeholder="ZAP_API_KEY" aria-label="ZAP API key" /></Form.Item>
                <Form.Item label="Rules">
                    <Table size="small" rowKey="id" pagination={false} dataSource={settings?.rules ?? []}
                        columns={[
                            { title: 'On', key: 'on', width: 50, render: (_, r) => <Checkbox checked={!disabled.includes(r.id)} onChange={(e) => setDisabled((d) => (e.target.checked ? d.filter((x) => x !== r.id) : [...d, r.id]))} aria-label={`Rule ${r.title}`} /> },
                            { title: 'Rule', key: 'r', render: (_, r) => <Tooltip title={`${r.why} Fix: ${r.fix}`}><span>{r.title}</span></Tooltip> },
                            { title: 'Severity', dataIndex: 'severity', width: 90, render: (s: SecuritySeverity) => <Tag bordered={false} color={SEV[s].color}>{SEV[s].label}</Tag> },
                        ]} />
                </Form.Item>
            </Form>
        </Drawer>
    );
}

function FindingBody({ f, onAccept, onUnaccept }: { f: SecurityFindingDef; onAccept: () => void; onUnaccept: () => void }) {
    return (
        <div>
            <p style={{ margin: '0 0 4px' }}><b>Why it matters:</b> {f.why}</p>
            <p style={{ margin: '0 0 4px' }}><b>Fix:</b> {f.fix}</p>
            {(f.owasp || f.cwe) && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{[f.owasp, f.cwe ? `CWE-${f.cwe}` : ''].filter(Boolean).join(' · ')}</Typography.Text>}
            {f.accepted && <Alert style={{ margin: '8px 0' }} type="info" showIcon message={`Accepted by ${f.accepted.by} on ${f.accepted.at.slice(0, 10)}`} description={f.accepted.reason} action={<Button size="small" icon={<UndoOutlined />} onClick={onUnaccept}>Remove</Button>} />}
            <Table size="small" style={{ marginTop: 8 }} rowKey={(w) => `${w.method} ${w.url} ${w.evidence ?? ''}`} pagination={false} dataSource={f.where}
                columns={[
                    { title: 'Where', key: 'u', ellipsis: { showTitle: false }, render: (_, w) => <Tooltip title={w.url}><span className="mono" style={{ fontSize: 12 }}>{w.method} {w.url}{w.status ? ` (${w.status})` : ''}</span></Tooltip> },
                    { title: 'Evidence', dataIndex: 'evidence', ellipsis: { showTitle: false }, render: (v?: string) => v ? <Tooltip title={v}><span className="mono" style={{ fontSize: 12 }}>{v}</span></Tooltip> : null },
                    { title: 'Seen in', dataIndex: 'source', width: 180, ellipsis: true },
                ]} />
            {!f.accepted && <Button size="small" style={{ marginTop: 8 }} icon={<CheckOutlined />} onClick={onAccept}>Accept the risk…</Button>}
        </div>
    );
}

export function Security() {
    const { message, modal } = App.useApp();
    const route = useRoute();
    const here = route[0] === 'security';
    const openId = here ? route[1] : undefined;
    const [rows, setRows] = React.useState<SecurityScanRow[] | null>(null);
    const [scan, setScan] = React.useState<SecurityScanDef | null>(null);
    const [settings, setSettings] = React.useState<SecuritySettingsDef | null>(null);
    const [sources, setSources] = React.useState<SecuritySourcesDef | null>(null);
    const [newOpen, setNewOpen] = React.useState(false);
    const [setOpen, setSetOpen] = React.useState(false);
    const [sev, setSev] = useKept<SecuritySeverity | 'all'>('security.sev', 'all');
    const [loading, setLoading] = React.useState(false);

    const load = React.useCallback(async () => {
        setLoading(true);
        try { const [r, s] = await Promise.all([api.securityScans(), api.securitySettings()]); setRows(r); setSettings(s); }
        catch (e) { message.error(errText(e)); } finally { setLoading(false); }
    }, [message]);
    React.useEffect(() => { if (here) void load(); }, [here, load]);
    const loadScan = React.useCallback(async (id: string) => { try { setScan(await api.securityScan(id)); } catch (e) { setScan(null); message.error(errText(e)); } }, [message]);
    React.useEffect(() => { if (openId) void loadScan(openId); else setScan(null); }, [openId, loadScan]);
    // A scan running: its progress, then its findings.
    const running = rows?.some((r) => r.state === 'running') || scan?.state === 'running';
    React.useEffect(() => {
        if (!here || !running) return;
        const t = window.setInterval(() => { void api.securityScans().then(setRows).catch(() => undefined); if (openId) void api.securityScan(openId).then(setScan).catch(() => undefined); }, 1500);
        return () => window.clearInterval(t);
    }, [here, running, openId]);
    const openNew = async () => { setNewOpen(true); try { setSources(await api.securitySources()); } catch (e) { message.error(errText(e)); } };

    const accept = (f: SecurityFindingDef) => {
        let reason = '';
        modal.confirm({
            title: `Accept "${f.title}" on ${f.origin}?`, okText: 'Accept the risk', icon: <SafetyOutlined />,
            content: <Space direction="vertical" style={{ width: '100%' }}><Typography.Text type="secondary">It stays in the list, shown as accepted, and no longer fails the gate. The reason is kept with your name in .cs-studio/security.json.</Typography.Text>
                <Input.TextArea autoFocus rows={3} placeholder="Why, e.g. internal admin site, only on the company network; fix planned in story 1234" onChange={(e) => { reason = e.target.value; }} aria-label="Reason" /></Space>,
            onOk: async () => { if (reason.trim().length < 5) { message.warning('Say why (a few words).'); throw new Error('reason'); } await api.securityAccept(f.rule, f.origin, reason.trim()); if (openId) await loadScan(openId); void load(); },
        });
    };
    const unaccept = async (f: SecurityFindingDef) => { try { await api.securityUnaccept(f.rule, f.origin); if (openId) await loadScan(openId); void load(); } catch (e) { message.error(errText(e)); } };
    const report = (fmt: 'html' | 'sarif' | 'junit' | 'md') => { if (scan) api.securityReport(scan.id, fmt).catch((e) => message.error(errText(e))); };

    if (!rows) return loading ? <SlowLoading what="the security results" /> : <div className="panel" style={{ padding: 24 }} />;
    const counts = scan ? SEVS.reduce((o, s) => ({ ...o, [s]: scan.findings.filter((f) => !f.accepted && f.severity === s).length }), {} as Record<SecuritySeverity, number>) : null;
    const shown = scan?.findings.filter((f) => sev === 'all' || f.severity === sev) ?? [];
    const failed = scan && scan.failOn !== 'none' && scan.findings.some((f) => !f.accepted && SEVS.indexOf(f.severity) <= SEVS.indexOf(scan.failOn as SecuritySeverity));

    return (
        <div className="panel" style={{ height: 'calc(100vh - var(--chrome))', display: 'flex', flexDirection: 'column' }}>
            <div className="toolbar">
                <Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => void openNew()}>New check</Button>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>Gate: {settings?.failOn === 'none' ? 'off' : `fails on ${settings?.failOn} or worse`}</Typography.Text>
                <span style={{ flex: 1 }} />
                <Button size="small" icon={<SettingOutlined />} onClick={() => setSetOpen(true)} aria-label="Security settings">Settings</Button>
                <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()} aria-label="Refresh" />
            </div>
            <div style={{ flex: 1, overflow: 'auto' }}>
                {!rows.length
                    ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 60 }} description={<span>No security checks yet. Check a site, or the traffic of a UI or API run you already have.<br /><Button type="link" onClick={() => void openNew()}>New check</Button></span>} />
                    : <Table<SecurityScanRow> size="small" rowKey="id" dataSource={rows} pagination={false} sticky
                        onRow={(r) => ({ onClick: () => navigate(['security', r.id]), style: { cursor: 'pointer' } })}
                        rowClassName={(r) => (r.id === openId ? 'ant-table-row-selected' : '')}
                        columns={[
                            { title: 'Checked', key: 't', ellipsis: true, render: (_, r) => <div className="q-name"><span title={r.target}>{r.target}</span><Typography.Text type="secondary" style={{ fontSize: 12 }}>{KIND[r.kind]} · {when(r.startedAt)}{r.project ? ` · ${r.project}` : ''}</Typography.Text></div> },
                            { title: 'Findings', key: 'c', width: 330, render: (_, r) => r.state === 'running' ? <Typography.Text type="secondary">{r.progress ?? 'Starting…'}</Typography.Text> : r.state === 'failed' ? <Typography.Text type="danger">{r.error}</Typography.Text> : <Counts c={r.counts} accepted={r.accepted} /> },
                            { title: 'Read', key: 'n', width: 110, render: (_, r) => <span>{r.requests} requests{r.pages ? <><br /><Typography.Text type="secondary" style={{ fontSize: 12 }}>{r.pages} pages</Typography.Text></> : null}</span> },
                            { title: 'Gate', key: 'g', width: 90, render: (_, r) => r.state === 'running' ? <Tag bordered={false} color="processing">Running</Tag> : r.state !== 'finished' ? <Tag bordered={false}>{r.state}</Tag> : r.failed ? <Tag bordered={false} color="error">Failed</Tag> : <Tag bordered={false} color="success">Passed</Tag> },
                            { title: '', key: 'x', width: 50, render: (_, r) => r.state !== 'running' && <Popconfirm title="Delete this check?" onConfirm={(e) => { e?.stopPropagation(); void api.securityDelete(r.id).then(() => { if (openId === r.id) navigate(['security']); void load(); }).catch((x) => message.error(errText(x))); }} onCancel={(e) => e?.stopPropagation()}><Button size="small" type="text" icon={<DeleteOutlined />} onClick={(e) => e.stopPropagation()} aria-label="Delete the check" /></Popconfirm> },
                        ]} />}
            </div>

            <Drawer open={!!openId} onClose={() => navigate(['security'])} width={900} destroyOnClose
                title={scan ? <Typography.Text ellipsis={{ tooltip: scan.target }}>{scan.target}</Typography.Text> : 'Security check'}
                extra={scan && <Space>
                    {scan.state === 'running' && <Button size="small" icon={<StopOutlined />} onClick={() => void api.securityStop(scan.id).catch((e) => message.error(errText(e)))}>Stop</Button>}
                    {scan.state !== 'running' && <><Button size="small" icon={<FileTextOutlined />} onClick={() => report('html')}>Report</Button>
                        <Button size="small" icon={<DownloadOutlined />} onClick={() => report('sarif')}>SARIF</Button>
                        <Button size="small" icon={<DownloadOutlined />} onClick={() => report('junit')}>JUnit</Button>
                        <Button size="small" icon={<DownloadOutlined />} onClick={() => report('md')}>Markdown</Button></>}
                </Space>}>
                {scan && <>
                    {scan.state === 'running' && <Alert type="info" showIcon message={scan.progress ?? 'Starting…'} style={{ marginBottom: 12 }} />}
                    {scan.state === 'failed' && <Alert type="error" showIcon message={scan.error} style={{ marginBottom: 12 }} />}
                    {scan.state !== 'running' && counts && <Space style={{ marginBottom: 12 }} wrap>
                        {scan.state === 'finished' && (failed ? <Tag color="error">Fails the gate ({scan.failOn} or worse)</Tag> : <Tag color="success">Passes the gate</Tag>)}
                        <Typography.Text type="secondary">{scan.requests} requests read{scan.pages ? ` on ${scan.pages.length} pages` : ''} · {KIND[scan.kind]} · {when(scan.startedAt)}</Typography.Text>
                    </Space>}
                    {scan.state !== 'running' && counts && <div style={{ marginBottom: 12 }}>
                        <Segmented size="small" value={sev} onChange={(v) => setSev(v as SecuritySeverity | 'all')} options={[{ value: 'all', label: `All ${scan.findings.length}` }, ...SEVS.map((s) => ({ value: s, label: `${SEV[s].label} ${counts[s]}` }))]} />
                    </div>}
                    {scan.state !== 'running' && (shown.length
                        ? <Collapse size="small" items={shown.map((f) => ({
                            key: `${f.rule} ${f.origin}`,
                            label: <Space size={6} wrap style={f.accepted ? { opacity: 0.6 } : undefined}><Tag bordered={false} color={SEV[f.severity].color}>{SEV[f.severity].label}</Tag><span>{f.title}</span><Typography.Text type="secondary" style={{ fontSize: 12 }}>{f.origin} · {f.where.length} place{f.where.length === 1 ? '' : 's'}</Typography.Text>{f.accepted && <Tag bordered={false}>accepted</Tag>}</Space>,
                            children: <FindingBody f={f} onAccept={() => accept(f)} onUnaccept={() => void unaccept(f)} />,
                        }))} />
                        : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={scan.state === 'finished' ? 'No findings here.' : 'No findings.'} />)}
                    {!!scan.problems?.length && <Alert style={{ marginTop: 12 }} type="warning" showIcon message={`${scan.problems.length} not read`} description={<ul style={{ margin: 0, paddingInlineStart: 16 }}>{scan.problems.slice(0, 20).map((p) => <li key={p.url} className="mono" style={{ fontSize: 12 }}>{p.url}: {p.error}</li>)}</ul>} />}
                    <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12 }}>Passive checks only read the traffic; they do not attack the site and do not replace a penetration test.</Typography.Paragraph>
                </>}
            </Drawer>
            <NewScan open={newOpen} onClose={() => setNewOpen(false)} onStarted={(id) => { navigate(['security', id]); void load(); }} sources={sources} settings={settings} />
            <SettingsDrawer open={setOpen} onClose={() => setSetOpen(false)} settings={settings} onSaved={setSettings} />
        </div>
    );
}
