/**
 * Tests → Library clean-up: the project's steps and page objects that are never used or there twice, each with why,
 * where, and the feature steps it touches. Choose the fixes, look at the change, then put it in the working copy or
 * open a pull request (made from the last commit; the working copy is not touched) — and run the affected features.
 */
import React from 'react';
import { App, Alert, Button, Checkbox, Empty, Input, Modal, Segmented, Select, Skeleton, Space, Tag, Tooltip, Typography } from 'antd';
import { CheckOutlined, EyeOutlined, PlayCircleOutlined, PullRequestOutlined, ReloadOutlined } from '@ant-design/icons';
import { api, LibraryFinding, LibraryKind, LibraryView, PrRepo } from '../api';
import { errText, useStudio } from '../state';
import { navigate } from '../route';
import { useKept } from '../kept';

const KIND: Record<LibraryKind, { label: string; color: string; group: 'steps' | 'pages' }> = {
    'unused-step': { label: 'Unused step', color: 'default', group: 'steps' },
    'same-wording': { label: 'Defined twice', color: 'error', group: 'steps' },
    'same-as-framework': { label: 'Repeats a framework step', color: 'warning', group: 'steps' },
    'alike-steps': { label: 'Alike steps', color: 'processing', group: 'steps' },
    'unused-page': { label: 'Unused page object', color: 'default', group: 'pages' },
    'unused-element': { label: 'Unused element', color: 'default', group: 'pages' },
    'same-locator': { label: 'Same locator twice', color: 'warning', group: 'pages' },
    'same-page-id': { label: 'Same page id', color: 'error', group: 'pages' },
    'shared-locator': { label: 'On several pages', color: 'processing', group: 'pages' },
};
const FIX: Record<NonNullable<LibraryFinding['fix']>['kind'], string> = { 'remove-step': 'Remove the definition', 'merge-step': 'Merge: reword its feature steps, remove the definition', 'remove-element': 'Remove the element', 'merge-element': 'Merge: the code reads the other element', 'remove-page': 'Remove the page object' };
type Preview = Awaited<ReturnType<typeof api.libraryPreview>>;

function PreviewModal({ preview, onClose, onApply, onPr }: { preview: Preview; onClose: () => void; onApply: () => Promise<void>; onPr: () => void }) {
    const [busy, setBusy] = React.useState(false);
    return <Modal open width={900} title={`The change: ${preview.files.length} file${preview.files.length === 1 ? '' : 's'}`} onCancel={onClose}
        footer={<Space><Button onClick={onClose}>Close</Button><Button icon={<PullRequestOutlined />} disabled={!!preview.problems.length} onClick={onPr}>Open a pull request</Button>
            <Button type="primary" loading={busy} disabled={!!preview.problems.length} onClick={async () => { setBusy(true); try { await onApply(); } finally { setBusy(false); } }}>Put in the working copy</Button></Space>}>
        {preview.problems.map((p) => <Alert key={p} type="warning" showIcon message={p} style={{ marginBottom: 8 }} />)}
        {preview.features.length > 0 && <Typography.Paragraph type="secondary">Feature files reworded (each step keeps its values): {preview.features.join(', ')}</Typography.Paragraph>}
        <div className="lib-diff">{preview.files.map((f) => <div key={f.path} className="lib-diff-file">
            <b>{f.path}</b>{f.deleted && <Tag color="error" style={{ marginLeft: 8 }}>deleted</Tag>}
            {f.hunks.map((h, i) => <pre key={i} className="lib-hunk"><span className="lib-at">@@ line {h.start}</span>{'\n'}{h.lines.map((l, j) => <span key={j} className={`lib-${l.kind}`}>{l.kind === 'add' ? '+ ' : l.kind === 'del' ? '- ' : '  '}{l.text}{'\n'}</span>)}</pre>)}
        </div>)}</div>
    </Modal>;
}

function PrModal({ project, ids, branchHere, onClose, onDone }: { project: string; ids: string[]; branchHere: string | null; onClose: () => void; onDone: (r: { url?: string; features: string[] }) => void }) {
    const { message } = App.useApp();
    const [repos, setRepos] = React.useState<PrRepo[]>([]);
    const [o, setO] = React.useState({ repository: '', target: branchHere ?? 'main', branch: `library-clean-up/${project}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`, title: `Step and page-object library clean-up (${project})`, draft: true });
    const [busy, setBusy] = React.useState(false);
    React.useEffect(() => { api.prRepos().then((r) => { setRepos(r.repos); const here = r.repos.find((x) => x.here); if (here) setO((x) => ({ ...x, repository: here.name })); }).catch((e) => message.error(errText(e))); }, []); // eslint-disable-line react-hooks/exhaustive-deps
    const go = async () => {
        setBusy(true);
        try { const r = await api.libraryApply({ project, ids, mode: 'pull-request', ...o, confirm: true }); message.success(`Pull request ${r.pr?.id} opened.`); onDone({ url: r.pr?.url, features: r.features }); }
        catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    return <Modal open title="Open a pull request with the clean-up" onCancel={onClose} onOk={() => void go()} okText="Push and open" confirmLoading={busy} okButtonProps={{ disabled: !o.repository || !o.target || !o.branch }}>
        <Typography.Paragraph type="secondary">Made from the last commit and pushed as a new branch; your working copy and branch stay as they are.</Typography.Paragraph>
        <Space direction="vertical" style={{ width: '100%' }}>
            <label>Repository<Select style={{ width: '100%' }} value={o.repository || undefined} onChange={(v) => setO({ ...o, repository: v })} options={repos.map((r) => ({ value: r.name, label: r.name }))} aria-label="Repository" /></label>
            <label>New branch<Input value={o.branch} onChange={(e) => setO({ ...o, branch: e.target.value })} aria-label="New branch" /></label>
            <label>Into<Input value={o.target} onChange={(e) => setO({ ...o, target: e.target.value })} aria-label="Target branch" /></label>
            <label>Title<Input value={o.title} onChange={(e) => setO({ ...o, title: e.target.value })} aria-label="Title" /></label>
            <Checkbox checked={o.draft} onChange={(e) => setO({ ...o, draft: e.target.checked })}>Open as a draft</Checkbox>
        </Space>
    </Modal>;
}

export function Library() {
    const { message } = App.useApp();
    const { env: disc } = useStudio();
    const projects = disc?.projects ?? [];
    const [project, setProject] = useKept<string | undefined>('library.project', undefined);
    const [group, setGroup] = useKept<'all' | 'steps' | 'pages'>('library.group', 'all');
    const [view, setView] = React.useState<LibraryView | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string>();
    const [picked, setPicked] = React.useState<Set<string>>(new Set());
    const [preview, setPreview] = React.useState<Preview | null>(null);
    const [pr, setPr] = React.useState(false);
    const [after, setAfter] = React.useState<{ features: string[] } | null>(null);
    React.useEffect(() => { if (!project && projects.length) setProject(projects[0]); }, [projects.length]); // eslint-disable-line react-hooks/exhaustive-deps
    // The answer for another project (chosen since) is dropped.
    const current = React.useRef<string | undefined>(undefined);
    const load = React.useCallback(() => {
        if (!project) return;
        current.current = project;
        setLoading(true); setError(undefined);
        api.library(project).then((v) => {
            if (current.current !== v.project) return;
            setView(v);
            setPicked(new Set(v.findings.filter((f) => f.fix && (f.kind === 'unused-step' || f.kind === 'unused-element' || f.kind === 'same-locator')).map((f) => f.id)));
        }, (e) => { if (current.current === project) setError(errText(e)); }).finally(() => { if (current.current === project) setLoading(false); });
    }, [project]);
    React.useEffect(() => { setView(null); setPicked(new Set()); setAfter(null); load(); }, [load]);

    const shown = (view?.findings ?? []).filter((f) => group === 'all' || KIND[f.kind].group === group);
    const ids = [...picked].filter((id) => view?.findings.some((f) => f.id === id && f.fix));
    const look = async () => { if (!project) return; try { setPreview(await api.libraryPreview(project, ids)); } catch (e) { message.error(errText(e)); } };
    const apply = async () => {
        if (!project) return;
        try { const r = await api.libraryApply({ project, ids, mode: 'working-copy' }); message.success(`Changed ${r.files.length} file(s). Review and commit them under Source control.`); setPreview(null); setAfter({ features: r.features }); load(); }
        catch (e) { message.error(errText(e)); }
    };
    const runFeatures = async (features: string[]) => {
        if (!project) return;
        const env = (disc?.environments[project] ?? [])[0];
        if (!env) { message.error('No environment for this project.'); return; }
        try { const r = await api.startRun({ project, env, ...(features.length ? { features } : {}), headless: true }); navigate(['runs', r.id]); } catch (e) { message.error(errText(e)); }
    };
    const t = view?.totals;

    return <div className="lib">
        <div className="lib-bar">
            <Select style={{ width: 180 }} value={project} onChange={setProject} options={projects.map((p) => ({ value: p, label: p }))} aria-label="Project" />
            <Segmented value={group} onChange={(v) => setGroup(v as typeof group)} options={[{ value: 'all', label: 'Everything' }, { value: 'steps', label: 'Steps' }, { value: 'pages', label: 'Page objects' }]} />
            <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>Look again</Button>
            <span style={{ flex: 1 }} />
            <Typography.Text type="secondary">{ids.length} fix{ids.length === 1 ? '' : 'es'} chosen</Typography.Text>
            <Button icon={<EyeOutlined />} disabled={!ids.length} onClick={() => void look()}>Look at the change</Button>
        </div>
        {error && <Alert type="error" showIcon message="Could not read the library" description={error} />}
        {after && <Alert type="success" showIcon icon={<CheckOutlined />} message="Changed in the working copy." description="Run the features to check nothing broke, then commit under Source control."
            action={<Button icon={<PlayCircleOutlined />} onClick={() => void runFeatures(after.features)}>{after.features.length ? `Run the ${after.features.length} reworded feature${after.features.length === 1 ? '' : 's'}` : 'Run the project\'s tests'}</Button>} />}
        {!view && loading && <Skeleton active />}
        {t && <div className="lib-tiles">
            {[{ label: 'Step definitions', value: t.steps, note: `${t.unusedSteps} unused · ${t.duplicateSteps} duplicate` }, { label: 'Page objects', value: t.pages, note: `${t.unusedPages} unused` },
                { label: 'Elements', value: t.elements, note: `${t.unusedElements} unused · ${t.duplicateElements} same locator` }, { label: 'Fixes offered', value: t.fixable, note: 'each shown as a change first' }]
                .map((x) => <div key={x.label} className="lib-tile"><span>{x.label}</span><b>{x.value}</b><small>{x.note}</small></div>)}
        </div>}
        {view && !shown.length && <Empty description={view.findings.length ? 'Nothing in this group.' : 'Nothing unused, nothing twice: the library is clean.'} />}
        {shown.map((f) => <section key={f.id} className={`lib-item ${picked.has(f.id) ? 'lib-picked' : ''}`} aria-label={f.title}>
            <div className="lib-item-head">
                {f.fix ? <Checkbox checked={picked.has(f.id)} onChange={(e) => { const s = new Set(picked); if (e.target.checked) s.add(f.id); else s.delete(f.id); setPicked(s); }} aria-label={`Fix: ${f.title}`} /> : <Tooltip title="Shown for review: no safe change to offer"><span className="lib-nofix" /></Tooltip>}
                <Tag color={KIND[f.kind].color}>{KIND[f.kind].label}</Tag>
                <b className="lib-title">{f.title}</b>
                {f.fix && <Typography.Text type="secondary" className="lib-fix">{FIX[f.fix.kind]}</Typography.Text>}
            </div>
            <Typography.Text type="secondary" className="lib-detail">{f.detail}</Typography.Text>
            <div className="lib-where">{f.where.map((w, i) => /node_modules|^dist\//.test(w.file) ? <Tag key={i}>{w.label}</Tag>
                : <a key={i} onClick={() => navigate(['code', w.file, w.line ?? 1])}><code>{w.file}{w.line ? `:${w.line}` : ''}</code> {w.label}</a>)}</div>
            {!!f.usages?.length && <details><summary>{f.usages.length} feature step{f.usages.length === 1 ? '' : 's'}</summary>
                {f.usages.slice(0, 30).map((u, i) => <div key={i} className="lib-usage"><a onClick={() => navigate(['code', u.path, u.line])}>{u.path}:{u.line}</a> <code>{u.text}</code></div>)}</details>}
        </section>)}
        {preview && project && <PreviewModal preview={preview} onClose={() => setPreview(null)} onApply={apply} onPr={() => { setPreview(null); setPr(true); }} />}
        {pr && project && <PrModal project={project} ids={ids} branchHere={view?.branch ?? null} onClose={() => setPr(false)} onDone={(r) => { setPr(false); if (r.url) window.open(r.url, '_blank', 'noopener'); }} />}
    </div>;
}
