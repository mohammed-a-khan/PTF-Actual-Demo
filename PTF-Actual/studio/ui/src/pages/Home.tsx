/**
 * My day: what needs the engineer now, in one place — last night's failures already sorted (new, still failing,
 * flaky, by cause), their Azure DevOps stories waiting for automation, pull requests waiting for their review, what
 * agents and missions wait for, and an environment that is down. Each item has one action. Every section loads on its
 * own: one that is slow or not set up (Azure DevOps) does not hold the others.
 */
import React from 'react';
import { Button, Empty, Skeleton, Tag, Tooltip, Typography } from 'antd';
import { BugOutlined, CheckCircleFilled, CloseCircleFilled, ExperimentOutlined, InboxOutlined, PullRequestOutlined, ReloadOutlined, RobotOutlined, ThunderboltOutlined, WarningFilled } from '@ant-design/icons';
import { api, DoctorDef, FailureGroup, InboxItemDef, PrSummary, QualityReport, WorkItemSummary } from '../api';
import { askCopilot } from '../agentContext';
import { errText } from '../state';
import { navigate } from '../route';
import { ago } from '../format';

type Load<T> = { data?: T; error?: string };
function useLoad<T>(fn: () => Promise<T>, key: number): Load<T> | null {
    const [v, setV] = React.useState<Load<T> | null>(null);
    React.useEffect(() => { let live = true; setV(null); fn().then((data) => live && setV({ data }), (e) => live && setV({ error: errText(e) })); return () => { live = false; }; }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
    return v;
}

const CAUSE: Record<string, string> = { timeout: 'Timed out', element: 'Element not found', assertion: 'Check failed', api: 'API error', database: 'Database', step: 'Missing step', script: 'Script error', other: 'Other' };
const notSetUp = (e?: string) => !!e && /not configured|no azure devops|ADO_|organization|personal access token|PAT/i.test(e);

function Card({ title, icon, count, tone, children, action }: { title: string; icon: React.ReactNode; count?: number | null; tone?: 'bad' | 'warn' | 'ok'; children: React.ReactNode; action?: React.ReactNode }) {
    const color = tone === 'bad' ? '#B42318' : tone === 'warn' ? '#8A4B00' : tone === 'ok' ? '#1A7F37' : undefined;
    return <section className="home-card" aria-label={title}>
        <header className="home-card-head">
            <span className="home-card-icon" aria-hidden="true">{icon}</span>
            <h2>{title}</h2>
            {count !== undefined && count !== null && <span className="home-count" style={color ? { color } : undefined}>{count}</span>}
            <span style={{ flex: 1 }} />{action}
        </header>
        <div className="home-card-body">{children}</div>
    </section>;
}
const Row = ({ title, meta, children }: { title: React.ReactNode; meta?: React.ReactNode; children?: React.ReactNode }) => (
    <div className="home-row"><div className="home-row-text"><div className="home-row-title">{title}</div>{meta && <div className="home-row-meta">{meta}</div>}</div><div className="home-row-actions">{children}</div></div>
);
const Problem = ({ error, setup }: { error: string; setup?: string }) => (notSetUp(error) && setup
    ? <Typography.Text type="secondary" style={{ fontSize: 13 }}>{setup} <a onClick={() => navigate(['settings'])}>Settings</a></Typography.Text>
    : <Typography.Text type="danger" style={{ fontSize: 13 }}>{error}</Typography.Text>);

export function Home() {
    const [key, setKey] = React.useState(0);
    const quality = useLoad<QualityReport>(() => api.quality(14), key);
    const stories = useLoad<{ items: WorkItemSummary[] }>(() => api.workItems({ list: 'mine' }), key);
    const reviews = useLoad<{ prs: PrSummary[] }>(() => api.prs({ scope: 'review', status: 'active', top: 20 }), key);
    const inbox = useLoad<{ items: InboxItemDef[] }>(() => api.inbox(), key);
    const doctor = useLoad<DoctorDef>(() => api.doctor({}), key);

    const q = quality?.data;
    const latest = q?.runs[q.runs.length - 1];
    const groups: FailureGroup[] = (q?.groups ?? []).filter((g) => g.inLatest).sort((a, b) => b.scenarios.length - a.scenarios.length);
    const newFails = q?.scenarios.filter((s) => s.cls === 'new-failure') ?? [];
    const flaky = q?.scenarios.filter((s) => s.cls === 'flaky') ?? [];
    const todo = (stories?.data?.items ?? []).filter((w) => /story|backlog item|requirement|bug/i.test(w.type) && !/closed|done|removed|resolved/i.test(w.state) && !(w.automatedIn?.length));
    const waiting = (reviews?.data?.prs ?? []).filter((p) => !p.myVote && !p.isDraft);
    const envProblems = (doctor?.data?.checks ?? []).filter((c) => c.level === 'error' && /environment|reach|url|database/i.test(`${c.group} ${c.title}`));
    const hour = new Date().getHours();

    return (
        <div className="home">
            <div className="home-head">
                <div>
                    <h1>{hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}</h1>
                    <p>{new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} · what needs you today</p>
                </div>
                <div className="home-head-actions">
                    <Button icon={<ReloadOutlined />} onClick={() => setKey((k) => k + 1)}>Refresh</Button>
                    <Button icon={<RobotOutlined />} onClick={() => askCopilot('Look at last night\'s failures, sort them into application bugs, test problems, environment and flaky, and tell me what to do first.')}>Ask Copilot to triage</Button>
                </div>
            </div>

            <div className="home-grid">
                <Card title="Last night's tests" icon={<ExperimentOutlined />} count={latest ? latest.failed : null} tone={latest ? (latest.failed ? 'bad' : 'ok') : undefined}
                    action={<Button size="small" type="link" onClick={() => navigate(['quality'])}>Quality</Button>}>
                    {!quality ? <Skeleton active paragraph={{ rows: 3 }} /> : quality.error ? <Problem error={quality.error} /> : !latest ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No runs yet" /> : <>
                        <div className="home-stats">
                            <span><b>{latest.passed}</b> passed</span><span style={{ color: latest.failed ? '#B42318' : undefined }}><b>{latest.failed}</b> failed</span>
                            <span><b>{newFails.length}</b> new failures</span><span><b>{flaky.length}</b> flaky</span>
                            <Typography.Text type="secondary">{ago(latest.at)}{latest.env ? ` · ${latest.env}` : ''}</Typography.Text>
                        </div>
                        {groups.length === 0 ? <Typography.Text type="success" style={{ fontSize: 13 }}><CheckCircleFilled /> Nothing failing in the latest run.</Typography.Text>
                            : groups.slice(0, 5).map((g) => (
                                <Row key={g.signature} title={<><Tag bordered={false} color={g.category === 'assertion' || g.category === 'api' ? 'red' : g.category === 'element' || g.category === 'timeout' ? 'orange' : 'default'}>{CAUSE[g.category] ?? g.category}</Tag>{g.scenarios.length} scenario{g.scenarios.length === 1 ? '' : 's'}{g.triage ? <Tag bordered={false} color="blue" style={{ marginLeft: 6 }}>{g.triage.verdict ?? 'triaged'}</Tag> : null}</>}
                                    meta={<span title={g.sample}>{g.sample.slice(0, 140)}</span>}>
                                    <Tooltip title="Copilot looks at the evidence, finds the cause and proposes the fix"><Button size="small" icon={<RobotOutlined />} onClick={() => askCopilot(`Fix this failure from last night (${g.scenarios.length} scenario${g.scenarios.length === 1 ? '' : 's'}: ${g.scenarios.slice(0, 5).map((s) => `"${s.name}"`).join(', ')}). Error: ${g.sample.slice(0, 400)}. Decide first whether it is an application bug, a test problem, the environment or test data.`)}>Fix</Button></Tooltip>
                                    <Button size="small" icon={<BugOutlined />} onClick={() => navigate(['quality'])}>Bug</Button>
                                </Row>))}
                    </>}
                </Card>

                <Card title="Waiting for you" icon={<InboxOutlined />} count={inbox?.data ? inbox.data.items.length : null} tone={inbox?.data?.items.length ? 'warn' : 'ok'}
                    action={<Button size="small" type="link" onClick={() => navigate(['inbox'])}>Inbox</Button>}>
                    {!inbox ? <Skeleton active paragraph={{ rows: 2 }} /> : inbox.error ? <Problem error={inbox.error} /> : !inbox.data!.items.length
                        ? <Typography.Text type="secondary" style={{ fontSize: 13 }}>No agent or mission is waiting for you.</Typography.Text>
                        : inbox.data!.items.slice(0, 5).map((it) => (
                            <Row key={it.id} title={it.title} meta={<>{it.kind} · {it.source.title} · {ago(it.at)}</>}>
                                <Button size="small" type="primary" onClick={() => navigate(['inbox'])}>{it.kind === 'question' ? 'Answer' : it.kind === 'review' ? 'Review' : 'Decide'}</Button>
                            </Row>))}
                </Card>

                <Card title="Your stories to automate" icon={<ThunderboltOutlined />} count={stories?.data ? todo.length : null}
                    action={<Button size="small" type="link" onClick={() => navigate(['work'])}>Work items</Button>}>
                    {!stories ? <Skeleton active paragraph={{ rows: 3 }} /> : stories.error ? <Problem error={stories.error} setup="Connect Azure DevOps to see your stories here." /> : !todo.length
                        ? <Typography.Text type="secondary" style={{ fontSize: 13 }}>None of your open stories is waiting for automation.</Typography.Text>
                        : todo.slice(0, 6).map((w) => (
                            <Row key={w.id} title={<><span className="mono" style={{ color: 'var(--muted)' }}>#{w.id}</span> {w.title}</>} meta={<>{w.type} · {w.state}{w.iteration ? ` · ${w.iteration.split('\\').pop()}` : ''}</>}>
                                <Tooltip title="Copilot writes the test cases and the framework feature for it (you review before anything is saved)"><Button size="small" icon={<RobotOutlined />} onClick={() => askCopilot(`Automate Azure DevOps ${w.type.toLowerCase()} #${w.id} "${w.title}" end to end: read it, write the scenarios in our framework's style, reuse existing steps and page objects, and run them.`)}>Automate</Button></Tooltip>
                                <Button size="small" onClick={() => navigate(['work', String(w.id)])}>Open</Button>
                            </Row>))}
                </Card>

                <Card title="Reviews waiting for you" icon={<PullRequestOutlined />} count={reviews?.data ? waiting.length : null} tone={waiting.length ? 'warn' : undefined}
                    action={<Button size="small" type="link" onClick={() => navigate(['prs'])}>Pull requests</Button>}>
                    {!reviews ? <Skeleton active paragraph={{ rows: 2 }} /> : reviews.error ? <Problem error={reviews.error} setup="Connect Azure DevOps to see pull requests waiting for your review." /> : !waiting.length
                        ? <Typography.Text type="secondary" style={{ fontSize: 13 }}>No pull request waits for your review.</Typography.Text>
                        : waiting.slice(0, 5).map((p) => (
                            <Row key={p.id} title={<><span className="mono" style={{ color: 'var(--muted)' }}>!{p.id}</span> {p.title}</>} meta={<>{p.author.name} · {p.repository.name} · {ago(p.created)}</>}>
                                <Button size="small" type="primary" onClick={() => navigate(['prs', p.repository.name, String(p.id)])}>Review</Button>
                            </Row>))}
                </Card>

                <Card title="Environments" icon={envProblems.length ? <WarningFilled /> : <CheckCircleFilled />} count={doctor?.data ? envProblems.length : null} tone={doctor?.data ? (envProblems.length ? 'bad' : 'ok') : undefined}
                    action={<Button size="small" type="link" onClick={() => navigate(['health'])}>Health check</Button>}>
                    {!doctor ? <Skeleton active paragraph={{ rows: 1 }} /> : doctor.error ? <Problem error={doctor.error} /> : !envProblems.length
                        ? <Typography.Text type="success" style={{ fontSize: 13 }}><CheckCircleFilled /> {doctor.data!.project ? `${doctor.data!.project} (${doctor.data!.env}) answers.` : 'Everything checked answers.'}</Typography.Text>
                        : envProblems.map((c) => <Row key={c.id} title={<><CloseCircleFilled style={{ color: '#B42318' }} /> {c.title}</>} meta={c.detail.slice(0, 160)} />)}
                </Card>
            </div>
        </div>
    );
}
