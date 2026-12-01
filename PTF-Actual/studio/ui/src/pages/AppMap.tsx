/**
 * The application's map: its screens (found by following its links), their forms and fields, which screens the
 * tests already open (from the traces of recent UI runs), and test ideas for the rest, ranked by risk. Pick the
 * ideas worth having and let the explore-and-automate mission write and run them.
 */
import React from 'react';
import { nextModel } from '../components/ModelPicker';
import { Alert, App, Button, Checkbox, Empty, Input, InputNumber, Modal, Segmented, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { CopyOutlined, NodeIndexOutlined, RocketOutlined } from '@ant-design/icons';
import { api, AppIdeaDef, AppMapDef, AppScreenDef } from '../api';
import { errText, useStudio } from '../state';
import { navigate } from '../route';
import { useKept } from '../kept';
import '../styles-tests.css';

const RISK = { high: 'red', medium: 'orange', low: 'default' } as const;
const ideaKey = (i: AppIdeaDef) => `${i.screen}\u0000${i.title}`;

export function AppMap() {
    const { message, modal } = App.useApp();
    const { env: disc } = useStudio();
    const [project, setProject] = useKept<string | undefined>('appmap.project', undefined);
    const [env, setEnv] = useKept<string | undefined>('appmap.env', undefined);
    const [url, setUrl] = useKept('appmap.url', '');
    const [maxPages, setMaxPages] = useKept('appmap.pages', 40);
    const [map, setMap] = React.useState<AppMapDef | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [picked, setPicked] = React.useState<Set<string>>(new Set());
    const [show, setShow] = useKept<'untested' | 'all'>('appmap.show', 'untested');
    const projects = disc?.projects ?? [];
    React.useEffect(() => { if (!project && projects.length) setProject(projects[0]); }, [projects.length]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => { if (project && (!env || !(disc?.environments[project] ?? []).includes(env))) setEnv((disc?.environments[project] ?? [])[0]); }, [project, disc]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => {
        if (!project) return;
        let live = true;
        api.appMap(project).then((m) => { if (!live) return; setMap(m); setPicked(new Set((m?.ideas ?? []).filter((i) => i.risk === 'high').map(ideaKey))); }).catch(() => undefined);
        return () => { live = false; };
    }, [project]);
    const run = async () => {
        if (!project || !env) return;
        setBusy(true);
        try { const m = await api.appMapRun({ project, env, ...(url.trim() ? { url: url.trim() } : {}), maxPages }); setMap(m); setPicked(new Set(m.ideas.filter((i) => i.risk === 'high').map(ideaKey))); }
        catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    const chosen = (map?.ideas ?? []).filter((i) => picked.has(ideaKey(i)));
    const copyPlan = async () => { try { const r = await api.appMapPlan(map!.url, chosen); await navigator.clipboard.writeText(r.text); message.success('The test plan is copied.'); } catch (e) { message.error(errText(e)); } };
    const automate = async () => {
        if (!map) return;
        const r = await api.appMapPlan(map.url, chosen).catch((e) => { message.error(errText(e)); return null; });
        if (!r) return;
        modal.confirm({
            title: `Automate ${chosen.length} test idea${chosen.length === 1 ? '' : 's'}?`, okText: 'Start the mission', icon: <RocketOutlined />, width: 640,
            content: <Space direction="vertical" style={{ width: '100%' }}><Typography.Text type="secondary">The explore-and-automate mission writes the features, page objects, steps and data in its own copy of the repository and runs them; the Studio runs the new features to prove it. You review the changes before they reach your files.</Typography.Text>
                <pre className="mono" style={{ maxHeight: 260, overflow: 'auto', fontSize: 12, background: 'var(--code-bg, #f6f6f6)', padding: 8 }}>{r.text}</pre></Space>,
            onOk: async () => {
                try { const m = await api.missionStart('automate-app', { project: map.project, env: map.env, plan: r.text, url: map.url }, 'supervised', {}, true, nextModel() || undefined); navigate(['missions', m.id]); }
                catch (e) { message.error(errText(e)); throw e; }
            },
        });
    };
    const screens = (map?.screens ?? []).filter((s) => show === 'all' || !s.tested);
    const tested = map?.screens.filter((s) => s.tested).length ?? 0;
    return (
        <div className="panel" style={{ height: 'calc(100vh - var(--chrome))', display: 'flex', flexDirection: 'column' }}>
            <div className="toolbar">
                <Select size="small" style={{ width: 150 }} value={project} onChange={setProject} aria-label="Project" placeholder="Project" options={projects.map((p) => ({ value: p, label: p }))} />
                <Select size="small" style={{ width: 110 }} value={env} onChange={setEnv} aria-label="Environment" placeholder="Environment" options={(project ? disc?.environments[project] ?? [] : []).map((e) => ({ value: e, label: e }))} />
                <Input size="small" style={{ width: 280 }} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Address (empty: BASE_URL)" aria-label="Application address" />
                <Tooltip title="Pages opened at most"><InputNumber size="small" min={1} max={150} value={maxPages} onChange={(v) => setMaxPages(Number(v) || 40)} aria-label="Pages at most" style={{ width: 80 }} /></Tooltip>
                <Button size="small" type="primary" icon={<NodeIndexOutlined />} loading={busy} onClick={() => void run()} disabled={!project || !env}>Map the application</Button>
            </div>
            <div style={{ flex: 1, overflow: 'auto', padding: 12 }}>
                {busy && <Alert type="info" showIcon message="Opening the application's screens one by one…" style={{ marginBottom: 12 }} />}
                {!map ? !busy && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Map the application: its screens and forms, which ones the tests already open, and test ideas for the rest." />
                    : <Space direction="vertical" style={{ width: '100%' }} size={12}>
                        <Space wrap>
                            <Typography.Text>{map.url}</Typography.Text>
                            <Tag bordered={false}>{map.screens.length} screens</Tag>
                            <Tag bordered={false} color="success">{tested} opened by tests</Tag>
                            <Tag bordered={false} color={map.screens.length - tested ? 'warning' : 'success'}>{map.screens.length - tested} not tested</Tag>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{map.pages} pages opened · traces of {map.runsRead} recent run{map.runsRead === 1 ? '' : 's'} read · {new Date(map.at).toLocaleString()}</Typography.Text>
                        </Space>
                        {map.runsRead === 0 && <Alert type="info" showIcon message="No recent UI run of this project kept traces: every screen counts as not tested. Run the tests with traces on to see what they cover." />}
                        <Segmented size="small" value={show} onChange={(v) => setShow(v as 'untested' | 'all')} options={[{ value: 'untested', label: 'Not tested' }, { value: 'all', label: 'All screens' }]} />
                        <Table<AppScreenDef> size="small" rowKey="pattern" pagination={false} dataSource={screens}
                            columns={[
                                { title: 'Screen', key: 's', render: (_, s) => <div className="q-name"><span className="mono">{s.pattern}</span><Typography.Text type="secondary" style={{ fontSize: 12 }}>{s.headings[0] || s.title}{s.error ? ` · ${s.error}` : ''}</Typography.Text></div> },
                                { title: 'Forms', key: 'f', width: 300, render: (_, s) => s.forms.length ? s.forms.map((f, i) => <div key={i} style={{ fontSize: 12 }}>{f.password ? 'Sign-in' : f.search ? 'Search' : 'Form'}: {f.fields.map((x) => `${x.label || x.name}${x.required ? '*' : ''}`).join(', ')} → {f.submit}</div>) : <Typography.Text type="secondary">–</Typography.Text> },
                                { title: 'Tests', key: 't', width: 110, render: (_, s) => s.tested ? <Tag bordered={false} color="success">opened</Tag> : <Tag bordered={false} color="warning">not tested</Tag> },
                            ]} />
                        <Space style={{ justifyContent: 'space-between', width: '100%' }} wrap>
                            <Typography.Title level={5} style={{ margin: 0 }}>Test ideas ({map.ideas.length})</Typography.Title>
                            <Space>
                                <Button size="small" onClick={() => setPicked(new Set(map.ideas.map(ideaKey)))}>All</Button>
                                <Button size="small" onClick={() => setPicked(new Set())}>None</Button>
                                <Button size="small" icon={<CopyOutlined />} disabled={!chosen.length} onClick={() => void copyPlan()}>Copy the plan</Button>
                                <Button size="small" type="primary" icon={<RocketOutlined />} disabled={!chosen.length} onClick={() => void automate()}>Automate {chosen.length || ''}</Button>
                            </Space>
                        </Space>
                        {!map.ideas.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Every screen found is opened by the tests." />
                            : <Table<AppIdeaDef> size="small" rowKey={ideaKey} pagination={false} dataSource={map.ideas}
                                columns={[
                                    { title: '', key: 'c', width: 40, render: (_, i) => <Checkbox checked={picked.has(ideaKey(i))} onChange={(e) => { const n = new Set(picked); if (e.target.checked) n.add(ideaKey(i)); else n.delete(ideaKey(i)); setPicked(n); }} aria-label={`Pick ${i.title}`} /> },
                                    { title: 'Idea', key: 'i', render: (_, i) => <div><Space size={6}><Tag bordered={false} color={RISK[i.risk]}>{i.risk}</Tag><span>{i.title}</span></Space><div><Typography.Text type="secondary" style={{ fontSize: 12 }}>{i.steps.join(' → ')}</Typography.Text></div></div> },
                                    { title: 'Why', dataIndex: 'why', width: 180 },
                                ]} />}
                        {!!map.errors.length && <Alert type="warning" showIcon message={`${map.errors.length} page${map.errors.length === 1 ? '' : 's'} could not be opened`} description={map.errors.slice(0, 10).map((e) => <div key={e.url} className="mono" style={{ fontSize: 12 }}>{e.url}: {e.error}</div>)} />}
                    </Space>}
            </div>
        </div>
    );
}
