/**
 * Agents: ready-made workflows (automate a story end to end: story → application code → manual run in
 * the Studio browser → framework test → run → fix; API tests; load tests; healing; page objects), the
 * agent settings (model: GitHub Copilot or the organisation's own; approvals; the framework's QA tools)
 * and the conversations. A workflow starts a conversation in the Copilot panel.
 */
import React from 'react';
import { Alert, App, Button, Card, Checkbox, Col, Collapse, Divider, Empty, Form, Input, InputNumber, Modal, Popconfirm, Radio, Row, Select, Space, Switch, Table, Tabs, Tag, Tooltip, Typography, Upload } from 'antd';
import { ApiOutlined, BugOutlined, DashboardOutlined, DeleteOutlined, ExperimentOutlined, FileSearchOutlined, LayoutOutlined, LockOutlined, MessageOutlined, RocketOutlined, SafetyCertificateOutlined, SettingOutlined } from '@ant-design/icons';
import { AgentProtection } from './AgentProtection';
import { AgentPolicyDef, AgentRecordingDef, AgentSessionInfo, AgentSettingsDef, AgentStatus, api, DataProtectionDef, DlpClassDef, DlpDictionaryDef, DlpLogEventDef, ForwardStatusDef, PlanContext, RecorderDef } from '../api';
import { AccountSetup, RuntimeSetup } from '../components/AgentSetup';
import { CopilotSetup } from '../editor/copilot';
import { ToolServers } from '../components/ToolServers';
import { errText } from '../state';
import { ago } from '../format';
import { useRememberedTab } from '../agents-tabs';
import { navigate, useRoute } from '../route';
import { useUnsaved } from '../unsaved';
import { useKept } from '../kept';
import { agentsApi, AgentStatusView } from '../agents-api';
import { askChangedElsewhere, isChangedElsewhere } from '../components/ChangedElsewhere';

/** The longest model or deployment name (the server says the same). */
const MODEL_MAX = 120;
/** Why an endpoint address is not right (the server checks the same), or null. */
export function endpointProblem(v: string): string | null {
    const t = v.trim();
    if (!t) return 'The endpoint address is needed (https://…).';
    if (t.length > 2000) return 'At most 2000 characters.';
    if (!/^https?:\/\//i.test(t)) return 'A web address starting with http:// or https://, e.g. https://my-resource.openai.azure.com/openai/v1.';
    if (!/^[\x21-\x7e]+$/.test(t)) return 'A web address has no spaces, emoji or other special characters.';
    try { if (!new URL(t).hostname) throw new Error(); } catch { return 'Not a web address: http(s)://host[:port]/path.'; }
    return null;
}

interface Field { key: string; label: string; placeholder?: string; required?: boolean; multiline?: boolean; kind?: 'project' | 'env' | 'seed' }
interface Workflow { key: string; title: string; icon: React.ReactNode; about: string; fields: Field[]; task: (v: Record<string, string>) => string; prompt: (v: Record<string, string>) => string }

const P: Field = { key: 'project', label: 'Project', kind: 'project', required: true };
const E: Field = { key: 'env', label: 'Environment', kind: 'env', required: true };

/** The story as the agent gets it: the work item's text read by the Studio, or what the person wrote. */
const storyText = (v: Record<string, string>) => v.storyContext || (/^#?\d+$/.test((v.story ?? '').trim())
    ? `Azure DevOps work item ${(v.story ?? '').trim().replace('#', '')} (read it, with its acceptance criteria, through the Studio's Azure DevOps calls)` : v.story ?? '');

export const WORKFLOWS: Workflow[] = [
    {
        key: 'plan', title: 'Plan a story first', icon: <FileSearchOutlined />,
        about: 'Writes the test plan for a story as a feature (scenarios per acceptance criterion, worded like the existing steps, in the style of an example feature) and stops for your approval, showing which steps are reused and which are new. Only then writes the new steps, pages and data, runs and fixes.',
        fields: [P, E, { key: 'story', label: 'Story', placeholder: 'Azure DevOps work item number, or the story and its acceptance criteria', required: true, multiline: true },
            { key: 'seed', label: 'Style example', kind: 'seed' },
            { key: 'url', label: 'Application address', placeholder: 'Empty: BASE_URL of the environment' }],
        task: (v) => `Plan, then automate a story in project ${v.project}, environment ${v.env}.`,
        prompt: (v) => `Plan first, then automate this story in project ${v.project}, environment ${v.env}.
Story: ${storyText(v)}
${v.seed ? `Style example: ${v.seed}. Read it first and follow it: its tags, Background, Scenario Outline with JSON test data (runFlag), and how its steps are worded.\n` : ''}Application: ${v.url || `the BASE_URL of ${v.env}`}.

Phase 1, the plan (write only the feature file, no step definitions, pages or data yet):
1. One scenario per acceptance criterion, positive and negative cases; name each after what it checks.
2. Word every step like an existing step where one fits: list the steps with studio_call GET /api/lang/steps, and check the plan with studio_call POST /api/lang/plan {"path": "<the feature>"} — reword new steps that are close to existing ones.
3. Save the feature in the project's feature folder.
4. Call plan_submit with the feature and short notes (what it covers, what it leaves out, questions). Stop and wait: the person approves it, or tells you what to change (then revise and submit again).

Phase 2, only after plan_submit says approved, from the feature as approved:
5. Write only the new steps (reuse the existing ones exactly), the page objects and the JSON test data, following the framework's standards; check the application in the Studio browser where you need locators.
6. Run the feature with tests_run in ${v.env}; fix failures and run again until it passes.
7. Tell me the files you created and anything you could not automate.`,
    },
    {
        key: 'story', title: 'Automate a story end to end', icon: <RocketOutlined />,
        about: 'Reads the story and the application code of the area under test, runs it by hand in the Studio browser, writes the framework test (feature, JSON data, pages, steps), runs it and fixes it until it passes.',
        fields: [P, E, { key: 'story', label: 'Story', placeholder: 'Azure DevOps work item number, or the story and its acceptance criteria', required: true, multiline: true },
            { key: 'url', label: 'Application address', placeholder: 'Empty: BASE_URL of the environment' },
            { key: 'repo', label: 'Application repository', placeholder: 'Clone URL of the application code (optional)' },
            { key: 'area', label: 'Area under test', placeholder: 'e.g. Orders > Create order; src/app/orders' }],
        task: (v) => `Automate a story end to end in project ${v.project}, environment ${v.env}, with the framework's standards.`,
        prompt: (v) => `Automate this story end to end in project ${v.project}, environment ${v.env}.
Story: ${/^\d+$/.test(v.story.trim()) ? `Azure DevOps work item ${v.story.trim()} (read it, with its acceptance criteria, through the Studio's Azure DevOps calls)` : v.story}
${v.area ? `Area under test: ${v.area}\n` : ''}${v.repo ? `Application code: ${v.repo} (get it with app_code_checkout and read the area under test first: routes, pages, fields, validation, API calls).\n` : ''}Application: ${v.url || `the BASE_URL of ${v.env}`}.

1. List the scenarios to automate (one per acceptance criterion, positive and negative) and the test data each needs.
2. For each scenario, run it by hand in the Studio browser: open the application, read each screen (snapshot / scrape), act like a tester and check the expected results with browser_check.
3. Turn each manual run into a test with browser_save_as_test (preview first; name the pages; typed values as data columns, passwords as secrets). Reuse the project's pages and steps.
4. Add the data rows for the other cases to the JSON data files.
5. Run the new features with tests_run in ${v.env}; fix failures (locators, waits, data, steps) and run again until they pass.
6. Tell me what you created (files), what the data covers, and anything you could not automate.`,
    },
    {
        key: 'api', title: 'Generate API tests', icon: <ApiOutlined />,
        about: 'Builds API requests with checks (from an OpenAPI description, a collection or the application code), runs them with the collection runner, and saves them as framework features.',
        fields: [P, E, { key: 'source', label: 'From', placeholder: 'OpenAPI file or address, collection, or endpoints to cover', required: true, multiline: true },
            { key: 'cover', label: 'What to cover', placeholder: 'e.g. happy path, validation errors, authorisation, negative cases' }],
        task: (v) => `Generate API tests in project ${v.project}, environment ${v.env}.`,
        prompt: (v) => `Create API tests in project ${v.project}, environment ${v.env}, from: ${v.source}.
${v.cover ? `Cover: ${v.cover}.\n` : ''}Use the Studio's API workspace (collections, requests with checks and saved values, OpenAPI import) through studio_call, run them with the collection runner, fix what fails, then save them as framework features (the API feature generation) and run those with tests_run. Keep secrets as {env:NAME} / Studio secrets.`,
    },
    {
        key: 'load', title: 'Create a load test', icon: <DashboardOutlined />,
        about: 'Builds a load scenario (user path, test data, users, duration, service levels) from API requests and runs a short check.',
        fields: [P, E, { key: 'journey', label: 'User journey', placeholder: 'e.g. log in, search products, add to cart, check out', required: true, multiline: true },
            { key: 'load', label: 'Load and service levels', placeholder: 'e.g. 50 users for 10 minutes, 95% under 800 ms, errors under 1%' }],
        task: (v) => `Create a load test in project ${v.project}, environment ${v.env}.`,
        prompt: (v) => `Create a load test in project ${v.project}, environment ${v.env} for this journey: ${v.journey}.
${v.load ? `Load and service levels: ${v.load}.\n` : ''}Build or reuse the API collection with the journey's requests (with saved values for correlation), then a load scenario (performance screens: think time, test data source, policy, SLAs) through studio_call. Run a short smoke run with few users first and show me the results before any longer run.`,
    },
    {
        key: 'heal', title: 'Fix failing tests', icon: <BugOutlined />,
        about: 'Runs the failing tests, reads the evidence (errors, screenshots), finds the cause in the application, fixes locators, waits, data or steps, and runs again until they pass.',
        fields: [P, E, { key: 'what', label: 'Which tests', placeholder: 'Features, tags or a run (empty: the last run with failures)' }],
        task: (v) => `Fix failing tests in project ${v.project}, environment ${v.env}.`,
        prompt: (v) => `Fix the failing tests in project ${v.project}, environment ${v.env}${v.what ? `: ${v.what}` : ' (the latest run with failures)'}.
Run them with tests_run, read each failure's evidence, check the application in the Studio browser where needed, decide whether the test or the application is wrong (do not hide real defects), fix the test (locators in page objects, waits, data, steps), and run again until they pass. Tell me each cause and fix, and any defects you found in the application.`,
    },
    {
        key: 'pages', title: 'Explore the application', icon: <LayoutOutlined />,
        about: 'Walks through screens of the application in the Studio browser and builds page objects (elements with stable locators) and steps for them.',
        fields: [P, E, { key: 'screens', label: 'Screens', placeholder: 'e.g. Login, Dashboard, Orders list, Order details', required: true, multiline: true }, { key: 'url', label: 'Application address', placeholder: 'Empty: BASE_URL of the environment' }],
        task: (v) => `Build page objects for project ${v.project}.`,
        prompt: (v) => `Explore these screens of the application in project ${v.project}, environment ${v.env}: ${v.screens}. Start at ${v.url || `the BASE_URL of ${v.env}`}.
For each screen: open it in the Studio browser, read it (snapshot, forms, tables), note stable locators (test ids, labels, roles), and exercise its main controls. Save the walk through as tests with browser_save_as_test (one page per screen) so the page objects and steps follow the framework's standards, then run them.`,
    },
    {
        key: 'free', title: 'Your own task', icon: <ExperimentOutlined />,
        about: 'Anything you would do in the Studio: describe the task.',
        fields: [{ key: 'task', label: 'Task', required: true, multiline: true, placeholder: 'e.g. Add a database check after the order is created in features/orders.feature' }],
        task: (v) => v.task.slice(0, 300),
        prompt: (v) => v.task,
    },
];

/** Workflow forms kept by "Save" when leaving the screen (per workflow, on this computer; gone when started or discarded). */
const DRAFT = 'cs-studio-agents-workflow-drafts';
function readDrafts(): Record<string, Record<string, string>> {
    try { const v = JSON.parse(localStorage.getItem(DRAFT) ?? 'null'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
function writeDraft(workflow: string, values: Record<string, string> | null): void {
    try {
        const all = readDrafts();
        if (values) all[workflow] = values; else delete all[workflow];
        if (Object.keys(all).length) localStorage.setItem(DRAFT, JSON.stringify(all)); else localStorage.removeItem(DRAFT);
    } catch { /* storage off */ }
}

const DP_DEFAULT: DataProtectionDef = { enabled: false, mode: 'redact', classes: { secret: true, financial: true, personal: true, network: true, custom: true }, customTerms: [], internalDomains: [], protectedPaths: ['.env', '.env.*', '*.pem', '*.key', '*.pfx', '*.p12', '*.kdbx', 'id_rsa*', 'id_ed25519*', '*.har', '**/har/**', '**/traces/**', '**/videos/**', '**/.ssh/**', '**/.aws/**', '**/.azure/**', '**/.copilot/**', '**/secrets/**'], purgeRuntimeCopy: true, egress: { control: true, allowHosts: [] }, canaries: true, piiService: '', pinToolServers: true };
const REC_DEFAULT: RecorderDef = { enabled: false, streaming: false, retentionDays: 90, otel: { enabled: false, endpoint: '', captureContent: false }, forward: { enabled: false, url: '', header: '', secret: '' } };
const DP_CLASSES: Array<[DlpClassDef, string, string]> = [
    ['secret', 'Secrets', 'Passwords, keys, tokens, connection-string credentials, and the values of the Studio\'s secrets'],
    ['financial', 'Financial identifiers', 'Card numbers (Luhn-checked), IBANs, ISINs, routing numbers (checked by their check digits)'],
    ['personal', 'Personal data', 'E-mail addresses, phone numbers, US social security numbers'],
    ['network', 'Internal hosts and addresses', 'Host names under your internal domains (and .internal, .local, .corp…), private IP addresses'],
    ['custom', 'Your own terms', 'The words and names listed below (client, product, project names…)'],
];
const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** Extra features of the agents, each switched on or off here: data protection (DLP) and full activity recording. */
function ExtraFeatures({ s, setS, pol, onOpenActivity }: { s: AgentSettingsDef; setS: (v: AgentSettingsDef) => void; pol?: AgentPolicyDef | null; onOpenActivity?: () => void }) {
    const { message } = App.useApp();
    const dp = { ...DP_DEFAULT, ...(s.dataProtection ?? {}), egress: { ...DP_DEFAULT.egress, ...(s.dataProtection?.egress ?? {}) } };
    const rec = { ...REC_DEFAULT, ...(s.recorder ?? {}), otel: { ...REC_DEFAULT.otel, ...(s.recorder?.otel ?? {}) }, forward: { ...REC_DEFAULT.forward, ...(s.recorder?.forward ?? {}) } };
    const [canaries, setCanaries] = React.useState<Array<{ kind: string; value: string }> | null>(null);
    const [dicts, setDicts] = React.useState<DlpDictionaryDef[] | null>(null);
    const [dictForm, setDictForm] = React.useState({ name: '', column: '' });
    const [pins, setPins] = React.useState<Array<{ name: string; pinnedAt: string | null; changed: boolean }> | null>(null);
    const [fwd, setFwd] = React.useState<ForwardStatusDef | null>(null);
    React.useEffect(() => { if (rec.enabled && rec.forward.enabled) agentsApi.forwardStatus().then(setFwd, () => undefined); }, [rec.enabled, rec.forward.enabled]);
    const setDp = (v: Partial<DataProtectionDef>) => setS({ ...s, dataProtection: { ...dp, ...v } });
    const setRec = (v: Partial<RecorderDef>) => setS({ ...s, recorder: { ...rec, ...v } });
    const dpRequired = !!pol?.dataProtection?.required, recRequired = !!pol?.recorder?.required;
    const [log, setLog] = React.useState<DlpLogEventDef[] | null>(null);
    const [recs, setRecs] = React.useState<AgentRecordingDef[] | null>(null);
    const [verified, setVerified] = React.useState<Record<string, string>>({});
    const tags = (value: string[], onChange: (v: string[]) => void, label: string, placeholder: string) => (
        <Select mode="tags" size="small" style={{ width: '100%' }} value={value} onChange={(v: string[]) => onChange(v.map((x) => x.trim()).filter(Boolean))} tokenSeparators={[',']} aria-label={label} placeholder={placeholder} open={false} />);
    return (<>
        <Divider orientation="left" plain style={{ margin: '10px 0 6px' }}><Typography.Text strong style={{ fontSize: 13 }}>Extra features</Typography.Text></Divider>
        <Card size="small" style={{ marginBottom: 8 }} title={<Space><Switch size="small" checked={dp.enabled || dpRequired} disabled={dpRequired} onChange={(v) => setDp({ enabled: v })} aria-label="Data protection" />
            <span>Data protection (DLP)</span>{dpRequired && <Tag bordered={false} color="blue">required by the repository's policy</Tag>}</Space>}
            extra={<Space size={0}><Button size="small" type="link" onClick={() => { agentsApi.dataProtectionLog().then((r) => setLog(r.events), (e) => message.error(errText(e))); }}>What it caught</Button>{onOpenActivity && <Button size="small" type="link" onClick={onOpenActivity}>Protection &amp; activity →</Button>}</Space>}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: (dp.enabled || dpRequired) ? 8 : 0 }}>
                Checks everything agents send to the model — your message, the screen context, attached files, and every tool result (files read, command output, tool servers) — on this computer, before it leaves.
                Protected files cannot be read at all. Values never leave the computer; the log keeps only counts and fingerprints.</Typography.Paragraph>
            {(dp.enabled || dpRequired) && <>
                <Form.Item label="When something is found" style={{ marginBottom: 8 }}>
                    <Radio.Group size="small" value={dp.mode} onChange={(e) => setDp({ mode: e.target.value })}>
                        <Tooltip title="Each value becomes a placeholder such as «HOST_1», the same one every time in the conversation, so the model can still work with it"><Radio value="redact">Replace with placeholders</Radio></Tooltip>
                        <Tooltip title="A message with findings is not sent; a tool result with findings is withheld from the model"><Radio value="block">Block</Radio></Tooltip>
                        <Tooltip title="Sent as is; only recorded (to see what would be caught before switching protection on)"><Radio value="warn">Only record</Radio></Tooltip>
                    </Radio.Group>
                </Form.Item>
                <Form.Item label="Look for" style={{ marginBottom: 8 }}>
                    <Space wrap>{DP_CLASSES.map(([c, label, tip]) => <Tooltip key={c} title={tip}><Checkbox checked={dp.classes[c]} disabled={dpRequired} onChange={(e) => setDp({ classes: { ...dp.classes, [c]: e.target.checked } })}>{label}</Checkbox></Tooltip>)}</Space>
                </Form.Item>
                <Row gutter={12}>
                    <Col xs={24} md={12}><Form.Item label="Your own terms" tooltip="Client, product or project names that must not leave: matched as whole words, any case (press Enter after each)">{tags(dp.customTerms, (v) => setDp({ customTerms: v }), 'Protected terms', 'e.g. a client or project name')}</Form.Item></Col>
                    <Col xs={24} md={12}><Form.Item label="Internal domains" tooltip="Host names under these domains are internal (press Enter after each)">{tags(dp.internalDomains, (v) => setDp({ internalDomains: v }), 'Internal domains', 'e.g. corp.example.com')}</Form.Item></Col>
                    <Col xs={24}><Form.Item label="Protected files (agents may not read or change them)" tooltip="Patterns: *.pem matches the file name anywhere; **/secrets/** a folder anywhere">{tags(dp.protectedPaths, (v) => setDp({ protectedPaths: v }), 'Protected files', '.env, *.har, **/secrets/**')}</Form.Item></Col>
                </Row>
                <Checkbox checked={dp.purgeRuntimeCopy} onChange={(e) => setDp({ purgeRuntimeCopy: e.target.checked })}>
                    Remove the agents runtime's own copy of a conversation when it ends <Tooltip title="The runtime keeps its own log of each conversation, with raw tool output, in your user profile. Removing it keeps raw values off the disk; a conversation reopened later starts its runtime part afresh (its history stays in the Studio)."><Typography.Text type="secondary">(?)</Typography.Text></Tooltip></Checkbox>
                <Divider orientation="left" plain style={{ margin: '10px 0 6px', fontSize: 12 }}>Against leaks by agents</Divider>
                <Space direction="vertical" size={6} style={{ width: '100%' }}>
                    <Checkbox checked={dp.egress.control} disabled={dpRequired} onChange={(e) => setDp({ egress: { ...dp.egress, control: e.target.checked } })}>
                        Ask before an agent sends data out <Tooltip title="Commands that make web requests, transfer files, open remote shells, look up names (DNS carries data), push to a repository or publish a package, and web fetches, to a host not listed below: you are asked, with the full command shown. Where no one can approve (unattended runs, after possible prompt injection) they are refused. Commands run through the Studio's own command tool, whose output — of failed commands too — is checked."><Typography.Text type="secondary">(?)</Typography.Text></Tooltip></Checkbox>
                    {dp.egress.control && <Form.Item label="Hosts agents may reach without asking" tooltip="api.example.com, or *.example.com for all its subdomains; this computer is always allowed" style={{ marginBottom: 4 }}>{tags(dp.egress.allowHosts, (v) => setDp({ egress: { ...dp.egress, allowHosts: v.map((x) => x.toLowerCase()) } }), 'Allowed hosts', 'e.g. *.your-company.com')}</Form.Item>}
                    <Space wrap><Checkbox checked={dp.pinToolServers} disabled={dpRequired} onChange={(e) => setDp({ pinToolServers: e.target.checked })}>
                        Pin tool servers to the configuration you approved <Tooltip title="A tool server whose command, arguments or address changed (a swapped configuration is a known attack) is left out until you approve the change here."><Typography.Text type="secondary">(?)</Typography.Text></Tooltip></Checkbox>
                        {dp.pinToolServers && <Button size="small" type="link" onClick={() => { agentsApi.toolServerPins().then((r) => setPins(r.servers), (e) => message.error(errText(e))); }}>Tool servers</Button>}</Space>
                    <Space wrap><Checkbox checked={dp.canaries} disabled={dpRequired} onChange={(e) => setDp({ canaries: e.target.checked })}>
                        Canary values <Tooltip title="Fake secrets made for you to plant in test data or configuration files. If one ever appears in what goes to the model, it is stopped and raised: something copied data from where you planted it."><Typography.Text type="secondary">(?)</Typography.Text></Tooltip></Checkbox>
                        {dp.canaries && <Button size="small" type="link" onClick={() => { agentsApi.canaries().then((r) => setCanaries(r.canaries), (e) => message.error(errText(e))); }}>Show the values to plant</Button>}</Space>
                </Space>
                <Divider orientation="left" plain style={{ margin: '10px 0 6px', fontSize: 12 }}>More detection</Divider>
                <Row gutter={12}>
                    <Col xs={24} md={14}><Form.Item label="Local PII service (optional)" tooltip="A Microsoft Presidio analyzer (or compatible: POST /analyze) run by your team, for names, places and other entities in free text with a trained model. Plain http only on this computer. Without it, the built-in detectors run (names after a title or naming word, or a common first name)." style={{ marginBottom: 6 }}>
                        <Input size="small" value={dp.piiService} placeholder="http://localhost:5002" onChange={(e) => setDp({ piiService: e.target.value })} aria-label="PII service" /></Form.Item></Col>
                    <Col xs={24} md={10}><Form.Item label="Identifier dictionaries" tooltip="Lists of your identifiers (customer or account numbers, deal or system names) imported from a file: only salted hashes are kept, never the list itself. Found values are replaced like the others (class: Your own terms)." style={{ marginBottom: 6 }}>
                        <Button size="small" onClick={() => { agentsApi.dictionaries().then((r) => setDicts(r.dictionaries), (e) => message.error(errText(e))); }}>Dictionaries…</Button></Form.Item></Col>
                </Row>
            </>}
        </Card>
        <Card size="small" style={{ marginBottom: 8 }} title={<Space><Switch size="small" checked={rec.enabled || recRequired} disabled={recRequired} onChange={(v) => setRec({ enabled: v })} aria-label="Activity recording" />
            <span>Full activity recording</span>{recRequired && <Tag bordered={false} color="blue">required by the repository's policy</Tag>}</Space>}
            extra={<Button size="small" type="link" onClick={() => { agentsApi.recordings().then((r) => setRecs(r.recordings), (e) => message.error(errText(e))); }}>Recordings</Button>}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: (rec.enabled || recRequired) ? 8 : 0 }}>
                Records everything an agent does — prompts as sent, model calls, reasoning, every tool call with its arguments and result, approvals and decisions, errors and usage — including what the runtime itself never saves.
                Values are masked as for the model; each line is chained to the one before (SHA-256), so a changed or removed line shows up.</Typography.Paragraph>
            {(rec.enabled || recRequired) && <Row gutter={12}>
                <Col xs={24} md={12}><Form.Item label="Keep recordings for" style={{ marginBottom: 8 }}><InputNumber size="small" min={1} max={3650} value={rec.retentionDays} onChange={(v) => setRec({ retentionDays: Number(v) || 90 })} addonAfter="days" aria-label="Retention days" /></Form.Item></Col>
                <Col xs={24} md={12}><Form.Item label=" " style={{ marginBottom: 8 }}><Checkbox checked={rec.streaming} onChange={(e) => setRec({ streaming: e.target.checked })}>Also keep streaming pieces (large)</Checkbox></Form.Item></Col>
                <Col xs={24}><Space align="center" style={{ marginBottom: 6 }}><Switch size="small" checked={rec.otel.enabled} onChange={(v) => setRec({ otel: { ...rec.otel, enabled: v } })} aria-label="OpenTelemetry export" /><span>Also send the runtime's OpenTelemetry (gen_ai spans and metrics) to your collector</span></Space></Col>
                <Col xs={24}><Space align="center" style={{ marginBottom: 6 }}><Switch size="small" checked={rec.forward.enabled} onChange={(v) => setRec({ forward: { ...rec.forward, enabled: v } })} aria-label="Forward to SIEM" /><span>Also forward recordings and data-protection decisions to your SIEM or log collector (JSON lines over HTTPS)</span></Space></Col>
                {rec.forward.enabled && <>
                    <Col xs={24} md={12}><Form.Item label="Collector address" style={{ marginBottom: 8 }}><Input size="small" value={rec.forward.url} placeholder="https://siem.example.com/ingest" onChange={(e) => setRec({ forward: { ...rec.forward, url: e.target.value } })} aria-label="Forwarding address" /></Form.Item></Col>
                    <Col xs={12} md={6}><Form.Item label="Header" tooltip="e.g. Authorization or X-Api-Key (optional)" style={{ marginBottom: 8 }}><Input size="small" value={rec.forward.header} placeholder="Authorization" onChange={(e) => setRec({ forward: { ...rec.forward, header: e.target.value } })} aria-label="Forwarding header" /></Form.Item></Col>
                    <Col xs={12} md={6}><Form.Item label="Its value: Studio secret" tooltip="The name of a Studio secret (Secrets screen) holding the header value, e.g. Bearer …" style={{ marginBottom: 8 }}><Input size="small" value={rec.forward.secret} placeholder="SIEM_TOKEN" onChange={(e) => setRec({ forward: { ...rec.forward, secret: e.target.value } })} aria-label="Forwarding secret" /></Form.Item></Col>
                    <Col xs={24} style={{ marginBottom: 8 }}><Space wrap>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>{fwd ? `${fwd.pending} waiting to be sent${fwd.last ? ` · last attempt ${new Date(fwd.last.at).toLocaleTimeString()}: ${fwd.last.error ? fwd.last.error : `${fwd.last.sent} sent${fwd.last.status ? ` (HTTP ${fwd.last.status})` : ''}`}` : ''}` : 'Sent every 15 seconds and when a conversation finishes (after saving).'}</Typography.Text>
                        <Button size="small" onClick={() => { agentsApi.forwardFlush().then((r) => { setFwd(r); if (r.result?.error || (r.result?.status && (r.result.status < 200 || r.result.status >= 300))) message.warning(`Not sent: ${r.result?.error ?? `HTTP ${r.result?.status}`}`); else message.success(`Sent ${r.result?.sent ?? 0}`); }, (e) => message.error(errText(e))); }}>Send now</Button></Space></Col>
                </>}
                {rec.otel.enabled && <>
                    <Col xs={24} md={16}><Form.Item label="Collector address (OTLP/HTTP)" style={{ marginBottom: 8 }}><Input size="small" value={rec.otel.endpoint} placeholder="https://otel.example.com:4318" onChange={(e) => setRec({ otel: { ...rec.otel, endpoint: e.target.value } })} aria-label="Collector address" /></Form.Item></Col>
                    <Col xs={24} md={8}><Form.Item label=" " style={{ marginBottom: 8 }}><Tooltip title="Prompts, responses and tool input/output go into the spans: only for a collector approved for that data"><Checkbox checked={rec.otel.captureContent} onChange={(e) => setRec({ otel: { ...rec.otel, captureContent: e.target.checked } })}>Include content</Checkbox></Tooltip></Form.Item></Col>
                </>}
            </Row>}
        </Card>
        <Modal open={!!log} title="What data protection caught" footer={null} width={860} onCancel={() => setLog(null)}>
            {log && (log.length ? <Table size="small" rowKey={(r, i) => `${r.at}${i}`} dataSource={log} pagination={{ pageSize: 12, size: 'small' }} columns={[
                { title: 'When', dataIndex: 'at', width: 150, render: (v: string) => new Date(v).toLocaleString() },
                { title: 'Where', render: (_: unknown, r: DlpLogEventDef) => <span>{r.path === 'prompt' ? 'Message' : r.path === 'tool-output' ? `Result of ${r.tool}` : r.path === 'tool-input' ? `Call of ${r.tool}` : r.path}</span> },
                { title: 'Action', dataIndex: 'action', width: 90, render: (v: string) => <Tag bordered={false} color={v === 'blocked' || v === 'denied' ? 'red' : v === 'warned' ? 'gold' : 'green'}>{v}</Tag> },
                { title: 'Found', render: (_: unknown, r: DlpLogEventDef) => r.detail ?? r.findings.map((f) => `${f.count} × ${f.kind}`).join(', ') },
            ]} /> : <Empty description="Nothing caught yet." />)}
        </Modal>
        <Modal open={!!recs} title="Activity recordings" footer={null} width={860} onCancel={() => { setRecs(null); setVerified({}); }}>
            {recs && (recs.length ? <Table size="small" rowKey="session" dataSource={recs} pagination={{ pageSize: 10, size: 'small' }} columns={[
                { title: 'Conversation', render: (_: unknown, r: AgentRecordingDef) => <Typography.Text ellipsis={{ tooltip: r.session }} style={{ maxWidth: 300 }}>{r.title ?? r.session}</Typography.Text> },
                { title: 'Events', dataIndex: 'lines', width: 70 },
                { title: 'Size', width: 80, render: (_: unknown, r: AgentRecordingDef) => bytes(r.bytes) },
                { title: 'Updated', width: 150, render: (_: unknown, r: AgentRecordingDef) => new Date(r.updated).toLocaleString() },
                { title: '', width: 210, render: (_: unknown, r: AgentRecordingDef) => <Space>
                    <Button size="small" onClick={() => { agentsApi.verifyRecording(r.session).then((v) => setVerified((m) => ({ ...m, [r.session]: v.ok ? `Intact (${v.lines} events)` : `Broken at event ${v.brokenAt}: ${v.reason}` })), (e) => message.error(errText(e))); }}>Verify</Button>
                    <Button size="small" onClick={() => { agentsApi.downloadRecording(r.session).catch((e) => message.error(errText(e))); }}>Download</Button>
                    {verified[r.session] && <Tag bordered={false} color={verified[r.session].startsWith('Intact') ? 'green' : 'red'}>{verified[r.session]}</Tag>}</Space> },
            ]} /> : <Empty description="No recordings yet: switch recording on and start a conversation." />)}
        </Modal>
        <Modal open={!!canaries} title="Canary values to plant" footer={null} width={720} onCancel={() => setCanaries(null)}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>Put these fake values where real ones would be (a test data file, a configuration file, a database row of test data). They work nowhere. If one ever appears in what an agent sends to the model, it is stopped, and you see an alert in the conversation and the Studio's activity log.</Typography.Paragraph>
            {canaries?.map((c) => <div key={c.value} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}><Tag bordered={false} style={{ width: 130 }}>{c.kind}</Tag><Typography.Text code copyable style={{ fontSize: 12 }}>{c.value}</Typography.Text></div>)}
        </Modal>
        <Modal open={!!pins} title="Tool servers and their approved configuration" footer={null} width={720} onCancel={() => setPins(null)}>
            {pins && (pins.length ? <Table size="small" rowKey="name" pagination={false} dataSource={pins} columns={[
                { title: 'Tool server', dataIndex: 'name' },
                { title: 'State', render: (_: unknown, r: { name: string; pinnedAt: string | null; changed: boolean }) => r.changed ? <Tag color="red" bordered={false}>changed since approved: left out</Tag> : r.pinnedAt ? <Tag color="green" bordered={false}>approved {new Date(r.pinnedAt).toLocaleDateString()}</Tag> : <Tag bordered={false}>approved on its first use</Tag> },
                { title: '', width: 160, render: (_: unknown, r: { name: string; pinnedAt: string | null; changed: boolean }) => r.changed ? <Popconfirm title={`Approve the new configuration of ${r.name}?`} description="Only if you (or your team) changed it on purpose." okText="Approve" onConfirm={() => { agentsApi.approveToolServer(r.name).then((x) => { setPins(x.servers); message.success('Approved.'); }, (e) => message.error(errText(e))); }}><Button size="small">Approve the change</Button></Popconfirm> : null },
            ]} /> : <Empty description="No tool servers (Agents → Tool servers)." />)}
        </Modal>
        <Modal open={!!dicts} title="Identifier dictionaries" footer={null} width={760} onCancel={() => setDicts(null)}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>Import a list of identifiers — one value per line, or a CSV file and the column to use. Only salted hashes of the values are kept on this computer; the file itself is not stored.</Typography.Paragraph>
            <Space wrap style={{ marginBottom: 10 }}>
                <Input size="small" style={{ width: 200 }} placeholder="Name, e.g. Customer numbers" value={dictForm.name} onChange={(e) => setDictForm({ ...dictForm, name: e.target.value })} aria-label="Dictionary name" />
                <Input size="small" style={{ width: 160 }} placeholder="CSV column (optional)" value={dictForm.column} onChange={(e) => setDictForm({ ...dictForm, column: e.target.value })} aria-label="CSV column" />
                <Upload accept=".csv,.txt,.tsv" showUploadList={false} beforeUpload={(f) => {
                    if (!dictForm.name.trim()) { message.warning('Give the dictionary a name first.'); return false; }
                    void f.text().then((text) => agentsApi.importDictionary({ name: dictForm.name.trim(), text, ...(dictForm.column.trim() ? { column: dictForm.column.trim() } : {}) }))
                        .then((d) => { message.success(`Imported ${d.count} values (kept as hashes).`); setDictForm({ name: '', column: '' }); return agentsApi.dictionaries(); })
                        .then((r) => setDicts(r.dictionaries), (e) => message.error(errText(e)));
                    return false;
                }}><Button size="small" type="primary">Import a file…</Button></Upload>
            </Space>
            {dicts && (dicts.length ? <Table size="small" rowKey="name" pagination={false} dataSource={dicts} columns={[
                { title: 'Dictionary', dataIndex: 'name' },
                { title: 'Values', dataIndex: 'count', width: 90 },
                { title: 'Imported', width: 160, render: (_: unknown, r: DlpDictionaryDef) => new Date(r.created).toLocaleString() },
                { title: '', width: 90, render: (_: unknown, r: DlpDictionaryDef) => <Popconfirm title={`Remove ${r.name}?`} okText="Remove" okButtonProps={{ danger: true }} onConfirm={() => { agentsApi.removeDictionary(r.name).then(() => agentsApi.dictionaries()).then((x) => setDicts(x.dictionaries), (e) => message.error(errText(e))); }}><Button size="small" danger type="text">Remove</Button></Popconfirm> },
            ]} /> : <Empty description="No dictionaries yet." />)}
        </Modal>
    </>);
}

function SettingsCard({ status, onSaved, onReload, onOpenActivity }: { status: AgentStatusView | null; onSaved: (s: AgentStatus) => void; onReload: () => void; onOpenActivity?: () => void }) {
    const { message, modal } = App.useApp();
    const [s, setS] = React.useState<AgentSettingsDef | null>(status?.settings ?? null);
    const [keys, setKeys] = React.useState({ providerKey: '', copilotToken: '' });
    const [saving, setSaving] = React.useState(false);
    const [saveErr, setSaveErr] = React.useState<string | null>(null);
    React.useEffect(() => { if (status?.settings) setS(status.settings); }, [status?.settings]);
    const dirty = !!s && !!status?.settings && (JSON.stringify(s) !== JSON.stringify(status.settings) || !!keys.providerKey || !!keys.copilotToken);
    // Opening another screen (or another tab of the browser) asks first, like the agent editor.
    // Save from that question: the same Save as the button (true when saved).
    const saveRef = React.useRef<() => Promise<boolean>>(async () => false);
    useUnsaved('agent-settings', dirty, 'agent settings', { lostOnLeave: true, save: () => saveRef.current(), discard: () => { if (status?.settings) setS(status.settings); setKeys({ providerKey: '', copilotToken: '' }); } });
    if (!s) return null;
    // A model or deployment name: one word (the server says the same).
    const modelText = s.model === 'auto' ? '' : s.model;
    const modelProblem = s.provider !== 'custom' ? null : !modelText.trim() ? 'The model or deployment name is needed.'
        : modelText.trim().length > MODEL_MAX ? `At most ${MODEL_MAX} characters (it has ${modelText.trim().length}).`
            : !/^[\w.:/@-]{1,120}$/.test(modelText.trim()) ? `Up to ${MODEL_MAX} letters, digits and . _ : / @ - (no spaces or emoji).` : null;
    const urlProblem = s.provider !== 'custom' ? null : endpointProblem(s.custom?.baseUrl ?? '');
    const pol = status?.policy;
    const rank = { auto: 0, ask: 1, deny: 2 } as const;
    const ap = (k: keyof AgentSettingsDef['approvals'], label: string, deny = false) => {
        const min = pol?.approvals?.[k];
        const value = min && rank[min] > rank[s.approvals[k]] ? min : s.approvals[k];
        return <Col xs={24} md={12} key={k}><Form.Item label={label} tooltip={min ? `The repository's policy: at least "${min === 'deny' ? 'Never' : 'Ask me'}"` : undefined}><Select size="small" style={{ width: '100%' }} value={value} aria-label={label} onChange={(v) => setS({ ...s, approvals: { ...s.approvals, [k]: v } })}
            options={[{ value: 'ask', label: 'Ask me' }, { value: 'auto', label: 'Allow' }, ...(deny || min === 'deny' ? [{ value: 'deny', label: 'Never' }] : [])].map((o) => ({ ...o, disabled: !!min && rank[o.value as keyof typeof rank] < rank[min] }))} /></Form.Item></Col>;
    };
    const save = async (force = false): Promise<boolean> => {
        if (saving && !force) return false;
        if (modelProblem) { setSaveErr(`Not saved: ${modelProblem}`); return false; }
        if (urlProblem) { setSaveErr(`Not saved: Endpoint: ${urlProblem}`); return false; }
        setSaving(true);
        try {
            onSaved(await agentsApi.saveAgentSettings({ ...s, model: s.model.trim() || s.model, ...(s.custom ? { custom: { ...s.custom, baseUrl: s.custom.baseUrl.trim() } } : {}) }, { ...(keys.providerKey ? { providerKey: keys.providerKey } : {}), ...(keys.copilotToken ? { copilotToken: keys.copilotToken } : {}) }, status?.settingsVersion, force));
            setKeys({ providerKey: '', copilotToken: '' }); setSaveErr(null); message.success('Saved.');
            return true;
        } catch (e) {
            // Saved in another tab meanwhile: reload those settings, or overwrite them with these on purpose.
            if (isChangedElsewhere(e)) {
                return new Promise<boolean>((resolve) => askChangedElsewhere(modal, e, 'The agent settings', {
                    reload: () => { setKeys({ providerKey: '', copilotToken: '' }); setSaveErr(null); onReload(); resolve(false); },
                    overwrite: () => { setSaving(false); return save(true).then(resolve); },
                    keepEditing: () => resolve(false),
                }));
            }
            setSaveErr(`Not saved: ${errText(e)}`);
            return false;
        } finally { setSaving(false); }
    };
    saveRef.current = () => save();
    return (
        <Form layout="vertical" size="small">
            <Form.Item label="Model from">
                <Radio.Group value={s.provider} optionType="button" buttonStyle="solid" onChange={(e) => setS({ ...s, provider: e.target.value, ...(e.target.value === 'custom' && !s.custom ? { custom: { type: 'azure', baseUrl: '' } } : {}) })}>
                    <Tooltip title="Your Copilot licence"><Radio value="copilot">GitHub Copilot</Radio></Tooltip>
                    <Radio value="custom">Our own model endpoint</Radio>
                </Radio.Group>
            </Form.Item>
            {s.provider === 'copilot' ? <Row gutter={12}>
                <Col xs={24} md={12}><Form.Item label="Model"><Select size="small" style={{ width: '100%' }} value={s.model} aria-label="Copilot model" onChange={(m) => setS({ ...s, model: m })} showSearch
                    options={[{ value: 'auto', label: 'Auto (Copilot chooses)' }, ...(status?.models ?? []).map((m) => ({ value: m.id, label: `${m.name}${typeof m.multiplier === 'number' ? ` · ${m.multiplier === 0 ? 'included' : `×${m.multiplier}`}` : ''}`, disabled: m.enabled === false }))]} /></Form.Item></Col>
                <Col xs={24} md={12}><Form.Item label="GitHub token (optional)" tooltip="For automation, instead of signing in: a GitHub token with Copilot access (e.g. a fine-grained token with the Copilot Requests permission), kept in the Studio's secret store">
                    <Input.Password size="small" placeholder={status?.copilotTokenSet ? '(saved)' : 'Not needed when signed in'} value={keys.copilotToken} onChange={(e) => setKeys({ ...keys, copilotToken: e.target.value })} aria-label="GitHub token" autoComplete="new-password" /></Form.Item></Col>
            </Row> : <Row gutter={12}>
                <Col xs={24} md={12}><Form.Item label="Type"><Select size="small" style={{ width: '100%' }} value={s.custom?.type} aria-label="Endpoint type" onChange={(t) => setS({ ...s, custom: { ...(s.custom ?? { baseUrl: '' }), type: t } })}
                    options={[{ value: 'azure', label: 'Azure OpenAI' }, { value: 'openai', label: 'OpenAI-compatible' }, { value: 'anthropic', label: 'Anthropic' }]} /></Form.Item></Col>
                <Col xs={24} md={12}><Form.Item label="Model / deployment" validateStatus={modelProblem ? 'error' : undefined} help={modelProblem ?? undefined}><Input size="small" maxLength={MODEL_MAX} showCount value={modelText} onChange={(e) => setS({ ...s, model: e.target.value })} aria-label="Model or deployment" /></Form.Item></Col>
                <Col xs={24} md={12}><Form.Item label="Endpoint" validateStatus={urlProblem && (s.custom?.baseUrl ?? '') !== '' ? 'error' : undefined} help={urlProblem && (s.custom?.baseUrl ?? '') !== '' ? urlProblem : undefined}><Input size="small" maxLength={2000} placeholder="https://my-resource.openai.azure.com/openai/v1" value={s.custom?.baseUrl} onChange={(e) => setS({ ...s, custom: { ...(s.custom ?? { type: 'azure' }), baseUrl: e.target.value } })} aria-label="Endpoint" /></Form.Item></Col>
                <Col xs={24} md={12}><Form.Item label="API key"><Input.Password size="small" placeholder={status?.providerKeySet ? '(saved)' : 'Kept in the Studio\'s secret store'} value={keys.providerKey} onChange={(e) => setKeys({ ...keys, providerKey: e.target.value })} aria-label="API key" autoComplete="new-password" /></Form.Item></Col>
            </Row>}
            <Typography.Text strong style={{ fontSize: 13 }}>Ask before an agent…</Typography.Text>
            <Row gutter={12} style={{ marginTop: 6 }}>
                {ap('files', 'changes files')}{ap('studio', 'changes in the Studio')}{ap('shell', 'runs commands', true)}{ap('mcp', 'uses MCP tools (your Copilot settings)')}{ap('urls', 'fetches web pages')}
            </Row>
            <ExtraFeatures s={s} setS={setS} pol={pol} onOpenActivity={onOpenActivity} />
            {saveErr && <Alert type="error" showIcon style={{ marginBottom: 8 }} message={saveErr} closable onClose={() => setSaveErr(null)} />}
            <Space><Button type="primary" size="small" loading={saving} disabled={!!modelProblem || !!urlProblem} onClick={() => void save()}>Save</Button>
                {dirty && <><Tag color="gold" bordered={false}>unsaved</Tag><Button size="small" type="link" onClick={() => { setS(status!.settings); setKeys({ providerKey: '', copilotToken: '' }); setSaveErr(null); }}>Discard changes</Button></>}</Space>
        </Form>
    );
}

export function Agents({ openPanel }: { openPanel: (sessionId: string) => void }) {
    const { message } = App.useApp();
    const [status, setStatus] = React.useState<AgentStatusView | null>(null);
    const [meta, setMeta] = React.useState<{ projects: string[]; environments: Record<string, string[]> } | null>(null);
    const [sessions, setSessions] = React.useState<AgentSessionInfo[]>([]);
    // The workflow chosen stays chosen when the person comes back (Back, the menu, a reload of the tab).
    const [open, setOpen] = useKept<string | null>('agents-workflow', null);
    // What was typed, restored from a draft kept by "Save" in the leave question (this browser tab only).
    const [values, setValues] = React.useState<Record<string, string>>(() => (open && readDrafts()[open]) || {});
    const [starting, setStarting] = React.useState(false);
    const [tab, setTab] = useRememberedTab('agents', 'workflows', ['workflows', 'conversations', 'tools', 'setup', 'protection'], 'agents');
    const [sessionsRead, setSessionsRead] = React.useState(false);
    const refresh = React.useCallback(() => { api.agentSessions().then((r) => { setSessions(r.sessions); setSessionsRead(true); }).catch(() => {}); }, []);
    // A conversation's address (#/agents/conversations/<id>): opened in the panel; one that is not there is said
    // ("not found") and the address corrected in place to the list.
    const route = useRoute();
    const convId = route[0] === 'agents' && route[1] === 'conversations' && route[2] ? route[2] : null;
    // A conversation that is there keeps its address (a reload or a copied link opens it again; closing the panel
    // puts the address back to the list).
    React.useEffect(() => {
        if (!convId || !sessionsRead) return;
        if (sessions.some((x) => x.id === convId)) { openPanel(convId); return; }
        message.warning(`Conversation "${convId.slice(0, 80)}" not found: it may have been deleted.`);
        navigate(['agents', 'conversations'], true);
    }, [convId, sessionsRead]); // eslint-disable-line react-hooks/exhaustive-deps
    // Conversations made or deleted elsewhere (the Copilot panel, another tab): the list and its count follow.
    React.useEffect(() => {
        const f = () => refresh();
        window.addEventListener('cs-studio:agent-sessions-changed', f);
        window.addEventListener('focus', f);
        const t = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 5000);
        return () => { window.removeEventListener('cs-studio:agent-sessions-changed', f); window.removeEventListener('focus', f); clearInterval(t); };
    }, [refresh]);
    const reload = React.useCallback(() => { api.agentStatus().then(setStatus).catch((e) => setStatus({ error: errText(e) } as AgentStatus)); }, []);
    React.useEffect(() => {
        reload();
        api.dbConnections().then((r) => setMeta({ projects: r.projects, environments: r.environments })).catch(() => {});
        refresh();
    }, [refresh]);
    const wf = WORKFLOWS.find((w) => w.key === open);
    // What was typed into the workflow's form is not kept when another screen opens: leaving asks first.
    const typed = !!wf && Object.entries(values).some(([k, x]) => k !== 'project' && k !== 'env' && typeof x === 'string' && x.trim() !== '');
    // "Save" keeps what was typed as a draft (in this browser tab): the form shows it again on the way back.
    // What was typed in each workflow's form stays with that card while this screen is open: switching cards neither
    // loses it nor carries it to the other card (it is said once when something typed is kept).
    const perCard = React.useRef<Record<string, Record<string, string>>>({});
    const [draftVer, setDraftVer] = React.useState(0);
    const draftAt = React.useMemo(() => JSON.stringify((open && readDrafts()[open]) || null), [open, draftVer]);
    const unsaved = typed && JSON.stringify(values) !== draftAt;
    const valuesRef = React.useRef(values);
    valuesRef.current = values;
    useUnsaved('agents-workflow-form', unsaved, `the "${wf?.title ?? 'workflow'}" form`, {
        lostOnLeave: true,
        save: async () => {
            if (!open) return false;
            writeDraft(open, valuesRef.current);
            // Kept also for the card when the screen is opened again (in this tab, or after a reload or a new window).
            perCard.current[open] = valuesRef.current;
            setDraftVer((n) => n + 1);
            message.info(`Kept the "${wf?.title ?? 'workflow'}" form as a draft: it is here when you come back.`);
            return true;
        },
        discard: () => { if (open) { writeDraft(open, null); delete perCard.current[open]; } setDraftVer((n) => n + 1); setValues((v) => ({ project: v.project ?? '', env: v.env ?? '' })); },
        // Another tab of this screen (Back or Forward between Workflows, Conversations, Tool servers, Setup): the form stays.
        keeps: (to) => to[0] === 'agents',
    });
    // Plan first: the project's features (style example) and the story read from Azure DevOps.
    // Read for these values only (project | environment | story): a context read for other values is not used.
    const planKey = `${values.project ?? ''}|${values.env ?? ''}|${values.story?.trim() ?? ''}`;
    const [planRead, setPlanCtx] = React.useState<(PlanContext & { key: string }) | null>(null);
    const planCtx = planRead && planRead.key === planKey ? planRead : null;
    React.useEffect(() => {
        if (open !== 'plan' || !values.project) { setPlanCtx(null); return; }
        let live = true;
        const key = planKey;
        const t = setTimeout(() => {
            api.agentPlanContext(values.project!, values.env || undefined, values.story?.trim() || undefined)
                .then((c) => live && setPlanCtx({ ...c, key })).catch(() => live && setPlanCtx(null));
        }, 400);
        return () => { live = false; clearTimeout(t); };
    }, [open, values.project, values.env, values.story]);
    /** The workflow's values with what the Studio read: the work item's text, the default style example. */
    const withContext = (v: Record<string, string>): Record<string, string> => {
        if (open !== 'plan' || !planCtx) return v;
        const st = planCtx.story;
        return {
            ...v, seed: v.seed ?? planCtx.seed ?? '',
            ...(st ? { storyContext: `${st.type} ${st.id}: ${st.title} (${st.state})\n${st.description ? `Description:\n${st.description}\n` : ''}${st.acceptanceCriteria ? `Acceptance criteria:\n${st.acceptanceCriteria}` : 'No acceptance criteria on the work item.'}` } : {}),
        };
    };
    const startingRef = React.useRef(false);
    const start = async () => {
        if (!wf || startingRef.current) return;
        const v: Record<string, string> = { ...withContext(values), env: values.env || (meta?.environments[values.project ?? ''] ?? [])[0] || '' };
        // A work item number not read yet: its text would be missing from the plan.
        if (open === 'plan' && /^\d+$/.test(values.story?.trim() ?? '') && !planCtx) { message.info('Reading the work item: start again in a moment.'); return; }
        const missing = wf.fields.filter((f) => f.required && !v[f.key]?.trim()).map((f) => f.label);
        if (missing.length) { message.warning(`Fill in: ${missing.join(', ')}`); return; }
        setStarting(true); startingRef.current = true;
        try {
            const s = await api.agentCreate(`${wf.title}${v.project ? ` (${v.project})` : ''}`, wf.task(v));
            await api.agentSend(s.id, wf.prompt(v));
            setValues((x) => ({ project: x.project ?? '', env: x.env ?? '' }));
            if (open) { writeDraft(open, null); delete perCard.current[open]; }
            setDraftVer((n) => n + 1);
            openPanel(s.id);
            refresh();
        } catch (e) { message.error(errText(e)); } finally { setStarting(false); startingRef.current = false; }
    };
    const envs = meta?.environments[values.project ?? ''] ?? [];
    const ready = !!status?.auth?.isAuthenticated && !status.error && !status.policyProblems?.length;
    const pick = (key: string) => {
        if (key === open) return;
        if (open) perCard.current[open] = values;
        if (typed && wf) message.info(`Kept what you typed in "${wf.title}": it is there when you choose it again.`);
        const kept = perCard.current[key] ?? readDrafts()[key];
        setOpen(key);
        setValues((v) => ({ ...(kept ?? {}), project: v.project || meta?.projects[0] || '', env: v.env ?? '' }));
    };
    // A workflow kept from before the page was left: its project is filled in again.
    React.useEffect(() => { if (open && meta && !values.project) setValues((v) => ({ ...v, project: v.project || meta.projects[0] || '' })); }, [open, meta]); // eslint-disable-line react-hooks/exhaustive-deps
    const chats = sessions.filter((s) => !s.id.startsWith('mission-'));
    const workflows = (
        <Row gutter={[12, 12]}>
            <Col xs={24} lg={9}>
                <Card size="small" styles={{ body: { padding: 0 } }}>
                    {WORKFLOWS.map((w) => (
                        <div key={w.key} role="button" tabIndex={0} className={`item-row${open === w.key ? ' selected' : ''}`} onClick={() => pick(w.key)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(w.key); } }}>
                            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}><span style={{ color: '#93186C' }}>{w.icon}</span><span style={{ flex: 1, minWidth: 0 }}><Typography.Text strong>{w.title}</Typography.Text>
                                <Typography.Text type="secondary" ellipsis={{ tooltip: { title: w.about, placement: 'right', mouseEnterDelay: 0.4, styles: { root: { pointerEvents: 'none' } } } }} style={{ fontSize: 12, display: 'block' }}>{w.about}</Typography.Text></span></div>
                        </div>))}
                </Card>
            </Col>
            <Col xs={24} lg={15}>
                {!wf ? <Card size="small"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Choose a workflow on the left." /></Card> : <Card size="small" title={<Space>{wf.icon}{wf.title}</Space>}>
                    <Typography.Paragraph type="secondary" ellipsis={{ rows: 1, expandable: true, symbol: 'more' }} style={{ fontSize: 12, marginTop: -4 }}>{wf.about}</Typography.Paragraph>
                    <Form layout="vertical" size="small">
                        <Row gutter={12}>
                            {wf.fields.filter((f) => f.kind).map((f) => <Col key={f.key} xs={24} md={f.kind === 'seed' ? 24 : 12}><Form.Item label={f.label} required={f.required}
                                tooltip={f.kind === 'seed' ? 'A feature whose structure and step wording the plan follows. The default: STUDIO_SEED_FEATURE in the project\'s configuration.' : undefined}>
                                <Select size="small" style={{ width: '100%' }} value={(f.kind === 'seed' ? (values.seed ?? planCtx?.seed) : values[f.key]) || undefined} aria-label={f.label} onChange={(v) => setValues({ ...values, [f.key]: v ?? '', ...(f.kind === 'project' ? { env: '' } : {}) })}
                                    allowClear={f.kind === 'seed'} showSearch={f.kind === 'seed'}
                                    options={(f.kind === 'project' ? meta?.projects ?? [] : f.kind === 'seed' ? planCtx?.features ?? [] : envs).map((x) => ({ value: x, label: f.kind === 'seed' && planCtx ? x.slice(planCtx.folder.length + 1) : x }))}
                                    placeholder={f.kind === 'env' ? envs[0] : f.kind === 'seed' ? 'None' : undefined} /></Form.Item></Col>)}
                        </Row>
                        {wf.fields.filter((f) => !f.kind).map((f) => <Form.Item key={f.key} label={f.label} required={f.required}>
                            {f.multiline ? <Input.TextArea autoSize={{ minRows: 2, maxRows: 8 }} placeholder={f.placeholder} value={values[f.key] ?? ''} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} aria-label={f.label} />
                                : <Input placeholder={f.placeholder} value={values[f.key] ?? ''} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} onPressEnter={() => { if (ready && !starting) void start(); }} aria-label={f.label} />}</Form.Item>)}
                        {wf.key === 'plan' && planCtx?.story && <Alert type="info" showIcon style={{ marginBottom: 10 }}
                            message={<span>{planCtx.story.type} {planCtx.story.id}: <a href={planCtx.story.url} target="_blank" rel="noreferrer noopener">{planCtx.story.title}</a> <Tag bordered={false}>{planCtx.story.state}</Tag></span>}
                            description={planCtx.story.acceptanceCriteria ? <pre className="code-box" style={{ whiteSpace: 'pre-wrap', margin: 0, maxHeight: 180, overflow: 'auto' }}>{planCtx.story.acceptanceCriteria}</pre> : 'No acceptance criteria on the work item: the plan follows its description.'} />}
                        {wf.key === 'plan' && planCtx?.storyError && <Alert type="warning" showIcon style={{ marginBottom: 10 }} message="The work item could not be read here" description={`${planCtx.storyError} The agent will try to read it itself.`} />}
                        <Collapse ghost size="small" items={[{ key: 'p', label: 'What the agent is asked', children: <pre className="code-box" style={{ whiteSpace: 'pre-wrap' }}>{wf.prompt({ ...withContext(values), project: values.project || '<project>', env: values.env || envs[0] || '<env>', story: values.story ?? '', task: values.task ?? '', source: values.source ?? '', journey: values.journey ?? '', screens: values.screens ?? '' })}</pre> }]} />
                        <Tooltip title={ready ? undefined : 'Set up the agents first (Setup & settings tab)'}><Button type="primary" icon={<RocketOutlined />} loading={starting} disabled={!ready} onClick={() => void start()}>Start</Button></Tooltip>
                    </Form>
                </Card>}
            </Col>
        </Row>
    );
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
            {status?.error && <Alert type="error" showIcon message="The agent runtime could not start" description={status.error} />}
            {!!status?.policyProblems?.length && <Alert type="error" showIcon message="Not allowed by this repository's agent policy" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{status.policyProblems.map((p, i) => <li key={i}>{p}</li>)}{status.policy?.note && <li>{status.policy.note}</li>}</ul>} />}
            {status && !status.error && !status.policyProblems?.length && !status.auth?.isAuthenticated && tab !== 'setup' && <Alert type="info" showIcon message="Agents are not set up on this computer yet: install the runtime and sign in to start a workflow." action={<Button size="small" type="primary" onClick={() => setTab('setup')}>Set up</Button>} />}
            <Tabs size="small" activeKey={tab} onChange={setTab} items={[
                { key: 'workflows', icon: <RocketOutlined />, label: <span>Workflows</span>, children: workflows },
                { key: 'conversations', icon: <MessageOutlined />, label: <span>Conversations <Tag bordered={false} style={{ marginInlineEnd: 0 }}>{chats.length}</Tag></span>, children: (
                    <Card size="small" styles={{ body: { padding: 0 } }} extra={null}>
                        {!chats.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ padding: 16 }} description="None yet: start a workflow, or open Copilot from the top bar." /> : chats.map((s) => (
                            <div key={s.id} role="button" tabIndex={0} className="item-row" style={{ display: 'flex', alignItems: 'center', gap: 8 }} onClick={() => { navigate(['agents', 'conversations', s.id], true); openPanel(s.id); }} onKeyDown={(e) => { if (e.key === 'Enter') { navigate(['agents', 'conversations', s.id], true); openPanel(s.id); } }}>
                                <Typography.Text ellipsis={{ tooltip: s.title }} style={{ flex: 1, minWidth: 0 }}>{s.busy && <Tag color="processing" bordered={false}>working</Tag>}{s.title}</Typography.Text>
                                <span className="item-id">{ago(s.createdAt)}</span>
                                <Popconfirm title="Delete this conversation?" okText="Delete" okButtonProps={{ danger: true }} onConfirm={(e) => { e?.stopPropagation(); void api.agentDelete(s.id).then(refresh).catch((x) => message.error(errText(x))); }} onCancel={(e) => e?.stopPropagation()}>
                                    <Button size="small" type="text" icon={<DeleteOutlined />} aria-label="Delete conversation" onClick={(e) => e.stopPropagation()} />
                                </Popconfirm>
                            </div>))}
                    </Card>) },
                { key: 'tools', icon: <ApiOutlined />, label: <span>Tool servers</span>, children: <Card size="small"><ToolServers /></Card> },
                { key: 'protection', icon: <SafetyCertificateOutlined />, label: <span>Protection &amp; activity</span>, children: tab === 'protection' ? <AgentProtection openSettings={() => setTab('setup')} openConversation={(id) => { navigate(['agents', 'conversations', id], true); openPanel(id); }} /> : null },
                { key: 'setup', icon: <SettingOutlined />, label: <span>Setup &amp; settings</span>, children: (
                    <Row gutter={[12, 12]}>
                        <Col xs={24} xl={12}>
                            <Space direction="vertical" style={{ width: '100%' }} size={12}>
                                {status?.settings && <Card size="small" title="Setup">
                                    <Space direction="vertical" style={{ width: '100%' }} size={8}>
                                        <RuntimeSetup status={status} onChange={reload} />
                                        {status.sdk?.installed && !status.error && !status.policyProblems?.length && <AccountSetup status={status} onChange={reload} />}
                                        {status.auth?.isAuthenticated && status.settings.provider === 'copilot' && <Typography.Text type="secondary" style={{ fontSize: 12 }}>Model: GitHub Copilot, {status.settings.model === 'auto' ? 'Auto' : status.settings.model}</Typography.Text>}
                                    </Space>
                                </Card>}
                                <Card size="small" title="Copilot in the editor"><CopilotSetup /></Card>
                                {status?.policy && <Card size="small" title={<Space><LockOutlined />Team policy <Tooltip title="Set by the team in the repository (changed through pull requests); personal settings can be stricter, not looser."><Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>{status.policy.file}</Typography.Text></Tooltip></Space>}>
                                    <Space direction="vertical" size={4} style={{ fontSize: 13 }}>
                                        {status.policy.note && <Typography.Text>{status.policy.note}</Typography.Text>}
                                        {status.policy.enabled === false && <Tag color="red">Agents off</Tag>}
                                        {!!status.policy.providers?.length && <span>Models from: {status.policy.providers.map((p) => <Tag key={p} bordered={false}>{p === 'copilot' ? 'GitHub Copilot' : 'own endpoint'}</Tag>)}</span>}
                                        {!!status.policy.models?.length && <span>Models: {status.policy.models.map((m) => <Tag key={m} bordered={false}>{m}</Tag>)}</span>}
                                        {!!status.policy.customEndpoints?.length && <span>Endpoints: {status.policy.customEndpoints.map((m) => <Tag key={m} bordered={false} className="mono">{m}</Tag>)}</span>}
                                        {!!Object.keys(status.policy.approvals ?? {}).length && <span>Approvals: {Object.entries(status.policy.approvals ?? {}).map(([k, v]) => <Tag key={k} bordered={false}>{k}: {v === 'deny' ? 'never' : 'always ask'}</Tag>)}</span>}
                                        {!!status.policy.blockedAreas?.length && <span>Studio areas agents cannot use: {status.policy.blockedAreas.map((m) => <Tag key={m} bordered={false}>{m}</Tag>)}</span>}
                                        {!!status.policy.blockedTools?.length && <span>Tools agents cannot use: {status.policy.blockedTools.map((m) => <Tag key={m} bordered={false} className="mono">{m}</Tag>)}</span>}
                                        {!!status.policy.allowedHosts?.length && <span>The Studio browser may open: {status.policy.allowedHosts.map((m) => <Tag key={m} bordered={false} className="mono">{m}</Tag>)}</span>}
                                    </Space></Card>}
                            </Space>
                        </Col>
                        <Col xs={24} xl={12}><Card size="small" title="Settings"><SettingsCard status={status} onSaved={setStatus} onReload={reload} onOpenActivity={() => setTab('protection')} /></Card></Col>
                    </Row>) },
            ]} />
        </Space>
    );
}
