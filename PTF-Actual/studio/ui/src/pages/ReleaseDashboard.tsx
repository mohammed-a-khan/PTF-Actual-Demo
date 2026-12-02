/**
 * Azure DevOps → Release dashboard: one release (the work items carrying its tag) on one page — a summary Copilot
 * writes from the page's numbers, the key numbers, features and stories, testing tasks, the test plan, automation (the
 * Automation status field or a tag), test execution, each application's deployments with their build numbers and the
 * smoke stage of the pipeline, bugs by their Environment field, and linked pull requests.
 * Charts are drawn here (SVG and CSS), no chart library. Read-only: nothing is written to Azure DevOps.
 */
import React from 'react';
import { App, Button, Drawer, Empty, Form, Input, Select, Skeleton, Tooltip, Typography } from 'antd';
import { CopyOutlined, EditOutlined, PrinterOutlined, ReloadOutlined, SettingOutlined } from '@ant-design/icons';
import { api, ReleaseDash, ReleaseDashSettings } from '../api';
import { ErrorAlert } from '../components/ErrorAlert';
import { nextModel } from '../components/ModelPicker';
import { errText } from '../state';

type Opts = Awaited<ReturnType<typeof api.releaseDashOptions>>;
type Dash = ReleaseDash & { adoProject: string; web: string };
interface Filters { release?: string; areas: string[]; iterations: string[]; plan?: number; person?: string }
const FILTER_KEY = 'cs-studio-release-dash';
const loadFilters = (): Filters => { try { return { areas: [], iterations: [], ...JSON.parse(localStorage.getItem(FILTER_KEY) ?? '{}') }; } catch { return { areas: [], iterations: [] }; } };
const saveFilters = (f: Filters) => { try { localStorage.setItem(FILTER_KEY, JSON.stringify(f)); } catch { /* private window */ } };

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
const fmtDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
const fmtWhen = (d: string) => (d ? new Date(d).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------- small building blocks
const Card = ({ title, note, children, className }: { title: string; note?: React.ReactNode; children: React.ReactNode; className?: string }) => (
    <section className={`rd-card ${className ?? ''}`} aria-label={title}>
        <div className="rd-card-head"><h3>{title}</h3>{note && <span className="rd-muted">{note}</span>}</div>
        {children}
    </section>
);
const Section = ({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) => (
    <section className="rd-section"><div className="rd-section-head"><h2>{title}</h2>{note && <span className="rd-muted">{note}</span>}</div>{children}</section>
);
const Swatch = ({ c, label }: { c: string; label: string }) => <span className="rd-legend-item"><span className="rd-swatch" style={{ background: `var(${c})` }} />{label}</span>;
/** A horizontal bar of parts (each a CSS variable colour). */
const Stack = ({ parts, label }: { parts: Array<{ v: number; c: string; title: string }>; label?: string }) => {
    const total = parts.reduce((n, p) => n + p.v, 0);
    return <div className="rd-stack" role="img" aria-label={label ?? parts.map((p) => `${p.title} ${p.v}`).join(', ')}>
        {total > 0 && parts.filter((p) => p.v > 0).map((p) => <Tooltip key={p.title} title={`${p.title}: ${p.v}`}><span style={{ width: `${(p.v / total) * 100}%`, background: `var(${p.c})` }} /></Tooltip>)}
    </div>;
};
const Dot = ({ level }: { level: 'high' | 'medium' | 'low' }) => <span className={`rd-dot rd-dot-${level}`} aria-hidden="true" />;
const Wi = ({ id, url, title }: { id: number; url: string; title: string }) => <span><a href={url} target="_blank" rel="noreferrer" className="rd-id">#{id}</a> <b className="rd-strong">{title}</b></span>;

function Burndown({ b }: { b: NonNullable<ReleaseDash['burndown']> }) {
    const W = 580, H = 230, L = 40, R = 565, T = 20, B = 200;
    const n = b.days.length;
    const x = (i: number) => L + (n <= 1 ? 0 : (i / (n - 1)) * (R - L));
    const top = Math.max(b.total, 1);
    const y = (v: number) => B - (v / top) * (B - T);
    const known = b.days.map((d, i) => ({ i, v: d.remaining })).filter((p): p is { i: number; v: number } => p.v !== null);
    const line = known.map((p) => `${x(p.i)},${y(p.v)}`).join(' ');
    const last = known[known.length - 1];
    const left = last?.v ?? b.total;
    const daysLeft = b.days.filter((d) => d.remaining === null).length;
    return <>
        <svg viewBox={`0 0 ${W} ${H}`} className="rd-svg" role="img" aria-label={`Release burndown: ${left} of ${b.total} points left${daysLeft ? `, ${plural(daysLeft, 'day')} to go` : ''}`}>
            <g className="rd-grid">{[0, 0.25, 0.5, 0.75, 1].map((f) => <line key={f} x1={L} x2={R} y1={T + f * (B - T)} y2={T + f * (B - T)} />)}</g>
            <g className="rd-axis"><text x={L - 8} y={T + 4} textAnchor="end">{b.total}</text><text x={L - 8} y={(T + B) / 2 + 4} textAnchor="end">{Math.round(b.total / 2)}</text><text x={L - 8} y={B + 4} textAnchor="end">0</text>
                {n > 0 && <><text x={L} y={H - 8}>{fmtDay(b.days[0].date)}</text><text x={R} y={H - 8} textAnchor="end">{fmtDay(b.days[n - 1].date)}</text></>}</g>
            <polyline points={b.ideal.map((v, i) => `${x(i)},${y(v)}`).join(' ')} className="rd-ideal" />
            {known.length > 0 && <>
                <polygon points={`${line} ${x(last.i)},${B} ${x(known[0].i)},${B}`} className="rd-area" />
                <polyline points={line} className="rd-line" />
                <circle cx={x(last.i)} cy={y(last.v)} r={5} className="rd-point" />
            </>}
        </svg>
        <div className="rd-legend"><span className="rd-legend-item"><span className="rd-key-line" />Remaining</span><span className="rd-legend-item"><span className="rd-key-dash" />Ideal</span><span>{left} points left{daysLeft ? ` · ${plural(daysLeft, 'day')} to go` : ''}</span></div>
    </>;
}

function Donut({ parts, center, sub }: { parts: Array<{ v: number; c: string; title: string }>; center: string; sub: string }) {
    const total = parts.reduce((n, p) => n + p.v, 0) || 1;
    const R = 52, C = 2 * Math.PI * R;
    let off = 0;
    return <svg viewBox="0 0 140 140" className="rd-donut" role="img" aria-label={parts.map((p) => `${p.title} ${p.v}`).join(', ')}>
        <circle cx="70" cy="70" r={R} className="rd-donut-track" />
        {parts.filter((p) => p.v > 0).map((p) => { const len = (p.v / total) * C; const el = <circle key={p.title} cx="70" cy="70" r={R} fill="none" stroke={`var(${p.c})`} strokeWidth="18" strokeDasharray={`${len} ${C - len}`} strokeDashoffset={-off} transform="rotate(-90 70 70)"><title>{`${p.title}: ${p.v}`}</title></circle>; off += len; return el; })}
        <text x="70" y="68" textAnchor="middle" className="rd-donut-big">{center}</text>
        <text x="70" y="88" textAnchor="middle" className="rd-donut-sub">{sub}</text>
    </svg>;
}

function Execution({ e }: { e: ReleaseDash['execution'] }) {
    const days = e.days;
    const max = Math.max(1, ...days.map((d) => d.smoke + d.automated + d.manual));
    const W = 580, H = 190, L = 34, R = 570, T = 12, B = 160;
    const bw = Math.max(2, Math.min(18, ((R - L) / Math.max(days.length, 1)) * 0.7));
    const x = (i: number) => L + ((i + 0.5) / Math.max(days.length, 1)) * (R - L) - bw / 2;
    const h = (v: number) => (v / max) * (B - T);
    return <svg viewBox={`0 0 ${W} ${H}`} className="rd-svg" role="img" aria-label={e.kinds.map((k) => `${k.kind}: ${k.results} results in ${k.runs} runs`).join(', ')}>
        <g className="rd-grid"><line x1={L} x2={R} y1={B} y2={B} /><line x1={L} x2={R} y1={T} y2={T} /></g>
        <g className="rd-axis"><text x={L - 6} y={T + 4} textAnchor="end">{max}</text><text x={L - 6} y={B + 4} textAnchor="end">0</text>
            {days.length > 0 && <><text x={L} y={H - 8}>{fmtDay(days[0].date)}</text><text x={R} y={H - 8} textAnchor="end">{fmtDay(days[days.length - 1].date)}</text></>}</g>
        {days.map((d, i) => { let y0 = B; return <g key={d.date}><title>{`${fmtDay(d.date)}: smoke ${d.smoke}, automated ${d.automated}, manual ${d.manual}`}</title>
            {([['smoke', '--rd-smoke'], ['automated', '--rd-auto'], ['manual', '--rd-manual']] as const).map(([k, c]) => { const hh = h(d[k]); y0 -= hh; return hh > 0 ? <rect key={k} x={x(i)} y={y0} width={bw} height={hh} rx={1.5} fill={`var(${c})`} /> : null; })}
        </g>; })}
    </svg>;
}

const CELL_TEXT: Record<string, string> = { ok: 'Smoke passed', bad: 'Failed', wait: 'Waiting for approval', running: 'Running', deployed: 'Deployed (no smoke stage)' };
const STAGE_TEXT: Record<string, string> = { ok: 'succeeded', bad: 'failed', wait: 'waiting for approval', skip: 'skipped', running: 'running' };

// ---------------------------------------------------------------- settings
function SettingsDrawer({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
    const { message } = App.useApp();
    const [form] = Form.useForm();
    const [defaults, setDefaults] = React.useState<ReleaseDashSettings | null>(null);
    const [saving, setSaving] = React.useState(false);
    const toForm = (s: ReleaseDashSettings) => ({ ...s, automatedTags: s.automatedTags.join(', '), manualTags: s.manualTags.join(', '), environments: s.environments.join(', ') });
    React.useEffect(() => { if (open) api.releaseDashSettings().then((r) => { setDefaults(r.defaults); form.setFieldsValue(toForm(r.settings)); }, (e) => message.error(errText(e))); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
    const list = (v: string) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const save = async () => {
        const v = await form.validateFields();
        setSaving(true);
        try {
            await api.saveReleaseDashSettings({ ...v, automatedTags: list(v.automatedTags), manualTags: list(v.manualTags), environments: list(v.environments) });
            message.success('Saved. The dashboard reloads with the new rules.');
            onSaved(); onClose();
        } catch (e) { message.error(errText(e)); } finally { setSaving(false); }
    };
    return <Drawer open={open} onClose={onClose} title="How this dashboard reads your project" width={520} destroyOnClose
        extra={<><Button onClick={() => defaults && form.setFieldsValue(toForm(defaults))} disabled={!defaults}>Defaults</Button> <Button type="primary" loading={saving} onClick={save}>Save</Button></>}>
        <Typography.Paragraph type="secondary">Saved in the repository (.cs-studio/release-dashboard.json), so the whole team reads the release the same way.</Typography.Paragraph>
        <Form form={form} layout="vertical" requiredMark={false}>
            <Form.Item name="releaseTagPattern" label="Release tags" extra="Tags offered in the Release list (a pattern, e.g. release or ^R\d+)."><Input /></Form.Item>
            <Form.Item name="automatedTags" label="Tags that mark a test case automated" extra="Comma-separated. A test case is automated when its Automation status is Automated, or it carries one of these tags, or a scenario here is linked to it."><Input /></Form.Item>
            <Form.Item name="manualTags" label="Tags that mark a test case manual" extra="These win over the Automation status field."><Input /></Form.Item>
            <Form.Item name="bugEnvironmentField" label="Bug environment field" extra="The field's reference name, e.g. Custom.Environment. Empty: the first field whose name ends with Environment."><Input placeholder="Found automatically" /></Form.Item>
            <Form.Item name="environments" label="Environments, in order" extra="Comma-separated; matched in pipeline stage names and the bug environment field."><Input /></Form.Item>
            <Form.Item name="deployPipelinePattern" label="Deployment pipelines" extra="Pipeline names (or folders) to read, as a pattern. Empty: every pipeline with an environment stage."><Input /></Form.Item>
            <Form.Item name="smokePattern" label="Smoke stage" extra="Stage, job or test run names of the smoke tests in a deployment pipeline (a pattern)."><Input /></Form.Item>
            <Form.Item name="testingTaskPattern" label="Testing tasks" extra="Task titles that are testing work (a pattern)."><Input /></Form.Item>
        </Form>
    </Drawer>;
}

// ---------------------------------------------------------------- page
export function ReleaseDashboard() {
    const { message } = App.useApp();
    const [filters, setFilters] = React.useState<Filters>(loadFilters);
    const [opts, setOpts] = React.useState<Opts | null>(null);
    const [optsError, setOptsError] = React.useState<string>();
    const [dash, setDash] = React.useState<Dash | null>(null);
    const [error, setError] = React.useState<string>();
    const [loading, setLoading] = React.useState(false);
    const [key, setKey] = React.useState(0);
    const [loadedAt, setLoadedAt] = React.useState<number>(0);
    const [summary, setSummary] = React.useState<{ by: 'copilot' | 'rules'; text: string; note?: string; at: number } | null>(null);
    const [writing, setWriting] = React.useState(false);
    const [editing, setEditing] = React.useState(false);
    const [settingsOpen, setSettingsOpen] = React.useState(false);

    React.useEffect(() => {
        let live = true; setOptsError(undefined);
        api.releaseDashOptions({ refresh: key > 0 }).then((o) => {
            if (!live) return;
            setOpts(o);
            setFilters((f) => (f.release && o.releases.includes(f.release) ? f : { ...f, release: o.releases[0] }));
        }, (e) => live && setOptsError(errText(e)));
        return () => { live = false; };
    }, [key]);

    const write = React.useCallback(async (d: ReleaseDash) => {
        setWriting(true);
        try { const r = await api.releaseDashSummary(d, nextModel() || undefined); setSummary({ ...r, at: Date.now() }); } catch (e) { setSummary({ by: 'rules', text: '', note: errText(e), at: Date.now() }); } finally { setWriting(false); }
    }, []);

    React.useEffect(() => {
        if (!filters.release) return;
        saveFilters(filters);
        const ac = new AbortController();
        setLoading(true); setError(undefined); setSummary(null); setEditing(false);
        api.releaseDash({ release: filters.release, areas: filters.areas.join('|') || undefined, iterations: filters.iterations.join('|') || undefined, plan: filters.plan, person: filters.person }, ac.signal)
            .then((d) => { setDash(d); setLoadedAt(Date.now()); write(d); }, (e) => { if (!ac.signal.aborted) { setError(errText(e)); setDash(null); } })
            .finally(() => { if (!ac.signal.aborted) setLoading(false); });
        return () => ac.abort();
    }, [filters, key, write]);

    const set = (p: Partial<Filters>) => setFilters((f) => ({ ...f, ...p }));
    const d = dash;
    const k = d?.kpis;

    const filterBar = <div className="rd-filters">
        <label>Release (tag)<Select showSearch value={filters.release} onChange={(v) => set({ release: v })} placeholder={opts ? (opts.releases.length ? 'Choose a release' : 'No release tags found') : 'Loading…'} options={(opts?.releases ?? []).map((r) => ({ value: r, label: r }))} aria-label="Release tag" popupMatchSelectWidth={false} /></label>
        <label>Area paths<Select mode="multiple" allowClear maxTagCount="responsive" value={filters.areas} onChange={(v) => set({ areas: v })} placeholder="All areas" options={(opts?.areas ?? []).map((a) => ({ value: a, label: a }))} aria-label="Area paths" popupMatchSelectWidth={false} /></label>
        <label>Iterations<Select mode="multiple" allowClear maxTagCount="responsive" value={filters.iterations} onChange={(v) => set({ iterations: v })} placeholder="All iterations" options={(opts?.iterations ?? []).map((i) => ({ value: i.path, label: i.start ? `${i.path} (${fmtDay(i.start.slice(0, 10))}–${i.finish ? fmtDay(i.finish.slice(0, 10)) : ''})` : i.path }))} aria-label="Iterations" popupMatchSelectWidth={false} /></label>
        <label>Test plan<Select allowClear showSearch optionFilterProp="label" value={filters.plan} onChange={(v) => set({ plan: v })} placeholder="No test plan" options={(opts?.plans ?? []).map((p) => ({ value: p.id, label: p.name }))} aria-label="Test plan" popupMatchSelectWidth={false} /></label>
        <label>Person<Select value={filters.person ?? ''} onChange={(v) => set({ person: v || undefined })} options={[{ value: '', label: 'Everyone' }, { value: '@me', label: 'Assigned to me' }]} aria-label="Person" /></label>
    </div>;

    const kpis = k ? [
        { label: 'Stories done', value: `${k.storiesDone} / ${k.storiesTotal}`, note: `${k.storiesQa} with QA · ${k.storiesDev} in dev`, tone: '' },
        { label: 'Points delivered', value: `${k.pointsDone} / ${k.pointsTotal}`, note: `${pct(k.pointsDone, k.pointsTotal)}% of the scope`, tone: '' },
        { label: 'Test cases passed', value: k.pointsTotalPlan ? `${k.pointsPassed} / ${k.pointsTotalPlan}` : '–', note: k.pointsTotalPlan ? `${k.pointsFailed} failed · ${k.pointsNotRun} not run` : 'Choose a test plan', tone: k.pointsFailed ? 'bad' : '' },
        { label: 'Automated', value: k.testCases ? `${pct(k.automated, k.testCases)}%` : '–', note: `${k.automated} of ${plural(k.testCases, 'test case')}`, tone: '' },
        { label: 'Smoke on last deploys', value: k.smokeTotal ? `${k.smokePassed} / ${k.smokeTotal}` : '–', note: k.smokeTotal ? (k.smokePassed < k.smokeTotal ? `${k.smokeTotal - k.smokePassed} failed` : 'All passed') : 'No smoke stage found', tone: k.smokePassed < k.smokeTotal ? 'bad' : k.smokeTotal ? 'ok' : '' },
        { label: 'Open bugs', value: String(k.bugsOpen), note: Object.entries(k.bugsOpenByEnv).map(([e, n]) => (e === 'Not set' ? `${n} no environment` : `${n} ${e}`)).join(' · ') || 'None open', tone: k.bugsOpen ? 'warn' : 'ok' },
        { label: 'Bugs found in PROD', value: String(d!.bugs.byEnv.filter((b) => /prod/i.test(b.env)).reduce((n, b) => n + b.open + b.resolved, 0)), note: `${d!.bugs.byEnv.filter((b) => /prod/i.test(b.env)).reduce((n, b) => n + b.open, 0)} still open`, tone: d!.bugs.byEnv.some((b) => /prod/i.test(b.env) && b.open) ? 'bad' : '' },
        { label: 'Stories without tests', value: String(k.storiesWithoutTests), note: k.storiesWithoutTests ? 'No Tested By link' : 'All have test cases', tone: k.storiesWithoutTests ? 'warn' : 'ok' },
    ] : [];

    const copy = async () => {
        if (!summary?.text) return;
        try { await navigator.clipboard.writeText(`${d?.release}\n\n${summary.text}`); message.success('Copied.'); } catch { message.error('The browser did not allow copying.'); }
    };

    return <div className="rd">
        <header className="rd-head">
            <div className="rd-title">
                <span className="rd-eyebrow">Azure DevOps · Release dashboard</span>
                <h1>{filters.release ?? 'Release dashboard'}</h1>
                {d && <p className="rd-muted">Work items tagged <b>{d.release}</b> · {d.adoProject} · {fmtDay(d.window.from)} – {fmtDay(d.window.to)} · loaded {new Date(loadedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</p>}
            </div>
            <div className="rd-actions rd-noprint">
                <Button icon={<ReloadOutlined />} onClick={() => setKey((x) => x + 1)} loading={loading}>Refresh</Button>
                <Button icon={<SettingOutlined />} onClick={() => setSettingsOpen(true)}>Rules</Button>
                <Button icon={<PrinterOutlined />} onClick={() => window.print()} disabled={!d}>Print / PDF</Button>
            </div>
        </header>
        {filterBar}
        {optsError && <ErrorAlert title="Could not read the release choices" error={optsError} onRetry={() => setKey((x) => x + 1)} />}
        {opts?.notes.map((n) => <Typography.Text key={n} type="secondary" className="rd-note">{n}</Typography.Text>)}
        {error && <ErrorAlert title="Could not load the release" error={error} onRetry={() => setKey((x) => x + 1)} />}
        {!filters.release && opts && !opts.releases.length && <Empty description={<>No tag matches the release pattern. Tag your stories and bugs with the release (e.g. <b>Release 12.12.2026</b>), or change the pattern in <a onClick={() => setSettingsOpen(true)}>Rules</a>.</>} />}
        {loading && !d && <Skeleton active paragraph={{ rows: 12 }} />}
        {d && k && <div className={`rd-body ${loading ? 'rd-loading' : ''}`}>
            <div className="rd-scope"><span className="rd-muted rd-strong">In this release:</span>
                {[plural(d.scope.features, 'feature'), `${plural(d.scope.stories, 'story', 'stories')} · ${d.scope.points} points`, plural(d.scope.bugs, 'bug'), plural(d.scope.testingTasks, 'testing task'), plural(d.scope.testCases, 'test case'), plural(d.scope.applications, 'application') + ' deployed'].map((t) => <span key={t} className="rd-pill">{t}</span>)}
            </div>

            <section className="rd-card rd-summary" aria-label="Release summary">
                <div className="rd-summary-main">
                    <div className="rd-card-head"><h2>Release summary</h2><span className="rd-muted">{writing ? 'Writing…' : summary ? (summary.by === 'copilot' ? 'Written by Copilot from this page\'s data' : 'Written from this page\'s numbers') + ` · ${new Date(summary.at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` : ''}</span></div>
                    {writing && !summary && <Skeleton active title={false} paragraph={{ rows: 4 }} />}
                    {summary && (editing
                        ? <Input.TextArea autoSize={{ minRows: 4 }} value={summary.text} onChange={(e) => setSummary({ ...summary, text: e.target.value })} aria-label="Release summary text" />
                        : summary.text.split(/\n{2,}/).map((p, i) => <p key={i} className="rd-summary-text">{p}</p>))}
                    {summary?.note && <Typography.Text type="secondary" className="rd-note">{summary.note}</Typography.Text>}
                    <div className="rd-actions rd-noprint">
                        <Button size="small" icon={<ReloadOutlined />} onClick={() => write(d)} loading={writing}>Write again</Button>
                        <Button size="small" icon={<CopyOutlined />} onClick={copy} disabled={!summary?.text}>Copy</Button>
                        <Button size="small" icon={<EditOutlined />} onClick={() => setEditing((x) => !x)} disabled={!summary}>{editing ? 'Done' : 'Edit before sharing'}</Button>
                    </div>
                </div>
                <div className="rd-watch">
                    <span className="rd-eyebrow-muted">Watch list</span>
                    {d.watch.length ? <ul>{d.watch.map((w, i) => <li key={i}><Dot level={w.level} /><span>{w.text}</span></li>)}</ul> : <span className="rd-muted">Nothing to watch.</span>}
                </div>
            </section>

            <section className="rd-kpis" aria-label="Key numbers">
                {kpis.map((x) => <div key={x.label} className="rd-kpi"><span className="rd-muted">{x.label}</span><b>{x.value}</b><span className={`rd-kpi-note rd-tone-${x.tone || 'none'}`}>{x.note}</span></div>)}
            </section>

            <Section title="Scope & delivery" note="Features, stories and testing tasks of the release">
                <Card title="Features" note="Rolled up from their child stories">
                    {d.features.length ? <div className="rd-scroll"><table className="rd-table rd-wide">
                        <thead><tr><th>Feature</th><th style={{ width: '26%' }}>Stories</th><th className="rd-num">Points</th><th className="rd-num">Test cases</th><th className="rd-num">Passed</th><th className="rd-num">Automated</th><th className="rd-num">Open bugs</th></tr></thead>
                        <tbody>{d.features.map((f) => <tr key={f.id}>
                            <td><Wi {...f} /></td>
                            <td><div className="rd-bar-row"><Stack parts={[{ v: f.done, c: '--rd-done', title: 'Done' }, { v: f.qa, c: '--rd-qa', title: 'With QA' }, { v: f.dev, c: '--rd-dev', title: 'In development' }]} /><span className="rd-muted rd-nowrap">{f.done} of {f.done + f.qa + f.dev}</span></div></td>
                            <td className="rd-num">{f.points}</td><td className="rd-num">{f.testCases}</td><td className="rd-num">{f.passed}</td><td className="rd-num">{f.automated}</td><td className={`rd-num rd-strong ${f.openBugs ? 'rd-tone-bad' : ''}`}>{f.openBugs}</td>
                        </tr>)}</tbody>
                    </table></div> : <span className="rd-muted">No feature is the parent of the release's stories.</span>}
                    <div className="rd-legend"><Swatch c="--rd-done" label="Done" /><Swatch c="--rd-qa" label="With QA" /><Swatch c="--rd-dev" label="In development" /></div>
                </Card>
                <div className="rd-grid2">
                    <Card title="Release burndown" note="Story points left in the release scope">
                        {d.burndown ? <Burndown b={d.burndown} /> : <span className="rd-muted">The stories have no story points.</span>}
                    </Card>
                    <Card title="Work items by state" note="Tagged for the release">
                        <div className="rd-scroll"><table className="rd-table">
                            <thead><tr><th>Type</th><th className="rd-num">New</th><th className="rd-num">Active</th><th className="rd-num">With QA</th><th className="rd-num">Blocked</th><th className="rd-num">Done</th><th className="rd-num">Total</th></tr></thead>
                            <tbody>{d.workTable.map((w) => <tr key={w.type}><td className="rd-strong">{w.type}</td><td className="rd-num">{w.new}</td><td className="rd-num">{w.active}</td><td className="rd-num">{w.qa}</td><td className={`rd-num rd-strong ${w.blocked ? 'rd-tone-bad' : ''}`}>{w.blocked}</td><td className="rd-num">{w.done}</td><td className="rd-num rd-strong">{w.total}</td></tr>)}</tbody>
                        </table></div>
                        <h4 className="rd-h4">Testing tasks</h4>
                        {d.testingTasks.length ? d.testingTasks.map((t) => <div key={t.kind} className="rd-bar-row rd-bar-labelled"><span className="rd-bar-label">{t.kind}</span><Stack parts={[{ v: t.done, c: '--rd-done', title: 'Done' }, { v: t.total - t.done, c: '--rd-track', title: 'Open' }]} /><span className="rd-muted rd-nowrap">{t.done} / {t.total}</span></div>)
                            : <span className="rd-muted">No task title matches the testing task rule.</span>}
                    </Card>
                </div>
            </Section>

            <Section title="Testing" note="Test plan, automation and what ran">
                <div className="rd-grid2">
                    <Card title="Test plan progress" note={filters.plan ? opts?.plans.find((p) => p.id === filters.plan)?.name : 'Choose a test plan above'}>
                        {d.suites.length ? <div className="rd-scroll"><table className="rd-table">
                            <thead><tr><th>Suite</th><th style={{ width: '40%' }}>Points</th><th className="rd-num">Passed</th><th className="rd-num">Failed</th><th className="rd-num">Not run</th></tr></thead>
                            <tbody>{d.suites.map((s) => { const t = s.passed + s.failed + s.blocked + s.notRun; return <tr key={s.id}><td className="rd-strong">{s.name}</td>
                                <td><Stack parts={[{ v: s.passed, c: '--rd-done', title: 'Passed' }, { v: s.failed, c: '--rd-bad', title: 'Failed' }, { v: s.blocked, c: '--rd-warn', title: 'Blocked' }, { v: s.notRun, c: '--rd-track', title: 'Not run' }]} /></td>
                                <td className="rd-num">{s.passed} <span className="rd-muted">({pct(s.passed, t)}%)</span></td><td className={`rd-num ${s.failed ? 'rd-tone-bad rd-strong' : ''}`}>{s.failed}</td><td className="rd-num">{s.notRun}</td></tr>; })}</tbody>
                        </table></div> : <span className="rd-muted">{filters.plan ? 'The plan has no test points.' : 'Outcomes come from a test plan.'}</span>}
                        <div className="rd-legend"><Swatch c="--rd-done" label="Passed" /><Swatch c="--rd-bad" label="Failed" /><Swatch c="--rd-warn" label="Blocked" /><Swatch c="--rd-track" label="Not run" /></div>
                    </Card>
                    <Card title="Automation" note="Automation status field, or a tag, or a linked scenario">
                        <div className="rd-auto">
                            <Donut center={`${pct(k.automated, k.testCases)}%`} sub="automated" parts={[{ v: d.automation.byField, c: '--rd-done', title: 'By the field' }, { v: d.automation.byTagOnly, c: '--rd-auto', title: 'By tag only' }, { v: d.automation.byScenarioOnly, c: '--rd-qa', title: 'By linked scenario only' }, { v: d.automation.manual, c: '--rd-track', title: 'Manual' }]} />
                            <ul className="rd-auto-list">
                                <li><Swatch c="--rd-done" label="Automation status: Automated" /><b>{d.automation.byField}</b></li>
                                <li><Swatch c="--rd-auto" label="Automated tag only" /><b>{d.automation.byTagOnly}</b></li>
                                <li><Swatch c="--rd-qa" label="Linked scenario only" /><b>{d.automation.byScenarioOnly}</b></li>
                                <li><Swatch c="--rd-track" label="Manual" /><b>{d.automation.manual}</b></li>
                            </ul>
                        </div>
                        {d.automation.mismatched.length > 0 && <div className="rd-alert">
                            <b>{plural(d.automation.mismatched.length, 'test case')} {d.automation.mismatched.length === 1 ? 'is' : 'are'} automated but the Automation status field does not say so.</b>
                            <div className="rd-mismatch">{d.automation.mismatched.slice(0, 12).map((m) => <a key={m.id} href={m.url} target="_blank" rel="noreferrer" title={m.title}>#{m.id}</a>)}{d.automation.mismatched.length > 12 && <span className="rd-muted">+{d.automation.mismatched.length - 12} more</span>}</div>
                        </div>}
                    </Card>
                </div>
                <div className="rd-grid2">
                    <Card title="Test execution in the release window" note="Test results per day, by kind">
                        <Execution e={d.execution} />
                        <div className="rd-legend">{d.execution.kinds.map((x) => <span key={x.kind} className="rd-legend-item"><span className="rd-swatch" style={{ background: `var(${x.kind === 'smoke' ? '--rd-smoke' : x.kind === 'automated' ? '--rd-auto' : '--rd-manual'})` }} />{x.kind === 'smoke' ? 'Smoke stages' : x.kind === 'automated' ? 'Automated runs' : 'Manual runs'}: {plural(x.runs, 'run')}, {x.results ? `${pct(x.passed, x.results)}% passed` : 'no results'}</span>)}</div>
                    </Card>
                    <Card title="Stories and their tests" note="Tested By links and their latest outcome">
                        <div className="rd-scroll rd-tall"><table className="rd-table">
                            <thead><tr><th>Story</th><th>State</th><th className="rd-num">Tests</th><th>Result</th></tr></thead>
                            <tbody>{d.stories.slice(0, 60).map((s) => <tr key={s.id}><td><Wi {...s} /></td><td className="rd-muted rd-nowrap">{s.state}</td><td className="rd-num">{s.tests}</td>
                                <td><span className={`rd-chip rd-chip-${s.result}`}>{s.result === 'none' ? 'No tests' : s.result === 'failed' ? `${s.failed} failed` : s.result === 'passed' ? 'Passed' : 'Not run'}</span></td></tr>)}</tbody>
                        </table></div>
                        {d.stories.length > 60 && <span className="rd-muted">The first 60 of {d.stories.length}.</span>}
                    </Card>
                </div>
            </Section>

            <Section title="Deployments & smoke" note="Each application's deployment pipeline: build number per environment and its smoke stage">
                <Card title="What runs where" note="The newest run that reached each environment">
                    {d.deployments.apps.length ? <div className="rd-scroll"><table className="rd-table rd-deploy">
                        <thead><tr><th>Application</th>{d.deployments.environments.map((e) => <th key={e}>{e}</th>)}</tr></thead>
                        <tbody>{d.deployments.apps.map((a) => <tr key={a.pipelineId}><td className="rd-strong">{a.name}</td>{d.deployments.environments.map((e) => { const c = a.cells[e]; return <td key={e}>{c
                            ? <a className={`rd-cell rd-cell-${c.state}`} href={c.url} target="_blank" rel="noreferrer" title={`${CELL_TEXT[c.state]} · ${fmtWhen(c.when)}`}><b>{c.build}</b><span>{c.smoke ? `Smoke ${c.smoke.passed}/${c.smoke.total}` : CELL_TEXT[c.state]}</span></a>
                            : <span className="rd-muted">–</span>}</td>; })}</tr>)}</tbody>
                    </table></div> : <span className="rd-muted">No deployment pipeline run reached an environment ({d.deployments.environments.join(', ')}). Check the deployment pipeline rule in <a onClick={() => setSettingsOpen(true)}>Rules</a>.</span>}
                </Card>
                {d.deployments.runs.length > 0 && <Card title="Deployment runs" note="Newest first">
                    <div className="rd-scroll"><table className="rd-table rd-wide">
                        <thead><tr><th>Pipeline</th><th>Build / release</th><th>Stages</th><th>Smoke</th><th>When</th></tr></thead>
                        <tbody>{d.deployments.runs.map((r) => <tr key={r.runId}><td className="rd-strong">{r.pipeline}</td><td><a href={r.url} target="_blank" rel="noreferrer">{r.build}</a></td>
                            <td><div className="rd-stages">{r.stages.map((s, i) => <Tooltip key={i} title={`${s.name}: ${STAGE_TEXT[s.state]}`}><span className={`rd-stage rd-stage-${s.state}`}>{s.name}</span></Tooltip>)}</div></td>
                            <td>{r.smoke ? <span className={`rd-chip rd-chip-${r.smoke.state === 'ok' ? 'passed' : 'failed'}`}>{r.smoke.passed}/{r.smoke.total}</span> : <span className="rd-muted">–</span>}</td>
                            <td className="rd-muted rd-nowrap">{fmtWhen(r.when)}</td></tr>)}</tbody>
                    </table></div>
                </Card>}
            </Section>

            <Section title="Bugs & code" note={d.bugs.field ? `Bugs by their ${d.bugs.field} field` : 'No environment field found on the bugs (set it in Rules)'}>
                <div className="rd-grid2">
                    <Card title="Bugs by environment" note="Open and resolved">
                        {d.bugs.byEnv.length ? d.bugs.byEnv.map((b) => <div key={b.env} className="rd-bar-row rd-bar-labelled"><span className="rd-bar-label">{b.env}</span><Stack parts={[{ v: b.open, c: '--rd-bad', title: 'Open' }, { v: b.resolved, c: '--rd-done', title: 'Resolved' }]} /><span className="rd-muted rd-nowrap">{b.open} open · {b.resolved} resolved</span></div>)
                            : <span className="rd-muted">No bugs in this release.</span>}
                        <div className="rd-legend"><Swatch c="--rd-bad" label="Open" /><Swatch c="--rd-done" label="Resolved" /></div>
                        <h4 className="rd-h4">Open bugs by severity</h4>
                        <div className="rd-sev">{(['critical', 'high', 'medium', 'low'] as const).map((s) => <div key={s} className={`rd-sev-${s}`}><b>{d.bugs.openBySeverity[s]}</b><span>{s[0].toUpperCase() + s.slice(1)}</span></div>)}</div>
                    </Card>
                    <Card title="Open bugs" note={plural(d.bugs.open.length, 'bug')}>
                        {d.bugs.open.length ? <div className="rd-scroll rd-tall"><table className="rd-table">
                            <thead><tr><th>Bug</th><th>Environment</th><th>Severity</th><th>State</th></tr></thead>
                            <tbody>{d.bugs.open.map((b) => <tr key={b.id}><td><Wi {...b} /></td><td><span className={`rd-chip ${/prod/i.test(b.env) ? 'rd-chip-failed' : 'rd-chip-none'}`}>{b.env}</span></td><td className="rd-nowrap">{b.severity.replace(/^\d+\s*-\s*/, '') || '–'}</td><td className="rd-muted rd-nowrap">{b.state}</td></tr>)}</tbody>
                        </table></div> : <span className="rd-muted">No open bugs.</span>}
                    </Card>
                </div>
                <Card title="Pull requests" note="Linked to the release's work items">
                    {d.prs.length ? <div className="rd-scroll"><table className="rd-table rd-wide">
                        <thead><tr><th>Pull request</th><th>Repository</th><th>Status</th><th>Reviews</th></tr></thead>
                        <tbody>{d.prs.map((p) => <tr key={`${p.repository}-${p.id}`}><td><a href={p.url} target="_blank" rel="noreferrer" className="rd-id">!{p.id}</a> <b className="rd-strong">{p.title}</b></td><td className="rd-muted">{p.repository}</td>
                            <td><span className={`rd-chip ${p.status === 'completed' ? 'rd-chip-passed' : p.status === 'abandoned' ? 'rd-chip-none' : 'rd-chip-notrun'}`}>{p.status}</span></td>
                            <td className="rd-nowrap">{p.votes.approved} approved{p.votes.waiting ? ` · ${p.votes.waiting} waiting` : ''}{p.votes.rejected ? ` · ${p.votes.rejected} rejected` : ''}</td></tr>)}</tbody>
                    </table></div> : <span className="rd-muted">No pull request is linked to the release's work items.</span>}
                </Card>
            </Section>
            {d.notes.length > 0 && <div className="rd-notes">{d.notes.map((n) => <Typography.Text key={n} type="secondary">{n}</Typography.Text>)}</div>}
        </div>}
        <SettingsDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} onSaved={() => setKey((x) => x + 1)} />
    </div>;
}
