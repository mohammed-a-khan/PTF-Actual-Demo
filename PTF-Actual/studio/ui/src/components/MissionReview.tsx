/**
 * A code review mission's comments (choose, edit, post to the pull request with a vote) and a review-fixing
 * mission's threads (edit the replies, push the fixes to the pull request's branch, post the replies and resolve
 * the fixed threads). Nothing reaches the pull request before the person chooses.
 */
import React from 'react';
import { App, Button, Card, Checkbox, Input, Select, Space, Table, Tag, Typography } from 'antd';
import { api, MissionDef, ReviewCommentDef } from '../api';
import { errText } from '../state';

const SEV_COLOR: Record<string, string> = { blocker: 'red', major: 'orange', minor: 'gold', nit: 'default' };

export function ReviewComments({ m, finished, onDone }: { m: MissionDef; finished: boolean; onDone: () => void }) {
    const { message, modal } = App.useApp();
    const list = m.report?.comments ?? [];
    const [pick, setPick] = React.useState<number[]>(() => list.map((c, i) => (c.posted || c.severity === 'nit' ? -1 : i)).filter((i) => i >= 0));
    const [edits, setEdits] = React.useState<Record<string, string>>({});
    const [vote, setVote] = React.useState<number | undefined>(undefined);
    const [busy, setBusy] = React.useState(false);
    if (!list.length) return null;
    const open = list.map((c, i) => ({ c, i })).filter((x) => !x.c.posted);
    const post = () => modal.confirm({
        title: `Post ${pick.length} comment${pick.length === 1 ? '' : 's'} to pull request ${m.inputs.pr}?`,
        content: <>Each comment goes on its file and line in {m.inputs.repository}{vote !== undefined ? `, and your vote is set to ${{ 10: 'Approved', 5: 'Approved with suggestions', 0: 'No vote', '-5': 'Waiting for author', '-10': 'Rejected' }[vote]}` : ''}. They are posted under your name, marked as written by the review agent.</>,
        okText: 'Post',
        onOk: async () => {
            setBusy(true);
            try { const r = await api.missionReviewPost(m.id, { comments: pick, edits, ...(vote !== undefined ? { vote } : {}) }); message.success(`Posted ${r.posted.length} comment${r.posted.length === 1 ? '' : 's'}${r.failed.length ? `; ${r.failed.length} failed: ${r.failed[0].error}` : ''}`); onDone(); }
            catch (e) { message.error(errText(e)); } finally { setBusy(false); }
        },
    });
    const counts = (['blocker', 'major', 'minor', 'nit'] as const).map((s) => [s, list.filter((c) => c.severity === s).length] as const).filter(([, n]) => n);
    return (
        <Card size="small" title={<Space wrap>Review comments {counts.map(([s, n]) => <Tag key={s} color={SEV_COLOR[s]} bordered={false}>{n} {s}</Tag>)}</Space>}
            extra={open.length ? <Space wrap>
                <Select size="small" style={{ width: 210 }} placeholder="Vote (optional)" allowClear value={vote} onChange={setVote} options={[{ value: 10, label: 'Approve' }, { value: 5, label: 'Approve with suggestions' }, { value: -5, label: 'Wait for author' }, { value: -10, label: 'Reject' }]} aria-label="Vote" />
                <Button size="small" type="primary" loading={busy} disabled={!finished || !pick.length} onClick={post}>Post {pick.length} to the pull request…</Button>
            </Space> : <Tag color="green" bordered={false}>All posted</Tag>}>
            <Table size="small" pagination={list.length > 20 ? { pageSize: 20, size: 'small' } : false} rowKey={(_r, i) => String(i)} dataSource={list.map((c, i) => ({ ...c, i }))} columns={[
                { title: '', width: 32, render: (_v, r: ReviewCommentDef & { i: number }) => <Checkbox disabled={!!r.posted} checked={pick.includes(r.i)} onChange={(e) => setPick((p) => (e.target.checked ? [...p, r.i] : p.filter((x) => x !== r.i)))} aria-label={`Post comment ${r.i + 1}`} /> },
                { title: 'Severity', width: 90, render: (_v, r: ReviewCommentDef) => <Tag color={SEV_COLOR[r.severity]} bordered={false}>{r.severity}</Tag> },
                { title: 'Where', width: 230, render: (_v, r: ReviewCommentDef) => <Typography.Text className="mono" style={{ fontSize: 12 }}>{r.file}{r.line ? `:${r.line}` : ''}</Typography.Text> },
                { title: 'Comment', render: (_v, r: ReviewCommentDef & { i: number }) => (
                    <Space direction="vertical" size={4} style={{ width: '100%' }}>
                        {r.category && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{r.category}</Typography.Text>}
                        {r.posted ? <Typography.Text>{r.message}</Typography.Text>
                            : <Input.TextArea autoSize={{ minRows: 1, maxRows: 6 }} value={edits[String(r.i)] ?? r.message} onChange={(e) => setEdits((x) => ({ ...x, [String(r.i)]: e.target.value }))} aria-label={`Comment ${r.i + 1}`} />}
                        {r.suggestion && <details><summary style={{ fontSize: 12 }}>Suggested fix</summary><pre className="code-box" style={{ maxHeight: 200 }}>{r.suggestion}</pre></details>}
                        {r.posted && <Tag color="green" bordered={false}>Posted (thread {r.posted.thread})</Tag>}
                    </Space>) },
            ]} />
        </Card>
    );
}

export function ReviewThreads({ m, finished, onDone }: { m: MissionDef; finished: boolean; onDone: () => void }) {
    const { message, modal } = App.useApp();
    const list = m.report?.threads ?? [];
    const [replies, setReplies] = React.useState<Record<number, string>>({});
    const [resolve, setResolve] = React.useState<Record<number, boolean>>(() => Object.fromEntries(list.map((t) => [t.thread, t.fixed])));
    const [busy, setBusy] = React.useState(false);
    if (!list.length || !m.copy?.pr) return null;
    const pr = m.copy.pr;
    const left = list.filter((t) => !t.posted);
    const go = () => modal.confirm({
        title: pr.pushed || !m.commit ? `Post ${left.length} repl${left.length === 1 ? 'y' : 'ies'} to pull request ${pr.id}?` : `Push the fixes to ${pr.sourceBranch} and post ${left.length} repl${left.length === 1 ? 'y' : 'ies'}?`,
        content: <>{!pr.pushed && m.commit ? <>The mission's commit is pushed to <b>{pr.sourceBranch}</b> only if nobody pushed to it since the mission started (no force push). </> : null}Each reply is posted under your name, marked as written by the review-fix agent; the threads you tick are resolved.</>,
        okText: pr.pushed || !m.commit ? 'Post the replies' : 'Push and reply',
        onOk: async () => {
            setBusy(true);
            try {
                const r = await api.missionReviewFixes(m.id, { push: !pr.pushed && !!m.commit, threads: left.map((t) => ({ thread: t.thread, ...(replies[t.thread] !== undefined ? { reply: replies[t.thread] } : {}), resolve: !!resolve[t.thread] })) });
                message.success(`${r.pushed ? `Pushed ${r.pushed.slice(0, 8)}; ` : ''}${r.replies.length} thread${r.replies.length === 1 ? '' : 's'} answered${r.failed.length ? `; ${r.failed.length} failed: ${r.failed[0].error}` : ''}`); onDone();
            } catch (e) { message.error(errText(e)); } finally { setBusy(false); }
        },
    });
    return (
        <Card size="small" title={<Space wrap>Review threads <Tag bordered={false} color="green">{list.filter((t) => t.fixed).length} fixed</Tag>{list.some((t) => !t.fixed) && <Tag bordered={false}>{list.filter((t) => !t.fixed).length} answered without a change</Tag>}{pr.pushed && <Tag bordered={false} color="blue">pushed {pr.pushed.commit.slice(0, 8)}</Tag>}</Space>}
            extra={left.length ? <Button size="small" type="primary" loading={busy} disabled={!finished} onClick={go}>{pr.pushed || !m.commit ? 'Post the replies…' : `Push to ${pr.sourceBranch} and reply…`}</Button> : <Tag color="green" bordered={false}>All answered</Tag>}>
            <Table size="small" pagination={false} rowKey="thread" dataSource={list} columns={[
                { title: 'Thread', width: 80, dataIndex: 'thread' },
                { title: 'Fixed', width: 70, render: (_v, t) => (t.fixed ? <Tag color="green" bordered={false}>fixed</Tag> : <Tag bordered={false}>no change</Tag>) },
                { title: 'Reply', render: (_v, t) => t.posted ? <Typography.Text>{t.reply}</Typography.Text> : <Input.TextArea autoSize={{ minRows: 1, maxRows: 5 }} value={replies[t.thread] ?? t.reply} onChange={(e) => setReplies((x) => ({ ...x, [t.thread]: e.target.value }))} aria-label={`Reply to thread ${t.thread}`} /> },
                { title: 'Resolve', width: 80, render: (_v, t) => t.posted ? (t.posted.resolved ? <Tag color="green" bordered={false}>resolved</Tag> : <Tag bordered={false}>replied</Tag>) : <Checkbox checked={!!resolve[t.thread]} onChange={(e) => setResolve((x) => ({ ...x, [t.thread]: e.target.checked }))} aria-label={`Resolve thread ${t.thread}`} /> },
            ]} />
        </Card>
    );
}
