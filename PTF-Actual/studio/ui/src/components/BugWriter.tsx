/**
 * Bug writer: a cause of failure as a bug a person would have filed. The title says what does not work,
 * the steps are the scenario as it ran (the failing one marked), expected and actual come from the check
 * and the error, the run's evidence (trace, screenshot, video, console) is ticked to attach, and the test
 * cases and stories of the scenario are linked. Copilot can word it (its view of the cause is kept apart).
 * When an open bug has this cause already, the failure is added to it instead of filing another.
 * Nothing reaches Azure DevOps before "File".
 */
import React from 'react';
import { Alert, App, Button, Checkbox, Descriptions, Input, Modal, Radio, Select, Space, Spin, Switch, Tag, Tooltip, Typography } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, FlagOutlined, PlusOutlined, RobotOutlined } from '@ant-design/icons';
import { api, BugDraftDef, BugFactsDef } from '../api';
import { errText } from '../state';

const SEVERITIES: BugDraftDef['severity'][] = ['1 - Critical', '2 - High', '3 - Medium', '4 - Low'];
export const size = (n: number) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
const ids = (s: string) => [...new Set(s.split(/[\s,;]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0))];

export function BugWriter({ tag, project, onClose, onFiled }: { tag: string; project?: string; onClose: () => void; onFiled: (id: number) => void }) {
    const { message } = App.useApp();
    const [facts, setFacts] = React.useState<BugFactsDef | null>(null);
    const [d, setD] = React.useState<BugDraftDef | null>(null);
    const [busy, setBusy] = React.useState<'draft' | 'file' | null>('draft');
    const [problem, setProblem] = React.useState<string | null>(null);
    const [copilot, setCopilot] = React.useState(false);
    const [mode, setMode] = React.useState<'new' | 'existing'>('new');
    const scope = project ? { project, qualityProject: project } : { qualityProject: 'all' };

    const draft = React.useCallback((withCopilot: boolean) => {
        setBusy('draft'); setProblem(null);
        api.bugDraft({ tag, ...scope, copilot: withCopilot })
            .then((r) => { setFacts(r.facts); setD(r.draft); setMode(r.facts.existing ? 'existing' : 'new'); })
            .catch((e) => setProblem(errText(e)))
            .finally(() => setBusy(null));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tag, project]);
    React.useEffect(() => {
        let live = true;
        api.agentStatus().then((st) => { const ready = !!st.sdk?.installed && (!!st.auth?.isAuthenticated || st.providerKeySet || st.copilotTokenSet); if (live) { setCopilot(ready); draft(ready); } })
            .catch(() => { if (live) draft(false); });
        return () => { live = false; };
    }, [draft]);

    const set = (p: Partial<BugDraftDef>) => setD((x) => x ? { ...x, ...p } : x);
    const setStep = (i: number, p: Partial<BugDraftDef['steps'][number]>) => set({ steps: d!.steps.map((s, j) => j === i ? { ...s, ...p } : s) });
    const move = (i: number, by: number) => { const s = [...d!.steps]; const [x] = s.splice(i, 1); s.splice(i + by, 0, x); set({ steps: s }); };

    const file = async () => {
        if (!d || busy) return;
        setBusy('file');
        try {
            const r = await api.bugFile({ tag, draft: d, mode, ...scope });
            for (const n of r.notes) message.warning(n);
            message.success(r.mode === 'existing' ? `Added to bug ${r.id}.` : `Bug ${r.id} filed.`);
            onFiled(r.id);
        } catch (e) { message.error(errText(e)); } finally { setBusy(null); }
    };

    const picked = d?.attach.filter((a) => a.pick) ?? [];
    return (
        <Modal open width={880} title={<Space><FlagOutlined />Bug report</Space>} onCancel={onClose} maskClosable={false}
            footer={<Space>
                <Button onClick={onClose}>Cancel</Button>
                <Button type="primary" disabled={!d || !d.title.trim() || busy === 'draft'} loading={busy === 'file'} onClick={() => void file()}>
                    {mode === 'existing' && facts?.existing ? `Add to bug #${facts.existing.id}` : 'File the bug'}
                </Button>
            </Space>}>
            {problem && <Alert type="error" showIcon message={problem} style={{ marginBottom: 12 }} />}
            {!d ? <div style={{ textAlign: 'center', padding: 40 }}><Spin tip={copilot ? 'Copilot is writing it…' : 'Writing it…'}><div style={{ height: 40 }} /></Spin></div> : (
                <Spin spinning={busy === 'draft'} tip="Copilot is writing it…">
                    <Space direction="vertical" size={12} style={{ width: '100%' }} className="bw">
                        <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                {facts?.failures} failure{facts?.failures === 1 ? '' : 's'} in {facts?.runs} run{facts?.runs === 1 ? '' : 's'} · {facts?.env.name}{facts?.latest ? ` · latest run ${facts.latest.run}` : ''}
                            </Typography.Text>
                            <Tooltip title="Copilot words the title, summary and steps from the run and the code. The facts (steps run, error, evidence) stay as they were.">
                                <Space size={6}><RobotOutlined /><span style={{ fontSize: 12 }}>Word with Copilot</span>
                                    <Switch size="small" checked={copilot} onChange={(v) => { setCopilot(v); draft(v); }} aria-label="Word with Copilot" /></Space>
                            </Tooltip>
                        </Space>
                        {facts?.existing && (
                            <Alert type="info" showIcon message={<span>Bug <a href={facts.existing.url} target="_blank" rel="noreferrer">#{facts.existing.id}</a> "{facts.existing.title}" ({facts.existing.state}) is open for this cause.</span>}
                                description={<Radio.Group value={mode} onChange={(e) => setMode(e.target.value)}>
                                    <Radio value="existing">Add this failure to it (a comment and the evidence)</Radio>
                                    <Radio value="new">File a new bug</Radio>
                                </Radio.Group>} />
                        )}
                        {d.wording === 'copilot' && <Tag color="purple" bordered={false} icon={<RobotOutlined />}>Worded by Copilot: check it</Tag>}
                        {d.notes.map((n) => <Alert key={n} type="warning" showIcon message={n} />)}
                        <div>
                            <div className="bw-label">Title</div>
                            <Input value={d.title} maxLength={255} onChange={(e) => set({ title: e.target.value })} aria-label="Bug title" />
                        </div>
                        <Space wrap>
                            <span className="bw-label">Severity</span>
                            <Select size="small" style={{ width: 130 }} value={d.severity} onChange={(v) => set({ severity: v, severityReason: undefined })} options={SEVERITIES.map((x) => ({ value: x, label: x }))} aria-label="Severity" />
                            <span className="bw-label">Priority</span>
                            <Select size="small" style={{ width: 70 }} value={d.priority} onChange={(v) => set({ priority: v })} options={[1, 2, 3, 4].map((x) => ({ value: x, label: x }))} aria-label="Priority" />
                            {d.severityReason && <Typography.Text type="secondary" style={{ fontSize: 12 }}><RobotOutlined /> Copilot: {d.severityReason}</Typography.Text>}
                        </Space>
                        <div>
                            <div className="bw-label">Summary</div>
                            <Input.TextArea value={d.summary} autoSize={{ minRows: 2, maxRows: 6 }} onChange={(e) => set({ summary: e.target.value })} aria-label="Summary" />
                        </div>
                        {d.preconditions.length > 0 && <div>
                            <div className="bw-label">Before you start</div>
                            <Input.TextArea value={d.preconditions.join('\n')} autoSize={{ minRows: 1, maxRows: 6 }} onChange={(e) => set({ preconditions: e.target.value.split('\n') })} aria-label="Preconditions" />
                        </div>}
                        <div>
                            <div className="bw-label">Steps to reproduce</div>
                            <ol className="bw-steps">
                                {d.steps.map((s, i) => (
                                    <li key={i} className={s.failed ? 'bw-failed' : undefined}>
                                        <Input.TextArea value={s.text} autoSize={{ minRows: 1, maxRows: 4 }} onChange={(e) => setStep(i, { text: e.target.value })} aria-label={`Step ${i + 1}`} />
                                        <Space size={2}>
                                            <Tooltip title="The step that fails"><Checkbox checked={!!s.failed} onChange={(e) => set({ steps: d.steps.map((x, j) => ({ ...x, failed: j === i ? e.target.checked : false })) })}>fails</Checkbox></Tooltip>
                                            <Button size="small" type="text" icon={<ArrowUpOutlined />} disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up" />
                                            <Button size="small" type="text" icon={<ArrowDownOutlined />} disabled={i === d.steps.length - 1} onClick={() => move(i, 1)} aria-label="Move down" />
                                            <Button size="small" type="text" icon={<DeleteOutlined />} onClick={() => set({ steps: d.steps.filter((_, j) => j !== i) })} aria-label="Remove step" />
                                        </Space>
                                    </li>
                                ))}
                            </ol>
                            <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={() => set({ steps: [...d.steps, { text: '' }] })}>Step</Button>
                        </div>
                        <div className="bw-two">
                            <div><div className="bw-label">Expected</div><Input.TextArea value={d.expected} autoSize={{ minRows: 2, maxRows: 6 }} onChange={(e) => set({ expected: e.target.value })} aria-label="Expected result" /></div>
                            <div><div className="bw-label">Actual</div><Input.TextArea className="mono" value={d.actual} autoSize={{ minRows: 2, maxRows: 8 }} onChange={(e) => set({ actual: e.target.value })} aria-label="Actual result" /></div>
                        </div>
                        {d.analysis !== undefined && <div>
                            <div className="bw-label"><RobotOutlined /> Likely cause (Copilot's view, filed as such)</div>
                            <Input.TextArea value={d.analysis} autoSize={{ minRows: 1, maxRows: 5 }} onChange={(e) => set({ analysis: e.target.value })} aria-label="Likely cause" />
                        </div>}
                        <div>
                            <div className="bw-label">Attach ({picked.length} of {d.attach.length}, {size(picked.reduce((n, a) => n + a.size, 0))})</div>
                            {d.attach.length ? <Space direction="vertical" size={2}>
                                {d.attach.map((a, i) => (
                                    <Checkbox key={a.file} checked={a.pick} onChange={(e) => set({ attach: d.attach.map((x, j) => j === i ? { ...x, pick: e.target.checked } : x) })}>
                                        <Tag bordered={false}>{a.kind}</Tag><span className="mono" style={{ fontSize: 12 }}>{a.name}</span> <Typography.Text type="secondary" style={{ fontSize: 12 }}>{size(a.size)}</Typography.Text>
                                    </Checkbox>
                                ))}
                            </Space> : <Typography.Text type="secondary" style={{ fontSize: 12 }}>The run kept no evidence (trace, screenshot, video).</Typography.Text>}
                        </div>
                        <div className="bw-two">
                            <div><div className="bw-label">Test cases (Tested by)</div><Input size="small" value={d.links.testCases.join(', ')} onChange={(e) => set({ links: { ...d.links, testCases: ids(e.target.value) } })} aria-label="Linked test cases" placeholder="none" /></div>
                            <div><div className="bw-label">Stories (Related)</div><Input size="small" value={d.links.stories.join(', ')} onChange={(e) => set({ links: { ...d.links, stories: ids(e.target.value) } })} aria-label="Linked stories" placeholder="none" /></div>
                        </div>
                        {facts && Object.keys(facts.system).length > 0 && (
                            <Descriptions size="small" column={2} title={<span className="bw-label">System info</span>} items={Object.entries(facts.system).map(([k, v]) => ({ key: k, label: k, children: <span className="mono" style={{ fontSize: 12 }}>{v}</span> }))} />
                        )}
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>Tagged <span className="mono">{d.tags.join('; ')}</span>: later runs that fail the same way add to it instead of filing another.</Typography.Text>
                    </Space>
                </Spin>
            )}
        </Modal>
    );
}
