/**
 * API contracts: record what a consumer sends and gets (from an API run) as a Pact file, verify a provider against
 * it, check it against the provider's OpenAPI, and compare two versions of an OpenAPI for changes that break
 * consumers (against a branch, or another file).
 */
import React from 'react';
import { Alert, App, Button, Empty, Form, Input, Modal, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import { CheckCircleOutlined, FileAddOutlined, SafetyCertificateOutlined, SwapOutlined } from '@ant-design/icons';
import { api, PactDef } from '../api';
import { errText, useStudio } from '../state';
import { useKept } from '../kept';
import '../styles-apiperf.css';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

export function Contracts() {
    const { message } = App.useApp();
    const { env: disc } = useStudio();
    const [project, setProject] = useKept<string | undefined>('contracts.project', undefined);
    const [data, setData] = React.useState<Awaited<ReturnType<typeof api.contracts>> | null>(null);
    const [file, setFile] = useKept<string | undefined>('contracts.file', undefined);
    const [pact, setPact] = React.useState<PactDef | null>(null);
    const [newOpen, setNewOpen] = React.useState(false);
    const [run, setRun] = React.useState<string | undefined>();
    const [consumer, setConsumer] = React.useState('');
    const [provider, setProvider] = React.useState('');
    const [baseUrl, setBaseUrl] = useKept('contracts.baseUrl', '');
    const [authSecret, setAuthSecret] = useKept('contracts.auth', '');
    const [spec, setSpec] = useKept<string | undefined>('contracts.spec', undefined);
    const [verify, setVerify] = React.useState<Awaited<ReturnType<typeof api.contractVerify>> | null>(null);
    const [check, setCheck] = React.useState<Awaited<ReturnType<typeof api.contractCheckSpec>> | null>(null);
    const [diffOld, setDiffOld] = useKept<string | undefined>('contracts.diffOld', undefined);
    const [diffRef, setDiffRef] = useKept('contracts.diffRef', 'main');
    const [diff, setDiff] = React.useState<Awaited<ReturnType<typeof api.specDiff>> | null>(null);
    const [busy, setBusy] = React.useState<string | null>(null);
    const projects = disc?.projects ?? [];
    React.useEffect(() => { if (!project && projects.length) setProject(projects[0]); }, [projects.length]); // eslint-disable-line react-hooks/exhaustive-deps
    const load = React.useCallback(async () => { if (!project) return; try { setData(await api.contracts(project)); } catch (e) { message.error(errText(e)); } }, [project, message]);
    React.useEffect(() => { void load(); }, [load]);
    React.useEffect(() => { setPact(null); setVerify(null); setCheck(null); if (file) api.contractFile(file).then(setPact).catch(() => setPact(null)); }, [file]);
    const record = async (save: boolean) => {
        if (!run) return;
        setBusy('rec');
        try {
            const r = await api.contractFromRun({ run, consumer: consumer.trim(), provider: provider.trim(), ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}), save, overwrite: true });
            r.warnings.forEach((w) => message.warning(w, 8));
            if (save) { message.success(`Wrote ${r.file} (${r.pact.interactions.length} interactions). Commit it to share it with the provider's team.`); setNewOpen(false); await load(); setFile(r.file); }
            else Modal.info({ title: `${r.pact.interactions.length} interactions`, width: 720, content: <pre className="mono" style={{ maxHeight: 420, overflow: 'auto', fontSize: 12 }}>{JSON.stringify(r.pact, null, 2)}</pre> });
        } catch (e) { message.error(errText(e)); } finally { setBusy(null); }
    };
    const doVerify = async () => { if (!file) return; setBusy('ver'); try { setVerify(await api.contractVerify(file, baseUrl.trim(), authSecret.trim() || undefined)); } catch (e) { message.error(errText(e)); } finally { setBusy(null); } };
    const doCheck = async () => { if (!file || !spec) return; setBusy('chk'); try { setCheck(await api.contractCheckSpec(file, spec)); } catch (e) { message.error(errText(e)); } finally { setBusy(null); } };
    const doDiff = async () => { if (!diffOld) return; setBusy('diff'); try { setDiff(await api.specDiff({ old: diffOld, oldRef: diffRef.trim() || undefined, new: diffOld })); } catch (e) { message.error(errText(e)); } finally { setBusy(null); } };
    return (
        <div className="panel" style={{ height: 'calc(100vh - var(--chrome))', display: 'flex', flexDirection: 'column' }}>
            <div className="toolbar">
                <Select size="small" style={{ width: 160 }} value={project} onChange={(v) => { setProject(v); setFile(undefined); }} options={projects.map((p) => ({ value: p, label: p }))} aria-label="Project" />
                <Button size="small" type="primary" icon={<FileAddOutlined />} onClick={() => setNewOpen(true)}>Record a contract</Button>
            </div>
            <div style={{ flex: 1, overflow: 'auto', padding: 12 }}>
                <Tabs items={[
                    { key: 'contracts', label: 'Contracts', children: !data?.contracts.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No contracts. Record one from an API run: what your tests send and get becomes the contract the API's team verifies." /> : <Space direction="vertical" style={{ width: '100%' }} size={12}>
                        <Select style={{ width: 460 }} value={file} onChange={setFile} placeholder="A contract" aria-label="Contract" options={data.contracts.map((c) => ({ value: c.file, label: c.error ? `${c.file} (${c.error})` : `${c.consumer} → ${c.provider} · ${c.interactions} interactions · ${c.file}` }))} />
                        {pact && <>
                            <Table size="small" rowKey={(i) => `${i.request.method} ${i.request.path} ${i.response.status}`} pagination={false} dataSource={pact.interactions}
                                columns={[{ title: 'Interaction', dataIndex: 'description' }, { title: 'Request', key: 'r', render: (_, i) => <span className="mono">{i.request.method} {i.request.path}{i.request.query ? `?${i.request.query}` : ''}</span> }, { title: 'Answer', key: 's', width: 90, render: (_, i) => i.response.status }, { title: 'Fields', key: 'f', width: 80, render: (_, i) => Object.keys(i.response.matchingRules?.body ?? {}).length }]} />
                            <Form layout="inline" size="small">
                                <Form.Item label="Provider address"><Input style={{ width: 280 }} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://orders.test.example.com" aria-label="Provider address" /></Form.Item>
                                <Form.Item label="Sign-in" tooltip="A Studio secret holding the Authorization header's value (optional)"><Input style={{ width: 160 }} value={authSecret} onChange={(e) => setAuthSecret(e.target.value)} placeholder="ORDERS_API_AUTH" aria-label="Sign-in secret" /></Form.Item>
                                <Form.Item><Button icon={<CheckCircleOutlined />} loading={busy === 'ver'} disabled={!baseUrl.trim()} onClick={() => void doVerify()}>Verify the provider</Button></Form.Item>
                            </Form>
                            {verify && <><Alert type={verify.passed ? 'success' : 'error'} showIcon message={`${verify.results.filter((r) => r.ok).length} of ${verify.results.length} interactions match`} />
                                <Table size="small" rowKey="request" pagination={false} dataSource={verify.results} columns={[{ title: '', key: 'o', width: 70, render: (_, r) => r.ok ? <Tag color="success" bordered={false}>match</Tag> : <Tag color="error" bordered={false}>differs</Tag> }, { title: 'Interaction', key: 'd', render: (_, r) => <span>{r.description} <span className="mono" style={{ fontSize: 12 }}>{r.request}</span></span> }, { title: 'What differs', key: 'p', render: (_, r) => r.problems.map((p) => <div key={p} className="mono" style={{ fontSize: 12 }}>{p}</div>) }]} /></>}
                            <Space wrap>
                                <Select style={{ width: 360 }} value={spec} onChange={setSpec} placeholder="The provider's OpenAPI" aria-label="OpenAPI file" options={(data.specs ?? []).map((s) => ({ value: s, label: s }))} />
                                <Button icon={<SafetyCertificateOutlined />} loading={busy === 'chk'} disabled={!spec} onClick={() => void doCheck()}>Check against the OpenAPI</Button>
                            </Space>
                            {check && <Table size="small" rowKey="request" pagination={false} dataSource={check.results} columns={[{ title: '', key: 'o', width: 70, render: (_, r) => !r.problems.length ? <Tag color="success" bordered={false}>fits</Tag> : <Tag color="error" bordered={false}>differs</Tag> }, { title: 'Interaction', key: 'd', render: (_, r) => <span>{r.description} <span className="mono" style={{ fontSize: 12 }}>{r.request}</span></span> }, { title: 'Against the spec', key: 'p', render: (_, r) => r.problems.map((p) => <div key={p} className="mono" style={{ fontSize: 12 }}>{p}</div>) }]} />}
                        </>}
                    </Space> },
                    { key: 'diff', label: 'OpenAPI changes', children: <Space direction="vertical" style={{ width: '100%' }} size={12}>
                        <Typography.Text type="secondary">Compare an OpenAPI with its version on another branch (or tag, or commit): what changed, and what breaks the API's consumers.</Typography.Text>
                        <Space wrap>
                            <Select style={{ width: 360 }} value={diffOld} onChange={setDiffOld} placeholder="OpenAPI file" aria-label="OpenAPI file to compare" options={(data?.specs ?? []).map((s) => ({ value: s, label: s }))} />
                            <Input style={{ width: 160 }} value={diffRef} onChange={(e) => setDiffRef(e.target.value)} addonBefore="was in" aria-label="Branch to compare with" />
                            <Button icon={<SwapOutlined />} loading={busy === 'diff'} disabled={!diffOld} onClick={() => void doDiff()}>Compare</Button>
                        </Space>
                        {diff && (diff.changes.length ? <><Alert type={diff.breaking ? 'error' : 'success'} showIcon message={diff.breaking ? `${diff.breaking} change${diff.breaking === 1 ? '' : 's'} break consumers` : 'Nothing breaks consumers'} />
                            <Table size="small" rowKey={(c) => `${c.where} ${c.what}`} pagination={false} dataSource={diff.changes} columns={[{ title: '', key: 'k', width: 100, render: (_, c) => c.kind === 'breaking' ? <Tag color="error" bordered={false}>breaking</Tag> : <Tag bordered={false}>change</Tag> }, { title: 'Where', dataIndex: 'where', render: (v: string) => <span className="mono">{v}</span> }, { title: 'What', dataIndex: 'what' }]} /></>
                            : <Alert type="success" showIcon message="No changes." />)}
                    </Space> },
                ]} />
            </div>
            <Modal open={newOpen} onCancel={() => setNewOpen(false)} title="Record a contract from an API run" footer={[<Button key="p" loading={busy === 'rec'} disabled={!run || !consumer.trim() || !provider.trim()} onClick={() => void record(false)}>Preview</Button>, <Button key="s" type="primary" loading={busy === 'rec'} disabled={!run || !consumer.trim() || !provider.trim()} onClick={() => void record(true)}>Save</Button>]}>
                <Form layout="vertical" size="small">
                    <Form.Item label="API run" required extra="Its requests and answers become the interactions (answers by their shape: fields and types, not values)."><Select value={run} onChange={setRun} aria-label="API run for the contract" options={(data?.runs ?? []).map((r) => ({ value: r.id, label: `${when(r.startedAt)} · ${r.name} · ${r.env} · ${r.requests} requests` }))} /></Form.Item>
                    <Form.Item label="Consumer" required><Input value={consumer} onChange={(e) => setConsumer(e.target.value)} placeholder="shop-web" aria-label="Consumer name" /></Form.Item>
                    <Form.Item label="Provider" required><Input value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="orders-api" aria-label="Provider name" /></Form.Item>
                    <Form.Item label="Provider's base address (optional)" extra="Taken off the paths, so the contract is verified against any environment of the provider."><Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://orders.test.example.com/v1" aria-label="Base address" /></Form.Item>
                </Form>
            </Modal>
        </div>
    );
}
