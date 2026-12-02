/**
 * Tests → UI changes: after a deployment, what changed on the application's screens and which page-object
 * locators no longer find their element — with a new locator proposed for each. Pick the proposals, look at the
 * change, then put it in the working copy or open a pull request (made from the current commit, without touching
 * the working copy). A rule can run the check after each deployment (Azure DevOps → Rules).
 */
import React from 'react';
import { App, Alert, Button, Checkbox, Collapse, Empty, Input, InputNumber, Modal, Progress, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { CheckOutlined, EyeOutlined, PullRequestOutlined, SyncOutlined } from '@ant-design/icons';
import { api, PrRepo, UiChangesView, UiCheckDef, UiElementDef, UiPageDef } from '../api';
import { errText, useStudio } from '../state';
import { navigate } from '../route';
import { useKept } from '../kept';
import { ago } from '../format';

const STATUS: Record<UiElementDef['status'], { color: string; label: string; about: string }> = {
    ok: { color: 'success', label: 'Found', about: 'The locator finds the element as before.' },
    changed: { color: 'processing', label: 'Changed', about: 'Found, but its text or attributes changed since the last check: check the steps that read it.' },
    several: { color: 'warning', label: 'Several', about: 'The locator now finds more than one element: the first one is used.' },
    missing: { color: 'error', label: 'Missing', about: 'The locator finds nothing on the screen.' },
};
const key = (p: { className: string; prop: string }) => `${p.className}\u0000${p.prop}`;

function Tiles({ c }: { c: UiCheckDef }) {
    const t = c.totals;
    const tiles = [
        { label: 'Screens checked', value: c.screens.checked, note: c.screens.firstMap ? 'First map: compared next time' : `${c.screens.changes.length} changed, added or gone` },
        { label: 'Page-object elements', value: t.elements, note: `${t.pages} page objects` },
        { label: 'Found', value: t.ok + t.changed + t.several, note: t.changed ? `${t.changed} changed` : 'as before', tone: '' },
        { label: 'Missing', value: t.missing, note: t.missing ? `${t.proposals} new locators proposed` : 'none', tone: t.missing ? 'bad' : 'ok' },
    ];
    return <div className="uic-tiles">{tiles.map((x) => <div key={x.label} className="uic-tile"><span>{x.label}</span><b className={x.tone === 'bad' ? 'uic-bad' : x.tone === 'ok' ? 'uic-ok' : ''}>{x.value}</b><small>{x.note}</small></div>)}</div>;
}

function PublishModal({ project, check, picks, branchHere, onClose, onDone }: { project: string; check: UiCheckDef; picks: Array<{ className: string; prop: string }>; branchHere: string | null; onClose: () => void; onDone: (url: string) => void }) {
    const { message } = App.useApp();
    const [repos, setRepos] = React.useState<PrRepo[]>([]);
    const [o, setO] = React.useState({ repository: '', target: branchHere ?? 'main', branch: `ui-changes/${check.env.toLowerCase()}-${check.id.slice(0, 8)}`, title: `Page-object locators after UI changes on ${check.env}`, draft: true });
    const [busy, setBusy] = React.useState(false);
    React.useEffect(() => { api.prRepos().then((r) => { setRepos(r.repos); const here = r.repos.find((x) => x.here); if (here) setO((x) => ({ ...x, repository: here.name })); }).catch((e) => message.error(errText(e))); }, []); // eslint-disable-line react-hooks/exhaustive-deps
    const go = async () => {
        setBusy(true);
        try { const r = await api.uiApply({ project, id: check.id, picks, mode: 'pull-request', ...o, confirm: true }); message.success(`Pull request ${r.pr?.id} opened.`); onDone(r.pr?.url ?? ''); }
        catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    return <Modal open title="Open a pull request with the new locators" onCancel={onClose} onOk={() => void go()} okText="Push and open" confirmLoading={busy} okButtonProps={{ disabled: !o.repository || !o.target || !o.branch }}>
        <Typography.Paragraph type="secondary">A commit with only these page-object changes is made from the current commit and pushed as a new branch. Your working copy and branch stay as they are.</Typography.Paragraph>
        <Space direction="vertical" style={{ width: '100%' }}>
            <label>Repository<Select style={{ width: '100%' }} value={o.repository || undefined} onChange={(v) => setO({ ...o, repository: v })} options={repos.map((r) => ({ value: r.name, label: r.name }))} aria-label="Repository" /></label>
            <label>New branch<Input value={o.branch} onChange={(e) => setO({ ...o, branch: e.target.value })} aria-label="New branch" /></label>
            <label>Into<Input value={o.target} onChange={(e) => setO({ ...o, target: e.target.value })} aria-label="Target branch" /></label>
            <label>Title<Input value={o.title} onChange={(e) => setO({ ...o, title: e.target.value })} aria-label="Title" /></label>
            <Checkbox checked={o.draft} onChange={(e) => setO({ ...o, draft: e.target.checked })}>Open as a draft</Checkbox>
        </Space>
    </Modal>;
}

export function UiChanges() {
    const { message, modal } = App.useApp();
    const { env: disc } = useStudio();
    const projects = disc?.projects ?? [];
    const [project, setProject] = useKept<string | undefined>('uichanges.project', undefined);
    const [env, setEnv] = useKept<string | undefined>('uichanges.env', undefined);
    const [url, setUrl] = useKept('uichanges.url', '');
    const [maxPages, setMaxPages] = useKept('uichanges.pages', 40);
    const [extra, setExtra] = useKept('uichanges.extra', '');
    const [view, setView] = React.useState<UiChangesView | null>(null);
    const [checking, setChecking] = React.useState(false);
    const [picked, setPicked] = React.useState<Set<string>>(new Set());
    const [publish, setPublish] = React.useState(false);
    const [show, setShow] = useKept<'problems' | 'all'>('uichanges.show', 'problems');
    React.useEffect(() => { if (!project && projects.length) setProject(projects[0]); }, [projects.length]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => { if (project && (!env || !(disc?.environments[project] ?? []).includes(env))) setEnv((disc?.environments[project] ?? [])[0]); }, [project, disc]); // eslint-disable-line react-hooks/exhaustive-deps
    const load = React.useCallback((id?: string) => { if (project) api.uiChanges(project, id).then((v) => { setView(v); setPicked(new Set((v.check?.pages ?? []).flatMap((p) => p.elements.filter((e) => e.proposal && !e.proposal.weak && e.proposal.confidence >= 70).map((e) => key({ className: p.className, prop: e.prop }))))); }, (e) => message.error(errText(e))); }, [project]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => { load(); }, [load]);
    // While a check runs (here or from a rule), its progress.
    React.useEffect(() => { if (!view?.running || checking) return; const t = setInterval(() => load(view.check?.id), 3000); return () => clearInterval(t); }, [view?.running, checking]); // eslint-disable-line react-hooks/exhaustive-deps

    const check = view?.check ?? null;
    const run = async () => {
        if (!project || !env) return;
        setChecking(true);
        const poll = setInterval(() => { api.uiChanges(project).then((v) => setView((cur) => (cur ? { ...cur, running: v.running } : v))).catch(() => undefined); }, 2000);
        try {
            const c = await api.uiCheck({ project, env, url: url || undefined, maxPages, extraUrls: extra.split(/\s+/).filter(Boolean) });
            message.success(`Checked ${c.screens.checked} screens: ${c.totals.missing} element(s) missing, ${c.totals.proposals} new locator(s) proposed.`);
            load(c.id);
        } catch (e) { message.error(errText(e)); } finally { clearInterval(poll); setChecking(false); }
    };
    const picks = () => (check?.pages ?? []).flatMap((p) => p.elements.filter((e) => e.proposal && picked.has(key({ className: p.className, prop: e.prop }))).map((e) => ({ className: p.className, prop: e.prop })));
    const preview = async () => {
        if (!project || !check) return;
        try {
            const r = await api.uiPreview(project, check.id, picks());
            modal.confirm({ width: 820, title: `The change to ${r.files.length} page-object file${r.files.length === 1 ? '' : 's'}`, okText: 'Put in the working copy', cancelText: 'Close',
                content: <div className="uic-diff">{r.files.map((f) => <div key={f.file}><b>{f.file}</b>{f.changes.map((c) => <div key={c.prop} className="uic-diff-item">
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>{c.className}.{c.prop} · line {c.line}</Typography.Text>
                    <pre className="uic-del">- {c.before.trim()}</pre><pre className="uic-add">+ {c.after.trim()}</pre></div>)}</div>)}</div>,
                onOk: async () => { const a = await api.uiApply({ project, id: check.id, picks: picks(), mode: 'working-copy' }); message.success(`Updated ${a.files.join(', ')}. Review and commit it under Source control.`); } });
        } catch (e) { message.error(errText(e)); }
    };

    const rows = (p: UiPageDef) => (show === 'all' ? p.elements : p.elements.filter((e) => e.status !== 'ok'));
    const problemPages = (check?.pages ?? []).filter((p) => show === 'all' || p.elements.some((e) => e.status !== 'ok'));

    return <div className="uic">
        <div className="uic-bar">
            <Select style={{ width: 170 }} value={project} onChange={setProject} options={projects.map((p) => ({ value: p, label: p }))} aria-label="Project" />
            <Select style={{ width: 130 }} value={env} onChange={setEnv} options={(disc?.environments[project ?? ''] ?? []).map((e) => ({ value: e, label: e }))} aria-label="Environment" />
            <Input style={{ width: 280 }} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Address (empty: BASE_URL)" aria-label="Application address" />
            <Tooltip title="Screens to open at most"><InputNumber min={1} max={150} value={maxPages} onChange={(v) => setMaxPages(Number(v) || 40)} addonAfter="screens" style={{ width: 150 }} aria-label="Screens at most" /></Tooltip>
            <Input style={{ width: 240 }} value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="Also open (addresses, space-separated)" aria-label="Also open" />
            <Button type="primary" icon={<SyncOutlined spin={checking} />} loading={checking} disabled={!project || !env || !!view?.running} onClick={() => void run()}>Check now</Button>
            {(view?.checks.length ?? 0) > 1 && <Select style={{ width: 230 }} value={check?.id} onChange={(id) => load(id)} aria-label="Earlier checks"
                options={view!.checks.map((c) => ({ value: c.id, label: `${new Date(c.at).toLocaleString()} · ${c.env}${c.trigger.kind === 'rule' ? ' · rule' : ''} · ${c.totals.missing} missing` }))} />}
        </div>
        {view?.running && <Alert type="info" showIcon icon={<SyncOutlined spin />} message={`Checking ${view.running.project} / ${view.running.env}`} description={view.running.step} />}
        {view && !view.pageObjects && <Alert type="warning" showIcon message={`No page objects under test/${project}/`} description="The check looks for the elements of @CSPage classes." />}
        {!check && !view?.running && <Empty style={{ margin: '40px 0' }} description={<>No check yet. <b>Check now</b> maps the screens and looks for every page-object element on them.<br />The first check is the baseline; after a deployment, the next one shows what changed. A rule can run it after each deployment (<a onClick={() => navigate(['rules'])}>Azure DevOps → Rules</a>).</>} />}
        {check && <>
            <Typography.Text type="secondary">{check.project} / {check.env} · {check.url} · {ago(check.at)} ({Math.round(check.ms / 1000)} s){check.trigger.kind === 'rule' ? ` · run by a rule: ${check.trigger.ref ?? ''}` : ` · by ${check.trigger.by}`}</Typography.Text>
            <Tiles c={check} />
            {check.notes.map((n) => <Alert key={n} type="info" showIcon message={n} />)}

            <div className="uic-section-head"><Typography.Title level={5} style={{ margin: 0 }}>Page objects</Typography.Title>
                <Select size="small" value={show} onChange={setShow} options={[{ value: 'problems', label: 'Only what changed' }, { value: 'all', label: 'Every element' }]} style={{ width: 170 }} aria-label="Show" />
                <span style={{ flex: 1 }} />
                <Typography.Text type="secondary">{picked.size} chosen</Typography.Text>
                <Button icon={<EyeOutlined />} disabled={!picked.size} onClick={() => void preview()}>Look at the change</Button>
                <Button type="primary" icon={<PullRequestOutlined />} disabled={!picked.size} onClick={() => setPublish(true)}>Open a pull request</Button>
            </div>
            {!problemPages.length ? <Alert type="success" showIcon icon={<CheckOutlined />} message="Every page-object element is found as before." />
                : problemPages.map((p) => <section key={p.className} className="uic-page" aria-label={p.className}>
                    <div className="uic-page-head"><b>{p.className}</b><Tag>{p.id}</Tag><a onClick={() => navigate(['code', p.file])} className="uic-file">{p.file}</a>
                        {p.url ? <Typography.Text type="secondary" ellipsis style={{ maxWidth: 360 }}>on {p.url}</Typography.Text> : p.frames ? <Tag>inside frames: not checked</Tag> : <Tag color="default">not on the screens checked</Tag>}</div>
                    {p.notFound && <Typography.Text type="secondary" style={{ fontSize: 12 }}>None of its elements is on the screens the check opened: it may be behind a sign-in or a step the crawl does not take. Add its address under "Also open".</Typography.Text>}
                    {!p.notFound && <Table<UiElementDef> size="small" rowKey="prop" pagination={false} dataSource={rows(p)}
                        columns={[
                            { title: '', width: 36, render: (_v, e) => e.proposal ? <Checkbox checked={picked.has(key({ className: p.className, prop: e.prop }))} onChange={(x) => { const s = new Set(picked); const k = key({ className: p.className, prop: e.prop }); if (x.target.checked) s.add(k); else s.delete(k); setPicked(s); }} aria-label={`Use the new locator of ${e.prop}`} /> : null },
                            { title: 'Element', dataIndex: 'prop', width: 200, render: (v: string, e) => <Space direction="vertical" size={0}><b>{v}</b>{e.description && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{e.description}</Typography.Text>}</Space> },
                            { title: 'Locator', dataIndex: 'locator', render: (v: string) => <code className="uic-code">{v}</code> },
                            { title: 'Now', dataIndex: 'status', width: 110, render: (s: UiElementDef['status']) => <Tooltip title={STATUS[s].about}><Tag color={STATUS[s].color}>{STATUS[s].label}</Tag></Tooltip> },
                            { title: 'What changed / new locator', render: (_v, e) => e.proposal
                                ? <Space direction="vertical" size={2}><code className="uic-code uic-new">{e.proposal.key}: {e.proposal.value}</code>
                                    <Space size={6}><Progress percent={e.proposal.confidence} size="small" steps={10} showInfo={false} strokeColor={e.proposal.confidence >= 70 ? '#2F9E6A' : '#D97706'} /><Typography.Text type="secondary" style={{ fontSize: 12 }}>{e.proposal.confidence}% alike{e.proposal.weak ? ' · weaker guess' : ''}</Typography.Text></Space>
                                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>{e.proposal.why}</Typography.Text></Space>
                                : e.changes?.length ? <Space direction="vertical" size={0}>{e.changes.map((c) => <Typography.Text key={c} style={{ fontSize: 12 }}>{c}</Typography.Text>)}</Space>
                                    : <Typography.Text type="secondary" style={{ fontSize: 12 }}>{e.note ?? ''}</Typography.Text> },
                        ]} />}
                </section>)}

            <div className="uic-section-head"><Typography.Title level={5} style={{ margin: 0 }}>Screens</Typography.Title><Typography.Text type="secondary">{check.screens.firstMap ? 'First map of this environment: the next check compares with it.' : 'Compared with the previous check of this environment'}</Typography.Text></div>
            {check.screens.firstMap ? null : !check.screens.changes.length ? <Typography.Text type="secondary">No screen changed.</Typography.Text>
                : <Collapse size="small" items={check.screens.changes.map((s, i) => ({ key: i, label: <Space><Tag color={s.change === 'removed' ? 'error' : s.change === 'added' ? 'success' : 'processing'}>{s.change === 'removed' ? 'Gone' : s.change === 'added' ? 'New' : 'Changed'}</Tag><code>{s.pattern}</code>
                    {s.change === 'changed' && <Typography.Text type="secondary">{[s.fields.length && `${s.fields.length} field change${s.fields.length === 1 ? '' : 's'}`, (s.buttonsAdded.length + s.buttonsRemoved.length) && 'buttons', s.headingsAfter && 'headings', s.titleAfter !== undefined && 'title'].filter(Boolean).join(' · ')}</Typography.Text>}</Space>,
                    children: <div className="uic-screen">
                        {s.url && <a href={s.url} target="_blank" rel="noreferrer">{s.url}</a>}
                        {s.fields.map((f, j) => <div key={j}><Tag color={f.change === 'removed' ? 'error' : f.change === 'added' ? 'success' : 'processing'}>{f.change}</Tag><b>{f.field}</b> {f.before && <span className="uic-was">{f.before}</span>}{f.before && f.after && ' → '}{f.after}</div>)}
                        {s.buttonsAdded.length > 0 && <div>Buttons added: {s.buttonsAdded.map((b) => <Tag key={b}>{b}</Tag>)}</div>}
                        {s.buttonsRemoved.length > 0 && <div>Buttons gone: {s.buttonsRemoved.map((b) => <Tag key={b}>{b}</Tag>)}</div>}
                        {s.headingsAfter && <div>Headings: <span className="uic-was">{s.headingsBefore?.join(' / ')}</span> → {s.headingsAfter.join(' / ')}</div>}
                        {s.titleAfter !== undefined && <div>Title: <span className="uic-was">{s.titleBefore}</span> → {s.titleAfter}</div>}
                    </div> }))} />}
            {check.errors.length > 0 && <Collapse size="small" style={{ marginTop: 8 }} items={[{ key: 'e', label: `${check.errors.length} address${check.errors.length === 1 ? '' : 'es'} could not be opened`, children: check.errors.map((e) => <div key={e.url}><code>{e.url}</code>: {e.error}</div>) }]} />}
        </>}
        {publish && check && project && <PublishModal project={project} check={check} picks={picks()} branchHere={view?.branch ?? null} onClose={() => setPublish(false)} onDone={(u) => { setPublish(false); if (u) window.open(u, '_blank', 'noopener'); }} />}
    </div>;
}
