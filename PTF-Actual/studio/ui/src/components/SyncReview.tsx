/**
 * Sync with code: a suite's test cases next to the scenarios tagged with them, and what changed on which
 * side since they last matched (a three-way comparison: what was written, the scenario now, the test case
 * now). Per test case: update the test case from the scenario, bring Azure DevOps' changes into the scenario
 * (Copilot proposes the scenario with the project's own steps; reviewed before it is written), or mark the
 * two as matching. Nothing changes on either side without a click.
 */
import React from 'react';
import { Alert, App, Button, Dropdown, Empty, Modal, Segmented, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd';
import { CheckOutlined, CloudUploadOutlined, CodeOutlined, DownloadOutlined, DownOutlined, ReloadOutlined, RobotOutlined, WarningOutlined } from '@ant-design/icons';
import { AdoScope, api, SyncItemDef, SyncStateDef, SyncStepDef } from '../api';
import { errText } from '../state';
import { navigate } from '../route';
import { TestCaseWriter } from './TestCaseWriter';

export const SYNC_STATE: Record<SyncStateDef, { label: string; color: string; tip: string }> = {
    'in-sync': { label: 'In sync', color: 'success', tip: 'The scenario and the test case have not changed since they last matched.' },
    'code-changed': { label: 'Scenario changed', color: 'blue', tip: 'The scenario changed since the test case was written: update the test case.' },
    'ado-changed': { label: 'Changed in Azure DevOps', color: 'orange', tip: 'Someone changed the test case in Azure DevOps: bring the change into the scenario, or put the scenario\'s version back.' },
    'both-changed': { label: 'Changed on both sides', color: 'red', tip: 'The scenario and the test case both changed since they last matched: decide which way.' },
    'no-baseline': { label: 'Not compared yet', color: 'default', tip: 'Written outside the Studio (or before it kept track): compare them and say whether they match.' },
    missing: { label: 'Test case not found', color: 'red', tip: 'The scenario is tagged with a test case that could not be read (deleted, or in another project).' },
};
const ATTENTION: SyncStateDef[] = ['code-changed', 'ado-changed', 'both-changed', 'no-baseline', 'missing'];
const ago = (iso?: string) => { if (!iso) return ''; const s = (Date.now() - Date.parse(iso)) / 1000; return s < 3600 ? `${Math.max(1, Math.round(s / 60))} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };
const key = (x: SyncItemDef) => `${x.testCase}:${x.file}:${x.line}`;

function Step({ s }: { s?: SyncStepDef }) {
    if (!s) return null;
    return <div><div style={{ whiteSpace: 'pre-wrap' }}>{s.action}</div>{s.expected && <div style={{ whiteSpace: 'pre-wrap' }}><Typography.Text type="secondary">→ {s.expected}</Typography.Text></div>}</div>;
}

/** The test case's steps since they last matched: added, removed, changed. */
function Changes({ it }: { it: SyncItemDef }) {
    if (!it.base) {
        return <div className="sync-two">
            <div><div className="bw-label">Azure DevOps now</div>{it.ado ? <ol className="sync-steps">{it.ado.steps.map((s, i) => <li key={i}><Step s={s} /></li>)}</ol> : <Typography.Text type="secondary">Not found.</Typography.Text>}</div>
            <div><div className="bw-label">The scenario's steps</div><ol className="sync-steps">{it.scenarioSteps.map((s, i) => <li key={i}><Step s={s} /></li>)}</ol></div>
        </div>;
    }
    const ch = it.changes ?? [];
    return <div>
        {it.adoChanged.includes('title') && <div style={{ marginBottom: 6 }}><Typography.Text type="secondary">Title: </Typography.Text><del>{it.base.title}</del> → <b>{it.ado?.title}</b></div>}
        {it.adoChanged.includes('parameters') && <Alert type="info" showIcon style={{ marginBottom: 6 }} message={`Its parameters changed in Azure DevOps (now ${it.ado?.parameters?.names.join(', ') || 'none'}, ${it.ado?.parameters?.rows ?? 0} row${it.ado?.parameters?.rows === 1 ? '' : 's'}).`} />}
        {(it.ado?.shared ?? 0) > 0 && <Alert type="warning" showIcon style={{ marginBottom: 6 }} message={`It uses ${it.ado!.shared} shared step${it.ado!.shared === 1 ? '' : 's'}: changes inside shared steps are not compared.`} />}
        <div className="sync-two sync-head"><div className="bw-label">Last matched ({ago(it.base.at)})</div><div className="bw-label">Azure DevOps now{it.ado?.changedBy ? ` (${it.ado.changedBy}, ${ago(it.ado.changedDate)})` : ''}</div></div>
        {ch.map((c, i) => (
            <div key={i} className={`sync-two sync-row sync-${c.op}`}>
                <div>{c.before ? <Step s={c.before} /> : null}</div>
                <div>{c.op === 'same' ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>same</Typography.Text> : c.after ? <Step s={c.after} /> : <Typography.Text type="danger" style={{ fontSize: 12 }}>removed</Typography.Text>}</div>
            </div>
        ))}
    </div>;
}

/** Copilot's change to the scenario, side by side with the scenario now; written only on Apply. */
function PullModal({ it, scope, onClose, onDone }: { it: SyncItemDef; scope: AdoScope; onClose: () => void; onDone: () => void }) {
    const { message } = App.useApp();
    const [r, setR] = React.useState<Awaited<ReturnType<typeof api.pullDraft>> | null>(null);
    const [err, setErr] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState(false);
    const ref = { testCase: it.testCase, file: it.file, line: it.line, name: it.name };
    React.useEffect(() => { api.pullDraft({ ...ref, ...scope }).then(setR).catch((e) => setErr(errText(e))); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
    const apply = async () => {
        if (!r?.proposed || busy) return;
        setBusy(true);
        try { const a = await api.pullApply({ ...ref, block: r.proposed, ...(r.fileHash ? { fileHash: r.fileHash } : {}), ...scope }); message.success(`"${it.name}" updated.`); if (a.note) message.info(a.note); onDone(); }
        catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    return <Modal open width={1000} title={<Space><DownloadOutlined />Bring test case {it.testCase}'s changes into the scenario</Space>} onCancel={onClose} maskClosable={false}
        footer={<Space><Button onClick={onClose}>Cancel</Button><Button type="primary" disabled={!r?.proposed} loading={busy} onClick={() => void apply()}>Write the scenario</Button></Space>}>
        {err && <Alert type="error" showIcon message={err} />}
        {!r && !err && <div style={{ textAlign: 'center', padding: 40 }}><Spin tip="Copilot is changing the scenario…"><div style={{ height: 40 }} /></Spin></div>}
        {r && <Space direction="vertical" style={{ width: '100%' }}>
            {r.error && <Alert type="warning" showIcon message={r.error} description="Change the scenario yourself (Open scenario), then mark the two as matching." />}
            {r.summary && <Alert type="info" showIcon icon={<RobotOutlined />} message={r.summary} />}
            {!!r.unmatched?.length && <Alert type="warning" showIcon icon={<WarningOutlined />} message={`${r.unmatched.length} step${r.unmatched.length === 1 ? ' has' : 's have'} no step definition yet: write ${r.unmatched.length === 1 ? 'it' : 'them'} after this (the run says which).`} description={<ul style={{ margin: 0 }}>{r.unmatched.map((u) => <li key={u} className="mono" style={{ fontSize: 12 }}>{u}</li>)}</ul>} />}
            <div className="sync-two">
                <div><div className="bw-label">The scenario now</div><pre className="sync-code">{r.current.join('\n')}</pre></div>
                {r.proposed && <div><div className="bw-label">After the change</div><pre className="sync-code">{r.proposed.join('\n')}</pre></div>}
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>Only this scenario's lines change; its tags stay. Afterwards the scenario and the test case count as matching.</Typography.Text>
        </Space>}
    </Modal>;
}

export function SyncReview({ testCases, scope, titles, only }: { testCases: number[]; scope: AdoScope; titles: Map<number, string>; /** Only this feature file's scenarios. */ only?: string }) {
    const { message, modal } = App.useApp();
    const [data, setData] = React.useState<{ items: SyncItemDef[]; unlinked: number[] } | null>(null);
    const [err, setErr] = React.useState<string | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [show, setShow] = React.useState<'attention' | 'all'>('attention');
    const [pull, setPull] = React.useState<SyncItemDef | null>(null);
    const [writer, setWriter] = React.useState<{ file: string; lines: number[] } | null>(null);
    const ids = testCases.join(',');
    const load = React.useCallback(() => {
        if (!testCases.length) { setData({ items: [], unlinked: [] }); return; }
        setLoading(true); setErr(null);
        api.syncReview({ testCases, ...scope }).then(setData).catch((e) => setErr(errText(e))).finally(() => setLoading(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ids, scope.project, scope.env]);
    React.useEffect(() => { load(); }, [load]);

    const accept = (it: SyncItemDef) => modal.confirm({
        title: `Do test case ${it.testCase} and "${it.name}" match?`, okText: 'They match',
        content: it.state === 'ado-changed' ? 'The test case\'s change in Azure DevOps needs no change to the scenario (e.g. wording only). Nothing is written to either side; they count as matching from now on.' : 'Nothing is written to either side; they count as matching from now on, and later changes on either side show here.',
        onOk: async () => { try { await api.syncAccept({ testCase: it.testCase, file: it.file, line: it.line, name: it.name, ...scope }); message.success('Marked as matching.'); load(); } catch (e) { message.error(errText(e)); throw e; } },
    });

    const items = (data?.items ?? []).filter((x) => !only || x.file === only);
    const shown = show === 'all' ? items : items.filter((x) => ATTENTION.includes(x.state));
    const counts = items.reduce((m, x) => { m[x.state] = (m[x.state] ?? 0) + 1; return m; }, {} as Record<string, number>);
    return <div style={{ padding: '8px 12px', height: '100%', overflow: 'auto' }}>
        <Space wrap style={{ marginBottom: 8 }}>
            <Segmented size="small" value={show} onChange={(v) => setShow(v as 'attention' | 'all')} options={[{ value: 'attention', label: `Needs a decision (${items.filter((x) => ATTENTION.includes(x.state)).length})` }, { value: 'all', label: `All (${items.length})` }]} />
            {(Object.keys(SYNC_STATE) as SyncStateDef[]).filter((s) => counts[s]).map((s) => <Tooltip key={s} title={SYNC_STATE[s].tip}><Tag bordered={false} color={SYNC_STATE[s].color}>{SYNC_STATE[s].label} {counts[s]}</Tag></Tooltip>)}
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={load}>Compare again</Button>
        </Space>
        {err && <Alert type="error" showIcon message={err} style={{ marginBottom: 8 }} />}
        {!only && !!data?.unlinked.length && <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>{data.unlinked.length} test case{data.unlinked.length === 1 ? ' has' : 's have'} no scenario tagged with {data.unlinked.length === 1 ? 'it' : 'them'} (see Test cases: Write a scenario for it).</Typography.Paragraph>}
        <Table<SyncItemDef> size="small" rowKey={key} dataSource={shown} loading={loading && !data} pagination={shown.length > 50 ? { pageSize: 50, size: 'small' } : false}
            expandable={{ expandedRowRender: (it) => <Changes it={it} />, rowExpandable: (it) => it.state !== 'in-sync' || show === 'all' }}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={!data ? 'Comparing…' : show === 'attention' ? 'Every automated test case matches its scenario.' : 'No test case of this suite has a scenario.'} /> }}
            columns={[
                { title: 'Test case', key: 'tc', width: 220, ellipsis: true, render: (_, it) => <span><Typography.Text type="secondary" className="mono" style={{ fontSize: 12, marginInlineEnd: 6 }}>{it.testCase}</Typography.Text>{it.ado?.title ?? titles.get(it.testCase) ?? ''}</span> },
                { title: 'Scenario', key: 'sc', ellipsis: true, render: (_, it) => <a onClick={() => navigate(['code', it.file, it.line])} title={`${it.file}:${it.line}`}><CodeOutlined /> {it.name}</a> },
                { title: 'State', key: 'st', width: 190, render: (_, it) => <Tooltip title={SYNC_STATE[it.state].tip}><Tag bordered={false} color={SYNC_STATE[it.state].color}>{SYNC_STATE[it.state].label}</Tag>{it.adoChanged.length ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>{it.adoChanged.join(', ')}</Typography.Text> : null}</Tooltip> },
                { title: '', key: 'act', width: 230, render: (_, it) => {
                    const acts = [
                        ...(['code-changed', 'both-changed', 'no-baseline', 'ado-changed'].includes(it.state) ? [{ key: 'push', icon: <CloudUploadOutlined />, label: it.state === 'ado-changed' || it.state === 'both-changed' ? 'Put the scenario\'s version back…' : 'Update the test case…', run: () => setWriter({ file: it.file, lines: [it.line] }) }] : []),
                        ...(['ado-changed', 'both-changed', 'no-baseline'].includes(it.state) ? [{ key: 'pull', icon: <DownloadOutlined />, label: 'Bring into the scenario…', run: () => setPull(it) }] : []),
                        ...(['ado-changed', 'no-baseline', 'both-changed'].includes(it.state) ? [{ key: 'match', icon: <CheckOutlined />, label: 'They match', run: () => accept(it) }] : []),
                    ];
                    if (!acts.length) return null;
                    // The usual next step first: the side that did not change follows the side that did.
                    const first = acts.find((x) => x.key === ({ 'code-changed': 'push', 'ado-changed': 'pull', 'both-changed': 'pull', 'no-baseline': 'match' } as Record<string, string>)[it.state]) ?? acts[0];
                    const rest = acts.filter((x) => x !== first);
                    return <Space.Compact size="small">
                        <Button size="small" icon={first.icon} onClick={first.run}>{first.label.replace('…', '')}</Button>
                        {rest.length > 0 && <Dropdown trigger={['click']} menu={{ items: rest.map((x) => ({ key: x.key, icon: x.icon, label: x.label, onClick: x.run })) }}><Button size="small" icon={<DownOutlined />} aria-label="More" /></Dropdown>}
                    </Space.Compact>;
                } },
            ]} />
        {pull && <PullModal it={pull} scope={scope} onClose={() => setPull(null)} onDone={() => { setPull(null); load(); }} />}
        {writer && <TestCaseWriter file={writer.file} lines={writer.lines} onClose={() => { setWriter(null); load(); }} />}
    </div>;
}
