/**
 * Azure DevOps → Requirements coverage: each requirement (user story, backlog item…) with the test cases that
 * test it ("Tested By" links), the scenarios that automate them (@TestCaseId), and the latest result of each:
 * a run here first, else the Test Plans outcome. Read-only; nothing is written to Azure DevOps.
 */
import React from 'react';
import { nextModel } from '../components/ModelPicker';
import { Alert, App, Button, Checkbox, Dropdown, Empty, Input, Segmented, Select, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd';
import { CheckCircleFilled, CloseCircleFilled, CodeOutlined, CopyOutlined, ExportOutlined, MoreOutlined, PlayCircleOutlined, QuestionCircleFilled, ReloadOutlined, RobotOutlined, WarningFilled } from '@ant-design/icons';
import { api, BoardsMeta, ReleaseDef, CoverageDef, CoverageRequirementDef, CoverageStatusDef, CoverageTestCaseDef, TeamMeta } from '../api';
import { ErrorAlert } from '../components/ErrorAlert';
import { errText, useStudio } from '../state';
import { navigate, useRoute } from '../route';
import '../styles-tests.css';

const STATUS: Record<CoverageStatusDef, { label: string; color: string; about: string }> = {
    failing: { label: 'Failing', color: 'error', about: 'A test case failed or is blocked.' },
    partial: { label: 'Partly passed', color: 'warning', about: 'Some test cases passed; others have no result yet.' },
    'not-run': { label: 'Not run', color: 'default', about: 'It has test cases, but none has a result.' },
    'no-tests': { label: 'No test cases', color: 'magenta', about: 'No test case is linked to it (Tested By).' },
    passing: { label: 'Passing', color: 'success', about: 'Every test case passed.' },
};
const ORDER: CoverageStatusDef[] = ['failing', 'no-tests', 'partial', 'not-run', 'passing'];
const VERDICT: Record<string, string> = { passed: 'success', failed: 'error', blocked: 'warning', 'not-run': 'default' };
const projectOf = (file: string) => /^test\/([^/]+)\//.exec(file)?.[1];
const pctText = (v: number | null) => (v === null ? '–' : `${v}%`);

const LEVEL = {
    pass: { icon: <CheckCircleFilled style={{ color: '#52c41a' }} />, label: 'passed' },
    warn: { icon: <WarningFilled style={{ color: '#faad14' }} />, label: 'risk' },
    fail: { icon: <CloseCircleFilled style={{ color: '#ff4d4f' }} />, label: 'failed' },
    unknown: { icon: <QuestionCircleFilled style={{ color: '#8c8c8c' }} />, label: 'unknown' },
};
const VERDICT_TEXT = { go: { type: 'success' as const, title: 'Go', about: 'Every check passed.' }, risks: { type: 'warning' as const, title: 'Go with risks', about: 'Nothing blocks the release, but some checks are risks or could not be read.' }, 'no-go': { type: 'error' as const, title: 'No-go', about: 'At least one check failed.' } };

function ReleasePanel({ team, sprint }: { team?: string; sprint: string }) {
    const { message } = App.useApp();
    const { env: disc } = useStudio();
    const [project, setProject] = React.useState<string | undefined>();
    const [data, setData] = React.useState<ReleaseDef | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [err, setErr] = React.useState<string | null>(null);
    const load = React.useCallback(async () => {
        setLoading(true); setErr(null);
        try { setData(await api.release({ filter: { team, sprint }, ...(project ? { project } : {}) })); } catch (e) { setErr(errText(e)); } finally { setLoading(false); }
    }, [team, sprint, project]);
    React.useEffect(() => { void load(); }, [load]);
    const copy = async () => { if (!data) return; try { await navigator.clipboard.writeText(data.markdown); message.success('Summary copied (Markdown).'); } catch { message.error('The clipboard is not available here.'); } };
    return <div style={{ flex: 1, overflow: 'auto', padding: '0 12px 12px' }}>
        <Space size={6} wrap style={{ marginBottom: 10 }}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>Quality gate of</Typography.Text>
            <Select size="small" allowClear placeholder="Latest run's project" value={project} style={{ width: 180 }} aria-label="Project for the quality gate" onChange={setProject} options={(disc?.projects ?? []).map((p) => ({ value: p, label: p }))} />
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>Check again</Button>
            <Button size="small" icon={<CopyOutlined />} disabled={!data} onClick={() => void copy()}>Copy summary</Button>
        </Space>
        {err && <ErrorAlert title="Release readiness could not be checked" error={err} onRetry={() => void load()} />}
        {!data && !err && <Spin />}
        {data && <>
            <Alert type={VERDICT_TEXT[data.verdict].type} showIcon className="rel-verdict" message={<b>{VERDICT_TEXT[data.verdict].title}</b>}
                description={<>{VERDICT_TEXT[data.verdict].about} <Typography.Text type="secondary" style={{ fontSize: 12 }}>Scope: {data.scope} · checked {new Date(data.at).toLocaleTimeString()}</Typography.Text></>} />
            <div className="rel-checks">
                {data.checks.map((c) => <div key={c.key} className={`rel-check rel-${c.level}`}>
                    <div className="rel-head">{LEVEL[c.level].icon}<b>{c.name}</b><Typography.Text type="secondary" className="rel-level">{LEVEL[c.level].label}</Typography.Text></div>
                    <div className="rel-detail">{c.detail}</div>
                    {c.level !== 'pass' && !!c.items?.length && <ul className="rel-items">
                        {c.items.slice(0, 20).map((i, k) => <li key={i.id ?? k}>
                            {i.id !== undefined ? <><Typography.Text type="secondary" className="mono" style={{ fontSize: 12, marginInlineEnd: 6 }}>{i.id}</Typography.Text><a onClick={() => navigate(['work', i.id!])}>{i.title}</a></> : <span>{i.title}</span>}
                            {i.note && <Typography.Text type="secondary" style={{ fontSize: 12, marginInlineStart: 6 }}>{i.note}</Typography.Text>}
                        </li>)}
                        {c.items.length > 20 && <li><Typography.Text type="secondary">and {c.items.length - 20} more</Typography.Text></li>}
                    </ul>}
                </div>)}
            </div>
        </>}
    </div>;
}

export function Coverage() {
    const { message, modal } = App.useApp();
    const { env: disc } = useStudio();
    const route = useRoute();
    const here = route[0] === 'coverage';
    const [meta, setMeta] = React.useState<BoardsMeta | null>(null);
    const [teamMeta, setTeamMeta] = React.useState<TeamMeta | null>(null);
    const [team, setTeam] = React.useState<string | undefined>();
    const [sprint, setSprint] = React.useState<string>('any');
    const [text, setText] = React.useState('');
    const [closed, setClosed] = React.useState(false);
    const [only, setOnly] = React.useState<CoverageStatusDef | null>(null);
    const [data, setData] = React.useState<CoverageDef | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [err, setErr] = React.useState<string | null>(null);
    const [skip, setSkip] = React.useState(0);
    const view = route[1] === 'release' ? 'release' : 'requirements';

    React.useEffect(() => { if (here && !meta) api.boardsMeta().then((m) => { setMeta(m); setTeam((t) => t ?? m.defaultTeam); }).catch((e) => setErr(errText(e))); }, [here, meta]);
    React.useEffect(() => { setTeamMeta(null); if (team) api.boardsTeam(team).then(setTeamMeta).catch(() => setTeamMeta(null)); }, [team]);

    const load = React.useCallback(async (at = 0) => {
        setLoading(true); setErr(null);
        try {
            setData(await api.coverage({ filter: { team, sprint, open: !closed, ...(text.trim() ? { text: text.trim() } : {}) }, skip: at, take: 100 }));
            setSkip(at);
        } catch (e) { setErr(errText(e)); } finally { setLoading(false); }
    }, [team, sprint, closed, text]);
    React.useEffect(() => { if (here && meta && view === 'requirements') void load(0); }, [here, meta, team, sprint, closed, view]); // eslint-disable-line react-hooks/exhaustive-deps

    const runScenarios = (tcs: CoverageTestCaseDef[]) => {
        const sc = tcs.flatMap((t) => t.scenarios);
        if (!sc.length) { message.warning('None of these test cases has a scenario in this repository.'); return; }
        const project = projectOf(sc[0].file) ?? disc?.projects[0];
        if (!project) return;
        const names = [...new Set(sc.filter((s) => projectOf(s.file) === project || !projectOf(s.file)).map((s) => s.name))];
        const envs = disc?.environments[project] ?? [];
        let env = envs[0] ?? 'dev';
        modal.confirm({
            title: `Run ${names.length} scenario${names.length === 1 ? '' : 's'}`, okText: 'Run', icon: <PlayCircleOutlined />,
            content: <Space direction="vertical" style={{ width: '100%' }}>
                <Typography.Text type="secondary">On this computer, project {project}.{sc.some((s) => projectOf(s.file) && projectOf(s.file) !== project) ? ' Scenarios of other projects are left out: run them from their own project.' : ''}</Typography.Text>
                <Select defaultValue={env} style={{ width: 200 }} onChange={(v) => { env = v; }} options={(envs.length ? envs : [env]).map((e) => ({ value: e, label: e }))} aria-label="Environment" />
            </Space>,
            onOk: async () => { try { const run = await api.startRun({ project, env, scenarios: names }); navigate(['runs', run.id]); } catch (e) { message.error(errText(e)); } },
        });
    };
    const automate = async (tc: CoverageTestCaseDef) => {
        const project = disc?.projects[0];
        const env = project ? (disc?.environments[project] ?? [])[0] : undefined;
        if (!project || !env) { message.warning('No framework project with an environment was found.'); return; }
        try {
            const m = await api.missionStart('automate-testcase', { project, env, testCase: String(tc.id) }, 'autonomous', {}, true, nextModel() || undefined);
            message.success(`Copilot is automating test case ${tc.id}: follow it under Missions.`);
            navigate(['missions', m.id]);
        } catch (e) { message.error(errText(e)); }
    };

    if (err && !data) return <div className="panel" style={{ padding: 16 }}><ErrorAlert title="Requirements coverage could not be read" error={err} onRetry={() => void load(skip)} /></div>;
    if (!meta || (view === 'requirements' && !data && loading)) return <div className="panel" style={{ padding: 24 }}><Spin /></div>;

    const rows = (data?.requirements ?? []).filter((r) => !only || r.status === only);
    const s = data?.summary;
    const sprints = teamMeta?.sprints ?? [];

    // Failed and blocked first, then passed, then not run; long lists in pages.
    const RANK: Record<string, number> = { failed: 0, blocked: 1, passed: 2, 'not-run': 3 };
    const tcTable = (r: CoverageRequirementDef) => <Table size="small" rowKey="id" className="cov-tcs"
        dataSource={[...r.testCases].sort((a, b) => RANK[a.verdict] - RANK[b.verdict] || b.scenarios.length - a.scenarios.length || a.id - b.id)}
        pagination={r.testCases.length > 25 ? { pageSize: 25, size: 'small', showSizeChanger: false, showTotal: (n) => `${n} test cases` } : false} columns={[
        { title: 'Test case', key: 'tc', ellipsis: { showTitle: false }, render: (_, t) => <Tooltip title={`${t.id} ${t.title}`}><span><Typography.Text type="secondary" className="mono" style={{ fontSize: 12, marginInlineEnd: 6 }}>{t.id}</Typography.Text><a onClick={() => navigate(['work', t.id])}>{t.title}</a></span></Tooltip> },
        { title: 'Result', key: 'v', width: 150, render: (_, t) => <Tooltip title={t.source === 'local' ? 'Latest run of its scenarios here' : t.source === 'ado' ? `Test Plans outcome (plan ${t.ado?.plans.join(', ')})` : 'No result yet'}>
            <Tag bordered={false} color={VERDICT[t.verdict]}>{t.verdict === 'not-run' ? 'not run' : t.verdict}</Tag>
            {t.source && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{t.source === 'local' ? 'here' : 'Test Plans'}</Typography.Text>}
        </Tooltip> },
        { title: 'Scenarios', key: 'sc', render: (_, t) => t.scenarios.length ? <Space direction="vertical" size={0}>{t.scenarios.map((sc) => <span key={`${sc.file}:${sc.line}`}>
            <a onClick={() => navigate(['code', sc.file, sc.line])} title={`${sc.file}:${sc.line}`}><CodeOutlined /> {sc.name}</a>
            {t.scenarios.filter((x) => x.name === sc.name).length > 1 && <Typography.Text type="secondary" style={{ fontSize: 12, marginInlineStart: 6 }}>{sc.file.split('/').slice(-2).join('/')}</Typography.Text>}
            {sc.latest && <Tooltip title={`${new Date(sc.latest.at).toLocaleString()}${sc.latest.error ? `: ${sc.latest.error}` : ''}`}><Tag bordered={false} color={VERDICT[sc.latest.status] ?? 'default'} style={{ marginInlineStart: 6 }}>{sc.latest.status}</Tag></Tooltip>}
        </span>)}</Space> : <Typography.Text type="secondary">manual only</Typography.Text> },
        { title: '', key: 'act', width: 44, render: (_, t) => <Dropdown trigger={['click']} menu={{ items: [
            { key: 'run', icon: <PlayCircleOutlined />, label: 'Run its scenarios', disabled: !t.scenarios.length, onClick: () => runScenarios([t]) },
            { key: 'auto', icon: <RobotOutlined />, label: 'Automate it with Copilot…', disabled: t.scenarios.length > 0, onClick: () => void automate(t) },
            { key: 'ado', icon: <ExportOutlined />, label: <a href={t.url} target="_blank" rel="noreferrer">Open in Azure DevOps</a>, disabled: !t.url },
        ] }}><Button size="small" type="text" icon={<MoreOutlined />} aria-label={`Actions for test case ${t.id}`} /></Dropdown> },
    ]} />;

    return (
        <div className="panel" style={{ height: 'calc(100vh - var(--chrome))', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
            <div className="toolbar" style={{ flexWrap: 'wrap', rowGap: 6 }}>
                <Segmented size="small" value={view} onChange={(v) => navigate(v === 'release' ? ['coverage', 'release'] : ['coverage'])} options={[{ value: 'requirements', label: 'Requirements' }, { value: 'release', label: 'Release readiness' }]} />
                <Select size="small" showSearch value={team} placeholder="Team" style={{ width: 200 }} aria-label="Team" allowClear onChange={(v) => { setTeam(v); setSprint('any'); }} options={meta.teams.map((t) => ({ value: t, label: t }))} />
                <Select size="small" value={sprint} style={{ width: 200 }} aria-label="Sprint" disabled={!team} onChange={setSprint} options={[
                    { value: 'any', label: 'Any sprint' }, { value: 'current', label: 'Current sprint' },
                    ...sprints.map((x) => ({ value: x.path, label: x.name })),
                ]} />
                {view === 'requirements' && <><Input.Search size="small" allowClear placeholder="Id or words in the title" style={{ width: 220 }} value={text} onChange={(e) => setText(e.target.value)} onSearch={() => void load(0)} aria-label="Find requirements" />
                <Checkbox checked={closed} onChange={(e) => setClosed(e.target.checked)}>Include done</Checkbox></>}
                <span style={{ flex: 1 }} />
                {view === 'requirements' && data && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{data.types.join(', ')} in {data.adoProject}</Typography.Text>}
                {view === 'requirements' && <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load(skip)} aria-label="Refresh" />}
            </div>
            {view === 'release' ? <ReleasePanel team={team} sprint={sprint} /> : <>
            {err && <Alert type="warning" showIcon closable onClose={() => setErr(null)} message={err} style={{ margin: '0 12px 8px' }} />}
            {data?.notes.map((n) => <Alert key={n} type="info" showIcon message={n} style={{ margin: '0 12px 8px' }} />)}
            {s && <div className="cov-tiles">
                <div className="cov-tile"><b>{s.requirements}</b><span>requirements{data!.total > s.requirements ? ` of ${data!.total}` : ''}</span></div>
                <Tooltip title="Requirements with at least one test case"><div className="cov-tile"><b>{pctText(s.coverage)}</b><span>have test cases</span></div></Tooltip>
                <Tooltip title="Test cases with a scenario in this repository"><div className="cov-tile"><b>{pctText(s.automation)}</b><span>of {s.testCases} test cases automated</span></div></Tooltip>
                <Tooltip title="Requirements whose every test case passed"><div className="cov-tile"><b>{pctText(s.passing)}</b><span>passing</span></div></Tooltip>
                <span style={{ flex: 1 }} />
                <Space size={4} wrap>
                    {ORDER.map((k) => <Tooltip key={k} title={STATUS[k].about}><Tag.CheckableTag checked={only === k} onChange={(on) => setOnly(on ? k : null)} className="cov-filter">
                        <Tag bordered={false} color={STATUS[k].color} style={{ marginInlineEnd: 4 }}>{s.byStatus[k]}</Tag>{STATUS[k].label}
                    </Tag.CheckableTag></Tooltip>)}
                </Space>
            </div>}
            <div style={{ flex: 1, overflow: 'auto', padding: '0 12px 12px' }}>
                {!rows.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 60 }} description={only ? `No requirement is "${STATUS[only].label.toLowerCase()}" here.` : 'No requirements match.'} /> :
                    <Table size="small" rowKey="id" dataSource={rows} loading={loading}
                        pagination={data && data.total > data.take ? { current: Math.floor(skip / data.take) + 1, pageSize: data.take, total: Math.min(data.total, 5000), showSizeChanger: false, onChange: (p) => void load((p - 1) * data.take) } : false}
                        expandable={{ expandedRowRender: (r) => r.testCases.length ? tcTable(r) : <Typography.Text type="secondary">No test case tests it. Link one in Azure DevOps (Tested By), or write a scenario from its acceptance criteria under Work items.</Typography.Text> }}
                        columns={[
                            { title: 'Requirement', key: 'r', ellipsis: { showTitle: false }, render: (_, r) => <Tooltip title={`${r.type} ${r.id}: ${r.title}`}><span><Typography.Text type="secondary" className="mono" style={{ fontSize: 12, marginInlineEnd: 6 }}>{r.id}</Typography.Text><a onClick={() => navigate(['work', r.id])}>{r.title}</a></span></Tooltip> },
                            { title: 'State', dataIndex: 'state', width: 110 },
                            { title: 'Coverage', key: 'st', width: 150, render: (_, r) => <Tooltip title={STATUS[r.status].about}><Tag bordered={false} color={STATUS[r.status].color}>{STATUS[r.status].label}</Tag></Tooltip> },
                            { title: 'Test cases', key: 'n', width: 190, render: (_, r) => r.testCases.length ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                {r.testCases.filter((t) => t.verdict === 'passed').length}/{r.testCases.length} passed{r.manual ? ` · ${r.manual} manual only` : ''}
                            </Typography.Text> : null },
                            { title: '', key: 'act', width: 44, render: (_, r) => <Dropdown trigger={['click']} menu={{ items: [
                                { key: 'run', icon: <PlayCircleOutlined />, label: 'Run its automated test cases', disabled: !r.testCases.some((t) => t.scenarios.length), onClick: () => runScenarios(r.testCases) },
                                { key: 'ado', icon: <ExportOutlined />, label: <a href={r.url} target="_blank" rel="noreferrer">Open in Azure DevOps</a> },
                            ] }}><Button size="small" type="text" icon={<MoreOutlined />} aria-label={`Actions for ${r.id}`} /></Dropdown> },
                        ]} />}
            </div>
            </>}
        </div>
    );
}
