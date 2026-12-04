/**
 * Agents → Protection & activity: what the extra features (data protection, activity recording) are doing.
 * What is on and what each part does; what they did over a period (checked, found, replaced, blocked, refused, asked,
 * approved); alerts that need someone; every decision with its conversation; the recordings (chain checked) and
 * forwarding. Values never appear here: the Studio keeps only counts and fingerprints.
 */
import React from 'react';
import { Alert, App, Button, Card, Col, Empty, Input, Row, Segmented, Select, Space, Spin, Statistic, Table, Tag, Tooltip, Typography } from 'antd';
import { CheckCircleFilled, CloseCircleOutlined, DownloadOutlined, ReloadOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import type { DlpLogEventDef, ProtectionOverviewDef } from '../api';
import { agentsApi } from '../agents-api';
import { errText } from '../state';

const ACTION: Record<string, { label: string; color: string; help: string }> = {
    redacted: { label: 'Replaced', color: 'green', help: 'Values were replaced with placeholders before the model saw them' },
    blocked: { label: 'Blocked', color: 'red', help: 'Not sent to the model (or withheld from it)' },
    warned: { label: 'Recorded only', color: 'gold', help: 'Sent as is ("Only record" mode); recorded here' },
    denied: { label: 'Refused', color: 'red', help: 'A protected file, a send-out no one could approve or you rejected, or a changed tool server' },
    asked: { label: 'You were asked', color: 'blue', help: 'Sending data out to a host that is not allowed: your approval was asked' },
    allowed: { label: 'You approved', color: 'cyan', help: 'You approved sending data out' },
    purged: { label: 'Runtime copy removed', color: 'default', help: 'The agents runtime\'s own copy of a conversation (with raw tool output) was removed when it ended' },
};
const WHERE: Record<string, string> = { prompt: 'Message to the model', 'tool-output': 'Result of', 'tool-input': 'Call of', runtime: 'Runtime copy', recording: 'Recording' };
const KIND: Record<string, string> = {
    'known-secret': 'Studio secret', 'password-in-text': 'Password in text', 'bearer-token': 'Bearer token', 'connection-credential': 'Connection-string credential', 'url-credential': 'Password in a URL',
    'card-number': 'Card number', iban: 'IBAN', isin: 'ISIN', 'routing-number': 'Routing number', email: 'E-mail address', phone: 'Phone number', 'us-ssn': 'US SSN', 'person-name': 'Person name',
    'internal-host': 'Internal host', 'private-ip': 'Private IP address', 'custom-term': 'Your term', dictionary: 'Dictionary identifier', canary: 'Canary value',
    // The commit scanner's rules (shared with data protection).
    'env-secret-assignment': 'Secret in a configuration line', 'yaml-secret-assignment': 'Secret in YAML', 'code-secret-assignment': 'Secret in code', 'step-password-literal': 'Password in a test step',
    'connection-string-password': 'Connection-string password', 'url-basic-auth': 'Password in a URL', 'private-key': 'Private key', 'github-token': 'GitHub token', 'github-fine-grained-token': 'GitHub token',
    'azure-devops-pat': 'Azure DevOps token', 'azure-devops-pat-legacy': 'Azure DevOps token', 'aws-access-key': 'Cloud access key', 'azure-storage-key': 'Storage key', 'azure-shared-access-key': 'Shared access key',
    'sas-signature': 'SAS signature', jwt: 'JWT', 'npmrc-credential': 'npm credential', 'webhook-url': 'Webhook address', 'legacy-encrypted-value': 'Encrypted value',
    'service:person': 'Person name (PII service)', 'service:email_address': 'E-mail address (PII service)', 'service:phone_number': 'Phone number (PII service)', 'service:location': 'Place (PII service)',
};
const kindLabel = (k: string) => KIND[k] ?? (k.startsWith('service:') ? `${k.slice(8).replace(/_/g, ' ')} (PII service)` : k.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()));
const CLASS_LABEL: Record<string, string> = { secret: 'Secrets', financial: 'Financial identifiers', personal: 'Personal data', network: 'Internal hosts and addresses', custom: 'Your terms and dictionaries' };
const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const what = (e: DlpLogEventDef) => (e.findings.length ? e.findings.map((f) => `${f.count} × ${kindLabel(f.kind)}`).join(', ') : '') + (e.detail ? `${e.findings.length ? ' — ' : ''}${e.detail}` : '');

function On({ on, children, help }: { on: boolean; children: React.ReactNode; help: string }) {
    return <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '3px 0' }}>
        {on ? <CheckCircleFilled style={{ color: '#389e0d', marginTop: 3 }} /> : <CloseCircleOutlined style={{ color: 'var(--ant-color-text-quaternary, #bbb)', marginTop: 3 }} />}
        <div><Typography.Text type={on ? undefined : 'secondary'}>{children}</Typography.Text><div><Typography.Text type="secondary" style={{ fontSize: 12 }}>{help}</Typography.Text></div></div>
    </div>;
}

export function AgentProtection({ openConversation, openSettings }: { openConversation: (id: string) => void; openSettings: () => void }) {
    const { message } = App.useApp();
    const [days, setDays] = React.useState(7);
    const [o, setO] = React.useState<ProtectionOverviewDef | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [actions, setActions] = React.useState<string[]>([]);
    const [where, setWhere] = React.useState<string[]>([]);
    const [q, setQ] = React.useState('');
    const load = React.useCallback(() => { setLoading(true); agentsApi.protection(days).then(setO, (e) => message.error(errText(e))).finally(() => setLoading(false)); }, [days, message]);
    React.useEffect(() => { load(); }, [load]);
    if (!o) return <Spin style={{ display: 'block', margin: 40 }} />;
    const dp = o.features.dataProtection, rec = o.features.recorder;
    const h = o.highlights;
    const period = days === 0 ? 'since the start' : days === 1 ? 'in the last 24 hours' : `in the last ${days} days`;
    const events = o.events.filter((e) => (!actions.length || actions.includes(e.action)) && (!where.length || where.includes(e.path)) && (!q.trim() || `${e.title ?? ''} ${e.tool ?? ''} ${what(e)}`.toLowerCase().includes(q.trim().toLowerCase())));
    const csv = () => {
        const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
        const lines = [['When', 'Conversation', 'Where', 'Tool', 'Action', 'Found / detail', 'Fingerprints'].join(','), ...events.map((e) => [e.at, e.title ?? e.session, WHERE[e.path] ?? e.path, e.tool ?? '', ACTION[e.action]?.label ?? e.action, what(e), e.fingerprints.join(' ')].map((x) => esc(String(x))).join(','))];
        const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
        const a = document.createElement('a'); a.href = url; a.download = `agent-protection-${new Date().toISOString().slice(0, 10)}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
    };
    const nothingOn = !dp.enabled && !rec.enabled;
    return (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
                <Space><SafetyCertificateOutlined /><Typography.Text strong>What the agents' protections did {period}</Typography.Text></Space>
                <Space>
                    <Segmented size="small" value={days} onChange={(v) => setDays(Number(v))} options={[{ value: 1, label: '24 hours' }, { value: 7, label: '7 days' }, { value: 30, label: '30 days' }, { value: 0, label: 'All' }]} />
                    <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={load}>Refresh</Button>
                </Space>
            </Space>
            {nothingOn && <Alert type="info" showIcon message="Data protection and activity recording are both off." description={<span>Nothing is checked or recorded. Switch them on under <Button type="link" size="small" style={{ padding: 0 }} onClick={openSettings}>Setup &amp; settings → Extra features</Button>.</span>} />}
            {o.alerts.map((a, i) => <Alert key={i} type={a.level} showIcon message={a.text} description={a.at ? new Date(a.at).toLocaleString() : undefined}
                action={a.session ? <Button size="small" onClick={() => openConversation(a.session!)}>Open the conversation</Button> : undefined} />)}

            <Row gutter={12}>
                <Col xs={24} lg={12}><Card size="small" title={<Space>Data protection {dp.enabled ? <Tag color="green" bordered={false}>on · {dp.mode === 'redact' ? 'replace with placeholders' : dp.mode === 'block' ? 'block' : 'only record'}</Tag> : <Tag bordered={false}>off</Tag>}{dp.required && <Tag color="blue" bordered={false}>required by policy</Tag>}</Space>}
                    extra={<Button size="small" type="link" onClick={openSettings}>Change</Button>}>
                    <On on={dp.enabled} help="Your message, the screen context and attached files are checked before they go to the model">Messages checked before sending</On>
                    <On on={dp.enabled} help="File reads, command output, the Studio's tools and tool servers: checked before the model sees them">Tool results checked</On>
                    <On on={dp.enabled} help={`Agents may not read or change: ${dp.protectedPaths.slice(0, 8).join(', ')}${dp.protectedPaths.length > 8 ? '…' : ''}`}>Protected files ({dp.protectedPaths.length} patterns)</On>
                    <On on={dp.enabled} help="The runtime's shell is replaced by the Studio's command tool: output of failed commands is checked too, and the Studio's secrets are not in its environment">Commands through the Studio's command tool</On>
                    <On on={dp.enabled && dp.egress.control} help={`Web requests, transfers, DNS lookups, pushes and publishing ask you${dp.egress.allowHosts.length ? ` (allowed without asking: ${dp.egress.allowHosts.join(', ')})` : ''}; refused when no one can approve`}>Ask before sending data out</On>
                    <On on={dp.enabled && dp.pinToolServers} help="A tool server whose configuration changed is left out until the change is approved">Tool servers pinned</On>
                    <On on={dp.enabled && dp.canaries} help={`${dp.canaryValues} fake secrets to plant: one reaching the model is stopped and raised`}>Canary values</On>
                    <On on={dp.enabled && dp.purgeRuntimeCopy} help="The runtime's own copy of a conversation (raw tool output) is removed when it ends">Runtime copies removed</On>
                    <On on={dp.enabled && !!dp.piiService} help={dp.piiService ? `${dp.piiService}${dp.piiServiceState ? ` — ${dp.piiServiceState.ok ? 'answering' : `not answering (${dp.piiServiceState.error})`}` : ''}` : 'Not set: names are found by the built-in detectors'}>Local PII service</On>
                    <On on={dp.enabled && dp.dictionaries > 0} help={`${dp.dictionaries} identifier dictionar${dp.dictionaries === 1 ? 'y' : 'ies'} (kept as hashes)`}>Identifier dictionaries</On>
                    {dp.enabled && <div style={{ marginTop: 6 }}><Typography.Text type="secondary" style={{ fontSize: 12 }}>Looks for: {Object.entries(dp.classes).filter(([, v]) => v).map(([c]) => CLASS_LABEL[c] ?? c).join(', ')}{dp.customTerms.length ? ` · ${dp.customTerms.length} own terms` : ''}{dp.internalDomains.length ? ` · internal domains ${dp.internalDomains.join(', ')}` : ''}</Typography.Text></div>}
                </Card></Col>
                <Col xs={24} lg={12}><Card size="small" title={<Space>Activity recording {rec.enabled ? <Tag color="green" bordered={false}>on</Tag> : <Tag bordered={false}>off</Tag>}{rec.required && <Tag color="blue" bordered={false}>required by policy</Tag>}</Space>}
                    extra={<Button size="small" type="link" onClick={openSettings}>Change</Button>}>
                    <On on={rec.enabled} help="Every runtime event (prompts as sent, model calls, reasoning, tool calls and results, approvals, errors, usage), masked, in a hash chain">Every agent action recorded</On>
                    <On on={rec.enabled} help={`Recordings are kept ${rec.retentionDays} days`}>Retention</On>
                    <On on={rec.enabled && rec.streaming} help="Token-by-token pieces kept too (large)">Streaming pieces</On>
                    <On on={rec.enabled && rec.forward.enabled} help={rec.forward.enabled ? `${rec.forward.url} — ${o.forwarding.pending} waiting${o.forwarding.last ? `; last: ${o.forwarding.last.error ?? `${o.forwarding.last.sent} sent (HTTP ${o.forwarding.last.status ?? '–'})`} at ${new Date(o.forwarding.last.at).toLocaleTimeString()}` : ''}` : 'Not forwarded'}>Forwarded to your SIEM</On>
                    <On on={rec.enabled && rec.otel.enabled} help={rec.otel.enabled ? `${rec.otel.endpoint}${rec.otel.captureContent ? ' — with content' : ' — without content'}` : 'Not exported'}>OpenTelemetry export</On>
                </Card></Col>
            </Row>

            <Card size="small" title={`What it did ${period}`}>
                <Row gutter={[12, 12]}>
                    <Col xs={12} md={6}><Tooltip title="Messages checked before going to the model (found or not)"><Statistic title="Messages checked" value={o.checked.messages} /></Tooltip></Col>
                    <Col xs={12} md={6}><Tooltip title="Tool results checked before the model saw them"><Statistic title="Tool results checked" value={o.checked.toolResults} /></Tooltip></Col>
                    <Col xs={12} md={6}><Tooltip title="Commands run through the Studio's command tool"><Statistic title="Commands run" value={o.checked.commands} /></Tooltip></Col>
                    <Col xs={12} md={6}><Tooltip title="Values replaced or blocked in total"><Statistic title="Values protected" value={h.valuesProtected} valueStyle={{ color: h.valuesProtected ? '#389e0d' : undefined }} /></Tooltip></Col>
                    <Col xs={12} md={6}><Statistic title="Messages with values replaced" value={h.messagesRedacted} /></Col>
                    <Col xs={12} md={6}><Statistic title="Messages blocked" value={h.messagesBlocked} valueStyle={{ color: h.messagesBlocked ? '#cf1322' : undefined }} /></Col>
                    <Col xs={12} md={6}><Statistic title="Tool results masked" value={h.toolResultsMasked} /></Col>
                    <Col xs={12} md={6}><Statistic title="Tool results withheld" value={h.toolResultsWithheld} /></Col>
                    <Col xs={12} md={6}><Statistic title="Protected files refused" value={h.filesRefused} /></Col>
                    <Col xs={12} md={6}><Tooltip title="Asked / approved by you / refused"><Statistic title="Sending out: asked · approved · refused" value={`${h.outboundAsked} · ${h.outboundApproved} · ${h.outboundRefused}`} /></Tooltip></Col>
                    <Col xs={12} md={6}><Statistic title="Canary alerts" value={h.canaryAlerts} valueStyle={{ color: h.canaryAlerts ? '#cf1322' : undefined }} /></Col>
                    <Col xs={12} md={6}><Statistic title="Tool servers left out · runtime copies removed" value={`${h.serversLeftOut} · ${h.runtimeCopiesRemoved}`} /></Col>
                </Row>
                {Object.keys(o.byKind).length > 0 && <div style={{ marginTop: 12 }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>Found, by kind: </Typography.Text>
                    {Object.entries(o.byKind).sort((a, b) => b[1] - a[1]).map(([k, v]) => <Tag key={k} bordered={false} color={k === 'canary' ? 'red' : undefined}>{kindLabel(k)} · {v}</Tag>)}
                </div>}
            </Card>

            <Card size="small" title={`Every action ${period} (${events.length}${events.length !== o.events.length ? ` of ${o.events.length}` : ''})`}
                extra={<Button size="small" icon={<DownloadOutlined />} disabled={!events.length} onClick={csv}>CSV</Button>}>
                <Space wrap style={{ marginBottom: 8 }}>
                    <Select mode="multiple" size="small" style={{ minWidth: 220 }} placeholder="Any action" value={actions} onChange={setActions} aria-label="Action filter" options={Object.entries(ACTION).map(([k, v]) => ({ value: k, label: v.label }))} />
                    <Select mode="multiple" size="small" style={{ minWidth: 200 }} placeholder="Anywhere" value={where} onChange={setWhere} aria-label="Where filter" options={Object.entries(WHERE).map(([k, v]) => ({ value: k, label: k === 'tool-output' ? 'Tool results' : k === 'tool-input' ? 'Tool calls' : v }))} />
                    <Input.Search size="small" allowClear style={{ width: 240 }} placeholder="Conversation, tool or kind" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search actions" />
                </Space>
                {events.length ? <Table size="small" rowKey={(e, i) => `${e.at}-${i}`} dataSource={events} pagination={{ pageSize: 15, size: 'small', showSizeChanger: false }} columns={[
                    { title: 'When', dataIndex: 'at', width: 160, render: (v: string) => new Date(v).toLocaleString() },
                    { title: 'Conversation', width: 220, render: (_: unknown, e: (typeof events)[number]) => <Typography.Link ellipsis style={{ maxWidth: 210 }} onClick={() => openConversation(e.session)}>{e.title ?? e.session}</Typography.Link> },
                    { title: 'Where', width: 190, render: (_: unknown, e: (typeof events)[number]) => <span>{WHERE[e.path] ?? e.path}{e.tool && (e.path === 'tool-output' || e.path === 'tool-input') ? <> <Typography.Text code style={{ fontSize: 12 }}>{e.tool}</Typography.Text></> : null}</span> },
                    { title: 'Action', width: 150, render: (_: unknown, e: (typeof events)[number]) => <Tooltip title={ACTION[e.action]?.help}><Tag bordered={false} color={/canary/.test(e.detail ?? '') ? 'red' : ACTION[e.action]?.color}>{/canary/.test(e.detail ?? '') ? 'Canary: blocked' : ACTION[e.action]?.label ?? e.action}</Tag></Tooltip> },
                    { title: 'What was found / why', render: (_: unknown, e: (typeof events)[number]) => <Typography.Text style={{ fontSize: 13 }}>{what(e) || '—'}</Typography.Text> },
                ]} /> : <Empty description={nothingOn ? 'Nothing is checked while data protection is off.' : 'Nothing to show for this period and filter.'} />}
            </Card>

            <Card size="small" title={`Recordings (${o.recordings.length})`}>
                {o.recordings.length ? <Table size="small" rowKey="session" dataSource={o.recordings} pagination={{ pageSize: 8, size: 'small' }} columns={[
                    { title: 'Conversation', render: (_: unknown, r: (typeof o.recordings)[number]) => <Typography.Link ellipsis style={{ maxWidth: 320 }} onClick={() => openConversation(r.session)}>{r.title ?? r.session}</Typography.Link> },
                    { title: 'Events', dataIndex: 'lines', width: 80 },
                    { title: 'Size', width: 90, render: (_: unknown, r: (typeof o.recordings)[number]) => bytes(r.bytes) },
                    { title: 'Updated', width: 170, render: (_: unknown, r: (typeof o.recordings)[number]) => new Date(r.updated).toLocaleString() },
                    { title: 'Chain', width: 110, render: (_: unknown, r: (typeof o.recordings)[number]) => r.intact === undefined ? <Typography.Text type="secondary">not checked</Typography.Text> : r.intact ? <Tag color="green" bordered={false}>intact</Tag> : <Tag color="red" bordered={false}>changed</Tag> },
                    { title: '', width: 110, render: (_: unknown, r: (typeof o.recordings)[number]) => <Button size="small" icon={<DownloadOutlined />} onClick={() => { agentsApi.downloadRecording(r.session).catch((e) => message.error(errText(e))); }}>Download</Button> },
                ]} /> : <Empty description={rec.enabled ? 'No recordings yet: start a conversation.' : 'Activity recording is off.'} />}
            </Card>
        </Space>
    );
}
