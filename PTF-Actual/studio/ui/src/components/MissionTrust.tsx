/**
 * A mission's review before its work is taken: the verdict (verified, needs a sign-off, signed off, not verified),
 * where the tests check less or differently (signed off here), new steps worded like existing ones, and the change in
 * BDD terms — scenarios, steps, page-object elements. The evidence pack (the same text the pull request gets) downloads.
 */
import React from 'react';
import { App, Alert, Button, Card, Empty, Input, List, Modal, Skeleton, Space, Tag, Typography } from 'antd';
import { CheckCircleFilled, DownloadOutlined, ExclamationCircleFilled, CloseCircleFilled, SafetyCertificateOutlined } from '@ant-design/icons';
import { api, MissionTrustDef } from '../api';
import { errText } from '../state';
import { navigate } from '../route';

export const VERDICT: Record<MissionTrustDef['verdict'], { label: string; color: string; icon: React.ReactNode }> = {
    verified: { label: 'Verified', color: 'green', icon: <SafetyCertificateOutlined /> },
    'signed-off': { label: 'Verified · signed off', color: 'green', icon: <SafetyCertificateOutlined /> },
    'needs-sign-off': { label: 'Needs a sign-off', color: 'orange', icon: <ExclamationCircleFilled /> },
    'not-verified': { label: 'Not verified', color: 'default', icon: <CloseCircleFilled /> },
};
const KIND: Record<MissionTrustDef['assertions'][number]['kind'], string> = {
    'then-removed': 'Then step removed', 'then-changed': 'Then step changed', 'scenario-removed': 'Scenario removed', 'examples-removed': 'Example rows removed',
    'assertion-removed': 'Check removed from a step', 'assertion-changed': 'Check changed in a step',
};

export function MissionTrust({ id, canAct, onChanged }: { id: string; canAct: boolean; onChanged: () => void }) {
    const { message } = App.useApp();
    const [t, setT] = React.useState<MissionTrustDef | null | undefined>(undefined);
    const [err, setErr] = React.useState<string>();
    const [signing, setSigning] = React.useState(false);
    const [note, setNote] = React.useState('');
    React.useEffect(() => { api.missionTrust(id).then((r) => setT(r.trust), (e) => setErr(errText(e))); }, [id]);
    const download = async () => {
        try {
            const text = await api.missionEvidence(id);
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
            a.download = `mission-${id}-evidence.md`; a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        } catch (e) { message.error(errText(e)); }
    };
    const signOff = async () => {
        if (!t) return;
        try { const r = await api.missionSignOff(id, t.key, note.trim() || undefined); setT(r.trust); setSigning(false); message.success('Signed off: the work can be brought in or published.'); onChanged(); }
        catch (e) { message.error(errText(e)); }
    };
    if (err) return <Alert type="error" showIcon message="Could not review the mission's changes" description={err} />;
    if (t === undefined) return <Skeleton active />;
    if (t === null) return <Empty description="The mission changed no files: nothing to review." />;
    const v = VERDICT[t.verdict];
    const sc = t.bdd.scenarios;
    return <Space direction="vertical" size={12} style={{ width: '100%' }} className="mrv">
        <div className={`mrv-verdict mrv-${t.verdict}`}>
            <Tag color={v.color} icon={v.icon} className="mrv-badge">{v.label}</Tag>
            <Typography.Text>{t.why}</Typography.Text>
            <span style={{ flex: 1 }} />
            <Button size="small" icon={<DownloadOutlined />} onClick={() => void download()}>Evidence pack</Button>
        </div>

        <Card size="small" title={<Space>What the tests check{t.assertions.length ? <Tag color="orange">{t.assertions.length} change{t.assertions.length === 1 ? '' : 's'}</Tag> : <Tag color="green">nothing checks less</Tag>}</Space>}>
            {!t.assertions.length ? <Typography.Text type="secondary">No existing Then step, scenario, example row or check in a step definition was removed or changed. New scenarios and steps only add checks.</Typography.Text> : <>
                <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>A test that passes because it checks less can hide the bug it was written to catch. Look at each one; sign off when they are right.</Typography.Paragraph>
                <List size="small" dataSource={t.assertions} renderItem={(a) => <List.Item>
                    <Space direction="vertical" size={2} style={{ width: '100%' }}>
                        <Space wrap><Tag color="orange">{KIND[a.kind]}</Tag><b>{a.where}</b><a onClick={() => navigate(['code', a.file, a.line ?? 1])}><code>{a.file}{a.line ? `:${a.line}` : ''}</code></a></Space>
                        <pre className="mrv-del">− {a.before}</pre>
                        {a.after && <pre className="mrv-add">+ {a.after}</pre>}
                    </Space>
                </List.Item>} />
                {t.signOff ? <Alert type="success" showIcon icon={<CheckCircleFilled />} message={`Signed off by ${t.signOff.by} on ${new Date(t.signOff.at).toLocaleString()}`} description={t.signOff.note} />
                    : <Button type="primary" disabled={!canAct} onClick={() => setSigning(true)}>Sign off on these changes…</Button>}
            </>}
        </Card>

        {t.reuse.length > 0 && <Card size="small" title={<Space>Reuse <Tag color="gold">{t.reuse.length}</Tag></Space>}>
            <List size="small" dataSource={t.reuse} renderItem={(r) => <List.Item><Space direction="vertical" size={0}>
                <span>New step <b>"{r.pattern}"</b> is {r.same ? 'the same wording as' : 'worded like'} <b>"{r.like}"</b></span>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}><a onClick={() => navigate(['code', r.file, r.line])}>{r.file}:{r.line}</a> · existing: {r.likeWhere}. Use the existing step, or merge them in Library clean-up.</Typography.Text>
            </Space></List.Item>} />
        </Card>}

        <Card size="small" title="The change in BDD terms">
            {!sc.length ? <Typography.Text type="secondary">No scenario added, changed or removed.</Typography.Text>
                : <List size="small" dataSource={sc} renderItem={(s) => <List.Item><Space direction="vertical" size={2} style={{ width: '100%' }}>
                    <Space wrap><Tag color={s.change === 'added' ? 'green' : s.change === 'removed' ? 'red' : 'blue'}>{s.change}</Tag><b>{s.name}</b><Typography.Text type="secondary" style={{ fontSize: 12 }}>{s.file} · {s.steps} step{s.steps === 1 ? '' : 's'}, {s.checks} check{s.checks === 1 ? '' : 's'}</Typography.Text></Space>
                    <details><summary className="mrv-summary">Steps</summary>
                        <div className="mrv-steps">{s.change === 'changed' && s.before ? <><div><b>Before</b><pre>{s.before.join('\n')}</pre></div><div><b>Now</b><pre>{(s.after ?? []).join('\n')}</pre></div></> : <pre>{(s.after ?? s.before ?? []).join('\n')}</pre>}</div>
                    </details>
                </Space></List.Item>} />}
            <div className="mrv-facts">
                <span><b>{t.bdd.steps.used}</b> steps in the added or changed scenarios</span>
                <span><b>{t.bdd.steps.newDefinitions.length}</b> new step definition{t.bdd.steps.newDefinitions.length === 1 ? '' : 's'}</span>
                <span><b>{t.bdd.elements.filter((e) => e.change === 'added').length}</b> page-object elements added, <b>{t.bdd.elements.filter((e) => e.change === 'removed').length}</b> removed</span>
            </div>
            {t.bdd.steps.newDefinitions.length > 0 && <div className="mrv-new">{t.bdd.steps.newDefinitions.map((p) => <Tag key={p}>{p}</Tag>)}</div>}
        </Card>

        {signing && <Modal open title="Sign off on the changes to what the tests check" okText="Sign off" onOk={() => void signOff()} onCancel={() => setSigning(false)}>
            <Typography.Paragraph>You confirm that the {t.assertions.length} change{t.assertions.length === 1 ? '' : 's'} shown are right (the application changed, or the old check was wrong), not a way to make a failing test pass. Your name goes on the mission and its pull request.</Typography.Paragraph>
            <Input.TextArea autoSize={{ minRows: 2 }} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why (optional): e.g. orders now start as pending (story 1324)" aria-label="Sign-off note" maxLength={1000} />
        </Modal>}
    </Space>;
}
