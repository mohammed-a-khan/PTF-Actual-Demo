/**
 * Performance: load scenarios (a user path made of an API collection's requests, data, think time,
 * pacing, a load policy and service levels) and their runs: live charts while they run, then
 * transactions, SLAs, comparison with an earlier run, and a JUnit file for pipelines.
 */
import React from 'react';
import { DataSourceEditor } from '../components/DataSourceEditor';
import { Alert, App, Button, Checkbox, Col, Collapse, Dropdown, Empty, Form, Input, InputNumber, Modal, Progress, Row, Segmented, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography, Upload } from 'antd';
import { RobotOutlined, SafetyCertificateOutlined, ApiOutlined, ArrowDownOutlined, ArrowUpOutlined, CaretRightOutlined, CheckCircleFilled, CloseCircleFilled, DashboardOutlined, DeleteOutlined, EditOutlined, ExperimentOutlined, DownloadOutlined, ImportOutlined, PlusOutlined, QuestionCircleOutlined, SaveOutlined, StopOutlined } from '@ant-design/icons';
import { saveProtocolScenario } from '../protocolScenario';
import { api, ApiCollectionDef, ApiCollectionInfo, BrowserActionDef, BrowserPathDef, BrowserPathInfo, LoadErrorSample, LoadMonitorDef, LoadPolicyDef, LoadProvisionDef, LoadPopulationDef, LoadRunDetailDef, LoadRunInfoDef, LoadPhases, LoadScenarioDef, LoadSla, LoadSlaLevels, LoadSlaProfileInfo, LoadTx, LoadWanDef, LoadAnalysisDef, LoadRangeTx, LoadTeamRunDef, LoadGeneratorDef, LoadGeneratorHealth, LoadScheduleDef, LoadInsightsDef, LoadExplainDef, LoadCompareDef, BrowserPathMade, RecordingInfo, CatalogFeature } from '../api';
import { useUnsaved } from '../unsaved';
import { errText } from '../state';
import { navigate, useRoute } from '../route';
import { askCopilot, useAgentContext } from '../agentContext';
import { diffFields, useOutsideChange } from '../outsideChange';
import { OutsideChangeBanner, OutsideConflictBanner } from '../components/OutsideChangeBanner';
import { Split } from '../components/Split';
import { progressLine } from '../runProgress';
import { LineChart } from '../components/LineChart';
import { curveFromCsv, curveProblems, policyCurve, validPolicy } from '../../../src/load/policy';
import { changeVerdict, labelOf, sameNameLabels, type ChangeKind } from '../../../src/load/labels';
import { ago } from '../format';
import { LogicEditor } from '../components/LogicEditor';
import { BaselineNote, CheckUserPath, RequestEditor } from '../components/UserPathTools';
import { BASELINES, baselineSettings, type BaselineKind } from '../../../src/load/baselines';
import { slug } from '../../../src/api/model';
import { RecordPathModal } from '../components/RecordPathModal';
import { DbStatement, dbUsersCollection } from '../loadDb';
import { askChangedElsewhere, askUnsaved, FieldProblems, isChangedElsewhere, nameProblem, NumField, SectionTitle, splitTab, useEscapeCloses, useFieldProblems, useInFlight, useNestedFieldProblems, useRouteTab, verdictWords, versionOf, withBase } from '../apiperf-ui';

const C = { users: '#8250df', rps: '#0969da', avg: '#1a7f37', p95: '#bf8700', errors: '#cf222e' };
const dur = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min${s % 60 ? ` ${Math.round(s % 60)} s` : ''}` : `${Math.round(s)} s`);
const ms = (v: number) => (v >= 10_000 ? `${(v / 1000).toFixed(1)} s` : `${v} ms`);
const loadPref = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) as T : d; } catch { return d; } };
const savePref = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };

/** A new scenario: the industry-standard baseline of its kind of users applied (src/load/baselines.ts). */
function newScenario(name: string, collection: string, kind: BaselineKind = 'api'): LoadScenarioDef {
    return { format: 'cs-studio-load/1', name, collection, requests: [], ...baselineSettings(kind) } as LoadScenarioDef;
}
/** Which kind of users a scenario is (for its baseline). */
const kindOf = (sc: LoadScenarioDef): BaselineKind => sc.baseline?.kind ?? (sc.browserPath ? 'browser' : 'api');
type Req = { id: string; name: string; method: string; recordedThinkMs?: number };
/** A recorded browser step in words. */
const VERB: Record<string, string> = { click: 'Click', fill: 'Fill', type: 'Fill', select: 'Select', navigate: 'Open', check: 'Check', uncheck: 'Uncheck', hover: 'Hover', press: 'Press', assertion: 'Check', validation: 'Check', verify: 'Check', wait: 'Wait', conditional: 'If', dialog_accept: 'Accept the next dialog', dialog_dismiss: 'Dismiss the next dialog' };
/** A recorded browser step in words (as in the results: src/load/browserPath.ts actionLabel). */
/** The New scenario dialog: browser users (a saved path, pages to visit, or a recording) or API requests. */
/**
 * "Run it once" for a BDD scenario: starting (the click, before the run exists), running (with the time it has taken
 * and the run's latest line), blocked (another test run is going), then passed / failed / stopped / error.
 */
type BddTrace = { id: string; state: 'starting' | 'running' | 'blocked' | 'passed' | 'failed' | 'stopped' | 'error' | string; error?: string; startedAt?: number; last?: string; busy?: { id: string; what: string } };


type NewForm = { name: string; kind: 'api' | 'browser' | 'db'; coll?: string; bpath?: string; bsrc: 'saved' | 'pages' | 'recording' | 'bdd'; pages: string; rec?: string; /** A BDD scenario: its feature, its name, the traced run of it. */ feature?: string; scenario?: string; bddRun?: BddTrace; signIn: number | null; dbAlias?: string; stmts: DbStatement[] };
const NEW_STMT: DbStatement = { name: '', sql: '', contains: '' };
const stepText = (a: BrowserActionDef): string => a.description || `${VERB[a.type] ?? a.type} ${a.semanticOverride || (a.element?.text?.trim() ? `"${a.element.text.trim()}"` : '') || a.selector || a.url || a.key || ''}`.trim();
const flatRequests = (c: ApiCollectionDef): Req[] => {
    const out: Req[] = [];
    const walk = (items: ApiCollectionDef['items']) => { for (const it of items) { if (it.kind === 'folder') walk(it.items); else out.push({ id: it.id, name: it.name, method: it.method, ...(it.recordedThinkMs !== undefined ? { recordedThinkMs: it.recordedThinkMs } : {}) }); } };
    walk(c.items);
    return out;
};

// ---------------------------------------------------------------- editors

/** Web Vitals of every page together (worst page decides; CLS is measured ×1000). */
const CWV_TARGETS = [
    { value: 'cwv:lcp:*', label: 'Every page: Largest Contentful Paint (LCP)' }, { value: 'cwv:inp:*', label: 'Every page: Interaction to Next Paint (INP)' },
    { value: 'cwv:cls:*', label: 'Every page: Cumulative Layout Shift (CLS ×1000)' }, { value: 'cwv:fcp:*', label: 'Every page: First Contentful Paint (FCP)' },
    { value: 'cwv:ttfb:*', label: 'Every page: Time to First Byte (TTFB)' },
];
/** Where the scenario is stored (or will be when saved). */
const storedIn = (file: string | null, sc: LoadScenarioDef) => (file ? `Stored in ${file}` : `Not saved yet — Save writes test/${(sc.browserPath ?? sc.collection).split('/')[1] ?? '…'}/load/${slug(sc.name || 'scenario')}.load.json`);

/** Another user path of the scenario: what it runs and its share of the users. */
function PopulationRow({ p, index, onChange, onRemove, collections, browserPaths, onReqs }: { p: LoadPopulationDef; index: number; onChange: (p: LoadPopulationDef) => void; onRemove: () => void; collections: ApiCollectionInfo[]; browserPaths: BrowserPathInfo[]; onReqs: (i: number, r: Req[]) => void }) {
    const [reqs, setReqs] = React.useState<Req[] | null>(null);
    React.useEffect(() => {
        setReqs(null);
        if (p.collection && !p.browserPath) api.apiCollection(p.collection).then((r) => { const l = flatRequests(r.collection); setReqs(l); onReqs(index, l); }).catch(() => setReqs([]));
        else onReqs(index, []);
    }, [p.collection, p.browserPath]); // eslint-disable-line react-hooks/exhaustive-deps
    const browser = p.browserPath !== undefined;
    return (
        <div className="pop-row">
            <Input size="small" style={{ width: 160 }} value={p.name} onChange={(e) => onChange({ ...p, name: e.target.value })} placeholder="Name, e.g. Buyers" aria-label="User path name" />
            <Segmented size="small" value={browser ? 'browser' : 'api'} onChange={(k) => onChange(k === 'browser' ? { name: p.name, share: p.share, requests: [], browserPath: browserPaths[0]?.file ?? '' } : { name: p.name, share: p.share, requests: [], collection: collections[0]?.file ?? '' })}
                options={[{ value: 'api', label: 'API', disabled: !collections.length }, { value: 'browser', label: 'Browser', disabled: !browserPaths.length }]} />
            {browser
                ? <Select size="small" style={{ width: 260 }} value={p.browserPath || undefined} onChange={(v) => onChange({ ...p, browserPath: v })} aria-label="Browser path" options={browserPaths.map((b) => ({ value: b.file, label: `${b.name} (${b.actions} steps)` }))} />
                : <Select showSearch optionFilterProp="label" size="small" style={{ width: 260 }} value={p.collection || undefined} onChange={(v) => onChange({ ...p, collection: v, requests: [] })} aria-label="Collection" options={collections.map((c) => ({ value: c.file, label: `${c.name} (${c.requests})` }))} />}
            {!browser && <Select size="small" mode="multiple" maxTagCount="responsive" style={{ width: 260 }} placeholder="All requests, in order" value={p.requests} loading={reqs === null} onChange={(v) => onChange({ ...p, requests: (reqs ?? []).map((r) => r.id).filter((id) => v.includes(id)) })} aria-label="Requests"
                options={(reqs ?? []).map((r, i) => ({ value: r.id, label: `${i + 1}. ${r.method} ${r.name}` }))} />}
            {!p.policy && <NumField size="small" min={1} max={99} value={p.share} onChange={(v) => v !== undefined && onChange({ ...p, share: v })} addonAfter="% of users" width={150} label="Share of users" />}
            <Tooltip title="Its own users over time (and start / stop), instead of a share of the scenario's"><Checkbox checked={!!p.policy} onChange={(e) => onChange({ ...p, policy: e.target.checked ? { type: 'constant', users: 5, duration: 300 } : undefined })}>Own load</Checkbox></Tooltip>
            <Button size="small" type="text" icon={<DeleteOutlined />} onClick={onRemove} aria-label="Remove user path" />
            {p.policy && <div style={{ width: '100%', paddingInlineStart: 12, borderInlineStart: '2px solid var(--panel-border)' }}>
                <Space wrap style={{ marginBottom: 6 }}>
                    <NumField size="small" min={0} max={604800} optional value={p.startDelay} placeholder="0" addonBefore="Start after" addonAfter="s" onChange={(v) => onChange({ ...p, startDelay: v })} width={180} label="Start after" />
                    <NumField size="small" min={1} max={604800} optional value={p.stopAfter} placeholder="the end" addonBefore="Stop at" addonAfter="s" onChange={(v) => onChange({ ...p, stopAfter: v })} width={190} label="Stop at" />
                </Space>
                <PolicyEditor p={p.policy} onChange={(policy) => onChange({ ...p, policy })} />
            </div>}
            <div style={{ width: '100%' }}><WanEditor value={p.wan} onChange={(wan) => onChange({ ...p, wan })} /></div>
        </div>
    );
}

/** Network emulation of a kind of user: a slower, farther network (mobile, another continent) that loses packets. */
/** How network emulation is done (said where it is set). */
const WAN_HELP = 'A slower, farther network (mobile, another continent) for every user of the main path. API users: the load engine adds the latency to each round trip, the time the bytes take at that bandwidth, and resends for lost packets (around each request, not in the computer\'s network stack). Browser users (Chromium only): the browser itself applies the latency and bandwidth to every request of the page; lost packets as resends.';
function WanEditor({ value, onChange }: { value?: LoadWanDef; onChange: (w: LoadWanDef | undefined) => void }) {
    const set = (x: Partial<LoadWanDef>) => { const n = Object.fromEntries(Object.entries({ ...(value ?? {}), ...x }).filter(([, v]) => v !== undefined && v !== null && v !== 0)); onChange(Object.keys(n).length ? n : undefined); };
    const preset = (w: LoadWanDef | undefined) => () => onChange(w);
    return (
        <Space wrap size={4}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>Network</Typography.Text>
            <NumField size="small" min={0} max={600000} optional value={value?.latencyMs} placeholder="0" addonBefore="+" addonAfter="ms" onChange={(v) => set({ latencyMs: v })} width={150} label="Added latency" />
            <NumField size="small" min={0} max={10000000} optional value={value?.bandwidthKbps} placeholder="no limit" addonAfter="kbit/s" onChange={(v) => set({ bandwidthKbps: v })} width={170} label="Bandwidth" />
            <Tooltip title="Lost packets are sent again, as TCP does: requests get slower (200 ms for a loss, doubled for each further loss of the same packet); only a packet lost 6 times in a row fails the request."><span><NumField size="small" min={0} max={100} decimals={2} optional value={value?.lossPercent} placeholder="0" addonAfter="% lost" onChange={(v) => set({ lossPercent: v })} width={140} label="Packets lost" /></span></Tooltip>
            <Button size="small" type="link" onClick={preset({ latencyMs: 150, bandwidthKbps: 1600, lossPercent: 1 })}>3G</Button>
            <Button size="small" type="link" onClick={preset({ latencyMs: 50, bandwidthKbps: 12000 })}>4G</Button>
            <Button size="small" type="link" onClick={preset({ latencyMs: 120 })}>Other continent</Button>
            {value && <Button size="small" type="link" onClick={preset(undefined)}>None</Button>}
        </Space>
    );
}

function PolicyEditor({ p, onChange }: { p: LoadPolicyDef; onChange: (p: LoadPolicyDef) => void }) {
    // Users and seconds are whole numbers (rates may have decimals): what is typed stays, with the reason under it.
    // Changing "Run for" (or a ramp) keeps ramp-up + ramp-down within the run: the field just changed is kept, the
    // other shrinks to fit, so the dependent fields adjust instead of showing an "out of range" error.
    const apply = (key: keyof LoadPolicyDef, v: number | undefined) => {
        const next = { ...p, [key]: v } as LoadPolicyDef;
        const dur = next.duration ?? 0;
        let up = next.rampUp ?? 0, down = next.rampDown ?? 0;
        if ((next.rampUp !== undefined || next.rampDown !== undefined) && up + down > dur) {
            if (key === 'rampUp') down = Math.max(0, dur - up);
            else if (key === 'rampDown') up = Math.max(0, dur - down);
            else { if (up > dur) up = dur; down = Math.max(0, Math.min(down, dur - up)); }
            if (next.rampUp !== undefined) next.rampUp = up;
            if (next.rampDown !== undefined) next.rampDown = down;
        }
        onChange(next);
    };
    const num = (label: string, key: keyof LoadPolicyDef, o: { min?: number; max?: number; suffix?: string; tip?: string; decimals?: number; required?: boolean } = {}) => (
        <Form.Item label={label} tooltip={o.tip} className="field">
            <NumField size="small" min={o.min ?? 0} max={o.max ?? (o.suffix === 's' ? 604800 : 100000)} decimals={o.decimals} optional={!o.required} value={p[key] as number | undefined} onChange={(v) => apply(key, v)} width={130} label={label} addonAfter={o.suffix} />
        </Form.Item>
    );
    const err = validPolicy(p);
    const curve = err ? [] : policyCurve(p);
    // A number in error is said under its field: the same reason is not repeated below.
    const fields = useNestedFieldProblems();
    const shape: Record<LoadPolicyDef['type'], string> = { constant: 'Constant', ramp: 'Ramp up / down', steps: 'Steps', peaks: 'Peaks', wave: 'Wave', arrival: 'Arrival rate', custom: 'Custom curve' };
    const arrival = p.type === 'arrival';
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={8}>
            <Segmented size="small" className="ap-seg-wrap" style={{ maxWidth: '100%' }} value={p.type} onChange={(t) => onChange({ ...p, type: t as LoadPolicyDef['type'], ...(t === 'constant' ? { rampUp: undefined, rampDown: undefined, startUsers: undefined } : {}), ...(t === 'arrival' && !p.rate ? { rate: 10 } : {}), ...(t === 'custom' && !p.points?.length ? { points: [{ t: 0, users: 0 }, { t: Math.round(p.duration / 3), users: p.users }, { t: Math.round((2 * p.duration) / 3), users: p.users }, { t: p.duration, users: 0 }] } : {}) })} options={Object.entries(shape).map(([value, label]) => ({ value, label }))} />
            <FieldProblems value={fields.report}><Form layout="vertical" size="small" className="field-row ap-field-top">
                {p.type !== 'custom' && num('Run for', 'duration', { min: 1, suffix: 's', required: true })}
                {arrival && num('Rate', 'rate', { min: 0.1, max: 10000, suffix: '/ s', decimals: 2, required: true, tip: 'Iterations started per second, however long each takes (open model)' })}
                {p.type !== 'custom' && num(arrival ? 'Most users' : p.type === 'peaks' ? 'Base users' : p.type === 'steps' ? 'Up to users' : p.type === 'wave' ? 'Middle users' : 'Users', 'users', { min: 1, required: true, ...(arrival ? { tip: 'Users at most at once: an iteration due when all are busy is dropped (the system cannot keep the rate)' } : {}) })}
                {p.type !== 'custom' && p.type !== 'constant' && num('Ramp up', 'rampUp', { suffix: 's', tip: arrival ? 'Seconds to reach the rate at the start' : 'Seconds to reach the users at the start' })}
                {p.type !== 'custom' && p.type !== 'constant' && num('Ramp down', 'rampDown', { suffix: 's', tip: 'Seconds to go back to 0 at the end' })}
                {arrival && num('Start rate', 'startRate', { suffix: '/ s', max: 10000, decimals: 2, tip: 'The rate at the start of the ramp-up' })}
                {(p.type === 'ramp' || p.type === 'steps' || p.type === 'wave') && num('Start with', 'startUsers', { tip: 'Users at the very start' })}
                {p.type === 'steps' && <>{num('Add', 'stepUsers', { min: 1, suffix: 'users' })}{num('Every', 'stepEvery', { min: 1, suffix: 's' })}</>}
                {p.type === 'peaks' && <>{num('Peak users', 'peakUsers', { min: 1 })}{num('Every', 'peakEvery', { min: 1, suffix: 's' })}{num('For', 'peakLength', { min: 1, suffix: 's' })}</>}
                {p.type === 'wave' && <>{num('Plus/minus', 'amplitude', { suffix: 'users' })}{num('Period', 'period', { min: 1, suffix: 's' })}</>}
            </Form></FieldProblems>
            {p.type === 'custom' && <Space direction="vertical" style={{ width: '100%' }}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>Users at given seconds, one point per line ("second,users"), straight lines between: paste a CSV (from production traffic, a spreadsheet) or type it.</Typography.Text>
                <CurveInput initial={(p.points ?? []).map((x) => `${x.t},${x.users}`).join('\n')}
                    onPoints={(pts) => onChange({ ...p, points: pts, users: Math.max(1, ...pts.map((x) => x.users)), duration: Math.max(1, pts.at(-1)?.t ?? 1), rampUp: 0, rampDown: 0 })} />
            </Space>}
            {err ? (fields.problem ? null : <Alert type="warning" showIcon message={err} />) : arrival
                ? <LineChart height={120} x={curve.map((c) => c.t)} series={[{ name: 'Iterations per second', color: C.users, values: curve.map((c) => c.rate ?? 0), area: true }]} />
                : <LineChart height={120} x={curve.map((c) => c.t)} series={[{ name: 'Users', color: C.users, values: curve.map((c) => c.users), area: true }]} />}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{err ? '' : arrival
                ? `${p.rate} new iterations per second for ${dur(p.duration)}, by up to ${p.users} user${p.users === 1 ? '' : 's'} at once: a slower system does not get fewer requests. Iterations that find every user busy are counted as dropped.`
                : (() => { const n = Math.max(...curve.map((c) => c.users)); return `Up to ${n} virtual user${n === 1 ? '' : 's'} for ${dur(p.duration)}. ${n === 1 ? 'It runs' : 'Each one runs'} the user path again and again.`; })()}</Typography.Text>
        </Space>
    );
}

const dataLabel = (d: NonNullable<LoadScenarioDef['data']>) => d.source ? (d.source.kind === 'file' ? d.source.file : d.source.kind === 'query' ? `${d.source.connection} query` : d.source.kind === 'procedure' ? `${d.source.connection} ${d.source.procedure}` : d.source.kind === 'api' ? 'API response' : 'generated') : d.file;

function ScenarioEditor({ sc, onChange, reqs, collections, onCollection, browserPaths, bpath, project, env, routeBase, onEditRequest, onCheck }: { onEditRequest?: (id: string) => void; onCheck?: () => void; /** #/perf/<file>: its tab is added (null: not saved yet). */ routeBase: string[] | null; project: string; env?: string; sc: LoadScenarioDef; onChange: (s: LoadScenarioDef) => void; reqs: Req[] | null; collections: ApiCollectionInfo[]; onCollection: (file: string) => void; browserPaths: BrowserPathInfo[]; bpath: BrowserPathDef | null }) {
    const set = (patch: Partial<LoadScenarioDef>) => onChange({ ...sc, ...patch });
    const pops = sc.populations ?? [];
    const [popReqs, setPopReqs] = React.useState<Record<number, Req[]>>({});
    const onPopReqs = React.useCallback((i: number, r: Req[]) => setPopReqs((x) => ({ ...x, [i]: r })), []);
    const setPops = (next: LoadPopulationDef[]) => set({ populations: next.length ? next : undefined, ...(next.length ? {} : { mainName: undefined }) });
    const mainShare = 100 - pops.reduce((n, p) => n + (p.share || 0), 0);
    const mainName = sc.mainName?.trim() || 'Main';
    // Service levels can target a request of any user path (ids of other paths: p<n>:<request id>).
    // Requests sharing a name are numbered in collection order, as in the results.
    const reqLabels = sameNameLabels(reqs ?? []);
    const slaTargets = [{ value: '*', label: 'All requests together' },
        ...(reqs ?? []).map((r) => ({ value: r.id, label: pops.length ? `${mainName} › ${labelOf(reqLabels, r)}` : labelOf(reqLabels, r) })),
        ...pops.flatMap((p, i) => (popReqs[i] ?? []).filter((r) => !p.requests.length || p.requests.includes(r.id)).map((r) => ({ value: `p${i + 1}:${r.id}`, label: `${p.name || `Path ${i + 2}`} › ${r.name}` }))),
        ...(sc.browserPath ? CWV_TARGETS : [])];
    for (const x of sc.slas) if (!slaTargets.some((t) => t.value === x.target)) slaTargets.push({ value: x.target, label: x.target });
    const chosen = sc.requests.length ? sc.requests : (reqs ?? []).map((r) => r.id);
    const toggle = (id: string, on: boolean) => {
        const all = (reqs ?? []).map((r) => r.id);
        const next = on ? all.filter((x) => chosen.includes(x) || x === id) : chosen.filter((x) => x !== id);
        set({ requests: next.length === all.length ? [] : next });
    };
    // A service level changed from the baseline no longer carries the baseline's basis.
    const levelsOf = (x: LoadSla) => JSON.stringify({ ...x, target: 0, per: 0, basis: 0 });
    const setSla = (i: number, s: LoadSla) => set({ slas: sc.slas.map((x, j) => (j === i ? (s.basis && levelsOf(s) !== levelsOf(x) ? { ...s, basis: undefined } : s) : x)) });
    const [tab, setTab] = useRouteTab('perf-scenario', 'path', ['path', 'load', 'sla', 'monitors', 'advanced'], routeBase);
    const tag = (n: number | string | undefined, color?: string) => (n ? <Tag bordered={false} color={color} style={{ marginInlineStart: 4 }}>{n}</Tag> : null);
    const advancedCount = [sc.iterationsPerUser, sc.workers, sc.wan, sc.provision, sc.generators?.length, sc.apm].filter(Boolean).length;
    const policyErr = validPolicy(sc.policy);
    const userPath = (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
            {sc.browserPath ? <div>
                <SectionTitle help="Each virtual user is a real browser: it opens the start page, signs in once with its own session, then repeats the recorded steps. Each step is a transaction in the results. About 50–200 browser users fit on one computer.">Browser path</SectionTitle>
                <Select style={{ width: '100%', maxWidth: 520 }} value={sc.browserPath} onChange={(v) => set({ browserPath: v })} aria-label="Browser path"
                    options={browserPaths.map((b) => ({ value: b.file, label: `${b.name} (${b.actions} steps)` }))} />
                {bpath === null ? <Spin size="small" /> : <div className="tx-list" style={{ marginTop: 8 }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>Start page: <span className="mono">{bpath.startUrl}</span> · {bpath.browser}</Typography.Text>
                    {bpath.signIn.length > 0 && <Typography.Text type="secondary" style={{ fontSize: 12 }}>Sign in ({bpath.signIn.length} steps, once per user): {bpath.signIn.map(stepText).join(' → ')}</Typography.Text>}
                    {bpath.actions.map((a, i) => <span key={i}><span className="item-id">{i + 1}.</span> {stepText(a)}</span>)}
                </div>}
                <Checkbox style={{ marginTop: 8 }} checked={!!sc.showBrowsers} onChange={(e) => set({ showBrowsers: e.target.checked || undefined })}>Show the browsers while it runs (a few users only)</Checkbox>
            </div> : <div>
                <SectionTitle help="The requests of an API collection, in order, with their checks and saved values (each user logs in with its own token, etc.). Each request is a transaction in the results.">API collection</SectionTitle>
                <Select style={{ width: '100%', maxWidth: 520 }} value={sc.collection} onChange={(v) => { onCollection(v); set({ collection: v, requests: [], slas: sc.slas.filter((s) => s.target === '*') }); }} aria-label="API collection"
                    options={collections.map((c) => ({ value: c.file, label: `${c.name} (${c.requests} request${c.requests === 1 ? '' : 's'})` }))} />
                {reqs === null ? <div><Spin size="small" /></div> : <div className="tx-list" style={{ marginTop: 8 }}>{reqs.map((r, i) => (
                    <div key={r.id} className="up-req-row">
                        <Checkbox checked={chosen.includes(r.id)} onChange={(e) => toggle(r.id, e.target.checked)}>
                            <span className="item-id">{i + 1}.</span> <b style={{ fontSize: 11, fontFamily: 'var(--mono)' }}>{r.method}</b> {r.name}
                        </Checkbox>
                        {onEditRequest && <Tooltip title="Edit the request: what it sends, its validations, values saved for later requests, test data it uses"><Button size="small" type="text" icon={<EditOutlined />} onClick={() => onEditRequest(r.id)} aria-label={`Edit ${r.name}`}>Edit</Button></Tooltip>}
                    </div>))}</div>}
                {reqs !== null && reqs.length > 0 && <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
                    The requests are stored in <span className="mono">{sc.collection}</span>; edits there apply to every scenario using that collection.{onCheck && <> <Button size="small" type="link" icon={<ExperimentOutlined />} onClick={onCheck} style={{ paddingInline: 4 }}>Check user path</Button></>}
                </Typography.Text>}
            </div>}
            <Form layout="vertical" size="small" className="ap-form" style={{ maxWidth: 720 }}>
                <Row gutter={16}>
                    <Col xs={12} md={8}><Form.Item label="Think time from" tooltip="Pause after each step, chosen at random between the two values"><NumField min={0} max={600000} value={sc.thinkTime.min} onChange={(v) => v !== undefined && set({ thinkTime: { ...sc.thinkTime, min: v } })} label="Think time from" addonAfter="ms" /></Form.Item></Col>
                    <Col xs={12} md={8}><Form.Item label="Think time to"><NumField min={Math.min(sc.thinkTime.min, 600000)} max={600000} value={sc.thinkTime.max} onChange={(v) => v !== undefined && set({ thinkTime: { ...sc.thinkTime, max: v } })} label="Think time to" addonAfter="ms" /></Form.Item></Col>
                    <Col xs={12} md={8}><Form.Item label="Pacing" tooltip="Minimum time one pass through the steps takes; 0: none"><NumField min={0} max={3600000} value={sc.pacing} onChange={(v) => v !== undefined && set({ pacing: v })} label="Pacing" addonAfter="ms" /></Form.Item></Col>
                </Row>
            </Form>
            <div>
                <SectionTitle help={pops.length ? 'Each user takes one path; the shares say how many users take each.' : 'All users take the path above. Add another path to mix kinds of users (for example 70% browse, 30% buy).'}
                    extra={<Button size="small" icon={<PlusOutlined />} disabled={pops.length >= 10 || mainShare <= 10} onClick={() => setPops([...pops, { name: `Path ${pops.length + 2}`, collection: collections[0]?.file, browserPath: collections.length ? undefined : browserPaths[0]?.file, requests: [], share: Math.min(30, mainShare - 1) }])}>Add a user path</Button>}>
                    User paths {pops.length ? tag(pops.length + 1) : <Typography.Text type="secondary" style={{ fontWeight: 400, fontSize: 12 }}>(one: all users take the path above)</Typography.Text>}</SectionTitle>
                {pops.length > 0 && <div className="pops">
                    <div className="pop-row">
                        <Input size="small" style={{ width: 160 }} value={sc.mainName ?? ''} placeholder="Main" onChange={(e) => set({ mainName: e.target.value || undefined })} aria-label="Main path name" />
                        <Typography.Text type="secondary" style={{ fontSize: 12, flex: 1 }}>The path above</Typography.Text>
                        <Tag bordered={false} color={mainShare >= 1 ? 'purple' : 'error'}>{mainShare}% of users</Tag>
                    </div>
                    {pops.map((p, i) => <PopulationRow key={i} p={p} index={i} collections={collections} browserPaths={browserPaths} onReqs={onPopReqs}
                        onChange={(x) => setPops(pops.map((y, j) => (j === i ? x : y)))} onRemove={() => {
                            const next = pops.filter((_, j) => j !== i);
                            // Service levels of the removed path go; those of later paths follow their new number.
                            const slas = sc.slas.filter((x) => x.target !== '*' && /^p\d+:/.test(x.target) ? Number(/^p(\d+):/.exec(x.target)![1]) !== i + 1 : true)
                                .map((x) => { const m = /^p(\d+):(.*)$/.exec(x.target); return m && Number(m[1]) > i + 1 ? { ...x, target: `p${Number(m[1]) - 1}:${m[2]}` } : x; });
                            set({ populations: next.length ? next : undefined, mainName: next.length ? sc.mainName : undefined, slas });
                        }} />)}
                    {mainShare < 1 && <Alert type="warning" showIcon message="The shares of the other paths must leave some users for the main path (under 100% together)." />}
                </div>}
            </div>
            {!sc.browserPath && <Collapse size="small" defaultActiveKey={sc.logic ? ['l'] : []} items={[
                { key: 'l', label: <span>Logic {sc.logic ? <Tag bordered={false} color="purple">Init / Actions / End</Tag> : <Typography.Text type="secondary">(the requests in order)</Typography.Text>}</span>, children: <LogicEditor logic={sc.logic} reqs={reqs ?? []} onChange={(logic) => set({ logic })} /> },
            ]} />}
            {!sc.browserPath && <Collapse size="small" defaultActiveKey={sc.data ? ['d'] : []} items={[{ key: 'd', label: <span>Test data {sc.data ? <Tag bordered={false}>{dataLabel(sc.data)}</Tag> : <Typography.Text type="secondary">(none)</Typography.Text>} <Tooltip title={<>Rows from a file, a database query or stored procedure, an API or generated; each column is {'{{column}}'} in the requests (accounts, order numbers… for many users). Loaded once when the test starts.</>}><QuestionCircleOutlined style={{ color: 'var(--muted)', fontSize: 12 }} /></Tooltip></span>, children: (
                <Space direction="vertical" style={{ width: '100%' }}>
                    <DataSourceEditor project={project} env={env} collections={collections} value={sc.data?.source ?? (sc.data?.file ? { kind: 'file', file: sc.data.file } : undefined)}
                        onChange={(d) => set({ data: d ? { source: d, mode: sc.data?.mode ?? 'sequential' } : undefined })} />
                    {sc.data && <Select size="small" style={{ width: 300 }} value={sc.data.mode} onChange={(m) => sc.data && set({ data: { ...sc.data, mode: m } })} aria-label="Use of the rows"
                        options={[{ value: 'sequential', label: 'Next row each iteration (then again)' }, { value: 'random', label: 'Random row each iteration' }, { value: 'perUser', label: 'One row per user' }, { value: 'unique', label: 'Each row once (the test ends when all are used)' }]} />}
                </Space>) }]} />}
        </Space>
    );
    const slaPane = (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <SlaProfilePicker project={project} sc={sc} set={set} />
            <div>
                <SectionTitle help="A run fails when a level is missed. Over the whole run, or over every interval (a slow minute fails it even when the run's average is fine)."
                    extra={<Button size="small" icon={<PlusOutlined />} onClick={() => set({ slas: [...sc.slas, { target: (reqs ?? [])[0]?.id ?? '*', p95: 1000 }] })}>Add a service level</Button>}>Service levels {tag(sc.slas.length)}</SectionTitle>
                {!sc.slas.length && <Typography.Text type="secondary" className="ap-note">None{sc.slaProfile ? ' besides the profile\'s' : ''}.</Typography.Text>}
                {sc.slas.map((s, i) => (
                    <div key={i} className="ap-card">
                        <div className="ap-card-head">
                            <Select size="small" style={{ width: 260, maxWidth: '50%' }} value={s.target} onChange={(t) => setSla(i, { ...s, target: t })} aria-label="Applies to" options={slaTargets} />
                            <Select size="small" style={{ width: 140 }} value={s.per ?? 'run'} onChange={(per) => setSla(i, { ...s, per: per === 'run' ? undefined : per })} aria-label="Checked over"
                                options={[{ value: 'run', label: 'whole run' }, { value: 'interval', label: 'every interval' }]} />
                            <span className="ap-grow" />
                            <Button size="small" type="text" icon={<DeleteOutlined />} onClick={() => set({ slas: sc.slas.filter((_, j) => j !== i) })} aria-label="Remove SLA" />
                        </div>
                        {s.basis && <Typography.Text type="secondary" className="sla-basis"><SafetyCertificateOutlined /> {s.basis}</Typography.Text>}
                        <div className="check-row">
                            <SlaLevelsInputs s={s} onChange={(x) => setSla(i, x)} />
                            {sc.policy.type === 'arrival' && s.target === '*' && <Tooltip title="Iterations that came due while every user was busy (the system could not keep the rate)">
                                <InputNumber size="small" min={0} step={0.1} placeholder="%" value={s.dropped} onChange={(v) => setSla(i, { ...s, dropped: v ?? undefined })} addonBefore="dropped at most" addonAfter="%" style={{ width: 210 }} aria-label="Dropped iterations at most" />
                            </Tooltip>}
                        </div>
                    </div>
                ))}
                {sc.slas.some((x) => x.per === 'interval') && <div style={{ marginTop: 8 }}><Tooltip title="Length of an interval; an interval missing a level raises an alert while running"><NumField size="small" min={1} max={3600} value={sc.slaInterval ?? 10} onChange={(v) => v !== undefined && set({ slaInterval: v !== 10 ? v : undefined })} addonBefore="interval" addonAfter="s" width={170} label="Interval" /></Tooltip></div>}
            </div>
            <div>
                <SectionTitle help="Stop a run that is clearly failing, or fail a run that is worse than the scenario's baseline run (set a baseline on a run's page).">Gates</SectionTitle>
                <Space direction="vertical" size={8}>
                    <Space wrap>
                        <Checkbox checked={sc.stopOnErrorRate !== undefined} onChange={(e) => set({ stopOnErrorRate: e.target.checked ? 20 : undefined })}>Stop early when errors exceed</Checkbox>
                        {sc.stopOnErrorRate !== undefined && <NumField size="small" min={1} max={100} value={sc.stopOnErrorRate} onChange={(v) => v !== undefined && set({ stopOnErrorRate: v })} addonAfter="%" width={110} label="Stop when errors exceed" />}
                    </Space>
                    <Space wrap><RegressionGateInputs sc={sc} set={set} /></Space>
                </Space>
            </div>
        </Space>
    );
    const advanced = (
        <Space direction="vertical" style={{ width: '100%' }} size={14}>
            <Form layout="vertical" size="small" className="ap-form" style={{ maxWidth: 720 }}>
                <Row gutter={16}>
                    <Col xs={12} md={8}><Form.Item label="Timeout" tooltip="A step that takes longer fails"><NumField min={100} max={600000} value={sc.timeout} onChange={(v) => v !== undefined && set({ timeout: v })} label="Timeout" addonAfter="ms" width={150} /></Form.Item></Col>
                    <Col xs={12} md={8}><Form.Item label="Worker threads" tooltip="Threads of this computer that send the load, each with its own share of the users (one thread serves a few hundred users before it holds the measurements up; the run says when it did). The results are merged exactly. Auto: one per 200 users, up to the computer's cores less one. A user path with rendezvous or queues runs in one thread.">
                        <Select style={{ width: 150 }} value={sc.workers ?? 1} onChange={(v) => set({ workers: v === 1 ? undefined : v })} aria-label="Worker threads"
                            options={[{ value: 1, label: '1 (default)' }, { value: 2, label: '2' }, { value: 4, label: '4' }, { value: 8, label: '8' }, { value: 'auto', label: 'Auto' }]} /></Form.Item></Col>
                    <Col xs={12} md={8}><Form.Item label="Iterations per user" tooltip="Each user does this many iterations, then stops; the run ends when all are done (the duration is then the longest it may take)"><NumField min={1} max={1000000} optional value={sc.iterationsPerUser} placeholder="until the end" onChange={(v) => set({ iterationsPerUser: v })} label="Iterations per user" width={150} /></Form.Item></Col>
                </Row>
            </Form>
            <div>
                <SectionTitle help={WAN_HELP}>Network emulation</SectionTitle>
                <WanEditor value={sc.wan} onChange={(wan) => set({ wan })} />
            </div>
            <div><GeneratorsEditor sc={sc} set={set} /></div>
            <div><ApmEditor sc={sc} set={set} /></div>
        </Space>
    );
    return (
        <div className="ap-editor">
            <div className="ap-editor-inner">
                <Input variant="borderless" value={sc.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} onBlur={() => { if (!sc.name.trim()) set({ name: 'Untitled scenario' }); }} style={{ fontWeight: 600, fontSize: 16, paddingInline: 0 }} aria-label="Scenario name" placeholder="Scenario name" />
                <BaselineNote sc={sc} set={set} kind={kindOf(sc)} />
                <Tabs size="small" className="ap-tabs" activeKey={tab} onChange={setTab} items={[
                    { key: 'path', label: <span>Requests &amp; data{sc.browserPath ? tag('browser') : tag(reqs ? chosen.length : undefined)}</span>, children: userPath },
                    { key: 'load', label: <span>Load{policyErr ? tag('!', 'error') : tag(`${maxUsersOf(sc)} users`)}</span>, children: <PolicyEditor p={sc.policy} onChange={(policy) => set({ policy })} /> },
                    { key: 'sla', label: <span>Service levels{tag(sc.slas.length + (sc.slaProfile ? 1 : 0))}</span>, children: slaPane },
                    { key: 'monitors', label: <span>Monitors{tag(sc.monitors?.length)}</span>, children: <MonitorsEditor sc={sc} set={set} /> },
                    { key: 'advanced', label: <span>Advanced{tag(advancedCount)}</span>, children: advanced },
                ]} />
            </div>
        </div>
    );
}

/** Load generators (cs-test-studio agent): none means this computer; with some, each runs its share of the users. */
function GeneratorsEditor({ sc, set }: { sc: LoadScenarioDef; set: (p: Partial<LoadScenarioDef>) => void }) {
    const list = sc.generators ?? [];
    const put = (next: LoadGeneratorDef[]) => set({ generators: next.length ? next : undefined });
    const upd = (i: number, p: Partial<LoadGeneratorDef>) => put(list.map((g, j) => (j === i ? { ...g, ...p } : g)));
    const mode = sc.provision ? 'demand' : list.length ? 'fixed' : 'local';
    const pv = sc.provision;
    const setPv = (x: Partial<LoadProvisionDef>) => set({ provision: { ...(pv as LoadProvisionDef), ...x } });
    const fld = (span: number, label: string, el: React.ReactNode, tip?: string) => <Col xs={24} md={span}><Form.Item label={label} tooltip={tip}>{el}</Form.Item></Col>;
    return (
        <Space direction="vertical" style={{ width: '100%' }}>
            <Segmented size="small" value={mode} aria-label="Where the load comes from" onChange={(v) => {
                if (v === 'local') set({ generators: undefined, provision: undefined });
                if (v === 'fixed') set({ provision: undefined, generators: list.length ? list : [{ name: 'gen-1', url: '', token: '{env:LOADGEN_TOKEN}' }] });
                if (v === 'demand') set({ generators: undefined, provision: pv ?? { provider: 'docker', count: 2, image: 'cs-load-agent:latest' } });
            }} options={[{ value: 'local', label: 'This computer' }, { value: 'fixed', label: 'Load generators running' }, { value: 'demand', label: 'Made for each run (Docker / Kubernetes)' }]} />
            {pv && <Form layout="vertical" size="small" className="ap-form">
                <Typography.Text type="secondary" className="ap-note">For each run, {pv.count} load generator{pv.count === 1 ? ' is' : 's are'} made from the load-agent image (docker/load-agent), checked, given the {maxUsersOf(sc)} users to share, and removed when the run ends (also when it fails or is stopped). Each run has its own token, never saved.</Typography.Text>
                <Row gutter={8}>
                    {fld(6, 'Provider', <Select value={pv.provider} onChange={(v) => setPv(v === 'kubernetes' ? { provider: v, namespace: pv.namespace ?? 'default', token: pv.token ?? '{env:KUBE_TOKEN}', serviceType: pv.serviceType ?? 'NodePort' } : { provider: v })} options={[{ value: 'docker', label: 'Docker Engine' }, { value: 'kubernetes', label: 'Kubernetes' }]} aria-label="Provider" />)}
                    {fld(4, 'How many', <InputNumber min={1} max={50} value={pv.count} onChange={(v) => v && setPv({ count: v })} aria-label="Generators" />)}
                    {fld(9, 'Image', <Input className="mono" value={pv.image} onChange={(e) => setPv({ image: e.target.value })} placeholder="myregistry.azurecr.io/cs-load-agent:1.4" aria-label="Agent image" />, 'The load-agent image built from docker/load-agent (with the Playwright base image for browser users)')}
                    {fld(5, 'Zone', <Input value={pv.zone ?? ''} onChange={(e) => setPv({ zone: e.target.value || undefined })} placeholder="eu-west" aria-label="Zone" />)}
                </Row>
                {pv.provider === 'docker' ? <Row gutter={8}>
                    {fld(8, 'Docker Engine', <Input className="mono" value={pv.host ?? ''} onChange={(e) => setPv({ host: e.target.value || undefined })} placeholder="unix:///var/run/docker.sock" aria-label="Docker Engine" />, 'This computer\'s Engine (default), or another\'s: tcp://host:2376 with its TLS files')}
                    {fld(6, 'Reached at', <Input className="mono" value={pv.publicHost ?? ''} onChange={(e) => setPv({ publicHost: e.target.value || undefined })} placeholder="the Engine's host" aria-label="Reached at" />, 'The address this Studio reaches the generators at (default: the Engine\'s host; 127.0.0.1 for this computer)')}
                    {fld(5, 'CPUs each', <Input value={pv.cpu ?? ''} onChange={(e) => setPv({ cpu: e.target.value || undefined })} placeholder="no limit" aria-label="CPUs" />)}
                    {fld(5, 'Memory each', <Input value={pv.memory ?? ''} onChange={(e) => setPv({ memory: e.target.value || undefined })} placeholder="4Gi" aria-label="Memory" />)}
                    {(pv.host ?? '').startsWith('tcp://') && <>
                        {fld(8, 'CA file', <Input className="mono" value={pv.tlsCa ?? ''} onChange={(e) => setPv({ tlsCa: e.target.value || undefined })} placeholder="{env:DOCKER_CERT_PATH}/ca.pem" aria-label="TLS CA" />)}
                        {fld(8, 'Client certificate', <Input className="mono" value={pv.tlsCert ?? ''} onChange={(e) => setPv({ tlsCert: e.target.value || undefined })} placeholder="{env:DOCKER_CERT_PATH}/cert.pem" aria-label="TLS certificate" />)}
                        {fld(8, 'Client key', <Input className="mono" value={pv.tlsKey ?? ''} onChange={(e) => setPv({ tlsKey: e.target.value || undefined })} placeholder="{env:DOCKER_CERT_PATH}/key.pem" aria-label="TLS key" />)}
                    </>}
                </Row> : <Row gutter={8}>
                    {fld(9, 'API server', <Input className="mono" value={pv.apiServer ?? ''} onChange={(e) => setPv({ apiServer: e.target.value || undefined })} placeholder="https://aks-perf.hcp.westeurope.azmk8s.io:443" aria-label="Kubernetes API server" />)}
                    {fld(7, 'Token', <Input className="mono" value={pv.token ?? ''} onChange={(e) => setPv({ token: e.target.value || undefined })} placeholder="{env:KUBE_TOKEN}" aria-label="Kubernetes token" status={pv.token && !/\{(env|config):[^}]+\}/.test(pv.token) ? 'error' : undefined} />, 'A service account token that may manage pods, services and secrets in the namespace, as {env:NAME} or {config:KEY}')}
                    {fld(4, 'Namespace', <Input value={pv.namespace ?? ''} onChange={(e) => setPv({ namespace: e.target.value || undefined })} placeholder="default" aria-label="Namespace" />)}
                    {fld(4, 'CA file', <Input className="mono" value={pv.caFile ?? ''} onChange={(e) => setPv({ caFile: e.target.value || undefined })} placeholder="ca.crt" aria-label="Cluster CA" />)}
                    {fld(6, 'Reached through', <Select value={pv.serviceType ?? 'NodePort'} onChange={(v) => setPv({ serviceType: v })} options={[{ value: 'NodePort', label: 'A node port' }, { value: 'LoadBalancer', label: 'A load balancer' }]} aria-label="Service type" />)}
                    {(pv.serviceType ?? 'NodePort') === 'NodePort' && fld(6, "A node's address", <Input className="mono" value={pv.publicHost ?? ''} onChange={(e) => setPv({ publicHost: e.target.value || undefined })} placeholder="10.20.0.4" aria-label="Node address" />)}
                    {fld(6, 'CPU each', <Input value={pv.cpu ?? ''} onChange={(e) => setPv({ cpu: e.target.value || undefined })} placeholder="2" aria-label="CPU" />)}
                    {fld(6, 'Memory each', <Input value={pv.memory ?? ''} onChange={(e) => setPv({ memory: e.target.value || undefined })} placeholder="4Gi" aria-label="Memory" />)}
                </Row>}
            </Form>}
            {mode !== 'demand' && <>
            <SectionTitle help="Load generators (cs-test-studio agent, or its Docker image) spread a large test over several computers or zones; they start together and this Studio adds their numbers up."
                extra={<Button size="small" icon={<PlusOutlined />} disabled={list.length >= 50} onClick={() => put([...list, { name: `gen-${list.length + 1}`, url: '', token: '{env:LOADGEN_TOKEN}' }])}>Add a load generator</Button>}>Where the load comes from</SectionTitle>
            <Typography.Text type="secondary" className="ap-note">{list.length ? `The ${maxUsersOf(sc)} user${maxUsersOf(sc) === 1 ? '' : 's'} ${maxUsersOf(sc) === 1 ? 'is' : 'are'} shared out among ${list.length} generator${list.length === 1 ? '' : 's'}.` : 'This computer runs the users.'}</Typography.Text>
            {list.length > 0 && <Form layout="vertical" size="small" className="ap-form">
                {list.map((g, i) => (
                    <Row key={i} gutter={8} align="bottom">
                        <Col xs={12} md={5}><Form.Item label={i ? undefined : 'Name'}><Input value={g.name} onChange={(e) => upd(i, { name: e.target.value })} placeholder="gen-eu-1" aria-label="Generator name" /></Form.Item></Col>
                        <Col xs={12} md={8}><Form.Item label={i ? undefined : 'Address'}><Input className="mono" value={g.url} onChange={(e) => upd(i, { url: e.target.value })} placeholder="https://loadgen-eu1.example.com:4720" aria-label="Generator address" /></Form.Item></Col>
                        <Col xs={8} md={4}><Form.Item label={i ? undefined : 'Zone'}><Input value={g.zone ?? ''} onChange={(e) => upd(i, { zone: e.target.value || undefined })} placeholder="zone" aria-label="Zone" /></Form.Item></Col>
                        <Col xs={12} md={6}><Form.Item label={i ? undefined : 'Token'} tooltip={i ? undefined : 'The agent\'s token as a reference to a secret ({env:NAME}) or setting ({config:KEY}); the token itself is never saved in the scenario'}><Input className="mono" value={g.token} onChange={(e) => upd(i, { token: e.target.value })} placeholder="{env:LOADGEN_TOKEN}" aria-label="Token reference" /></Form.Item></Col>
                        <Col xs={4} md={1}><Form.Item><Button size="small" type="text" icon={<DeleteOutlined />} onClick={() => put(list.filter((_, j) => j !== i))} aria-label="Remove generator" /></Form.Item></Col>
                    </Row>
                ))}
            </Form>}
            </>}
        </Space>
    );
}
const maxUsersOf = (sc: LoadScenarioDef) => { const p = sc.policy as { users?: number; maxUsers?: number; steps?: Array<{ users: number }> }; return p.maxUsers ?? p.users ?? Math.max(0, ...(p.steps ?? []).map((x) => x.users)); };

/** The generators of a distributed run: state, zone, users, CPU and memory. */
function GeneratorsHealth({ gens }: { gens: LoadGeneratorHealth[] }) {
    return (
        <Table<LoadGeneratorHealth> size="small" rowKey="name" pagination={false} dataSource={gens} columns={[
            { title: 'Load generator', render: (_, g) => <><b>{g.name}</b>{g.zone ? <Tag style={{ marginLeft: 6 }}>{g.zone}</Tag> : null}</> },
            { title: 'State', render: (_, g) => <Tag color={g.state === 'finished' ? 'success' : g.state === 'running' ? 'processing' : g.state === 'error' || g.state === 'unreachable' ? 'error' : 'default'}>{g.state}</Tag> },
            { title: 'Users', align: 'right', render: (_, g) => g.users ?? '' },
            { title: 'Requests', align: 'right', render: (_, g) => g.requests?.toLocaleString() ?? '' },
            { title: 'CPU', align: 'right', render: (_, g) => (g.cpu !== undefined ? <span style={{ color: g.cpu >= 90 ? '#cf222e' : undefined }}>{g.cpu}%</span> : '') },
            { title: 'Memory', align: 'right', render: (_, g) => (g.memory !== undefined ? `${g.memory}%` : '') },
            { title: '', render: (_, g) => <Typography.Text type="danger" style={{ fontSize: 12 }}>{g.error ?? ''}</Typography.Text> },
        ]} />
    );
}


const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Schedules of a scenario (while the Studio is open): once, every day, or on weekdays. */
function ScheduleButton({ file, env }: { file: string; env?: string }) {
    const { message } = App.useApp();
    const [open, setOpen] = React.useState(false);
    const [list, setList] = React.useState<LoadScheduleDef[]>([]);
    const [draft, setDraft] = React.useState<Partial<LoadScheduleDef>>({ kind: 'daily', at: '02:00', days: [1, 2, 3, 4, 5] });
    const [background, setBackground] = React.useState<{ pid: number; since: string } | null>(null);
    const reload = React.useCallback(() => api.loadSchedules().then((r) => { setList(r.schedules.filter((s) => s.file === file)); setBackground(r.background ?? null); }, () => undefined), [file]);
    React.useEffect(() => { void reload(); }, [reload]);
    const once = useInFlight();
    const add = () => once.run('add', async () => {
        try { await api.loadSaveSchedule({ ...draft, file, ...(env ? { env } : {}), ...(draft.kind === 'once' ? { at: new Date(draft.at ?? '').toISOString() } : {}) }); message.success('Scheduled'); void reload(); }
        catch (e) { message.error(errText(e)); }
    });
    const when = (s: LoadScheduleDef) => (s.kind === 'once' ? new Date(s.at).toLocaleString() : `${s.kind === 'daily' ? 'every day' : (s.days ?? []).map((d) => DAYS[d]).join(', ')} at ${s.at}`);
    return (
        <>
            <Button size="small" onClick={() => setOpen(true)}>{list.length ? `Scheduled (${list.length})` : 'Schedule'}</Button>
            <Modal open={open} title="Run this scenario on a schedule" footer={null} onCancel={() => setOpen(false)} width={620}>
                <Alert type={background ? 'success' : 'info'} showIcon style={{ marginBottom: 12 }} message={background
                    ? `The background scheduler runs these (since ${new Date(background.since).toLocaleString()}): they run even with the Studio closed.`
                    : <>They run while the Studio is open. To run them with the Studio closed, start <Typography.Text code>cs-test-studio load-scheduler</Typography.Text> at log-in or as a service.</>} />
                <Space direction="vertical" style={{ width: '100%' }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>Times are this computer's{env ? `, environment ${env}` : ''}. For nightly runs on no one's computer, use the load-test pipeline.</Typography.Text>
                    {list.map((s) => (
                        <div key={s.id} className="check-row">
                            <Tag color={s.enabled ? 'blue' : 'default'}>{when(s)}</Tag>
                            <Typography.Text type="secondary" style={{ fontSize: 12, flex: 1 }}>{s.next ? `next ${new Date(s.next).toLocaleString()}` : 'done'}{s.last ? ` · last ${new Date(s.last.at).toLocaleString()}${s.last.error ? `: ${s.last.error}` : ''}` : ''}</Typography.Text>
                            <Button size="small" type="text" icon={<DeleteOutlined />} aria-label="Remove schedule" onClick={() => void once.run(`del-${s.id}`, async () => { try { await api.loadDeleteSchedule(s.id); void reload(); } catch (e) { message.error(errText(e)); } })} />
                        </div>
                    ))}
                    <Space wrap>
                        <Segmented size="small" value={draft.kind} onChange={(k) => setDraft({ ...draft, kind: k as LoadScheduleDef['kind'], at: k === 'once' ? '' : '02:00' })} options={[{ value: 'once', label: 'Once' }, { value: 'daily', label: 'Every day' }, { value: 'weekly', label: 'On days' }]} />
                        {draft.kind === 'once'
                            ? <Input size="small" type="datetime-local" style={{ width: 210 }} value={draft.at} onChange={(e) => setDraft({ ...draft, at: e.target.value })} aria-label="When" />
                            : <Input size="small" type="time" style={{ width: 110 }} value={draft.at} onChange={(e) => setDraft({ ...draft, at: e.target.value })} aria-label="At" />}
                        {draft.kind === 'weekly' && <Checkbox.Group value={draft.days} onChange={(v) => setDraft({ ...draft, days: v as number[] })} options={DAYS.map((d, i) => ({ value: i, label: d }))} />}
                        <Button size="small" type="primary" loading={once.busy('add')} onClick={() => void add()}>Add</Button>
                    </Space>
                </Space>
            </Modal>
        </>
    );
}


/** An Azure DevOps pipeline for the scenario: parallel generators, a nightly schedule, the baseline gate, reports. */
function PipelineButton({ file }: { file: string }) {
    const { message } = App.useApp();
    const [open, setOpen] = React.useState(false);
    const [o, setO] = React.useState<{ generators: number; schedule: string; variableGroup: string; pool: string; teamFolder: string }>({ generators: 1, schedule: '0 2 * * 1-5', variableGroup: '', pool: '', teamFolder: '' });
    const [r, setR] = React.useState<{ yaml: string; file: string; secretNames: string[] } | null>(null);
    const fields = useFieldProblems();
    // The YAML shown is for these settings (Copy is off while it is being made again or a field is in error).
    const [fresh, setFresh] = React.useState(false);
    const saving = React.useRef(false);
    React.useEffect(() => { setFresh(false); }, [o]);
    const build = React.useCallback(async (save = false) => {
        // A number in error (said under it) is not sent: the server would refuse it anyway.
        if (fields.problem) return;
        // A double click on Save writes once.
        if (save) { if (saving.current) return; saving.current = true; }
        try {
            const x = await api.loadPipeline({ file, generators: o.generators, ...(o.schedule.trim() ? { schedule: o.schedule.trim() } : {}), ...(o.variableGroup.trim() ? { variableGroup: o.variableGroup.trim() } : {}), ...(o.pool.trim() ? { pool: o.pool.trim() } : {}), ...(o.teamFolder.trim() ? { teamFolder: o.teamFolder.trim() } : {}), save });
            setR(x); setFresh(true); if (save) message.success(`Wrote ${x.file}`);
        } catch (e) { message.error(errText(e)); }
        finally { if (save) saving.current = false; }
    }, [file, o, message, fields.problem]);
    const copyProblem = fields.problem ?? (!r || !fresh ? 'the pipeline is being prepared for these settings.' : null);
    React.useEffect(() => { if (open) void build(); }, [open, build]);
    return (
        <>
            <Button size="small" onClick={() => setOpen(true)}>Pipeline</Button>
            <Modal open={open} title="Azure DevOps load-test pipeline" width={820} onCancel={() => setOpen(false)}
                footer={[<Tooltip key="c" title={copyProblem ? `Cannot be copied yet: ${copyProblem}` : undefined}><Button disabled={!!copyProblem} onClick={() => { if (copyProblem || !r) return; void navigator.clipboard.writeText(r.yaml).then(() => message.success('Copied'), () => message.error('The browser did not allow copying: select the text and copy it.')); }}>Copy</Button></Tooltip>, <Button key="s" type="primary" disabled={!!fields.problem} title={fields.problem ?? undefined} onClick={() => void build(true)}>Save to the repository</Button>]}>
                <FieldProblems value={fields.report}><Space direction="vertical" style={{ width: '100%' }}>
                    <Space wrap>
                        <NumField size="small" min={1} max={50} value={o.generators} onChange={(v) => v !== undefined && setO((x) => ({ ...x, generators: v }))} addonBefore="generators" width={160} label="Load generators" />
                        <Tooltip title="Cron line in UTC; empty: run by hand only"><Input size="small" className="mono" style={{ width: 150 }} value={o.schedule} onChange={(e) => setO({ ...o, schedule: e.target.value })} placeholder="0 2 * * 1-5" aria-label="Schedule" /></Tooltip>
                        <Input size="small" style={{ width: 170 }} value={o.variableGroup} onChange={(e) => setO({ ...o, variableGroup: e.target.value })} placeholder="variable group (secrets)" aria-label="Variable group" />
                        <Tooltip title="An agent pool for the generators (e.g. a scale-set pool that starts agents on demand); empty: Microsoft-hosted"><Input size="small" style={{ width: 150 }} value={o.pool} onChange={(e) => setO({ ...o, pool: e.target.value })} placeholder="agent pool" aria-label="Agent pool" /></Tooltip>
                        <Input size="small" className="mono" style={{ width: 170 }} value={o.teamFolder} onChange={(e) => setO({ ...o, teamFolder: e.target.value })} placeholder="team results folder" aria-label="Team folder" />
                    </Space>
                    {r?.secretNames.length ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>Secrets it reads (put them in the variable group): {r.secretNames.join(', ')}</Typography.Text> : null}
                    <pre className="mono" style={{ maxHeight: 420, overflow: 'auto', fontSize: 11.5, background: 'var(--cs-code-bg, #f6f8fa)', padding: 10, opacity: fields.problem ? 0.45 : 1 }} aria-label="Pipeline YAML">{r?.yaml ?? ''}</pre>
                    {fields.problem && r && <Typography.Text type="secondary" style={{ fontSize: 12 }}>Shown for the last valid settings: put the field right to see (and copy) the pipeline for yours.</Typography.Text>}
                    {r && <Typography.Text type="secondary" style={{ fontSize: 12 }}>Saved as {r.file}: commit it, then create the pipeline from it in Azure DevOps.</Typography.Text>}
                </Space></FieldProblems>
            </Modal>
        </>
    );
}


/** What the run says (worked out from its numbers), and the assistant to ask about it. */
function InsightsPanel({ d }: { d: LoadRunDetailDef }) {
    const [x, setX] = React.useState<LoadInsightsDef | null>(null);
    React.useEffect(() => { void api.loadInsights(d.id).then(setX, () => setX(null)); }, [d.id]);
    if (!x) return null;
    const ask = () => askCopilot(`Help me understand the load test "${d.name}" (${d.project}/${d.env}, run ${d.id}).\n\n${x.summary}\n\nFindings:\n${x.insights.map((i) => `- [${i.severity}] ${i.title}: ${i.detail}`).join('\n')}\n\nWhat are the most likely causes, what should we check on the servers first, and what should the next test change? Read the run's results and the scenario in the project if you need more detail.`);
    return (
        <Alert type={d.result?.passed ? 'info' : 'warning'} showIcon message={<b>What the run says</b>}
            description={<Space direction="vertical" size={4} style={{ width: '100%' }}>
                <span>{x.summary}</span>
                {x.insights.map((i, k) => <div key={k} style={{ fontSize: 12.5 }}><Tag color={i.severity === 'critical' ? 'red' : i.severity === 'warning' ? 'orange' : 'default'}>{i.kind}</Tag><b>{i.title}</b> — {i.detail}</div>)}
                <Button size="small" onClick={ask}>Ask the assistant about this run</Button>
            </Space>} />
    );
}

const PHASE_COLOR: Record<string, string> = { 'ramp-up': '#8c8c8c', 'ramp-down': '#bfbfbf', steady: '#52c41a', 'slowing down': '#fa8c16', saturated: '#cf1322', 'error burst': '#a8071a', recovered: '#1677ff' };
/** The run's phases on a band (ramp-up, steady, slowing down, saturated, error burst, recovered) and its story, worded by Copilot on request. */
function PhasesPanel({ d }: { d: LoadRunDetailDef }) {
    const { message } = App.useApp();
    const [x, setX] = React.useState<Awaited<ReturnType<typeof api.loadPhases>> | null>(null);
    const [busy, setBusy] = React.useState(false);
    React.useEffect(() => { void api.loadPhases(d.id).then(setX, () => setX(null)); }, [d.id]);
    if (!x?.phases.length) return null;
    const t0 = x.phases[0].from, span = Math.max(1, x.phases[x.phases.length - 1].to - t0);
    const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
    return (
        <div data-testid="run-phases">
            <Typography.Text strong>Phases of the run</Typography.Text>
            <div style={{ display: 'flex', height: 22, borderRadius: 4, overflow: 'hidden', margin: '6px 0' }} role="list" aria-label="Phases of the run">
                {x.phases.map((p, k) => <Tooltip key={k} title={<>{mmss(p.from)}–{mmss(p.to)} <b>{p.label}</b>: {p.why}</>}>
                    <div role="listitem" aria-label={`${mmss(p.from)} to ${mmss(p.to)}: ${p.label}`} style={{ width: `${(100 * (p.to - p.from)) / span}%`, background: PHASE_COLOR[p.label] ?? '#8c8c8c', color: '#fff', fontSize: 11, lineHeight: '22px', textAlign: 'center', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', borderRight: '1px solid var(--panel-bg, #fff)' }}>{p.label}</div>
                </Tooltip>)}
            </div>
            <Typography.Paragraph style={{ fontSize: 12.5, marginBottom: 4 }}>{x.story}</Typography.Paragraph>
            <Space size={8} wrap>
                <Tag bordered={false}>{x.by === 'copilot' ? `Worded by Copilot${x.model ? ` (${x.model})` : ''}, from the run's numbers` : 'From the run\'s numbers (rules)'}</Tag>
                {x.note && <Typography.Text type="secondary" style={{ fontSize: 12 }}>{x.note}</Typography.Text>}
                {x.by !== 'copilot' && <Button size="small" icon={<RobotOutlined />} loading={busy} onClick={async () => { setBusy(true); try { setX(await api.loadPhases(d.id, true)); } catch (e) { message.error(errText(e)); } finally { setBusy(false); } }}>Copilot's account of the run</Button>}
            </Space>
        </div>
    );
}


const STATUS_COLOR: Record<string, string> = { green: '#1a7f37', amber: '#b45309', red: '#cf222e' };
const RATING_TAG: Record<string, { color: string; text: string }> = { good: { color: 'success', text: 'Good' }, acceptable: { color: 'processing', text: 'Acceptable' }, poor: { color: 'warning', text: 'Poor' }, critical: { color: 'error', text: 'Not acceptable' }, info: { color: 'default', text: '—' } };
function StatusBanner({ status, headline, answer }: { status: string; headline: string; answer: string }) {
    return (
        <div style={{ display: 'flex', gap: 14, alignItems: 'center', border: `2px solid ${STATUS_COLOR[status]}`, borderRadius: 8, padding: '10px 14px' }}>
            <div style={{ background: STATUS_COLOR[status], color: '#fff', fontWeight: 700, padding: '8px 12px', borderRadius: 6, fontSize: 16 }}>{status.toUpperCase()}</div>
            <div><b>{headline.replace(/^\w+ — /, '')}</b><div style={{ marginTop: 2 }}>{answer}</div></div>
        </div>
    );
}

/** A run in plain language: the status, every number explained and rated, behaviour over time, risks, next steps. */
function RunSummary({ id }: { id: string }) {
    const [x, setX] = React.useState<LoadExplainDef | null>(null);
    React.useEffect(() => { void api.loadExplain(id).then(setX, () => setX(null)); }, [id]);
    if (!x) return null;
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
            <StatusBanner status={x.status} headline={x.headline} answer={x.answer} />
            <Table size="small" rowKey="key" pagination={false} dataSource={x.metrics} scroll={{ x: 760 }} columns={[
                { title: 'Measure', dataIndex: 'label', width: 170 },
                { title: 'Result', dataIndex: 'value', width: 130, render: (v: string) => <b>{v}</b> },
                { title: 'Rating', dataIndex: 'rating', width: 120, render: (r: string) => <Tag color={RATING_TAG[r].color}>{RATING_TAG[r].text}</Tag> },
                { title: 'What it means', width: 320, render: (_, m) => <>{m.meaning}{m.rating !== 'info' && <div><Typography.Text type="secondary" style={{ fontSize: 12 }}>Judged against {m.basis}.</Typography.Text></div>}</> },
            ]} />
            <Row gutter={16}>
                <Col xs={24} lg={8}><Typography.Text strong>Over time: {x.behaviour.verdict}</Typography.Text><div style={{ fontSize: 13 }}>{x.behaviour.text}</div></Col>
                <Col xs={24} lg={8}><Typography.Text strong>Risks and issues</Typography.Text>{x.risks.length ? <ul style={{ paddingLeft: 18, margin: '4px 0', fontSize: 13 }}>{x.risks.map((t, k) => <li key={k}>{t}</li>)}</ul> : <div style={{ fontSize: 13 }}>None found in this run.</div>}</Col>
                <Col xs={24} lg={8}><Typography.Text strong>Recommended next steps</Typography.Text><ol style={{ paddingLeft: 18, margin: '4px 0', fontSize: 13 }}>{x.recommendations.map((t, k) => <li key={k}>{t}</li>)}</ol></Col>
            </Row>
        </Space>
    );
}

/** Two runs of a scenario side by side: verdict, measures with their change and meaning, transactions, both over time, reports. */
function CompareView({ file, runs, a, b, routeBase }: { file: string; runs: LoadRunInfoDef[]; a?: string; b?: string; /** The comparison's address: its tab is added. */ routeBase: string[] }) {
    const { message } = App.useApp();
    const list = runs.filter((r) => r.scenario === file && r.state === 'finished' && r.summary).sort((x, y) => y.startedAt.localeCompare(x.startedAt));
    const ids = { a: a ?? list[1]?.id, b: b ?? list[0]?.id };
    const [c, setC] = React.useState<LoadCompareDef | null>(null);
    const once = useInFlight();
    const [tab, setTab] = useRouteTab('perf-compare', 'overview', ['overview', 'charts', 'tx'], c ? routeBase : null);
    // A run of another scenario (or none) in the address: said in words with its name, never compared.
    const notHere = (['a', 'b'] as const).filter((k) => ids[k] && !list.some((r) => r.id === ids[k]));
    const runName = (id: string) => { const r = runs.find((x) => x.id === id); return r ? `"${r.name}" (${new Date(r.startedAt).toLocaleString()})` : 'a run that no longer exists'; };
    const [err, setErr] = React.useState<string | null>(null);
    React.useEffect(() => { setC(null); setErr(null); if (ids.a && ids.b && ids.a !== ids.b && !notHere.length) void api.loadCompare(ids.a, ids.b).then(setC, (e) => setErr(errText(e))); }, [ids.a, ids.b, notHere.length]);
    if (list.length < 2) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 80 }} description="This scenario needs at least two finished runs to compare." />;
    const pick = (k: 'a' | 'b', v: string) => navigate(['perf-compare', ...file.split('/'), '@', k === 'a' ? v : ids.a!, k === 'b' ? v : ids.b!]);
    const opts = [...list.map((r) => ({ value: r.id, label: `${new Date(r.startedAt).toLocaleString()} · ${r.env} · p95 ${ms(r.summary!.p95)}${r.baseline ? ' · baseline' : ''}` })),
        ...notHere.map((k) => ({ value: ids[k]!, label: `${runName(ids[k]!)} · not this scenario`, disabled: true }))];
    const download = (format: 'html' | 'pdf' | 'docx') => once.run('report', async () => { try { const r = await api.loadReport(ids.a!, format, [ids.b!]); const el = document.createElement('a'); el.href = URL.createObjectURL(r.blob); el.download = r.name; el.click(); URL.revokeObjectURL(el.href); } catch (e) { message.error(errText(e)); } });
    const vColor = (v: string) => (v === 'worse' || v === 'failing' ? '#cf222e' : v === 'better' ? '#1a7f37' : undefined);
    const xs = c ? [...new Set([...c.series, ...c.throughput].flatMap((s) => s.points.map((p) => p.t)))].sort((p, q) => p - q) : [];
    const values = (s: LoadCompareDef['series'][number]) => { const m = new Map(s.points.map((p) => [p.t, p.v])); return xs.map((x) => m.get(x) ?? NaN); };
    return (
        <div style={{ padding: 16, overflow: 'auto', height: '100%' }}>
            <Space direction="vertical" size={14} style={{ width: '100%' }}>
                <Form layout="vertical" size="small" className="ap-form">
                    <Row gutter={12} align="bottom">
                        <Col xs={24} sm={12} xxl={10}><Form.Item label="Run A (reference)"><Select value={ids.a} onChange={(v: string) => pick('a', v)} options={opts} aria-label="Run A" /></Form.Item></Col>
                        <Col xs={24} sm={12} xxl={10}><Form.Item label="Run B"><Select value={ids.b} onChange={(v: string) => pick('b', v)} options={opts} aria-label="Run B" /></Form.Item></Col>
                        <Col xs={24} xxl={4}><Form.Item><Dropdown menu={{ items: [{ key: 'html', label: 'HTML report' }, { key: 'pdf', label: 'PDF report' }, { key: 'docx', label: 'Word document' }], onClick: ({ key }) => void download(key as 'html' | 'pdf' | 'docx') }}><Button size="small" icon={<DownloadOutlined />} disabled={!c} loading={once.busy('report')}>Report</Button></Dropdown></Form.Item></Col>
                    </Row>
                </Form>
                {ids.a === ids.b && <Alert type="info" showIcon message="Choose two different runs." />}
                {notHere.length > 0 && <Alert type="warning" showIcon message="Different scenarios — not comparable"
                    description={`${notHere.map((k) => `Run ${k.toUpperCase()} is ${runName(ids[k]!)}`).join('; ')}: not a run of this scenario. Runs of different scenarios measure different things, so they are not compared. Choose two runs of this scenario above.`} />}
                {err && <Alert type="warning" showIcon message={err} />}
                {c && <>
                    <StatusBanner status={c.comparison.status} headline={c.comparison.headline} answer={c.comparison.answer} />
                    <Tabs size="small" className="ap-tabs" activeKey={tab} onChange={setTab} items={[
                        { key: 'overview', label: 'Measures', children: <Space direction="vertical" size={12} style={{ width: '100%' }}>
                            <Table size="small" rowKey="label" pagination={false} dataSource={c.comparison.metrics} scroll={{ x: 800 }} columns={[
                                { title: 'Measure', dataIndex: 'label', width: 170 },
                                { title: 'A', dataIndex: 'a', width: 110 }, { title: 'B', dataIndex: 'b', width: 110, render: (v: string) => <b>{v}</b> },
                                { title: <Tooltip title={SAME_RULE}><span>Change <QuestionCircleOutlined style={{ fontSize: 11, opacity: 0.6 }} /></span></Tooltip>, width: 140, render: (_, m) => <span style={{ color: vColor(m.verdict), fontWeight: m.verdict === 'same' ? 400 : 600 }}>{m.change} {verdictWords(m.verdict, m.change)}</span> },
                                { title: 'What it means', dataIndex: 'meaning', width: 300 },
                            ]} />
                            {c.comparison.findings.length > 0 && <Alert type={c.comparison.status === 'green' ? 'success' : 'warning'} showIcon message="What changed" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{c.comparison.findings.map((f, k) => <li key={k}>{f}</li>)}</ul>} />}
                        </Space> },
                        { key: 'charts', label: 'Charts', children: <Row gutter={16}>
                            <Col xs={24} xl={12}><LineChart title="95% response time (ms), seconds from the start" x={xs} series={c.series.map((s, k) => ({ name: `Run ${s.label}`, color: k ? C.p95 : C.avg, values: values(s), unit: ' ms' }))} xFormat={(v) => `${v} s`} /></Col>
                            <Col xs={24} xl={12}><LineChart title="Requests per second" x={xs} series={c.throughput.map((s, k) => ({ name: `Run ${s.label}`, color: k ? C.p95 : C.avg, values: values(s) }))} xFormat={(v) => `${v} s`} /></Col>
                        </Row> },
                        { key: 'tx', label: <span>Transactions <Tag bordered={false}>{c.comparison.transactions.length}</Tag></span>, children: <Table size="small" rowKey={(t) => t.id ?? t.name} pagination={false} dataSource={c.comparison.transactions} columns={[
                            // Paired by the request (two requests may share a name: the number tells them apart).
                            // Numbered in collection order by the server, as on the run's page and in the reports.
                            { title: 'Transaction', render: (_, t) => t.label ?? t.name },
                            { title: 'Errors A → B', width: 130, align: 'right', render: (_, t) => <span style={{ color: (t.bErrorRate ?? 0) > (t.aErrorRate ?? 0) ? '#cf222e' : undefined }}>{t.aErrorRate === undefined ? '—' : `${t.aErrorRate.toFixed(1)}%`} → {t.bErrorRate === undefined ? '—' : `${t.bErrorRate.toFixed(1)}%`}</span> },
                            { title: 'A: 95% within', width: 130, align: 'right', render: (_, t) => (t.verdict === 'new' ? '—' : ms(t.aP95)) },
                            { title: 'B: 95% within', width: 130, align: 'right', render: (_, t) => (t.verdict === 'gone' ? '—' : <b>{ms(t.bP95)}</b>) },
                            { title: <Tooltip title={SAME_RULE}><span>Change <QuestionCircleOutlined style={{ fontSize: 11, opacity: 0.6 }} /></span></Tooltip>, width: 150, render: (_, t) => (t.verdict === 'new' ? 'new in B' : t.verdict === 'gone' ? 'not run in B' : <Tooltip title={t.why}><span style={{ color: vColor(t.verdict), fontWeight: t.verdict === 'same' ? 400 : 600 }}>{t.changePct >= 0 ? '+' : ''}{t.changePct}% {t.verdict === 'failing' ? t.why : t.why ? `${t.verdict} (${t.why})` : verdictWords(t.verdict, `${t.changePct}`)}</span></Tooltip>) },
                        ]} /> },
                    ]} />
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>{c.comparison.notes.join(' ')}</Typography.Text>
                </>}
            </Space>
        </div>
    );
}

/** How much worse than the baseline run a run may be (set a baseline on a run's page). */
function RegressionGateInputs({ sc, set }: { sc: LoadScenarioDef; set: (p: Partial<LoadScenarioDef>) => void }) {
    const g = sc.regression;
    const put = (p: Partial<NonNullable<LoadScenarioDef['regression']>>) => { const n = { ...(g ?? {}), ...p }; set({ regression: Object.values(n).some((v) => v !== undefined && v !== false) ? n : undefined }); };
    return (
        <>
            <Checkbox checked={!!g} onChange={(e) => set({ regression: e.target.checked ? { p95Percent: 10, errorRatePoints: 1 } : undefined })}>
                <Tooltip title="Compared with the scenario's baseline run (its steady part): a run worse than this fails">Fail when worse than the baseline</Tooltip>
            </Checkbox>
            {g && <>
                <InputNumber size="small" min={0} value={g.p95Percent} placeholder="—" onChange={(v) => put({ p95Percent: v ?? undefined })} addonBefore="p95 +" addonAfter="%" style={{ width: 140 }} aria-label="p95 worse by at most" />
                <InputNumber size="small" min={0} value={g.avgPercent} placeholder="—" onChange={(v) => put({ avgPercent: v ?? undefined })} addonBefore="avg +" addonAfter="%" style={{ width: 140 }} aria-label="Average worse by at most" />
                <InputNumber size="small" min={0} step={0.1} value={g.errorRatePoints} placeholder="—" onChange={(v) => put({ errorRatePoints: v ?? undefined })} addonBefore="errors +" addonAfter="pts" style={{ width: 150 }} aria-label="Errors up by at most" />
                <InputNumber size="small" min={0} value={g.throughputPercent} placeholder="—" onChange={(v) => put({ throughputPercent: v ?? undefined })} addonBefore="req/s −" addonAfter="%" style={{ width: 150 }} aria-label="Throughput down by at most" />
            </>}
        </>
    );
}

const SLA_FIELDS: Array<{ key: keyof LoadSlaLevels; label: string; unit: string; step?: number; atLeast?: boolean }> = [
    { key: 'p95', label: '95% under', unit: 'ms' }, { key: 'avg', label: 'average under', unit: 'ms' }, { key: 'errorRate', label: 'errors at most', unit: '%', step: 0.1 },
    { key: 'p75', label: '75% under', unit: 'ms' }, { key: 'p90', label: '90% under', unit: 'ms' }, { key: 'p99', label: '99% under', unit: 'ms' }, { key: 'throughput', label: 'at least', unit: 'req/s', step: 0.5, atLeast: true },
];

/** The levels of a service level: failing ones in the row, warning ones (and the less used measures) behind "More". */
function SlaLevelsInputs({ s, onChange }: { s: LoadSla; onChange: (s: LoadSla) => void }) {
    const extra = SLA_FIELDS.slice(3).some((f) => s[f.key] !== undefined) || !!s.warn;
    const [more, setMore] = React.useState(extra);
    const setLevel = (k: keyof LoadSlaLevels, v: number | null) => onChange({ ...s, [k]: v ?? undefined });
    const setWarn = (k: keyof LoadSlaLevels, v: number | null) => { const w = { ...(s.warn ?? {}), [k]: v ?? undefined }; const keep = Object.values(w).some((x) => x !== undefined); onChange({ ...s, warn: keep ? w : undefined }); };
    const fields = more ? SLA_FIELDS : SLA_FIELDS.slice(0, 3);
    return (
        <>
            {fields.map((f) => (
                <span key={f.key} style={{ display: 'inline-flex', gap: 2 }}>
                    <InputNumber size="small" min={0} step={f.step ?? 1} placeholder={f.unit} value={s[f.key]} onChange={(v) => setLevel(f.key, v)} addonBefore={f.label} addonAfter={f.unit} style={{ width: f.key === 'throughput' ? 190 : 200 }} aria-label={`${f.label} (fails)`} />
                    {more && <Tooltip title={`Warning level: over it the run still passes, with a warning${f.atLeast ? ' (at least this many)' : ''}`}><InputNumber size="small" min={0} step={f.step ?? 1} placeholder="warn" value={s.warn?.[f.key]} onChange={(v) => setWarn(f.key, v)} style={{ width: 70 }} aria-label={`${f.label} (warning)`} /></Tooltip>}
                </span>
            ))}
            <Button size="small" type="link" onClick={() => setMore(!more)}>{more ? 'Fewer' : 'More levels, warnings'}</Button>
        </>
    );
}

/** A reusable profile of service levels (test/<project>/load/sla/*.sla.json): use one, or save the scenario's levels as one. */
function SlaProfilePicker({ project, sc, set }: { project: string; sc: LoadScenarioDef; set: (p: Partial<LoadScenarioDef>) => void }) {
    const { message } = App.useApp();
    const [list, setList] = React.useState<LoadSlaProfileInfo[]>([]);
    const reload = React.useCallback(() => { if (project) api.loadSlaProfiles(project).then((r) => setList(r.profiles), () => setList([])); }, [project]);
    React.useEffect(reload, [reload]);
    const save = () => {
        let name = sc.name ? `${sc.name} levels` : 'Service levels';
        let busy = false;
        const submit = async (close: () => void) => {
            if (busy) return; // a double click saves once
            if (!name.trim()) { message.error('Give the profile a name.'); return; }
            busy = true;
            inst.update({ okButtonProps: { loading: true } });
            try { const r = await api.loadSaveSlaProfile(project, { name: name.trim(), slas: sc.slas, ...(sc.slaInterval ? { interval: sc.slaInterval } : {}) }); message.success(`Saved ${r.file}`); reload(); set({ slaProfile: r.file, slas: [] }); close(); }
            catch (e) { message.error(errText(e)); }
            finally { busy = false; inst.update({ okButtonProps: { loading: false } }); }
        };
        const inst = Modal.confirm({
            title: 'Save the service levels as a profile', okText: 'Save',
            content: <Input autoFocus defaultValue={name} maxLength={120} onChange={(e) => { name = e.target.value; }} onPressEnter={() => void submit(() => inst.destroy())} aria-label="Profile name" />,
            onOk: (close) => { void submit(close); },
        });
    };
    return (
        <Space wrap>
            <Typography.Text style={{ fontSize: 12 }}>Profile</Typography.Text>
            <Select size="small" style={{ width: 280 }} allowClear placeholder="none (only the levels below)" value={sc.slaProfile} onChange={(v) => set({ slaProfile: v || undefined })} aria-label="Service-level profile"
                options={list.map((p) => ({ value: p.file, label: p.error ? `${p.name} (invalid)` : `${p.name} · ${p.slas} level${p.slas === 1 ? '' : 's'}`, disabled: !!p.error }))} />
            {sc.slaProfile && <Typography.Text type="secondary" style={{ fontSize: 12 }}>its levels are checked too</Typography.Text>}
            <Button size="small" disabled={!sc.slas.length || !project} onClick={save}>Save these as a profile</Button>
        </Space>
    );
}

/** Where a monitor reads from, by kind (what the fields mean). */
const MONITOR_KINDS: Array<{ value: LoadMonitorDef['kind']; label: string }> = [
    { value: 'prometheus', label: 'Prometheus' }, { value: 'json', label: 'JSON value' }, { value: 'ssh', label: 'Linux (SSH)' },
    { value: 'perfmon', label: 'Windows counter' }, { value: 'jolokia', label: 'JMX (Jolokia)' }, { value: 'sql', label: 'Database query' },
    { value: 'dynatrace', label: 'Dynatrace' }, { value: 'datadog', label: 'Datadog' }, { value: 'appdynamics', label: 'AppDynamics' },
];
const APM_MONITORS: Array<LoadMonitorDef['kind']> = ['dynatrace', 'datadog', 'appdynamics'];
/** Each APM tool's address and token headers as its API documents them (the token from an environment variable, never in the file). */
const APM_DEFAULTS: Record<string, { url: string; selector: string; headers: Array<{ key: string; value: string }>; urlHelp: string; selectorLabel: string; selectorHelp: string }> = {
    dynatrace: { url: 'https://{env:DT_ENVIRONMENT}.live.dynatrace.com', selector: 'builtin:service.response.time:avg', headers: [{ key: 'Authorization', value: 'Api-Token {env:DT_API_TOKEN}' }],
        urlHelp: 'Your Dynatrace environment (SaaS: https://<id>.live.dynatrace.com; Managed: https://<host>/e/<id>). The token needs metrics.read (and events.ingest to send events).', selectorLabel: 'Metric selector', selectorHelp: 'A metrics v2 selector; filter to the service under test, e.g. builtin:service.response.time:avg:filter(eq("dt.entity.service","SERVICE-…")). Response times are in microseconds: scale 0.001 for ms.' },
    datadog: { url: 'https://api.datadoghq.com', selector: 'avg:system.cpu.user{*}', headers: [{ key: 'DD-API-KEY', value: '{env:DD_API_KEY}' }, { key: 'DD-APPLICATION-KEY', value: '{env:DD_APP_KEY}' }],
        urlHelp: 'The API of your Datadog site (api.datadoghq.com, api.datadoghq.eu, api.us3.datadoghq.com…). An API key and an application key with metrics read access.', selectorLabel: 'Metrics query', selectorHelp: 'A Datadog metrics query, e.g. avg:trace.http.request.duration{service:shop} or avg:system.cpu.user{host:app01}.' },
    appdynamics: { url: 'https://{env:APPD_CONTROLLER}', selector: 'Overall Application Performance|Average Response Time (ms)', headers: [{ key: 'Authorization', value: 'Bearer {env:APPD_TOKEN}' }],
        urlHelp: 'Your controller (https://<account>.saas.appdynamics.com). An API client token (Bearer).', selectorLabel: 'Metric path', selectorHelp: 'A metric path of the application, e.g. Business Transaction Performance|Business Transactions|web|/checkout|Average Response Time (ms).' },
};
/** Counters teams usually watch, by kind (a click fills them in). */
const MONITOR_PRESETS: Partial<Record<LoadMonitorDef['kind'], Array<{ label: string; set: Partial<LoadMonitorDef> }>>> = {
    dynatrace: [
        { label: 'Service response time', set: { selector: 'builtin:service.response.time:avg', unit: 'ms', scale: 0.001 } },
        { label: 'Service failure rate', set: { selector: 'builtin:service.errors.total.rate:avg', unit: '%' } },
        { label: 'Host CPU', set: { selector: 'builtin:host.cpu.usage:avg', unit: '%' } },
        { label: 'Host memory', set: { selector: 'builtin:host.mem.usage:avg', unit: '%' } },
    ],
    datadog: [
        { label: 'Host CPU (user)', set: { selector: 'avg:system.cpu.user{*}', unit: '%' } },
        { label: 'Request latency', set: { selector: 'avg:trace.http.request.duration{*}', unit: 's' } },
        { label: 'Request errors', set: { selector: 'sum:trace.http.request.errors{*}.as_count()', unit: '' } },
    ],
    appdynamics: [
        { label: 'Average response time', set: { selector: 'Overall Application Performance|Average Response Time (ms)', unit: 'ms' } },
        { label: 'Errors per minute', set: { selector: 'Overall Application Performance|Errors per Minute', unit: '/min' } },
        { label: 'Calls per minute', set: { selector: 'Overall Application Performance|Calls per Minute', unit: '/min' } },
    ],
    perfmon: [
        { label: 'CPU', set: { counter: '\\Processor(_Total)\\% Processor Time', unit: '%' } },
        { label: 'Free memory', set: { counter: '\\Memory\\Available MBytes', unit: 'MB' } },
        { label: 'IIS connections', set: { counter: '\\Web Service(_Total)\\Current Connections', unit: '' } },
        { label: 'ASP.NET queued', set: { counter: '\\ASP.NET\\Requests Queued', unit: '' } },
        { label: '.NET exceptions/s', set: { counter: '\\.NET CLR Exceptions(_Global_)\\# of Exceps Thrown / sec', unit: '/s' } },
        { label: 'SQL Server batches/s', set: { counter: '\\SQLServer:SQL Statistics\\Batch Requests/sec', unit: '/s' } },
    ],
    jolokia: [
        { label: 'Heap used', set: { mbean: 'java.lang:type=Memory', attribute: 'HeapMemoryUsage', innerPath: 'used', scale: 1 / 1048576, unit: 'MB' } },
        { label: 'Threads', set: { mbean: 'java.lang:type=Threading', attribute: 'ThreadCount', innerPath: undefined, scale: undefined, unit: '' } },
        { label: 'GC time/s', set: { mbean: 'java.lang:type=GarbageCollector,name=*', attribute: 'CollectionTime', innerPath: undefined, rate: true, scale: undefined, unit: 'ms/s' } },
    ],
    sql: [
        { label: 'SQL Server batches/s', set: { query: "SELECT cntr_value FROM sys.dm_os_performance_counters WHERE counter_name = 'Batch Requests/sec'", rate: true, unit: '/s' } },
        { label: 'SQL Server sessions', set: { query: 'SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE is_user_process = 1', rate: undefined, unit: '' } },
        { label: 'Oracle commits/s', set: { query: "SELECT value FROM v$sysstat WHERE name = 'user commits'", rate: true, unit: '/s' } },
        { label: 'PostgreSQL active', set: { query: "SELECT count(*) FROM pg_stat_activity WHERE state = 'active'", rate: undefined, unit: '' } },
        { label: 'PostgreSQL commits/s', set: { query: 'SELECT sum(xact_commit) FROM pg_stat_database', rate: true, unit: '/s' } },
    ],
};

/** Servers to watch during the run (Prometheus, JSON, Linux over SSH, Windows counters, JMX, database counters); the load generator is always watched. */
function MonitorsEditor({ sc, set }: { sc: LoadScenarioDef; set: (p: Partial<LoadScenarioDef>) => void }) {
    const list = sc.monitors ?? [];
    const put = (next: LoadMonitorDef[]) => set({ monitors: next.length ? next : undefined, ...(next.length ? {} : { monitorEvery: undefined }) });
    const upd = (i: number, p: Partial<LoadMonitorDef>) => put(list.map((m, j) => (j === i ? { ...m, ...p } : m)));
    const kindChange = (m: LoadMonitorDef, kind: LoadMonitorDef['kind']): LoadMonitorDef => APM_MONITORS.includes(kind)
        ? { name: m.name, kind, url: APM_DEFAULTS[kind].url, selector: APM_DEFAULTS[kind].selector, headers: APM_DEFAULTS[kind].headers.map((h) => ({ ...h })), events: true, ...(kind === 'appdynamics' ? { application: '' } : {}), ...(m.max !== undefined ? { max: m.max } : {}), ...(m.warn !== undefined ? { warn: m.warn } : {}) }
        : ({ name: m.name, kind, url: kind === 'prometheus' || kind === 'json' || kind === 'jolokia' ? m.url : '',
        ...(m.max !== undefined ? { max: m.max } : {}), ...(m.warn !== undefined ? { warn: m.warn } : {}),
        ...(kind === 'prometheus' ? { metric: '' } : kind === 'json' ? { path: '$.measurements[0].value' } : kind === 'ssh' ? { host: '', preset: 'cpu' as const } : kind === 'perfmon' ? { counter: '\\Processor(_Total)\\% Processor Time', unit: '%' } : kind === 'jolokia' ? { mbean: 'java.lang:type=Memory', attribute: 'HeapMemoryUsage', innerPath: 'used', scale: 1 / 1048576, unit: 'MB' } : { connection: '', query: '' }) });
    const alerting = sc.alerting ?? {};
    const src = (m: LoadMonitorDef, i: number) => {
        const f = (span: number, el: React.ReactNode, label: string) => <Col xs={24} md={span}><Form.Item label={label}>{el}</Form.Item></Col>;
        return <>
            {(m.kind === 'prometheus' || m.kind === 'json' || m.kind === 'jolokia') && f(12, <Input className="mono" value={m.url} onChange={(e) => upd(i, { url: e.target.value })} placeholder={m.kind === 'prometheus' ? 'http://api-host:9100/metrics' : m.kind === 'jolokia' ? 'http://app-host:8778/jolokia' : '{config:API_BASE_URL}/actuator/metrics/system.cpu.usage'} aria-label="Monitor URL" />, 'Address')}
            {m.kind === 'prometheus' && f(12, <Input className="mono" value={m.metric ?? ''} onChange={(e) => upd(i, { metric: e.target.value })} placeholder={'node_load1  or  http_requests_total{status="500"}'} aria-label="Metric" />, 'Metric')}
            {m.kind === 'json' && f(12, <Input className="mono" value={m.path ?? ''} onChange={(e) => upd(i, { path: e.target.value })} placeholder="$.measurements[0].value" aria-label="JSON path" />, 'JSON path')}
            {m.kind === 'ssh' && <>
                {f(8, <Input className="mono" value={m.host ?? ''} onChange={(e) => upd(i, { host: e.target.value })} placeholder="ops@app01:22" aria-label="SSH computer" />, 'Computer')}
                {f(8, <Select value={m.preset ?? 'command'} onChange={(v) => upd(i, v === 'command' ? { preset: undefined, command: m.command ?? '' } : { preset: v as LoadMonitorDef['preset'], command: undefined, unit: v === 'load' ? '' : '%' })} aria-label="Measure"
                    options={[{ value: 'cpu', label: 'CPU busy %' }, { value: 'memory', label: 'Memory used %' }, { value: 'load', label: 'Load average' }, { value: 'disk', label: 'Disk used % (/)' }, { value: 'command', label: 'A command…' }]} />, 'Measure')}
                {f(8, <Tooltip title="Private key file (default: your SSH configuration and agent)"><Input className="mono" value={m.identity ?? ''} onChange={(e) => upd(i, { identity: e.target.value || undefined })} placeholder="key file (optional)" aria-label="Key file" /></Tooltip>, 'Key file')}
                {!m.preset && f(24, <Input className="mono" value={m.command ?? ''} onChange={(e) => upd(i, { command: e.target.value })} placeholder="ss -t state established | wc -l" aria-label="Command" />, 'Command')}
            </>}
            {m.kind === 'perfmon' && <>
                {f(16, <Input className="mono" value={m.counter ?? ''} onChange={(e) => upd(i, { counter: e.target.value })} placeholder="\\Processor(_Total)\\% Processor Time" aria-label="Counter" />, 'Counter')}
                {f(8, <Input value={m.host ?? ''} onChange={(e) => upd(i, { host: e.target.value || undefined })} placeholder="computer" aria-label="Windows computer" />, 'Computer')}
            </>}
            {m.kind === 'jolokia' && <>
                {f(10, <Input className="mono" value={m.mbean ?? ''} onChange={(e) => upd(i, { mbean: e.target.value })} placeholder="java.lang:type=Memory" aria-label="MBean" />, 'MBean')}
                {f(8, <Input className="mono" value={m.attribute ?? ''} onChange={(e) => upd(i, { attribute: e.target.value })} placeholder="HeapMemoryUsage" aria-label="Attribute" />, 'Attribute')}
                {f(6, <Input className="mono" value={m.innerPath ?? ''} onChange={(e) => upd(i, { innerPath: e.target.value || undefined })} placeholder="used" aria-label="Inner path" />, 'Inner path')}
            </>}
            {APM_MONITORS.includes(m.kind) && <>
                {f(m.kind === 'appdynamics' ? 10 : 12, <Tooltip title={APM_DEFAULTS[m.kind].urlHelp}><Input className="mono" value={m.url} onChange={(e) => upd(i, { url: e.target.value })} placeholder={APM_DEFAULTS[m.kind].url} aria-label="APM address" /></Tooltip>, 'Address')}
                {m.kind === 'appdynamics' && f(6, <Input value={m.application ?? ''} onChange={(e) => upd(i, { application: e.target.value })} placeholder="Shop" aria-label="AppDynamics application" />, 'Application')}
                {f(m.kind === 'appdynamics' ? 8 : 12, <Tooltip title={APM_DEFAULTS[m.kind].selectorHelp}><Input className="mono" value={m.selector ?? ''} onChange={(e) => upd(i, { selector: e.target.value })} placeholder={APM_DEFAULTS[m.kind].selector} aria-label={APM_DEFAULTS[m.kind].selectorLabel} /></Tooltip>, APM_DEFAULTS[m.kind].selectorLabel)}
                {f(24, <Space direction="vertical" size={4} style={{ width: '100%' }}>
                    {(m.headers ?? []).map((h, k) => <Space.Compact key={k} style={{ width: '100%' }}>
                        <Input className="mono" style={{ width: '34%' }} value={h.key} onChange={(e) => upd(i, { headers: (m.headers ?? []).map((x, j) => (j === k ? { ...x, key: e.target.value } : x)) })} aria-label="Header name" />
                        <Input className="mono" value={h.value} onChange={(e) => upd(i, { headers: (m.headers ?? []).map((x, j) => (j === k ? { ...x, value: e.target.value } : x)) })} aria-label="Header value"
                            status={h.value && !/\{(env|config):[^}]+\}/.test(h.value) ? 'warning' : undefined} />
                    </Space.Compact>)}
                    {(m.headers ?? []).some((h) => h.value && !/\{(env|config):[^}]+\}/.test(h.value)) && <Typography.Text type="warning" style={{ fontSize: 12 }}>A token typed here is saved in the scenario file: use {'{env:NAME}'} or {'{config:KEY}'} instead.</Typography.Text>}
                </Space>, 'Token (from an environment variable or the configuration)')}
                {f(24, <Checkbox checked={!!m.events} onChange={(e) => upd(i, { events: e.target.checked || undefined })}>Send the run's start and end to {MONITOR_KINDS.find((k) => k.value === m.kind)?.label} as events (shown on its timeline)</Checkbox>, '')}
            </>}
            {m.kind === 'sql' && <>
                {f(6, <Input className="mono" value={m.connection ?? ''} onChange={(e) => upd(i, { connection: e.target.value.toUpperCase() })} placeholder="ORDERS" aria-label="Connection" />, 'Connection')}
                {f(18, <Input className="mono" value={m.query ?? ''} onChange={(e) => upd(i, { query: e.target.value })} placeholder="SELECT count(*) FROM pg_stat_activity" aria-label="Query" />, 'Query')}
            </>}
        </>;
    };
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <SectionTitle help="What the servers do while the users hit them, next to the response times. The load generator's own CPU and memory are always recorded. Over the warning level or the maximum, an alert is raised while running; a maximum also fails the run like a service level."
                extra={<>
                    {list.length > 0 && <NumField size="small" min={1} max={300} value={sc.monitorEvery ?? 5} onChange={(v) => v !== undefined && set({ monitorEvery: v })} addonBefore="every" addonAfter="s" width={160} label="Monitor interval" />}
                    <Button size="small" icon={<PlusOutlined />} disabled={list.length >= 20} onClick={() => put([...list, { name: `Monitor ${list.length + 1}`, kind: 'prometheus', url: '', metric: '' }])}>Add a monitor</Button>
                </>}>Server monitors {list.length ? <Tag bordered={false}>{list.length}</Tag> : null}</SectionTitle>
            {!list.length && <Typography.Text type="secondary" className="ap-note">None: only the load generator's CPU and memory are recorded.</Typography.Text>}
            {list.map((m, i) => (
                <div key={i} className="ap-card monitor-row">
                    <div className="ap-card-head">
                        <Input size="small" style={{ width: 200, maxWidth: '100%' }} value={m.name} onChange={(e) => upd(i, { name: e.target.value })} placeholder="Name, e.g. API CPU" aria-label="Monitor name" />
                        <Select size="small" style={{ width: 160 }} value={m.kind} onChange={(k) => put(list.map((x, j) => (j === i ? kindChange(x, k) : x)))} aria-label="Monitor kind" options={MONITOR_KINDS} />
                        {MONITOR_PRESETS[m.kind] && <Select size="small" style={{ width: 150 }} value={null} placeholder="Common…" onChange={(k: number) => upd(i, MONITOR_PRESETS[m.kind]![k].set)} aria-label="Common counters" options={MONITOR_PRESETS[m.kind]!.map((x, k) => ({ value: k, label: x.label }))} />}
                        <span className="ap-grow" />
                        <Button size="small" type="text" icon={<DeleteOutlined />} onClick={() => put(list.filter((_, j) => j !== i))} aria-label="Remove monitor" />
                    </div>
                    <Form layout="vertical" size="small" className="ap-form">
                        <Row gutter={12}>{src(m, i)}</Row>
                        <Row gutter={12} align="bottom">
                            <Col xs={12} md={5}><Form.Item label="Scale" tooltip="Multiply each value, e.g. 0.000001 for bytes to MB"><InputNumber value={m.scale} placeholder="× 1" onChange={(v) => upd(i, { scale: v ?? undefined })} aria-label="Scale" /></Form.Item></Col>
                            <Col xs={12} md={4}><Form.Item label="Unit"><Input value={m.unit ?? ''} onChange={(e) => upd(i, { unit: e.target.value || undefined })} placeholder="unit" aria-label="Unit" /></Form.Item></Col>
                            <Col xs={12} md={5}><Form.Item label="Warning at"><InputNumber value={m.warn} placeholder="none" onChange={(v) => upd(i, { warn: v ?? undefined })} aria-label="Warning level" /></Form.Item></Col>
                            <Col xs={12} md={5}><Form.Item label="Maximum"><InputNumber value={m.max} placeholder="none" onChange={(v) => upd(i, { max: v ?? undefined })} aria-label="Maximum" /></Form.Item></Col>
                            <Col xs={24} md={5}><Form.Item><Tooltip title="A counter (a total that only grows): show how much it grows per second"><Checkbox checked={!!m.rate} onChange={(e) => upd(i, { rate: e.target.checked || undefined })}>per second</Checkbox></Tooltip></Form.Item></Col>
                        </Row>
                    </Form>
                </div>
            ))}
            {list.length > 0 && <div>
                <SectionTitle help="Teams or Slack incoming webhook (or any URL taking JSON with a text field); {config:KEY} or {env:NAME} keeps it out of the file">Alerts</SectionTitle>
                <Space wrap>
                    <Input size="small" className="mono" style={{ width: 320 }} value={alerting.webhook ?? ''} onChange={(e) => { const w = e.target.value; set({ alerting: w || alerting.stopOnCritical ? { ...alerting, webhook: w || undefined } : undefined }); }} placeholder="webhook: {config:LOAD_ALERT_WEBHOOK}" aria-label="Alert webhook" />
                    <Checkbox checked={!!alerting.stopOnCritical} onChange={(e) => set({ alerting: e.target.checked || alerting.webhook ? { ...alerting, stopOnCritical: e.target.checked || undefined } : undefined })}>Stop the run when a monitor goes over its maximum</Checkbox>
                </Space>
            </div>}
        </Space>
    );
}

/** Headers that let the application's APM tool tie its traces to the load test. */
function ApmEditor({ sc, set }: { sc: LoadScenarioDef; set: (p: Partial<LoadScenarioDef>) => void }) {
    const apm = sc.apm ?? {};
    const setApm = (p: Partial<NonNullable<LoadScenarioDef['apm']>>) => { const n = { ...apm, ...p }; set({ apm: n.traceparent || n.dynatrace || n.header ? n : undefined }); };
    return (
        <>
            <SectionTitle help="Headers sent with every request so the application's APM tool can tie its traces to the test.">APM tags</SectionTitle>
            <Space wrap>
                <Tooltip title="W3C Trace Context: a new trace per request, continued by OpenTelemetry, Application Insights, Datadog, New Relic, Dynatrace and AppDynamics agents; failed requests keep their trace id"><Checkbox checked={!!apm.traceparent} onChange={(e) => setApm({ traceparent: e.target.checked || undefined })}>traceparent</Checkbox></Tooltip>
                <Tooltip title="x-dynatrace-test: virtual user, transaction, scenario and run, as Dynatrace's load-testing integration reads them"><Checkbox checked={!!apm.dynatrace} onChange={(e) => setApm({ dynatrace: e.target.checked || undefined })}>Dynatrace test header</Checkbox></Tooltip>
                <Input size="small" className="mono" style={{ width: 150 }} value={apm.header?.name ?? ''} onChange={(e) => setApm({ header: e.target.value ? { name: e.target.value, value: apm.header?.value ?? '{scenario}/{transaction}' } : undefined })} placeholder="Own header: X-Load-Test" aria-label="Own header name" />
                {apm.header && <Input size="small" className="mono" style={{ width: 240 }} value={apm.header.value} onChange={(e) => setApm({ header: { name: apm.header!.name, value: e.target.value } })} placeholder="{scenario}/{transaction}/{user}" aria-label="Own header value" />}
            </Space>
        </>
    );
}

// ---------------------------------------------------------------- run view

function Kpi({ label, value, tone }: { label: string; value: React.ReactNode; tone?: 'good' | 'bad' }) {
    return <div className="kpi"><b style={{ color: tone === 'bad' ? '#cf222e' : tone === 'good' ? '#1a7f37' : undefined }}>{value}</b><span>{label}</span></div>;
}

/**
 * This run's number (a) against an earlier one (b): ▲/▼ with the change, green when better, red when worse, "≈ same"
 * within normal variation. The same rule as Compare (src/load/labels.ts changeVerdict), so one change gets one verdict.
 */
function Delta({ a, b, kind, unit = '', of = 'Baseline' }: { a: number; b?: number; kind: ChangeKind; unit?: string; of?: string }) {
    if (b === undefined || !Number.isFinite(b) || !Number.isFinite(a)) return null;
    const { verdict, pct, diff } = changeVerdict(b, a, kind);
    const change = kind === 'errorRate' ? `${Math.abs(pct).toFixed(2)} pts` : `${Math.abs(pct).toFixed(0)}%`;
    const tip = `${of}: ${b}${unit}. ${verdict === 'same' ? 'Within normal run-to-run variation' : verdict === 'better' ? 'Better' : 'Worse'} (${SAME_RULE_SHORT}).`;
    const shows = kind === 'errorRate' ? Math.abs(pct) >= 0.005 : Math.round(Math.abs(pct)) >= 1;
    if (verdict === 'same') return <Tooltip title={tip}><Typography.Text type="secondary" style={{ fontSize: 11 }}> (≈ same{shows ? `, ${diff > 0 ? '+' : '−'}${change}` : ''})</Typography.Text></Tooltip>;
    return <Tooltip title={tip}><span style={{ fontSize: 11, color: verdict === 'worse' ? '#cf222e' : '#1a7f37' }} aria-label={`${verdict}, ${diff > 0 ? 'up' : 'down'} ${change}`}> {diff > 0 ? <ArrowUpOutlined /> : <ArrowDownOutlined />}{change} {verdict}</span></Tooltip>;
}
const SAME_RULE_SHORT = 'response times: under 10% or under 20 ms is the same; throughput: under 10%; errors: under 0.1 points';

const TX_COLORS = ['#0969da', '#1a7f37', '#bf8700', '#8250df', '#cf222e', '#1b7c83', '#bc4c00', '#6e7781'];

/** One failed exchange: what was sent and what came back (secrets masked by the engine). */
function Sample({ s }: { s: LoadErrorSample }) {
    const head = (h: Record<string, string>) => Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\n');
    return (
        <div className="sample">
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>At {dur(s.t)}{s.user !== undefined ? ` · user ${s.user + 1}` : ''}{s.response ? ` · HTTP ${s.response.status} in ${s.response.timeMs} ms` : ''}{s.page ? ` · on ${s.page}` : ''}</Typography.Text>
            {s.request && <pre aria-label="Request">{`${s.request.method} ${s.request.url}\n${head(s.request.headers)}${s.request.body ? `\n\n${s.request.body}` : ''}`}</pre>}
            {s.response && <pre aria-label="Response">{`HTTP ${s.response.status} ${s.response.statusText ?? ''}\n${head(s.response.headers)}${s.response.body ? `\n\n${s.response.body}` : ''}`}</pre>}
        </div>
    );
}

const PHASES: Array<{ key: keyof LoadPhases; label: string; color: string }> = [
    { key: 'blocked', label: 'Waiting for a connection', color: '#d0d7de' },
    { key: 'dns', label: 'DNS', color: '#8250df' },
    { key: 'connect', label: 'Connect', color: '#bf8700' },
    { key: 'tls', label: 'TLS', color: '#bc4c00' },
    { key: 'send', label: 'Send', color: '#0969da' },
    { key: 'wait', label: 'Waiting for the server (first byte)', color: '#1a7f37' },
    { key: 'download', label: 'Download', color: '#54aeff' },
];

/** The average exchange split into its phases (a bar; the numbers on hover). */
function PhaseBar({ p }: { p: LoadPhases }) {
    const total = PHASES.reduce((n, x) => n + p[x.key], 0);
    if (total <= 0) return null;
    return (
        <Tooltip title={<div>{PHASES.filter((x) => p[x.key] > 0).map((x) => <div key={x.key}><span style={{ display: 'inline-block', width: 8, height: 8, background: x.color, marginRight: 6 }} />{x.label}: {p[x.key]} ms</div>)}</div>}>
            <div className="phase-bar" role="img" aria-label={PHASES.filter((x) => p[x.key] > 0).map((x) => `${x.label} ${p[x.key]} ms`).join(', ')}>
                {PHASES.filter((x) => p[x.key] > 0).map((x) => <span key={x.key} style={{ width: `${(100 * p[x.key]) / total}%`, background: x.color }} />)}
            </div>
        </Tooltip>
    );
}

function TxErrors({ t }: { t: LoadTx }) {
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={2}>
            {t.topErrors.map((e, i) => (
                <Collapse key={i} size="small" ghost items={[{ key: 'x', label: <Typography.Text type="danger" className="mono">{e.count.toLocaleString()} × {e.message}</Typography.Text>,
                    children: e.samples?.length ? e.samples.map((x, j) => <Sample key={j} s={x} />) : <Typography.Text type="secondary">No details were kept for this error.</Typography.Text> }]} />
            ))}
        </Space>
    );
}


const OVERLAY_COLORS = ['#1677ff', '#d4380d', '#389e0d', '#722ed1'];
/** Analysis of a finished run: a range (default the steady part), monitors against response times, the baseline, other runs on one axis. */
function AnalysisPanel({ d, others, bare }: { d: LoadRunDetailDef; others: LoadRunInfoDef[]; bare?: boolean }) {
    const { message } = App.useApp();
    const [a, setA] = React.useState<LoadAnalysisDef | null>(null);
    const [range, setRange] = React.useState<[number, number] | null>(null);
    const [with_, setWith] = React.useState<string[]>([]);
    const [metric, setMetric] = React.useState<'p95' | 'avg' | 'throughput' | 'errors' | 'users'>('p95');
    const [ov, setOv] = React.useState<Array<{ id: string; label: string; points: Array<{ t: number; v: number }> }> | null>(null);
    const once = useInFlight();
    const load = React.useCallback((r?: [number, number]) => api.loadAnalysis(d.id, r ? { from: r[0], to: r[1] } : undefined).then((x) => { setA(x); if (!r) setRange(x.steady ? [x.steady.from, x.steady.to] : null); }, (e) => message.error(errText(e))), [d.id, message]);
    React.useEffect(() => { void load(); }, [load]);
    React.useEffect(() => { if (!with_.length) { setOv(null); return; } void api.loadOverlay([d.id, ...with_], metric).then((x) => setOv(x.series), () => setOv(null)); }, [d.id, with_, metric]);
    if (!a) return null;
    const bounds = a.intervals.length ? [a.intervals[0].t0, a.intervals[a.intervals.length - 1].t1] : [0, 0];
    const marks = [...new Set(a.intervals.flatMap((i) => [i.t0, i.t1]))];
    const t = a.range.total;
    const cols = [
        { title: 'Transaction', dataIndex: 'name' }, { title: 'Requests', dataIndex: 'count', align: 'right' as const },
        { title: 'Errors', render: (_: unknown, x: LoadRangeTx) => `${x.errorRate.toFixed(2)}%`, align: 'right' as const },
        ...(['avg', 'p50', 'p90', 'p95', 'p99'] as const).map((k) => ({ title: k === 'avg' ? 'Average' : k, render: (_: unknown, x: LoadRangeTx) => `${x[k]} ms`, align: 'right' as const })),
        { title: 'Req/s', render: (_: unknown, x: LoadRangeTx) => x.throughput.toFixed(1), align: 'right' as const },
    ];
    const toggleBaseline = () => once.run('baseline', async () => { try { await api.loadSetBaseline(d.id, !a.isBaseline); message.success(a.isBaseline ? 'No longer the baseline' : 'This run is now the baseline of its scenario'); void load(range ?? undefined); } catch (e) { message.error(errText(e)); } });
    const body = (
            <Space direction="vertical" style={{ width: '100%' }} size={14}>
                {a.intervals.length > 1 && <div>
                    <Space wrap>
                        <Typography.Text style={{ fontSize: 12 }}>Range</Typography.Text>
                        <Select size="small" style={{ width: 90 }} value={range?.[0] ?? bounds[0]} onChange={(v: number) => setRange([v, Math.max(v, range?.[1] ?? bounds[1])])} options={marks.slice(0, -1).map((m) => ({ value: m, label: `${m} s` }))} aria-label="From" />
                        <Select size="small" style={{ width: 90 }} value={range?.[1] ?? bounds[1]} onChange={(v: number) => setRange([Math.min(range?.[0] ?? bounds[0], v), v])} options={marks.slice(1).map((m) => ({ value: m, label: `${m} s` }))} aria-label="To" />
                        <Button size="small" onClick={() => range && void load(range)}>Apply</Button>
                        {a.steady && <Button size="small" type="link" onClick={() => { setRange([a.steady!.from, a.steady!.to]); void load([a.steady!.from, a.steady!.to]); }}>Steady part ({a.steady.from}–{a.steady.to} s)</Button>}
                        <Button size="small" type="link" onClick={() => { setRange([bounds[0], bounds[1]]); void load([bounds[0], bounds[1]]); }}>Whole run</Button>
                    </Space>
                    <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '6px 0' }}>{a.range.from}–{a.range.to} s ({a.range.intervals} intervals): {t.count.toLocaleString()} requests, {t.errorRate.toFixed(2)}% errors, p95 {t.p95} ms, p99 {t.p99} ms, {t.throughput.toFixed(1)} req/s{a.range.exact ? '' : ' (percentiles approximate: an older result)'}.</Typography.Paragraph>
                    <Table size="small" rowKey="id" pagination={false} dataSource={[t, ...a.range.tx]} columns={cols} />
                </div>}
                {a.correlation.length > 0 && <div>
                    <Typography.Text strong style={{ fontSize: 13 }}>Monitors and response times</Typography.Text>
                    <div style={{ fontSize: 12 }}>{a.correlation.map((c) => <div key={c.monitor}><Tag color={c.strength === 'strong' ? 'red' : c.strength === 'moderate' ? 'orange' : 'default'}>{c.strength === 'none' ? 'no link' : `${c.strength} ${c.r > 0 ? 'rise together' : 'move apart'}`}</Tag>{c.monitor}: r = {c.r} over {c.n} samples</div>)}</div>
                </div>}
                <div>
                    <Space wrap>
                        <Typography.Text strong style={{ fontSize: 13 }}>Baseline</Typography.Text>
                        <Button size="small" type={a.isBaseline ? 'primary' : 'default'} onClick={() => void toggleBaseline()}>{a.isBaseline ? 'This run is the baseline' : 'Make this run the baseline'}</Button>
                    </Space>
                    {a.baseline && <div style={{ marginTop: 6 }}>
                        <Alert type={a.baseline.regression.pass ? 'success' : 'error'} showIcon message={`${a.baseline.regression.pass ? 'Not worse than' : 'Worse than'} the baseline of ${new Date(a.baseline.startedAt).toLocaleString()}${a.baseline.gateFromScenario ? '' : ' (default gate: p95 / average +10%, errors +1 point, throughput −10%; set the scenario\'s own gate to fail runs)'}`} description={a.baseline.regression.details.join(' · ')} />
                    </div>}
                </div>
                {others.length > 0 && <div>
                    <Space wrap>
                        <Typography.Text strong style={{ fontSize: 13 }}>Side by side</Typography.Text>
                        <Select size="small" mode="multiple" style={{ minWidth: 320 }} placeholder="Other runs of this scenario (up to 3)" value={with_} onChange={(v: string[]) => setWith(v.slice(0, 3))} aria-label="Runs to compare"
                            options={others.map((r) => ({ value: r.id, label: `${new Date(r.startedAt).toLocaleString()}${r.baseline ? ' (baseline)' : ''}` }))} />
                        {with_.length > 0 && <Dropdown menu={{ items: [{ key: 'html', label: 'Comparison report (HTML)' }, { key: 'pdf', label: 'Comparison report (PDF)' }], onClick: async ({ key }) => {
                            try { const r = await api.loadReport(d.id, key as 'html' | 'pdf', with_); const el = document.createElement('a'); el.href = URL.createObjectURL(r.blob); el.download = r.name; el.click(); URL.revokeObjectURL(el.href); } catch (e) { message.error(errText(e)); }
                        } }}><Button size="small" icon={<DownloadOutlined />}>Comparison report</Button></Dropdown>}
                        <Segmented size="small" value={metric} onChange={(v) => setMetric(v as typeof metric)} options={[{ value: 'p95', label: 'p95' }, { value: 'avg', label: 'Average' }, { value: 'throughput', label: 'Req/s' }, { value: 'errors', label: 'Errors' }, { value: 'users', label: 'Users' }]} />
                    </Space>
                    {ov && ov.length > 0 && (() => {
                        const xs = [...new Set(ov.flatMap((s) => s.points.map((p) => p.t)))].sort((x, y) => x - y);
                        return <LineChart height={200} x={xs} series={ov.map((s, k) => { const m = new Map(s.points.map((p) => [p.t, p.v])); return { name: k === 0 ? 'This run' : s.label, color: OVERLAY_COLORS[k], values: xs.map((x) => m.get(x) ?? NaN), unit: metric === 'p95' || metric === 'avg' ? 'ms' : '' }; })} xFormat={(v) => `${v} s`} />;
                    })()}
                </div>}
            </Space>
    );
    return bare ? body : <Collapse size="small" items={[{ key: 'a', label: <b>Analysis</b>, children: body }]} />;
}

/**
 * A run's transactions. In a narrow panel (a 1024 px window) the columns that fit are shown (request, errors, average,
 * 95%, per second; the count under the name) and the rest are in the row's tooltip, without a sideways scroll.
 */
function TxTable({ list, name, sel, onSel, base }: { list: LoadTx[]; name: (t: LoadTx) => string; sel: string | null; onSel: (id: string | null) => void; base: Map<string, LoadTx> }) {
    const box = React.useRef<HTMLDivElement>(null);
    const [w, setW] = React.useState(1200);
    React.useEffect(() => {
        const el = box.current; if (!el) return;
        const ro = new ResizeObserver(() => setW(el.clientWidth || 1200)); ro.observe(el); setW(el.clientWidth || 1200);
        return () => ro.disconnect();
    }, []);
    const narrow = w < 820;
    const errCol = { title: 'Errors', dataIndex: 'errorRate', width: narrow ? 78 : 100, align: 'right' as const, render: (v: number, t: LoadTx) => <span style={{ color: v > 0 ? '#cf222e' : undefined }}>{v.toFixed(2)}%{base.get(t.id) && <Delta a={v} b={base.get(t.id)!.errorRate} kind="errorRate" unit="%" />}</span> };
    const avgCol = { title: 'Avg', dataIndex: 'avg', width: narrow ? 72 : 100, align: 'right' as const, render: (v: number, t: LoadTx) => <>{ms(v)}{base.get(t.id) && <Delta a={v} b={base.get(t.id)!.avg} kind="time" unit=" ms" />}</> };
    const p95Col = { title: '95%', dataIndex: 'p95', width: narrow ? 72 : 100, align: 'right' as const, render: (v: number, t: LoadTx) => <>{ms(v)}{base.get(t.id) && <Delta a={v} b={base.get(t.id)!.p95} kind="time" unit=" ms" />}</> };
    const perSec = { title: narrow ? '/ s' : 'Per second', dataIndex: 'throughput', width: narrow ? 50 : 90, align: 'right' as const, render: (v: number) => v.toFixed(2) };
    const columns = narrow ? [
        // The whole name wraps (its number, "(2)", is what tells two requests apart: never cut off).
        { title: 'Request', dataIndex: 'name', render: (_: string, t: LoadTx) => <Tooltip title={`${name(t)}: ${t.count.toLocaleString()} requests · 50% ${ms(t.p50)} · 90% ${ms(t.p90)} · 99% ${ms(t.p99)} · max ${ms(t.max)}`}><div style={{ minWidth: 0 }}><div style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{name(t)}</div><Typography.Text type="secondary" style={{ fontSize: 11 }}>{t.count.toLocaleString()} requests</Typography.Text></div></Tooltip> },
        errCol, avgCol, p95Col, perSec,
    ] : [
        { title: 'Request', dataIndex: 'name', width: 190, fixed: 'left' as const, ellipsis: { showTitle: true }, render: (_: string, t: LoadTx) => name(t) },
        { title: 'Count', dataIndex: 'count', width: 70, align: 'right' as const, render: (v: number) => v.toLocaleString() },
        errCol, avgCol,
        { title: '50%', dataIndex: 'p50', width: 80, align: 'right' as const, render: ms },
        { title: '90%', dataIndex: 'p90', width: 80, align: 'right' as const, render: ms },
        p95Col,
        { title: '99%', dataIndex: 'p99', width: 80, align: 'right' as const, render: ms },
        { title: 'Max', dataIndex: 'max', width: 80, align: 'right' as const, render: ms },
        perSec,
        { title: 'Where the time goes', key: 'phases', width: 200, render: (_: unknown, t: LoadTx) => (t.phases ? <PhaseBar p={t.phases} /> : null) },
    ];
    return (
        <div ref={box}>
            <Table<LoadTx> size="small" rowKey="id" pagination={false} dataSource={list} tableLayout="fixed" scroll={narrow ? undefined : { x: 1100 }}
                rowClassName={(t) => (t.id === sel ? 'ant-table-row-selected' : '')}
                onRow={(t) => ({ onClick: () => onSel(t.id === sel ? null : t.id), style: { cursor: 'pointer' } })}
                expandable={{ rowExpandable: (t) => t.topErrors.length > 0, expandedRowRender: (t) => <TxErrors t={t} />, columnWidth: narrow ? 32 : undefined }}
                columns={columns} />
        </div>
    );
}

function RunView({ id, runs, onChanged }: { id: string; runs: LoadRunInfoDef[]; onChanged: () => void }) {
    const { message, modal } = App.useApp();
    const [d, setD] = React.useState<LoadRunDetailDef | null>(null);
    const [err, setErr] = React.useState<string | null>(null);
    const [baseId, setBaseId] = React.useState<string | undefined>();
    const [base, setBase] = React.useState<LoadRunDetailDef | null>(null);
    const [txSel, setTxSel] = React.useState<string | null>(null);
    // A second click on Stop, Share, a load step or a download while the first is on its way is ignored.
    const once = useInFlight();
    const load = React.useCallback(() => api.loadRun(id).then(setD).catch((e) => setErr(errText(e))), [id]);
    // The tab is in the address (#/perf-runs/<id>/~tx) once the run is read (its tabs depend on its state).
    const runTabs = [d?.state === 'finished' && !!d.result && 'summary', 'charts', !!(d?.result ?? d?.live)?.transactions.length && 'tx', d?.state === 'finished' && !!d.result && 'analysis'];
    const [tab, setTab] = useRouteTab('perf-run', 'summary', runTabs, d && d.id === id ? ['perf-runs', id] : null);
    React.useEffect(() => { setD(null); setBaseId(undefined); void load(); }, [load]);
    const live = d && (d.state === 'running' || d.state === 'stopping');
    React.useEffect(() => { if (!live) return; const t = setInterval(() => { void load(); }, 1000); return () => clearInterval(t); }, [live, load]);
    React.useEffect(() => { if (d && !live) onChanged(); }, [d?.state]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => { setBase(null); if (baseId) api.loadRun(baseId).then(setBase).catch(() => setBase(null)); }, [baseId]);
    if (err) return <Alert type="error" showIcon style={{ margin: 12 }} message={err} />;
    if (!d) return <Spin style={{ margin: 40 }} />;
    const s = d.result ?? d.live;
    const tl = s?.timeline ?? [];
    const others = runs.filter((r) => r.id !== id && r.scenario === d.scenario && r.state === 'finished');
    const bt = base?.result?.total;
    const btx = new Map((base?.result?.transactions ?? []).map((t) => [t.id, t]));
    const downloadJunit = () => once.run('download', async () => {
        try {
            const xml = await api.loadJunit(id);
            const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([xml], { type: 'application/xml' })); a.download = `load-${id}.junit.xml`; a.click(); URL.revokeObjectURL(a.href);
        } catch (e) { message.error(errText(e)); }
    });
    const report = (format: 'html' | 'xlsx' | 'pdf' | 'docx') => once.run('download', async () => {
        try { const r = await api.loadReport(id, format); const a = document.createElement('a'); a.href = URL.createObjectURL(r.blob); a.download = r.name; a.click(); URL.revokeObjectURL(a.href); }
        catch (e) { message.error(errText(e)); }
    });
    // Per transaction: one chart for the chosen one, and the 95% of the busiest ones together.
    const txt = s?.txTimeline ?? {};
    const seconds = tl.map((x) => x.t);
    const fill = (id: string, key: 'p95' | 'avg') => { const m = new Map((txt[id] ?? []).map((p) => [p.t, p[key]])); let last = 0; return seconds.map((t) => { const v = m.get(t); if (v !== undefined) last = v; return last; }); };
    // Two requests with the same name are numbered in collection order (as in Compare and the reports).
    const txLabels = sameNameLabels(s?.transactions ?? []);
    const txName = (t: { id: string; name: string }) => labelOf(txLabels, t);
    const busiest = [...(s?.transactions ?? [])].sort((a, b) => b.count - a.count).slice(0, TX_COLORS.length);
    const chosen = s?.transactions.find((t) => t.id === txSel) ?? null;
    const chosenTl = chosen ? txt[chosen.id] ?? [] : [];
    const pops = s?.populations ?? [];
    const verdict = d.state === 'error' ? <Tag color="error">Could not run</Tag> : live ? <Tag color="processing">{d.state === 'stopping' ? 'Stopping…' : 'Running'}</Tag>
        : <>{d.result?.passed ? <Tag color="success" icon={<CheckCircleFilled />}>Passed</Tag> : <Tag color="error" icon={<CloseCircleFilled />}>Failed</Tag>}{d.result?.stopReason === 'stopped' && <Tag color="warning" icon={<StopOutlined />}>Stopped at {Math.round(d.result.elapsed)} s of {d.definition.policy.duration} s</Tag>}</>;
    return (
        <div style={{ padding: 16, overflow: 'auto', height: '100%' }}>
            <Space direction="vertical" size={14} style={{ width: '100%' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    {verdict}
                    <Typography.Text strong style={{ fontSize: 15 }}>{d.name}</Typography.Text>
                    <Typography.Text type="secondary">{d.project} / {d.env} · {new Date(d.startedAt).toLocaleString()}{d.result ? ` · ${dur(d.result.elapsed)}` : ''}</Typography.Text>
                    <div style={{ flex: 1 }} />
                    {live && d.state === 'running' && <Space.Compact>
                        {[0.5, 1, 1.5, 2].map((f) => <Tooltip key={f} title={`Run at ${f * 100}% of the planned load from now`}><Button size="small" type={(d.loadFactor ?? 1) === f ? 'primary' : 'default'} onClick={() => void once.run('adjust', async () => { try { await api.loadAdjust(id, f); void load(); } catch (e) { message.error(errText(e)); } })}>{f * 100}%</Button></Tooltip>)}
                    </Space.Compact>}
                    {live && <Button danger icon={<StopOutlined />} disabled={d.state === 'stopping'} loading={once.busy('stop')} onClick={() => void once.run('stop', async () => { try { await api.loadStop(id); void load(); } catch (e) { message.error(errText(e)); } })}>Stop</Button>}
                    {d.state === 'finished' && <>
                        {others.length > 0 && <Select size="small" allowClear placeholder="Compare with an earlier run" style={{ width: 260 }} value={baseId} onChange={setBaseId}
                            options={others.map((r) => ({ value: r.id, label: `${new Date(r.startedAt).toLocaleString()} · p95 ${r.summary?.p95 ?? '?'} ms` }))} />}
                        <Dropdown menu={{ items: [{ key: 'html', label: 'HTML report (charts, errors; to share or print)' }, { key: 'pdf', label: 'PDF report' }, { key: 'docx', label: 'Word document' }, { key: 'xlsx', label: 'Excel workbook (all numbers, timelines)' }, { type: 'divider' }, { key: 'junit', label: 'JUnit XML (one test per service level, for a pipeline)' }],
                            onClick: ({ key }) => (key === 'junit' ? void downloadJunit() : void report(key as 'html' | 'xlsx' | 'pdf' | 'docx')) }}>
                            <Button size="small" icon={<DownloadOutlined />} loading={once.busy('download')}>Report</Button>
                        </Dropdown>
                        {others.length > 0 && <Button size="small" onClick={() => navigate(['perf-compare', ...d.scenario.split('/'), '@', others[0].id, id])}>Compare with…</Button>}
                        <Button size="small" loading={once.busy('share')} onClick={() => void once.run('share', async () => { try { const t = await api.loadShare(id); message.success(`Shared with the team: ${t.file}`); } catch (e) { message.error(errText(e)); } })}>Share with the team</Button>
                        <Dropdown menu={{ items: [{ key: 'del', danger: true, icon: <DeleteOutlined />, label: 'Delete this run…' }], onClick: () => modal.confirm({ title: 'Delete this run?', content: 'Its results are removed from this computer.', okButtonProps: { danger: true }, onOk: async () => { try { await api.loadDeleteRun(id); onChanged(); navigate(['perf-runs']); } catch (e) { message.error(errText(e)); } } }) }}><Button size="small" aria-label="More">⋯</Button></Dropdown>
                    </>}
                </div>
                {d.message && <Alert type={d.state === 'error' ? 'error' : 'info'} showIcon message={d.message} />}
                {d.result?.stopReason === 'data-used' && <Alert type="info" showIcon message="Ended when every test data row had been used once." />}
                {d.result?.stopReason === 'error-rate' && <Alert type="error" showIcon message={`Stopped early: more than ${d.definition.stopOnErrorRate}% of the requests failed.`} />}
                {d.result?.stopReason === 'stopped' && <Alert type="info" showIcon message="Stopped before the end." />}
                {d.result?.stopReason === 'alert' && <Alert type="error" showIcon message="Stopped: a monitor went over its maximum." />}
                {!!s?.alerts?.length && <Alert type={s.alerts.some((a) => a.level === 'critical') ? 'error' : 'warning'} showIcon message={`Alerts (${s.alerts.length})`}
                    description={<div className="mono" style={{ fontSize: 12 }}>{s.alerts.slice(-8).map((a, k) => <div key={k}>{a.level === 'critical' ? '🔴' : a.level === 'warning' ? '🟠' : '🟢'} {Math.round(a.t)} s · {a.message}</div>)}</div>} />}
                {s?.overload && <Alert type="warning" showIcon message="The load generator was the bottleneck" description={s.overload} />}
                {!!d.generators?.length && <GeneratorsHealth gens={d.generators} />}
                {live && <Progress percent={Math.min(100, Math.round(((s?.elapsed ?? 0) / d.duration) * 100))} status={(s?.total?.errorRate ?? 0) > 0 ? 'exception' : 'active'} strokeColor={(s?.total?.errorRate ?? 0) > 0 ? '#cf222e' : undefined} format={() => `${dur(s?.elapsed ?? 0)} of ${dur(d.duration)}${(s?.total?.errorRate ?? 0) > 0 ? ` · ${s!.total.errorRate.toFixed(0)}% errors` : ''}`} />}
                {s && <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap' }}>
                    <Kpi label="Users now" value={s.users} />
                    <Kpi label="Requests" value={<>{s.total.count.toLocaleString()}{bt && <Delta a={s.total.count} b={bt.count} kind="rate" />}</>} />
                    <Kpi label="Requests / s" value={<>{s.total.throughput.toFixed(1)}{bt && <Delta a={s.total.throughput} b={bt.throughput} kind="rate" />}</>} />
                    <Kpi label="Errors" value={<>{s.total.errorRate.toFixed(2)}%{bt && <Delta a={s.total.errorRate} b={bt.errorRate} kind="errorRate" unit="%" />}</>} tone={s.total.errorRate > 0 ? 'bad' : 'good'} />
                    <Kpi label="Average" value={<>{ms(s.total.avg)}{bt && <Delta a={s.total.avg} b={bt.avg} kind="time" unit=" ms" />}</>} />
                    <Kpi label="95% under" value={<>{ms(s.total.p95)}{bt && <Delta a={s.total.p95} b={bt.p95} kind="time" unit=" ms" />}</>} />
                    <Kpi label="99% under" value={ms(s.total.p99)} />
                    <Kpi label="Iterations" value={s.iterations.toLocaleString()} />
                    {(runs.find((x) => x.id === id)?.workers ?? 0) > 1 && <Tooltip title="Threads of this computer that sent the load, each with its share of the users; the results are merged exactly"><span><Kpi label="Threads" value={runs.find((x) => x.id === id)!.workers!} /></span></Tooltip>}
                    {s.dropped !== undefined && <Tooltip title="Visits that were due but never served: they waited for a free user longer than the scenario's time-out, or until the end"><span><Kpi label="Not served" value={s.dropped.toLocaleString()} tone={s.dropped > 0 ? 'bad' : 'good'} /></span></Tooltip>}
                    {s.late && <Tooltip title={`Visits that started late because every user was busy${s.late.count ? ` (on average ${Math.round(s.late.avgMs)} ms, at most ${Math.round(s.late.maxMs)} ms)` : ''}. Their waiting is counted in their response times: times are from when each visit was due.`}><span><Kpi label="Started late" value={s.late.count.toLocaleString()} tone={s.late.count > 0 ? 'bad' : 'good'} /></span></Tooltip>}
                    {s.approximate && <Tooltip title={s.approximate}><span><Tag bordered={false} color="default" style={{ marginInline: 0 }}>live: approximate</Tag></span></Tooltip>}
                </div>}
                {pops.length > 1 && <div className="pop-row" aria-label="User paths">
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>User paths:</Typography.Text>
                    {pops.map((p, i) => <Tag key={p.name} bordered={false} color={['purple', 'blue', 'green', 'gold', 'magenta', 'cyan'][i % 6]}>{p.name} · {p.share}%{live ? ` · ${p.users} user${p.users === 1 ? '' : 's'} now` : ''}</Tag>)}
                </div>}
                <Tabs size="small" className="ap-tabs" activeKey={tab} onChange={setTab} items={[
                    ...(d.state === 'finished' && d.result ? [{ key: 'summary', label: <span>Summary{d.result.slas.length ? <Tag bordered={false} color={d.result.slas.every((x) => x.pass) ? 'success' : 'error'} style={{ marginInlineStart: 4 }}>{d.result.slas.filter((x) => x.pass).length}/{d.result.slas.length}</Tag> : null}</span>, children: <Space direction="vertical" size={14} style={{ width: '100%' }}>
                        <RunSummary id={d.id} />
                        {d.result && d.result.slas.length > 0 && <div>
                            <SectionTitle>Service levels</SectionTitle>
                            <Space direction="vertical">{d.result.slas.map((x, i) => <span key={i}>{!x.pass ? <CloseCircleFilled style={{ color: '#cf1322' }} /> : x.level === 'warning' ? <CheckCircleFilled style={{ color: '#d48806' }} /> : <CheckCircleFilled style={{ color: '#389e0d' }} />} <b>{x.name}</b>{x.sla.per === 'interval' ? ' (every interval)' : ''}: {x.details.join(', ')}{x.level === 'warning' ? ' — warning' : ''}</span>)}</Space>
                        </div>}
                        <InsightsPanel d={d} />
                    <PhasesPanel d={d} />
                    </Space> }] : []),
                    { key: 'charts', label: 'Charts', children: <Space direction="vertical" size={14} style={{ width: '100%' }}>
                        {tl.length <= 1 && <Typography.Text type="secondary">{live ? 'The charts start after a couple of seconds…' : 'The run was too short for charts.'}</Typography.Text>}
                        {tl.length > 1 && <Row gutter={16}>
                            <Col xs={24} xl={12}><LineChart title="Load" x={tl.map((x) => x.t)} xMax={d.duration} series={[{ name: 'Users', color: C.users, values: tl.map((x) => x.users), area: true }, { name: 'Requests/s', color: C.rps, values: tl.map((x) => x.requests), right: true }]} /></Col>
                            <Col xs={24} xl={12}><LineChart title="Response time" x={tl.map((x) => x.t)} xMax={d.duration} series={[{ name: 'Average', color: C.avg, values: tl.map((x) => x.avg), unit: ' ms' }, { name: '95%', color: C.p95, values: tl.map((x) => x.p95), unit: ' ms' }, { name: 'Errors/s', color: C.errors, values: tl.map((x) => x.errors), right: true }]} /></Col>
                        </Row>}
                        {tl.length > 1 && busiest.length > 1 && Object.keys(txt).length > 0 && <LineChart title="95% response time by transaction" x={seconds} xMax={d.duration}
                            series={busiest.map((t, i) => ({ name: txName(t), color: TX_COLORS[i], values: fill(t.id, 'p95'), unit: ' ms' }))} />}
                        {(s?.monitors ?? []).some((m) => m.points.length > 1 || m.error) && <div>
                            <SectionTitle>Monitoring</SectionTitle>
                            <Row gutter={[16, 8]}>{(s?.monitors ?? []).map((m) => (
                                <Col key={m.name} xs={24} lg={12} xl={8}>
                                    {m.points.length > 1 ? <LineChart height={130} title={`${m.name}${m.unit ? ` (${m.unit})` : ''}${m.max !== undefined ? ` · max ${m.max}` : ''}`} x={m.points.map((p) => p.t)} xMax={d.duration}
                                        series={[{ name: m.name, color: m.generator ? '#6e7781' : m.max !== undefined && m.points.some((p) => p.v > m.max!) ? C.errors : C.users, values: m.points.map((p) => p.v), unit: m.unit ? ` ${m.unit}` : '', area: true }]} />
                                        : <Typography.Text type="secondary" style={{ fontSize: 12 }}><b>{m.name}</b>: {m.error ? <Typography.Text type="danger">{m.error}</Typography.Text> : live ? 'waiting for values…' : 'no values were recorded'}</Typography.Text>}
                                    {m.error && m.points.length > 1 && <Typography.Text type="danger" style={{ fontSize: 11 }}>Last read failed: {m.error}</Typography.Text>}
                                </Col>))}
                            </Row>
                        </div>}
                    </Space> },
                    ...(s && s.transactions.length > 0 ? [{ key: 'tx', label: <span>Transactions<Tag bordered={false} style={{ marginInlineStart: 4 }}>{s.transactions.length}</Tag></span>, children: <div>
                    <Typography.Text type="secondary" className="ap-note" style={{ marginBottom: 6 }}>Click a row for its chart; open a row with errors for what was sent and received.</Typography.Text>
                    <TxTable list={s.transactions} name={txName} sel={txSel} onSel={setTxSel} base={btx} />
                    {chosen && <div style={{ marginTop: 12 }}>
                        {chosenTl.length > 1 ? <Row gutter={16}>
                            <Col xs={24} xl={12}><LineChart title={`${txName(chosen)}: response time`} x={chosenTl.map((p) => p.t)} xMax={d.duration} series={[{ name: 'Average', color: C.avg, values: chosenTl.map((p) => p.avg), unit: ' ms' }, { name: '95%', color: C.p95, values: chosenTl.map((p) => p.p95), unit: ' ms' }]} /></Col>
                            <Col xs={24} xl={12}><LineChart title={`${txName(chosen)}: per second`} x={chosenTl.map((p) => p.t)} xMax={d.duration} series={[{ name: 'Requests/s', color: C.rps, values: chosenTl.map((p) => p.n) }, { name: 'Errors/s', color: C.errors, values: chosenTl.map((p) => p.e), right: true }]} /></Col>
                        </Row> : <Typography.Text type="secondary">{txName(chosen)} ran in fewer than two seconds of the run: not enough for a chart.</Typography.Text>}
                    </div>}
                    </div> }] : []),
                    ...(d.state === 'finished' && d.result ? [{ key: 'analysis', label: 'Analysis', children: <AnalysisPanel d={d} others={others} bare /> }] : []),
                ]} />
            </Space>
        </div>
    );
}

/** One scenario across its runs: is it getting slower, failing more, serving less? */
type TrendRun = LoadRunInfoDef & { teamFile?: string; by?: LoadTeamRunDef['by'] };
/** Trends of a scenario: this computer's runs, or the team's (the shared results folder). */
function Trends({ file, runs, name }: { file: string; runs: LoadRunInfoDef[]; name: string }) {
    const { message } = App.useApp();
    const [source, setSource] = React.useState<'mine' | 'team'>('mine');
    const [team, setTeam] = React.useState<{ folder: string | null; runs: LoadTeamRunDef[]; error?: string } | null>(null);
    // A narrow pane (1024 px screens): the runs table puts the environment, users and requests under the date, and
    // both times in one column, so every column (the Verdict too) fits without a sideways scroll.
    const [narrow, setNarrow] = React.useState(false);
    const ro = React.useRef<ResizeObserver | null>(null);
    const paneRef = React.useCallback((el: HTMLDivElement | null) => {
        ro.current?.disconnect(); ro.current = null;
        if (!el || typeof ResizeObserver === 'undefined') return;
        ro.current = new ResizeObserver(() => setNarrow(el.clientWidth < 760));
        ro.current.observe(el); setNarrow(el.clientWidth < 760);
    }, []);
    const project = file.split('/')[1];
    React.useEffect(() => { if (source === 'team') void api.loadTeam(project, file).then(setTeam, (e) => message.error(errText(e))); }, [source, project, file, message]);
    const mine: TrendRun[] = runs.filter((r) => r.scenario === file && r.state === 'finished' && r.summary);
    const shared: TrendRun[] = (team?.runs ?? []).map((t) => ({ id: t.id, scenario: t.scenario, name: t.name, project: t.project, env: t.env, startedAt: t.startedAt, state: 'finished', maxUsers: t.maxUsers, duration: t.duration, passed: t.passed, summary: t.summary, teamFile: t.file, by: t.by }));
    const list = (source === 'team' ? shared : mine).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const open = async (r: TrendRun) => {
        if (!r.teamFile) { navigate(['perf-runs', r.id]); return; }
        try { const info = await api.loadTeamOpen(r.teamFile); navigate(['perf-runs', info.id]); } catch (e) { message.error(errText(e)); }
    };
    const switcher = <Segmented size="small" value={source} onChange={(v) => setSource(v as 'mine' | 'team')} options={[{ value: 'mine', label: 'This computer' }, { value: 'team', label: 'Team' }]} />;
    if (source === 'team' && team && !team.folder) return <div style={{ padding: 16 }}>{switcher}<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 60 }} description={<>Set the team's shared results folder to see everyone's runs.<br /><Button size="small" type="link" onClick={() => navigate(['settings'])}>Open Settings</Button></>} /></div>;
    if (!list.length) return <div style={{ padding: 16 }}>{switcher}<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 60 }} description={team?.error ?? `"${name}" has no finished runs ${source === 'team' ? 'shared with the team' : 'on this computer'} yet.`} /></div>;
    const x = list.map((_, i) => i + 1);
    // Run number, and its date (or time, when all runs are on one day); only at whole run numbers.
    const oneDay = new Set(list.map((r) => new Date(r.startedAt).toDateString())).size === 1;
    const label = (v: number) => {
        if (Math.abs(v - Math.round(v)) > 0.01) return '';
        const r = list[Math.round(v) - 1];
        if (!r) return '';
        const d = new Date(r.startedAt);
        return `#${Math.round(v)} ${oneDay ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
    };
    const last = list[list.length - 1].summary!, prev = list.length > 1 ? list[list.length - 2].summary! : undefined;
    return (
        <div ref={paneRef} style={{ padding: 16, overflow: 'auto', height: '100%' }}>
            <Space direction="vertical" size={14} style={{ width: '100%' }}>
                <Space wrap><Typography.Text strong style={{ fontSize: 15 }}>{name} <Typography.Text type="secondary" style={{ fontWeight: 400 }}>· {list.length} run{list.length === 1 ? '' : 's'}</Typography.Text></Typography.Text>{switcher}</Space>
                <div style={{ display: 'flex', gap: 22, flexWrap: 'wrap' }}>
                    <Kpi label="Latest: 95% under" value={<>{ms(last.p95)}{prev && <Delta a={last.p95} b={prev.p95} kind="time" unit=" ms" of="The run before" />}</>} />
                    <Kpi label="Latest: average" value={<>{ms(last.avg)}{prev && <Delta a={last.avg} b={prev.avg} kind="time" unit=" ms" of="The run before" />}</>} />
                    <Kpi label="Latest: errors" value={<>{last.errorRate.toFixed(2)}%{prev && <Delta a={last.errorRate} b={prev.errorRate} kind="errorRate" unit="%" of="The run before" />}</>} tone={last.errorRate > 0 ? 'bad' : 'good'} />
                    <Kpi label="Latest: requests / s" value={<>{last.throughput.toFixed(1)}{prev && <Delta a={last.throughput} b={prev.throughput} kind="rate" of="The run before" />}</>} />
                    <Kpi label="Passed" value={`${list.filter((r) => r.passed).length} of ${list.length}`} />
                </div>
                {list.length > 1 && <Row gutter={16}>
                    <Col xs={24} xl={12}><LineChart title="Response time per run" x={x} xMin={1} xMax={list.length} xFormat={label} series={[{ name: '95%', color: C.p95, values: list.map((r) => r.summary!.p95), unit: ' ms' }, { name: 'Average', color: C.avg, values: list.map((r) => r.summary!.avg), unit: ' ms' }]} /></Col>
                    <Col xs={24} xl={12}><LineChart title="Throughput and errors per run" x={x} xMin={1} xMax={list.length} xFormat={label} series={[{ name: 'Requests/s', color: C.rps, values: list.map((r) => r.summary!.throughput) }, { name: 'Errors %', color: C.errors, values: list.map((r) => r.summary!.errorRate), unit: '%', right: true }]} /></Col>
                </Row>}
                {/* Fits the panel at 1024 and 1400 px (no sideways scroll, the Verdict always shown): short headings, the date over the time. */}
                <Table<TrendRun> size="small" rowKey={(r) => r.teamFile ?? r.id} pagination={false} dataSource={[...list].reverse()} className="trend-runs"
                    onRow={(r) => ({ onClick: () => void open(r), style: { cursor: 'pointer' } })}
                    columns={narrow ? [
                        { title: 'Run', dataIndex: 'startedAt', render: (v: string, r) => { const d = new Date(v); return <div style={{ whiteSpace: 'normal' }}>
                            <div><span style={{ whiteSpace: 'nowrap' }}>{d.toLocaleDateString()}</span> <span style={{ whiteSpace: 'nowrap' }}>{d.toLocaleTimeString()}</span></div>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{source === 'team' && r.by ? `${r.by.pipeline ? `Pipeline ${r.by.pipeline}` : r.by.user ?? ''} · ` : ''}{r.env} · {r.maxUsers} user{r.maxUsers === 1 ? '' : 's'} · {r.summary!.requests.toLocaleString()} req.</Typography.Text>
                        </div>; } },
                        { title: '95% / avg', align: 'right', render: (_, r) => <div style={{ whiteSpace: 'nowrap' }}>{ms(r.summary!.p95)}<br /><Typography.Text type="secondary" style={{ fontSize: 12 }}>{ms(r.summary!.avg)}</Typography.Text></div> },
                        { title: 'Errors', align: 'right', render: (_, r) => `${r.summary!.errorRate.toFixed(1)}%` },
                        { title: <Tooltip title="Requests per second"><span>Per s</span></Tooltip>, align: 'right', render: (_, r) => r.summary!.throughput.toFixed(1) },
                        { title: 'Verdict', render: (_, r) => (r.passed ? <Tag color="success" style={{ marginInlineEnd: 0 }}>Passed</Tag> : <Tag color="error" style={{ marginInlineEnd: 0 }}>Failed</Tag>) },
                    ] : [
                        { title: 'Run', dataIndex: 'startedAt', render: (v: string) => { const d = new Date(v); return <span style={{ whiteSpace: 'normal' }}><span style={{ whiteSpace: 'nowrap' }}>{d.toLocaleDateString()}</span> <span style={{ whiteSpace: 'nowrap' }}>{d.toLocaleTimeString()}</span></span>; } },
                        ...(source === 'team' ? [{ title: 'By', render: (_: unknown, r: TrendRun) => (r.by?.pipeline ? `Pipeline ${r.by.pipeline}` : `${r.by?.user ?? ''} on ${r.by?.machine ?? ''}`) }] : []),
                        { title: 'Env', dataIndex: 'env' },
                        { title: 'Users', dataIndex: 'maxUsers', align: 'right' },
                        { title: 'Requests', align: 'right', render: (_, r) => r.summary!.requests.toLocaleString() },
                        { title: '95%', align: 'right', render: (_, r) => <span style={{ whiteSpace: 'nowrap' }}>{ms(r.summary!.p95)}</span> },
                        { title: 'Average', align: 'right', render: (_, r) => <span style={{ whiteSpace: 'nowrap' }}>{ms(r.summary!.avg)}</span> },
                        { title: 'Errors', align: 'right', render: (_, r) => `${r.summary!.errorRate.toFixed(2)}%` },
                        { title: <Tooltip title="Requests per second"><span>Per s</span></Tooltip>, align: 'right', render: (_, r) => r.summary!.throughput.toFixed(1) },
                        { title: 'Verdict', render: (_, r) => (r.passed ? <Tag color="success" style={{ marginInlineEnd: 0 }}>Passed</Tag> : <Tag color="error" style={{ marginInlineEnd: 0 }}>Failed</Tag>) },
                    ]} />
            </Space>
        </div>
    );
}

// ---------------------------------------------------------------- page

export type PerfMode = 'scenarios' | 'runs' | 'trends' | 'compare';
const KEY: Record<PerfMode, string> = { scenarios: 'perf', runs: 'perf-runs', trends: 'perf-trends', compare: 'perf-compare' };

/** When Compare says "≈ same" (the same rule as src/load/explain.ts compareRuns, for every measure). */
const SAME_RULE = '≈ same means normal run-to-run variation. Response times (average, median, p90, p95, p99 and each transaction\'s p95): a change under 10%, or under 20 ms however large the %, e.g. 3 ms → 8 ms is +167% but only 5 ms. Throughput: under 10%. Error rate: under 0.1 points.';
/** Performance: Scenarios (edit, run), Runs (live and results), Trends (one scenario across runs). */
/** The parts of a scenario as the screen names them (what changed outside the screen). */
const SCENARIO_FIELDS: Record<string, string> = { name: 'name', description: 'description', collection: 'collection', requests: 'requests', populations: 'populations', policy: 'load policy', thinkTime: 'think time', pacing: 'pacing', slas: 'service levels', data: 'test data', stopOnErrorRate: 'stop on error rate', timeout: 'time-out', monitors: 'server monitors', generators: 'load generators', logic: 'user path logic', regression: 'regression limits', alerting: 'alerting', apm: 'APM' };

/**
 * Copilot on the scenario shown: it sees the scenario and its latest runs (studio_context), reads runs and results,
 * and changes the scenario file (approved); the screen shows its change at once (Undo there). It never starts a run
 * unless asked (a run is approved too).
 */
function ScenarioCopilotMenu({ sc, file, runs }: { sc: LoadScenarioDef; file: string | null; runs: LoadRunInfoDef[] }) {
    const where = `the load scenario "${sc.name}"${file ? ` (${file})` : ''}`;
    const saveNote = file ? ' Change the scenario file and save it; I will see the change in the Performance screen. Do not start a run unless I ask.' : ' The scenario is not saved yet: tell me what to change, I will change it here.';
    const last = runs[0], prev = runs[1];
    const items = [
        { key: 'review', label: 'Review this scenario', prompt: `Review ${where}: users and ramp-up, think time and pacing, the test data each user gets, values that must be passed between requests (correlation), service levels and stop conditions. Say what would make the results wrong or unrealistic, and fix it.${saveNote}` },
        { key: 'journey', label: 'Build the user journey from the API collection', disabled: !sc.collection, prompt: `Build the user journey of ${where} from its API collection ${sc.collection}: the requests in the order a real user makes them, think time between them, the test data each user needs, and the values passed from one request to the next. Read the collection first.${saveNote}` },
        { key: 'slas', label: 'Set service levels from the runs', disabled: !last, prompt: `Set service levels for ${where} from its runs (latest: ${last?.id ?? 'none'}): response time (p95) per request, error rate and throughput, with a warning level before the failing one. Read the runs' results first and say what you based each level on.${saveNote}` },
        { key: 'plan', label: 'Plan the next run (capacity)', prompt: `Plan the next run of ${where} to find how much load the system takes: the load steps (users, ramp-up, how long each holds), the stop conditions, and what to watch (server monitors, errors). Base it on the latest runs if there are any.${saveNote}` },
        { key: 'analyse', label: 'Analyse the latest run', disabled: !last, prompt: `Analyse run ${last?.id} of ${where}: where the time goes (which requests, from which load), errors and when they start, whether the service levels held, and the likely bottleneck. Read the run's results and say what to try next.` },
        { key: 'compare', label: 'Compare the last two runs', disabled: !prev, prompt: `Compare runs ${last?.id} and ${prev?.id} of ${where}: what got better or worse (p95, errors, throughput) per request, whether the load was the same, and what in the scenario or the system explains the difference.` },
        { key: 'ask', label: 'Ask Copilot about this scenario…', prompt: `About ${where}: ` },
    ];
    return (
        <Dropdown trigger={['click']} menu={{ items: items.map((i) => ({ key: i.key, label: i.label, disabled: i.disabled })), onClick: ({ key }) => { const i = items.find((x) => x.key === key); if (i) askCopilot(i.prompt); } }}>
            <Tooltip title="Copilot on this scenario: it sees the scenario and its latest runs"><Button size="small" icon={<RobotOutlined />} aria-label="Copilot on this scenario" data-testid="perf-copilot">Copilot</Button></Tooltip>
        </Dropdown>
    );
}

export function Performance({ mode }: { mode: PerfMode }) {
    const { message, modal } = App.useApp();
    // The inner tab is the address's last segment (…/~load); the rest names the scenario, run or comparison.
    const fullRoute = useRoute();
    const route = splitTab(fullRoute).rest;
    const here = route[0] === KEY[mode];
    const [meta, setMeta] = React.useState<Awaited<ReturnType<typeof api.loadScenarios>> | null>(null);
    const [runs, setRuns] = React.useState<LoadRunInfoDef[]>([]);
    const [project, setProjectRaw] = React.useState<string>(() => loadPref('cs-studio-perf-project', ''));
    const [env, setEnv] = React.useState<string | undefined>(() => loadPref<string | undefined>('cs-studio-perf-env', undefined));
    // version: the file as it was read (a save over a version changed elsewhere is refused: Reload / Overwrite).
    const [open, setOpenRaw] = React.useState<{ file: string | null; sc: LoadScenarioDef; dirty: boolean; version?: string } | null>(null);
    // Loads answer in any order: only the last one asked for is shown (a Discard's reload never replaces the next scenario).
    const loadSeq = React.useRef(0);
    const setOpen: typeof setOpenRaw = (v) => { loadSeq.current++; setOpenRaw(v); };
    const loadFile = (f: string) => { const n = ++loadSeq.current; return api.loadScenario(f).then((r) => { if (n === loadSeq.current) setOpenRaw({ file: r.file, sc: r.scenario, dirty: false, version: versionOf(r) }); }).catch((e) => setErr(errText(e))); };
    // Why the scenario cannot be saved now (Save is then not offered in the prompts), or null.
    const fields = useFieldProblems();
    const problem = !open ? null : curveInvalid ? 'the custom curve has mistakes (shown under it).' : !open.sc.name.trim() ? 'give the scenario a name.' : fields.problem ?? validPolicy(open.sc.policy);
    /** Discard: the saved scenario again (no changes), or nothing for one never saved. */
    const discard = () => { const f = open?.file; if (f) { setOpenRaw((o) => (o ? { ...o, dirty: false } : o)); void loadFile(f); } else setOpen(null); };
    useUnsaved('load-scenario', !!open?.dirty, `the load scenario "${open?.sc.name ?? ''}"`, { lostOnLeave: true, save: problem ? undefined : async () => !!(await save()), discard,
        // Back/Forward between this scenario's tabs keeps its changes.
        keeps: (to) => !!open?.file && to[0] === 'perf' && splitTab(to).rest.slice(1).join('/') === open.file });
    const [reqs, setReqs] = React.useState<Req[] | null>(null);
    const [err, setErr] = React.useState<string | null>(null);
    const [creating, setCreating] = React.useState(false);
    const [form, setForm] = React.useState<NewForm>({ name: '', kind: 'browser', bsrc: 'pages', pages: '', signIn: null, stmts: [{ ...NEW_STMT }] });
    const [bpath, setBpath] = React.useState<BrowserPathDef | null>(null);
    const [importing, setImporting] = React.useState(false);
    const [fromSpec, setFromSpec] = React.useState<{ text: string; url: string; name: string; writes: boolean; busy?: boolean } | null>(null);
    const [importText, setImportText] = React.useState('');
    // Addresses: #/perf/<scenario file>, #/perf-runs/<run id>, #/perf-trends/<scenario file>
    const runId = mode === 'runs' && here ? route[1] : undefined;
    const scenarioFile = mode === 'scenarios' && here && route[1] ? decodeURIComponent(route.slice(1).join('/')) : null;
    const trendFile = mode === 'trends' && here && route[1] ? decodeURIComponent(route.slice(1).join('/')) : null;
    // #/perf-compare/<scenario file>[/@/<run A>/<run B>]
    const cmpAt = route.indexOf('@');
    const compareFile = mode === 'compare' && here && route[1] ? decodeURIComponent(route.slice(1, cmpAt > 0 ? cmpAt : undefined).join('/')) : null;
    const compareIds = mode === 'compare' && cmpAt > 0 ? { a: route[cmpAt + 1], b: route[cmpAt + 2] } : {};
    const view = mode === 'runs' ? 'run' : 'scenario';
    // Changed outside this screen (Copilot in the chat, another tab): shown at once when nothing is unsaved here.
    const outside = useOutsideChange<LoadScenarioDef>({
        file: open?.file, version: open?.version, dirty: !!open?.dirty, active: here && mode === 'scenarios', current: open?.sc,
        read: (f) => api.loadScenario(f).then((r) => ({ data: r.scenario, version: versionOf(r) })),
        onFresh: (sc, v) => setOpenRaw((o) => (o && !o.dirty ? { ...o, sc, version: v } : o)),
    });
    // The scenario's runs, latest first (what Copilot compares and reads).
    const scenarioRuns = open?.file ? runs.filter((r) => r.scenario === open.file).sort((a, b) => b.startedAt.localeCompare(a.startedAt)) : [];
    const runBrief = (r: LoadRunInfoDef) => ({ id: r.id, env: r.env, startedAt: r.startedAt, state: r.state, maxUsers: r.maxUsers, durationS: r.duration, passed: r.passed, stopReason: r.stopReason, summary: r.summary });
    // What Copilot sees: the scenario shown (how it loads the system, what it checks) and its latest runs; on a run, that run.
    useAgentContext('perf', {
        project, environment: env, scenario: open?.file ?? null, scenarioName: open?.sc.name, unsaved: !!open?.dirty,
        ...(open && mode === 'scenarios' ? { scenarioShown: {
            collection: open.sc.collection, browserPath: open.sc.browserPath, requests: open.sc.requests, policy: open.sc.policy, thinkTime: open.sc.thinkTime, pacing: open.sc.pacing,
            populations: open.sc.populations?.map((p) => ({ name: p.name, share: p.share, requests: p.requests.length })), data: open.sc.data, slas: open.sc.slas,
            stopOnErrorRate: open.sc.stopOnErrorRate, timeoutMs: open.sc.timeout, monitors: open.sc.monitors?.length ?? 0,
        }, latestRuns: scenarioRuns.slice(0, 3).map(runBrief) } : {}),
        ...(runId ? { runShown: runs.find((r) => r.id === runId) ? runBrief(runs.find((r) => r.id === runId)!) : { id: runId } } : {}),
    }, here);

    const refresh = React.useCallback(async () => {
        try {
            const [m, r] = await Promise.all([api.loadScenarios(), api.loadRuns()]);
            setMeta(m); setRuns(r.runs);
            setProjectRaw((p) => (p && m.projects.includes(p) ? p : m.scenarios[0]?.project ?? m.collections[0]?.project ?? m.projects[0] ?? ''));
        } catch (e) { setErr(errText(e)); }
    }, []);
    React.useEffect(() => { if (here) void refresh(); }, [here, refresh]);
    // While a run is going, keep the list (and its "running" badge) fresh.
    React.useEffect(() => { if (!here || !runs.some((r) => r.state === 'running' || r.state === 'stopping')) return; const t = setInterval(() => { void api.loadRuns().then((r) => setRuns(r.runs)).catch(() => {}); }, 3000); return () => clearInterval(t); }, [here, runs]);
    // The address → the scenario shown. Back to #/perf shows none (not the one left); another file with unsaved
    // changes (an address typed in) asks first, and Stay puts the address back.
    // With unsaved changes the app asks (one "Unsaved changes" question for Back/Forward and typed addresses: Stay puts
    // the address back, Discard and Save clean the scenario); this screen does not ask a second time: it follows the
    // address once the scenario is clean.
    const prevScenarioFile = React.useRef(scenarioFile);
    const movedWhileDirty = React.useRef(false);
    React.useEffect(() => {
        const prev = prevScenarioFile.current;
        prevScenarioFile.current = scenarioFile;
        if (open?.dirty) { if (here && prev !== scenarioFile) movedWhileDirty.current = true; return; }
        const moved = movedWhileDirty.current;
        movedWhileDirty.current = false;
        if (!scenarioFile) { if (here && ((prev && open?.file === prev) || moved)) setOpen(null); return; }
        if (open?.file === scenarioFile) return;
        void loadFile(scenarioFile);
    }, [scenarioFile, open?.dirty]); // eslint-disable-line react-hooks/exhaustive-deps
    // Requests of the scenario's collection.
    const [reqsVersion, setReqsVersion] = React.useState(0);
    const reloadReqs = React.useCallback(() => setReqsVersion((n) => n + 1), []);
    React.useEffect(() => { setReqs(null); if (open?.sc.collection && !open.sc.browserPath) api.apiCollection(open.sc.collection).then((r) => setReqs(flatRequests(r.collection))).catch(() => setReqs([])); }, [open?.sc.collection, open?.sc.browserPath, reqsVersion]);
    // Check user path and the request editor (NeoLoad-style user path work, without starting a load test).
    const [checking, setChecking] = React.useState(false);
    const [editReq, setEditReq] = React.useState<string | null>(null);
    const [dataColumns, setDataColumns] = React.useState<string[]>([]);
    const dataSource = open?.sc.data?.source ?? (open?.sc.data?.file ? { kind: 'file' as const, file: open.sc.data.file } : undefined);
    React.useEffect(() => {
        if (!editReq || !dataSource || !open) { setDataColumns([]); return; }
        api.dataPreview(projectOf(open.sc), env, dataSource as never).then((r) => setDataColumns(r.columns)).catch(() => setDataColumns([]));
    }, [editReq, JSON.stringify(dataSource), env]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => { setBpath(null); if (open?.sc.browserPath) api.loadBrowserPath(open.sc.browserPath).then((r) => setBpath(r.path)).catch((e) => setErr(errText(e))); }, [open?.sc.browserPath]);
    const projectOf = (sc: LoadScenarioDef) => (sc.browserPath ?? sc.collection).split('/')[1];
    const setProject = (p: string) => { setProjectRaw(p); savePref('cs-studio-perf-project', p); setEnv(undefined); };
    const envs = meta?.environments[project] ?? [];

    // A double click saves (and starts) once: a new scenario would otherwise be written twice.
    const busy = React.useRef(false);
    const save = async (): Promise<string | null> => {
        if (!open || busy.current) return null;
        busy.current = true;
        try { return await saveNow(); } finally { busy.current = false; }
    };
    const saveNow = async (force = false): Promise<string | null> => {
        if (!open) return null;
        if (curveInvalid) { message.error('The custom curve has mistakes (shown under it): fix them before saving.'); return null; }
        if (fields.problem) { message.error(`Cannot be saved yet: ${fields.problem}`); return null; }
        try {
            const r = await api.loadSaveScenario(projectOf(open.sc), withBase(open.sc, open.version, force), open.file ?? undefined);
            setOpen({ ...open, file: r.file, dirty: false, version: versionOf(r) }); message.success(`Saved to ${r.file}`); await refresh();
            if (!open.file) navigate(['perf', ...r.file.split('/')], true);
            return r.file;
        } catch (e) {
            // Saved in another tab (or by a teammate) since it was opened here: Reload or Overwrite, never silently lost.
            if (isChangedElsewhere(e) && open.file && !force) {
                // Named by its file: the copy saved elsewhere may have another name than the one edited here.
                const how = await askChangedElsewhere(modal, `The scenario file ${open.file}`);
                if (how === 'overwrite') return saveNow(true);
                if (how === 'reload') { await loadFile(open.file); message.info('Showing the version saved elsewhere.'); }
                return null;
            }
            message.error(errText(e)); return null;
        }
    };
    const starting = React.useRef(false);
    const run = async () => {
        if (starting.current) return;
        if (curveInvalid) { message.error('The custom curve has mistakes (shown under it): fix them before running.'); return; }
        if (!open) return;
        starting.current = true;
        // Unsaved changes are saved when the run is started (Start), not before: Cancel leaves the file as it was.
        const unsaved = open.dirty || !open.file;
        const users = Math.max(...policyCurve(open.sc.policy).map((c) => c.users));
        modal.confirm({
            title: `Start "${open.sc.name}"?`, okText: unsaved ? 'Save and start' : 'Start',
            content: <Space direction="vertical"><span>Up to <b>{users}</b> virtual user{users === 1 ? '' : 's'} for <b>{dur(open.sc.policy.duration)}</b> against the servers of <b>{env ?? envs[0] ?? 'the default environment'}</b>.</span>{unsaved && <span>{open.file ? 'Your changes to the scenario are saved first.' : 'The scenario is saved first.'}</span>}<Typography.Text type="warning">Only load-test systems you are allowed to put under load (usually a test environment, never production without agreement).</Typography.Text></Space>,
            onOk: async () => {
                const file = unsaved ? await save() : open.file;
                if (!file) return;
                try { const r = await api.loadStart(file, env ?? envs[0]); await refresh(); navigate(['perf-runs', r.id]); } catch (e) { message.error(errText(e)); }
            },
            afterClose: () => { starting.current = false; },
        });
    };
    /** Before another scenario is shown: Stay, Discard or Save (Escape and the close button stay; Save is off while it is not valid). */
    function leave(then: () => void, stay?: () => void) {
        if (!open?.dirty) { then(); return; }
        askUnsaved(modal, { what: `the load scenario "${open.sc.name}"`, problem, save: async () => !!(await save()), discard, then, stay });
    }

    const scenarios = (meta?.scenarios ?? []).filter((s) => s.project === project);
    const collections = (meta?.collections ?? []).filter((c) => c.project === project);
    const projectRuns = runs.filter((r) => r.project === project);
    // Several tests can run at once; a scenario runs once at a time.
    const running = runs.find((r) => (r.state === 'running' || r.state === 'stopping') && r.scenario === open?.file);
    const paths = (meta?.browserPaths ?? []).filter((b) => b.project === project);
    const [recording, setRecording] = React.useState(false);
    // The New scenario dialog: Create stays off while the name is empty; a name of only spaces is said under it.
    const [formTouched, setFormTouched] = React.useState(false);
    const [recs, setRecs] = React.useState<RecordingInfo[] | null>(null);
    const [made, setMade] = React.useState<{ key: string; r?: BrowserPathMade; error?: string } | null>(null);
    const [creatingBusy, setCreatingBusy] = React.useState(false);
    const [protoBusy, setProtoBusy] = React.useState(false);
    // Database users: the project's connections in the chosen environment (Database screen settings).
    const [dbConns, setDbConns] = React.useState<{ list: Array<{ alias: string; label: string; problem?: string }>; note?: string } | null>(null);
    React.useEffect(() => {
        if (!creating || form.kind !== 'db' || dbConns) return;
        void api.dbConnections(project, env ?? envs[0]).then((r) => {
            const list = r.connections.map((c) => ({ alias: c.alias, label: `${c.alias} · ${c.type} · ${c.database || c.host}`, ...(c.problems.length ? { problem: c.problems.join(' ') } : {}) }));
            setDbConns({ list, ...(r.protected ? { note: `${env ?? envs[0]} is protected (${r.protected}): only reads run, changes fail.` } : {}) });
            setForm((f) => (f.dbAlias ? f : { ...f, dbAlias: list.find((x) => !x.problem)?.alias }));
        }).catch((e) => setDbConns({ list: [], note: errText(e) }));
    }, [creating, form.kind]); // eslint-disable-line react-hooks/exhaustive-deps
    const dbMade = form.kind === 'db' ? dbUsersCollection(form.name.trim() || 'Database users', form.dbAlias ?? '', form.stmts) : null;
    const newPath = form.kind === 'browser' && form.bsrc !== 'saved';
    // Recordings to make a browser path from (the Recorder's, finished ones).
    React.useEffect(() => { if (creating && newPath && form.bsrc === 'recording' && recs === null) void api.recList().then((r) => setRecs(r.recordings.filter((x) => x.state === 'finished'))).catch(() => setRecs([])); }, [creating, newPath, form.bsrc]); // eslint-disable-line react-hooks/exhaustive-deps
    // BDD scenarios of the project (the Run screen's catalog), for browser users replaying one.
    const [bddCat, setBddCat] = React.useState<CatalogFeature[] | null>(null);
    React.useEffect(() => {
        if (!creating || !newPath || form.bsrc !== 'bdd' || bddCat) return;
        void api.runCatalog().then((c) => { const dir = c.projectFolders[project]; setBddCat(c.features.filter((f) => !f.parseError && (!dir || f.path.startsWith(`${dir}/`)))); }).catch(() => setBddCat([]));
    }, [creating, newPath, form.bsrc]); // eslint-disable-line react-hooks/exhaustive-deps
    /** Run the chosen scenario once with a browser trace (headless); the path is made from that run. */
    const traceScenario = async () => {
        if (!form.feature || !form.scenario || form.bddRun?.state === 'starting' || form.bddRun?.state === 'running') return;
        const startedAt = Date.now();
        // Shown at once: starting a run takes a few seconds (the framework starts), and a second click must not start another.
        setForm((f) => ({ ...f, bddRun: { id: '', state: 'starting', startedAt } }));
        let r;
        try {
            r = await api.startRun({ project, env: env ?? envs[0], features: [form.feature], scenarios: [form.scenario], headless: true, variables: { TRACE_CAPTURE_MODE: 'always', HAR_CAPTURE_MODE: 'always' } });
        } catch (e) {
            const text = errText(e);
            if (/already in progress/i.test(text)) {
                const cur = (await api.runs().catch(() => [] as Awaited<ReturnType<typeof api.runs>>)).find((x) => x.state === 'running');
                const what = cur ? [cur.request.scenarios?.join(', '), cur.request.features?.join(', '), cur.request.tags].find((x) => x) ?? cur.request.project : '';
                setForm((f) => ({ ...f, bddRun: { id: '', state: 'blocked', ...(cur ? { busy: { id: cur.id, what: String(what) } } : {}) } }));
            } else {
                setForm((f) => ({ ...f, bddRun: { id: '', state: 'error', error: text } }));
            }
            return;
        }
        if (!r) { setForm((f) => ({ ...f, bddRun: undefined })); return; } // the confirmation was cancelled
        const id = r.id;
        setForm((f) => ({ ...f, bddRun: { id, state: 'running', startedAt } }));
        let from = 0;
        const lines: string[] = [];
        try {
            for (;;) {
                await new Promise((x) => setTimeout(x, 1500));
                const x = await api.run(id, from);
                for (const l of x.log ?? []) { lines.push(l.text); from = Math.max(from, l.n + 1); }
                if (lines.length > 200) lines.splice(0, lines.length - 200);
                if (x.state !== 'running') {
                    setForm((f) => (f.bddRun?.id === id ? { ...f, bddRun: { id, state: x.state, ...(x.state !== 'passed' ? { error: x.message ?? `The scenario ${x.state}: open the run to see why; a load test replays a passing run.` } : {}) } } : f));
                    return;
                }
                const last = progressLine(lines);
                setForm((f) => (f.bddRun?.id === id ? { ...f, bddRun: { ...f.bddRun, ...(last ? { last } : {}) } } : f));
            }
        } catch (e) {
            setForm((f) => (f.bddRun?.id === id ? { ...f, bddRun: { id, state: 'error', error: errText(e) } } : f));
        }
    };
    const stopTrace = async (id: string) => {
        try { await api.stopRun(id); } catch (e) { message.error(errText(e)); }
    };
    // The time the run has taken, ticking while it runs.
    const [, tick] = React.useState(0);
    const tracing = form.bddRun?.state === 'starting' || form.bddRun?.state === 'running';
    React.useEffect(() => {
        if (!tracing) return;
        const t = setInterval(() => tick((n) => n + 1), 1000);
        return () => clearInterval(t);
    }, [tracing]);
    const pathRequest = async (save: boolean): Promise<BrowserPathMade> => {
        const name = form.name.trim() || 'Browser path';
        if (form.bsrc === 'bdd') return api.loadBrowserPathFromRun({ project, name, run: form.bddRun!.id, scenario: form.scenario, signIn: form.signIn, save });
        if (form.bsrc === 'pages') return api.loadBrowserPathFromPages({ project, name, pages: form.pages.split('\n'), save });
        const rec = await api.recGet(form.rec!);
        return api.loadBrowserPathFromRecording({ project, name, script: rec.script ?? '', testIdAttribute: rec.testIdAttribute, signIn: form.signIn, save });
    };
    // The same BDD run, but as a browser–server protocol collection: the HTTP it captured becomes API requests (no real
    // browser per user). Distinct from the browser (UI) test this dialog creates, and from a hand-built API test.
    const bddProtocol = async () => {
        if (!form.bddRun || form.bddRun.state !== 'passed') return;
        setProtoBusy(true);
        try {
            const r = await api.loadCollectionFromRun({ project, run: form.bddRun.id, name: form.name.trim() || undefined });
            const saved = await api.apiSaveCollection(project, r.collection);
            // A ready-to-run load scenario on that collection (recorded pauses as think times), shown in Load scenarios.
            const made = await saveProtocolScenario(project, form.name.trim() || r.collection.name, saved.file, r.collection);
            await refresh();
            setCreating(false);
            leave(() => { setOpen(null); navigate(['perf', ...made.file.split('/')]); });
            modal.success({ title: `Created the protocol load scenario "${made.name}"`, width: 660, okText: 'OK', content: <Space direction="vertical" size={6}>
                <span>It is open now and listed under Load scenarios: set the users, duration and service levels, then Run.</span>
                <span>{r.report.imported} request(s) captured from the run (saved as {saved.file}); {r.report.correlations.length ? `${r.report.correlations.length} value(s) correlated, so each virtual user gets its own tokens and ids` : 'no changing values (tokens, ids) found to correlate'}{made.recordedThinks ? `; ${made.recordedThinks} recorded pause(s) used as think times (±20%, in the scenario's Logic)` : ''}.</span>
                <span>This is a <b>browser–server protocol</b> load test: every virtual user replays the HTTP this scenario exchanged with the server, with no real browser per user, so one load generator drives hundreds or thousands of users.</span>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>It measures server and API capacity, not the front end. For real‑browser UI timings, create this scenario as <b>Browser users</b> instead.</Typography.Text>
                {r.report.warnings.map((w, i) => <Typography.Text key={i} type="warning" style={{ fontSize: 12 }}>• {w}</Typography.Text>)}
            </Space> });
        } catch (e) { message.error(errText(e)); } finally { setProtoBusy(false); }
    };
    // What the browser users will do, previewed while the dialog is filled in.
    const madeKey = newPath ? JSON.stringify([form.bsrc, form.bsrc === 'pages' ? form.pages : form.bsrc === 'bdd' ? `${form.bddRun?.id}:${form.bddRun?.state}` : form.rec, form.signIn]) : '';
    const latestKey = React.useRef('');
    latestKey.current = madeKey;
    React.useEffect(() => {
        if (!creating || !newPath || (form.bsrc === 'pages' ? !form.pages.trim() : form.bsrc === 'bdd' ? form.bddRun?.state !== 'passed' : !form.rec)) { setMade(null); return; }
        const key = madeKey;
        const t = setTimeout(() => { void pathRequest(false).then((r) => { if (key === latestKey.current) setMade({ key, r }); }, (e) => { if (key === latestKey.current) setMade({ key, error: errText(e) }); }); }, 400);
        return () => clearTimeout(t);
    }, [creating, madeKey]); // eslint-disable-line react-hooks/exhaustive-deps
    const formUser = form.kind === 'db' ? (dbMade?.collection ? 'new' : undefined) : form.kind === 'api' ? form.coll : form.bsrc === 'saved' ? form.bpath : made?.r ? 'new' : undefined;
    const formNameProblem = nameProblem(form.name, 'scenario');
    const formUserProblem = formUser ? null : form.kind === 'db' ? dbMade!.problems[0] : form.kind === 'api' ? 'Choose a collection.' : form.bsrc === 'saved' ? 'Choose a browser path.' : form.bsrc === 'pages' ? (made?.error ?? 'List the pages to open.') : form.bsrc === 'bdd' ? (form.bddRun?.error ?? made?.error ?? (tracing ? 'Wait for the scenario to finish its run.' : form.bddRun?.state === 'blocked' ? 'Another test run is going: wait for it or stop it, then run the scenario once.' : 'Choose a scenario and run it once.')) : (made?.error ?? 'Choose a recording.');
    useEscapeCloses(creating, () => setCreating(false));
    useEscapeCloses(importing, () => setImporting(false));
    const createScenario = async () => {
                let user = formUser;
                setFormTouched(true);
                if (formNameProblem || formUserProblem || !user || creatingBusy) return;
                if (form.kind === 'db') {
                    // The statements are saved as a collection of SQL requests (test/<project>/api/…), the scenario runs it.
                    setCreatingBusy(true);
                    try { const r = await api.apiSaveCollection(project, dbMade!.collection!); user = r.file; await refresh(); }
                    catch (e) { message.error(errText(e)); return; }
                    finally { setCreatingBusy(false); }
                }
                if (newPath) {
                    // The browser path is saved first (test/<project>/load/<name>.browser.json), then the scenario uses it.
                    setCreatingBusy(true);
                    try { const r = await pathRequest(true); user = r.file!; await refresh(); if (r.skipped.length) message.warning({ content: `Saved ${r.file}. Not replayed under load: ${r.skipped.length} step(s) (see the path's steps).`, duration: 6 }); }
                    catch (e) { message.error(errText(e)); return; }
                    finally { setCreatingBusy(false); }
                }
                // Industry-standard baselines of the kind of users, applied by default (changeable in the editor).
                const sc = form.kind === 'browser' ? { ...newScenario(form.name.trim(), '', 'browser'), browserPath: user } : newScenario(form.name.trim(), user, form.kind);
                setCreating(false);
                leave(() => { setOpen({ file: null, sc, dirty: true }); navigate(['perf'], true); });
    };
    return (<>
        <Split id="perf-list" initial={300} min={220} max={520} style={{ height: 'calc(100vh - var(--chrome))' }}>
            <div className="panel" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                <div className="toolbar" style={{ display: 'block' }}>
                    <div className="filter-row">
                        <Select size="small" style={{ flex: 1, minWidth: 110 }} value={project || undefined} placeholder="Project" onChange={setProject} options={(meta?.projects ?? []).map((p) => ({ value: p, label: p }))} aria-label="Project" />
                        <Select size="small" style={{ width: 96 }} value={env ?? envs[0]} placeholder="env" disabled={!envs.length} onChange={(v) => { setEnv(v); savePref('cs-studio-perf-env', v); }} options={envs.map((e) => ({ value: e, label: e }))} aria-label="Environment" />
                    </div>
                    {mode === 'runs' && <div className="filter-row">
                        <Tooltip title="Results of a pipeline (cs-test-studio load … --json). Several files are the parts of one distributed run: they are merged.">
                            <Upload accept=".json" multiple showUploadList={false} beforeUpload={(_f, files) => {
                                if (_f !== files[0]) return false;
                                void Promise.all(files.map((f) => f.text())).then(async (texts) => { try { const r = await api.loadImportRuns(texts); message.success(texts.length > 1 ? `Merged ${texts.length} parts` : 'Imported'); await refresh(); navigate(['perf-runs', r.id]); } catch (e) { message.error(errText(e)); } });
                                return false;
                            }}><Button size="small" icon={<ImportOutlined />}>Import results</Button></Upload>
                        </Tooltip>
                        <Tooltip title="A pipeline run that published its load results as a pipeline artifact (named like load-results); they are shared with the team too when a team folder is set">
                            <Button size="small" disabled={!project} onClick={() => {
                                let runId = '', busy = false;
                                const inst = modal.confirm({ title: 'Load results from an Azure DevOps pipeline run', okText: 'Import',
                                    content: <Input placeholder="Run id (the number in the run's address: buildId=…)" onChange={(e) => { runId = e.target.value.trim(); }} aria-label="Pipeline run id" />,
                                    onOk: (close) => { void (async () => {
                                        if (busy) return;
                                        if (!/^\d+$/.test(runId)) { message.error('The run id is a number (buildId=… in the run\'s address).'); return; }
                                        busy = true; inst.update({ okButtonProps: { loading: true } });
                                        try { const r = await api.loadAdoImport(Number(runId), project, env); message.success(`Imported ${r.imported.length} run${r.imported.length === 1 ? '' : 's'}${r.shared.length ? ', shared with the team' : ''}`); await refresh(); navigate(['perf-runs', r.imported[0].id]);  close(); }
                                        catch (e) { message.error(errText(e)); }
                                        finally { busy = false; inst.update({ okButtonProps: { loading: false } }); }
                                    })(); } });
                            }}>From a pipeline run…</Button>
                        </Tooltip>
                    </div>}
                    {mode === 'scenarios' && <div className="filter-row">
                        <Tooltip title="Load-test the app's pages with real browsers (UI), or its API with requests">
                            <Button size="small" type="primary" icon={<PlusOutlined />} disabled={!project} onClick={() => { setForm({ name: '', kind: 'browser', coll: collections[0]?.file, bpath: paths[0]?.file, bsrc: paths.length ? 'saved' : 'bdd', pages: '', signIn: null, stmts: [{ ...NEW_STMT }] }); setDbConns(null); setRecs(null); setMade(null); setFormTouched(false); setCreating(true); }}>New scenario</Button>
                        </Tooltip>
                        <Tooltip title="Record what an app, a browser or the BDD tests send, as a user path"><Button size="small" disabled={!project} onClick={() => setRecording(true)}>Record</Button></Tooltip>
                        <Tooltip title="An OpenAPI description (its text or its address) becomes an API collection and a load scenario that runs its operations"><Button size="small" icon={<ImportOutlined />} disabled={!project} onClick={() => setFromSpec({ text: '', url: '', name: '', writes: false })}>From OpenAPI</Button></Tooltip>
                        <Tooltip title="Recorded browser scenarios (for example the performance app's scenarios.json) become browser paths"><Button size="small" icon={<ImportOutlined />} disabled={!project} onClick={() => { setImportText(''); setImporting(true); }}>Import recorded</Button></Tooltip>
                    </div>}
                </div>
                {err && <Alert type="error" showIcon closable onClose={() => setErr(null)} style={{ margin: 8 }} message={err} />}
                <div style={{ flex: 1, overflow: 'auto' }}>
                    {mode === 'runs' ? <>
                    {projectRuns.length === 0 ? <Typography.Text type="secondary" style={{ display: 'block', padding: '4px 12px', fontSize: 12 }}>No runs yet</Typography.Text> : projectRuns.map((r) => (
                        <div key={r.id} className={`item-row${runId === r.id ? ' selected' : ''}`} onClick={() => navigate(['perf-runs', r.id])}>
                            <div className="item-title">
                                {r.state === 'running' || r.state === 'stopping' ? <Spin size="small" /> : r.state === 'error' ? <CloseCircleFilled style={{ color: '#cf222e' }} /> : !r.passed ? <CloseCircleFilled style={{ color: '#cf222e' }} /> : r.stopReason === 'stopped' ? <StopOutlined style={{ color: '#bf8700' }} aria-label="Stopped" /> : <CheckCircleFilled style={{ color: '#389e0d' }} />}
                                <span className="t">{(meta?.scenarios ?? []).find((x) => x.file === r.scenario)?.name ?? r.name}</span><span className="item-id">{r.env}</span>
                            </div>
                            <div className="item-meta">{ago(r.startedAt)}{r.stopReason === 'stopped' ? ' · stopped' : ''}{r.summary ? ` · p95 ${ms(r.summary.p95)} · ${r.summary.errorRate.toFixed(1)}% errors · ${r.summary.throughput.toFixed(0)}/s` : r.state === 'running' ? ' · running' : ''}</div>
                        </div>))}
                    </> : <>
                    {meta === null ? <Spin style={{ margin: 16 }} /> : scenarios.length === 0 && !(open && !open.file) ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<>No load scenarios yet.<br />New scenario: browser users on the app's pages, API requests or database statements.</>} />
                        : scenarios.map((s) => (
                            <div key={s.file} className={`item-row${(mode === 'trends' ? trendFile : mode === 'compare' ? compareFile : open?.file) === s.file ? ' selected' : ''}`} onClick={() => (mode === 'trends' || mode === 'compare' ? navigate([mode === 'trends' ? 'perf-trends' : 'perf-compare', ...s.file.split('/')]) : leave(() => { setOpen(null); navigate(['perf', ...s.file.split('/')]); }))}>
                                <div className="item-title"><DashboardOutlined /><span className="t">{s.name}</span></div>
                                <div className="item-meta">{s.users} user{s.users === 1 ? '' : 's'} · {dur(s.duration)}</div>
                            </div>))}
                    {mode === 'scenarios' && open && !open.file && <div className="item-row selected"><div className="item-title"><DashboardOutlined /><span className="t">{open.sc.name}</span><Tag bordered={false} color="warning">not saved</Tag></div></div>}
                    </>}
                </div>
            </div>
            <div className="panel" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                {mode === 'runs' ? (runId ? <RunView key={runId} id={runId} runs={runs} onChanged={() => void refresh()} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 80 }} description={projectRuns.length ? 'Select a run' : 'No load test has run in this project yet. Start one from Scenarios.'} />)
                    : mode === 'compare' ? (compareFile ? <CompareView key={compareFile} file={compareFile} runs={runs} a={compareIds.a} b={compareIds.b} routeBase={route} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 80 }} description="Select a scenario to compare two of its runs" />)
                    : mode === 'trends' ? (trendFile ? <Trends file={trendFile} runs={runs} name={scenarios.find((x) => x.file === trendFile)?.name ?? trendFile} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 80 }} description="Select a scenario to see how its results changed from run to run" />)
                    : open ? <>
                        <div className="toolbar">
                            <Typography.Text type="secondary" style={{ flex: 1, fontSize: 12 }} ellipsis={{ tooltip: storedIn(open.file, open.sc) }}>{storedIn(open.file, open.sc)}{open.dirty && <span className="dirty-dot" title="Not saved" />}</Typography.Text>
                            <Tooltip title={problem ? `Cannot check yet: ${problem}` : 'One virtual user runs the user path once: every request with what was sent and received, validations and values. No load.'}><Button size="small" icon={<ExperimentOutlined />} disabled={!!problem} onClick={() => setChecking(true)}>Check user path</Button></Tooltip>
                            <Tooltip title={problem ? `Cannot be saved yet: ${problem}` : undefined}><Button size="small" icon={<SaveOutlined />} type={open.dirty ? 'primary' : 'default'} disabled={!!problem} onClick={() => void save()}>Save</Button></Tooltip>
                            <Tooltip title={running ? `"${running.name}" is running` : problem ? `Cannot run yet: ${problem}` : undefined}><Button size="small" type="primary" icon={<CaretRightOutlined />} disabled={!!running || !!problem} onClick={() => void run()}>Run</Button></Tooltip>
                            {open.file && <ScheduleButton file={open.file} env={env} />}
                            {open.file && <PipelineButton file={open.file} />}
                            <ScenarioCopilotMenu sc={open.sc} file={open.file} runs={scenarioRuns} />
                            {open.file && <Dropdown menu={{ items: [{ key: 'd', danger: true, label: 'Delete this scenario…' }], onClick: () => modal.confirm({ title: `Delete "${open.sc.name}"?`, okButtonProps: { danger: true }, onOk: async () => { try { await api.loadDeleteScenario(open.file!); setOpen(null); navigate(['perf']); await refresh(); } catch (e) { message.error(errText(e)); } } }) }}><Button size="small">⋯</Button></Dropdown>}
                        </div>
                        {outside.change && <OutsideChangeBanner what={`The scenario "${open.sc.name}"`} summary={(() => { const f = diffFields(outside.change.before, outside.change.after); return f.length ? `changed: ${f.map((k) => SCENARIO_FIELDS[k] ?? k).join(', ')}` : ''; })()}
                            onDismiss={outside.dismiss} onUndo={() => { const before = outside.change!.before; setOpenRaw((o) => (o ? { ...o, sc: before, dirty: true } : o)); outside.dismiss(); message.info('The version shown before is back here: Save to write it.'); }} />}
                        {outside.conflict && <OutsideConflictBanner what={`The scenario "${open.sc.name}"`} onKeepMine={outside.dismissConflict}
                            onShowTheirs={() => { const c = outside.conflict!; setOpenRaw((o) => (o ? { ...o, sc: c.data, version: c.version, dirty: false } : o)); outside.dismissConflict(); }} />}
                        <FieldProblems value={fields.report}><ScenarioEditor routeBase={open.file ? ['perf', ...open.file.split('/')] : null} project={project} env={env} sc={open.sc} onChange={(sc) => setOpen({ ...open, sc, dirty: true })} reqs={reqs} collections={collections} onCollection={() => setReqs(null)} browserPaths={paths} bpath={bpath} onEditRequest={setEditReq} onCheck={() => setChecking(true)} /></FieldProblems>
                        <CheckUserPath open={checking} onClose={() => setChecking(false)} project={projectOf(open.sc)} env={env} file={open.file} sc={open.sc} onEdit={(id) => setEditReq(id)} onCollectionChanged={reloadReqs} />
                        {open.sc.collection && !open.sc.browserPath && <RequestEditor project={projectOf(open.sc)} collectionFile={open.sc.collection} requestId={editReq} columns={dataColumns} onClose={() => setEditReq(null)} onSaved={reloadReqs} />}
                    </>
                    : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ marginTop: 80 }} description={<>Load-test the application: <b>browser users</b> (real browsers opening its pages or replaying a recorded journey: page times and Web Vitals under load)<br /><b>API users</b> (the requests of an API collection) or <b>database users</b> (SQL statements and stored procedures, each user with its own session),<br />under a load policy, checked against your service levels. Mix them in one scenario with user paths.</>} />}
            </div>
        </Split>
        <RecordPathModal open={recording} project={project} collections={collections} onClose={() => setRecording(false)} onSaved={() => void refresh()} />
        <Modal open={creating} title="New load scenario" okText="Create" onCancel={() => setCreating(false)} destroyOnClose width={640}
            okButtonProps={{ disabled: !form.name.trim() || !!formUserProblem, loading: creatingBusy }} onOk={() => void createScenario()}>
            <Space direction="vertical" style={{ width: '100%' }}>
                <Input placeholder="Name, e.g. Checkout under peak load" value={form.name} maxLength={200} status={(formTouched || form.name) && formNameProblem ? 'error' : undefined} onChange={(e) => { setForm({ ...form, name: e.target.value }); setFormTouched(true); }} onPressEnter={() => void createScenario()} aria-label="Scenario name" autoFocus />
                {(formTouched || form.name) && formNameProblem ? <Typography.Text type="danger" style={{ fontSize: 12 }}>{formNameProblem}</Typography.Text>
                    : <Typography.Text type="secondary" style={{ fontSize: 12 }}>Saved in the repository as <span className="mono">test/{project}/load/{slug(form.name.trim() || 'name')}.load.json</span> (commit it to share it). {BASELINES[form.kind].label}: industry-standard baselines are applied by default.</Typography.Text>}
                <Segmented block value={form.kind} onChange={(k) => setForm({ ...form, kind: k as NewForm['kind'] })} options={[{ value: 'browser', label: <Tooltip title="Real browsers using the app's pages (UI load): page times, Web Vitals, errors">Browser users (UI)</Tooltip> }, { value: 'api', label: <Tooltip title={!collections.length ? 'Create an API collection in this project first (API → Requests → New)' : 'The requests of an API collection'}>API requests</Tooltip>, disabled: !collections.length }, { value: 'db', label: <Tooltip title="Virtual users running SQL statements and stored procedures on a database connection of the project, each with its own session">Database users</Tooltip> }]} />
                {form.kind === 'db' ? <>
                    <Select style={{ width: '100%' }} loading={dbConns === null} value={form.dbAlias} onChange={(v) => setForm({ ...form, dbAlias: v })} aria-label="Database connection"
                        placeholder={dbConns && !dbConns.list.length ? `No database connections in ${project} (${env ?? envs[0]}): add DB_<ALIAS>_* in Environments or on the Database screen` : 'Database connection'}
                        options={(dbConns?.list ?? []).map((c) => ({ value: c.alias, label: c.problem ? `${c.label} (${c.problem})` : c.label, disabled: !!c.problem }))} />
                    {dbConns?.note && <Typography.Text type="warning" style={{ fontSize: 12 }}>{dbConns.note}</Typography.Text>}
                    {form.stmts.map((st, i) => <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 6, padding: 8 }}>
                        <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                            <Input size="small" value={st.name} placeholder={`Statement ${i + 1} (its name in the results)`} aria-label={`Statement ${i + 1} name`} onChange={(e) => setForm({ ...form, stmts: form.stmts.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
                            <Button size="small" danger disabled={form.stmts.length === 1} onClick={() => setForm({ ...form, stmts: form.stmts.filter((_x, j) => j !== i) })} aria-label={`Remove statement ${i + 1}`}>Remove</Button>
                        </div>
                        <Input.TextArea className="mono" autoSize={{ minRows: 2, maxRows: 8 }} value={st.sql} aria-label={`Statement ${i + 1} SQL`} onChange={(e) => setForm({ ...form, stmts: form.stmts.map((x, j) => (j === i ? { ...x, sql: e.target.value } : x)) })}
                            placeholder={"SELECT * FROM orders WHERE customer_id = {{customerId}}\nor a stored procedure: EXEC dbo.GetOrders @customer = {{customerId}}  /  CALL get_orders({{customerId}})"} />
                        <Input size="small" style={{ marginTop: 6 }} value={st.contains} placeholder='The result must contain (optional), e.g. "rowCount":1 or a value' aria-label={`Statement ${i + 1} check`} onChange={(e) => setForm({ ...form, stmts: form.stmts.map((x, j) => (j === i ? { ...x, contains: e.target.value } : x)) })} />
                        <Space.Compact size="small" style={{ marginTop: 6, width: '100%' }}>
                            <Input size="small" addonBefore="Keep column" value={st.keep?.column ?? ''} placeholder="order_id (optional)" aria-label={`Statement ${i + 1} column to keep`} onChange={(e) => setForm({ ...form, stmts: form.stmts.map((x, j) => (j === i ? { ...x, keep: { column: e.target.value, as: x.keep?.as ?? '' } } : x)) })} />
                            <Input size="small" addonBefore="as" value={st.keep?.as ?? ''} placeholder="orderId → {{orderId}} later" aria-label={`Statement ${i + 1} keep as`} onChange={(e) => setForm({ ...form, stmts: form.stmts.map((x, j) => (j === i ? { ...x, keep: { column: x.keep?.column ?? '', as: e.target.value } } : x)) })} />
                        </Space.Compact>
                    </div>)}
                    <Button size="small" icon={<PlusOutlined />} disabled={form.stmts.length >= 50} onClick={() => setForm({ ...form, stmts: [...form.stmts, { ...NEW_STMT }] })}>Add a statement</Button>
                </> : form.kind === 'api'
                    ? <Select showSearch optionFilterProp="label" style={{ width: '100%' }} value={form.coll} onChange={(v) => setForm({ ...form, coll: v })} options={collections.map((c) => ({ value: c.file, label: `${c.name} (${c.requests} request${c.requests === 1 ? '' : 's'})` }))} aria-label="Collection" />
                    : <>
                        <Segmented size="small" value={form.bsrc} onChange={(v) => setForm({ ...form, bsrc: v as NewForm['bsrc'], signIn: null })} aria-label="What the browser users do"
                            options={[{ value: 'bdd', label: 'A BDD scenario' }, { value: 'pages', label: 'Pages to visit' }, { value: 'recording', label: 'A recorded journey' }, { value: 'saved', label: `A saved path${paths.length ? ` (${paths.length})` : ''}`, disabled: !paths.length }]} />
                        {form.bsrc === 'saved' && <Select showSearch optionFilterProp="label" style={{ width: '100%' }} value={form.bpath} onChange={(v) => setForm({ ...form, bpath: v })} options={paths.map((b) => ({ value: b.file, label: `${b.name} (${b.actions} steps)` }))} aria-label="Browser path" />}
                        {form.bsrc === 'pages' && <Input.TextArea className="mono" autoSize={{ minRows: 4, maxRows: 10 }} value={form.pages} onChange={(e) => setForm({ ...form, pages: e.target.value })} aria-label="Page addresses"
                            placeholder={'One address per line, opened in turn by every user:\nhttps://shop.example.test/\n/products\n/cart'} />}
                        {form.bsrc === 'bdd' && <>
                            <Select showSearch optionFilterProp="label" style={{ width: '100%' }} loading={bddCat === null} value={form.feature} aria-label="Feature" placeholder={bddCat?.length === 0 ? `No features in ${project}` : 'Feature'}
                                onChange={(v) => setForm({ ...form, feature: v, scenario: bddCat?.find((f) => f.path === v)?.scenarios[0]?.name, bddRun: undefined, signIn: null })}
                                options={(bddCat ?? []).map((f) => ({ value: f.path, label: `${f.name} · ${f.path}` }))} />
                            <div className="ap-pick-row">
                                <Select showSearch optionFilterProp="label" value={form.scenario} disabled={!form.feature} aria-label="Scenario" placeholder="Scenario"
                                    onChange={(v) => setForm({ ...form, scenario: v, bddRun: undefined, signIn: null })}
                                    options={(bddCat?.find((f) => f.path === form.feature)?.scenarios ?? []).map((x) => ({ value: x.name, label: x.outline ? `${x.name} (outline: the first example)` : x.name }))} />
                                <Tooltip title="Runs the scenario once with your framework (headless, with a browser trace and HTTP capture): its browser actions become the users' steps, each Given / When / Then one transaction">
                                    <Button type="primary" ghost loading={tracing} disabled={!form.scenario || tracing} onClick={() => void traceScenario()}>{tracing ? 'Running…' : form.bddRun?.state === 'passed' ? 'Run it again' : 'Run it once'}</Button></Tooltip>
                            </div>
                            {form.bddRun?.state === 'passed' && <div className="ap-note" style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                                <div style={{ flex: 1, minWidth: 180 }}>
                                    <Typography.Text style={{ fontSize: 12 }}>This run also captured the HTTP between the browser and the server. You can save it as a <b>browser–server protocol</b> load test — lightweight users (no real browser each), server‑side only, not a UI test.</Typography.Text>
                                </div>
                                <Tooltip title="Turn this run's captured HTTP into an API requests collection: every virtual user replays the requests directly, so one generator drives hundreds or thousands of users (values correlated per user, pauses kept as think times). It loads the server and APIs, not the front end — the Create button above makes the real-browser UI test instead.">
                                    <Button size="small" icon={<ApiOutlined />} loading={protoBusy} onClick={() => void bddProtocol()}>Save as Protocol load</Button></Tooltip>
                            </div>}
                            {tracing && <div className="ap-note" role="status" aria-live="polite" style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                                <Spin size="small" style={{ marginTop: 2 }} />
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <Typography.Text strong style={{ fontSize: 13 }}>{form.bddRun?.state === 'starting' ? 'Starting the run…' : 'Running the scenario with your framework'} <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>{(() => { const s = Math.max(0, Math.round((Date.now() - (form.bddRun?.startedAt ?? Date.now())) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; })()}</Typography.Text></Typography.Text>
                                    <div style={{ fontSize: 12, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={form.bddRun?.last}>{form.bddRun?.last ?? (form.bddRun?.state === 'starting' ? 'The framework is starting (a few seconds); then the browser opens headless.' : 'Waiting for the first output…')}</div>
                                </div>
                                {form.bddRun?.state === 'running' && form.bddRun.id && <Space size={4}>
                                    <Button size="small" onClick={() => { setCreating(false); navigate(['runs', form.bddRun!.id]); }}>Open the run</Button>
                                    <Button size="small" danger icon={<StopOutlined />} onClick={() => void stopTrace(form.bddRun!.id)}>Stop</Button>
                                </Space>}
                            </div>}
                            {form.bddRun?.state === 'blocked' && <Alert type="warning" showIcon style={{ fontSize: 12 }}
                                message={form.bddRun.busy ? `Another test run is still going${form.bddRun.busy.what ? ` (${form.bddRun.busy.what})` : ''}.` : 'Another test run is still going.'}
                                description="One test run at a time: wait for it to finish, or stop it, then run this scenario once."
                                action={form.bddRun.busy ? <Space direction="vertical" size={4}>
                                    <Button size="small" onClick={() => { setCreating(false); navigate(['runs', form.bddRun!.busy!.id]); }}>Open it</Button>
                                    <Button size="small" danger icon={<StopOutlined />} onClick={() => { const b = form.bddRun!.busy!.id; void stopTrace(b).then(() => setForm((f) => ({ ...f, bddRun: undefined }))); }}>Stop it</Button>
                                </Space> : undefined} />}
                        </>}
                        {form.bsrc === 'recording' && <div className="ap-pick-row">
                            <Select showSearch optionFilterProp="label" loading={recs === null} value={form.rec} onChange={(v) => setForm({ ...form, rec: v, signIn: null })} aria-label="Recording"
                                placeholder={recs?.length === 0 ? 'No recordings yet: record one in Tests → Recorder' : 'A recording made in the Recorder'}
                                options={(recs ?? []).map((r) => ({ value: r.id, label: `${r.name || r.url} · ${ago(r.endedAt ?? r.startedAt)}` }))} />
                            <Tooltip title="Record a journey in a browser (Tests → Recorder); then come back here"><Button onClick={() => { setCreating(false); navigate(['recorder']); }}>Record…</Button></Tooltip>
                        </div>}
                        {form.bsrc === 'recording' && made?.r && <Select size="small" style={{ width: '100%' }} aria-label="Sign-in steps" value={form.signIn ?? -1} onChange={(v: number) => setForm({ ...form, signIn: v < 0 ? null : v })}
                            options={[{ value: -1, label: 'No sign-in: every step on every iteration' }, ...made.r.steps.filter((x) => x.index > 0 && !x.skipped).map((x) => ({ value: x.index, label: `Steps 1–${x.index + 1} sign in, once per user (up to: ${x.text})` }))]} />}
                        {form.bsrc === 'bdd' && made?.r && <>
                            <Select size="small" style={{ width: '100%' }} aria-label="Sign-in steps" value={form.signIn ?? -1} onChange={(v: number) => setForm({ ...form, signIn: v < 0 ? null : v })}
                                options={[{ value: -1, label: 'No sign-in: every step on every iteration' }, ...made.r.steps.filter((x) => !x.skipped).map((x) => ({ value: x.index, label: `Sign in once per user with the steps up to: ${x.text}${made.r!.signInGuess === x.index ? ' (it types a password: likely the sign-in)' : ''}` }))]} />
                            {form.signIn === null && made.r.signInGuess !== undefined && <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                The scenario signs in (a password is typed in “{made.r.steps.find((x) => x.index === made.r!.signInGuess)?.text.replace(/ \(\d+ browser actions?\)$/, '')}”). Without a sign-in choice every user signs in again on every iteration, which loads the sign-in gateway as much as the app. <Button type="link" size="small" style={{ padding: 0, fontSize: 12 }} onClick={() => setForm({ ...form, signIn: made.r!.signInGuess! })}>Sign in once per user</Button>
                            </Typography.Text>}
                        </>}
                        {newPath && made?.r && <div className="ap-note" style={{ maxHeight: 180, overflow: 'auto', fontSize: 12, border: '1px solid var(--border)', borderRadius: 6, padding: '6px 8px' }}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>Each browser user: opens {made.r.path.startUrl}{made.r.path.signIn.length ? `, signs in once (${made.r.path.signIn.length} steps)` : ''}, then repeats {made.r.path.actions.length} step{made.r.path.actions.length === 1 ? '' : 's'}. Each step is timed.</Typography.Text>
                            <ol style={{ margin: '4px 0 0', paddingLeft: 20 }}>{made.r.steps.map((x) => <li key={x.index} style={x.skipped ? { color: 'var(--muted)', textDecoration: 'line-through' } : undefined} title={x.skipped ? 'Not replayed under load' : undefined}>{x.text}{form.signIn !== null && x.index <= form.signIn && x.index > 0 ? <Tag bordered={false} color="purple" style={{ marginLeft: 6 }}>sign-in</Tag> : null}</li>)}</ol>
                        </div>}
                    </>}
                {formUserProblem && (formTouched || form.kind === 'api' || form.bsrc === 'saved' || !!made?.error) && <Typography.Text type="danger" style={{ fontSize: 12 }}>{formUserProblem}</Typography.Text>}
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>{form.kind === 'db' ? 'Each virtual user keeps its own database session and runs the statements in order; each statement is timed. {{column}} takes a value from the scenario\'s test data. Production-like environments run reads only.' : form.kind === 'api' ? 'The virtual users send this collection\'s requests (light: many users per computer).' : 'Each virtual user is a real browser replaying the recorded steps (heavy: tens to a few hundred per computer).'}</Typography.Text>
            </Space>
        </Modal>
        <Modal open={!!fromSpec} title="A load scenario from an OpenAPI description" okText="Create" confirmLoading={!!fromSpec?.busy} onCancel={() => setFromSpec(null)} destroyOnClose
            okButtonProps={{ disabled: !fromSpec || (!fromSpec.text.trim() && !fromSpec.url.trim()) }}
            onOk={async () => {
                if (!fromSpec) return;
                setFromSpec({ ...fromSpec, busy: true });
                try {
                    const r = await api.loadFromOpenApi({ project, ...(fromSpec.text.trim() ? { text: fromSpec.text } : { url: fromSpec.url.trim() }), ...(fromSpec.name.trim() ? { name: fromSpec.name.trim() } : {}), writes: fromSpec.writes });
                    setFromSpec(null);
                    await refresh();
                    navigate(['perf', ...r.scenario.split('/')]);
                    modal.info({ title: `${r.report.included.length} operation${r.report.included.length === 1 ? '' : 's'} in the scenario`, width: 640, content: <div>
                        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>Saved {r.collection} and {r.scenario}. Check the load (users, duration) and the service levels before running it.</Typography.Paragraph>
                        {r.report.skipped.length > 0 && <><Typography.Text strong>Left out</Typography.Text><ul style={{ paddingLeft: 18, maxHeight: 220, overflow: 'auto' }}>{r.report.skipped.map((x, k) => <li key={k}><Typography.Text code>{x.method}</Typography.Text> {x.name}: {x.why}</li>)}</ul></>}
                        {r.warnings.length > 0 && <><Typography.Text strong>From the description</Typography.Text><ul style={{ paddingLeft: 18 }}>{r.warnings.slice(0, 10).map((w, k) => <li key={k}>{w}</li>)}</ul></>}
                    </div> });
                } catch (e) { message.error(errText(e)); setFromSpec((x) => (x ? { ...x, busy: false } : x)); }
            }}>
            {fromSpec && <Space direction="vertical" style={{ width: '100%' }}>
                <Input value={fromSpec.url} onChange={(e) => setFromSpec({ ...fromSpec, url: e.target.value })} placeholder="Its address, e.g. https://api.example.test/openapi.json" aria-label="OpenAPI address" disabled={!!fromSpec.text.trim()} />
                <Input.TextArea className="mono" autoSize={{ minRows: 5, maxRows: 12 }} value={fromSpec.text} onChange={(e) => setFromSpec({ ...fromSpec, text: e.target.value })} placeholder="…or paste the description (JSON or YAML)" aria-label="OpenAPI description" />
                <Input value={fromSpec.name} onChange={(e) => setFromSpec({ ...fromSpec, name: e.target.value })} placeholder="Name (default: the API's title)" aria-label="Scenario name" maxLength={200} />
                <Checkbox checked={fromSpec.writes} onChange={(e) => setFromSpec({ ...fromSpec, writes: e.target.checked })}>Include writes (POST, PUT, PATCH, DELETE): they change the system's data at volume</Checkbox>
            </Space>}
        </Modal>
        <Modal open={importing} title="Import recorded browser scenarios" okText="Import" okButtonProps={{ disabled: !importText.trim() }} onCancel={() => setImporting(false)}
            onOk={async () => { try { const r = await api.loadImportBrowserPaths(project, importText); message.success(`Imported ${r.files.length}: ${r.files.map((f) => f.split('/').pop()).join(', ')}`); setImporting(false); await refresh(); } catch (e) { message.error(errText(e)); } }}>
            <Space direction="vertical" style={{ width: '100%' }}>
                <Typography.Text type="secondary">The performance app keeps its recorded scenarios in <Typography.Text code>data/scenarios.json</Typography.Text>: choose that file (all its scenarios are imported) or a single exported scenario. They are saved in <Typography.Text code>test/{project}/load/</Typography.Text>.</Typography.Text>
                <Upload accept=".json" showUploadList={false} beforeUpload={(f) => { void f.text().then(setImportText); return false; }}><Button icon={<ImportOutlined />}>Choose a file</Button></Upload>
                <Input.TextArea className="mono" autoSize={{ minRows: 5, maxRows: 12 }} placeholder="…or paste the JSON" value={importText} onChange={(e) => setImportText(e.target.value)} aria-label="Recorded scenarios JSON" />
            </Space>
        </Modal>
    </>);
}


/** The custom curve's points: each wrong line is said as it is typed; the curve takes the points when they are all right. */
/** Set while the custom curve on screen has mistakes: Save is refused (it would keep the last good curve). */
let curveInvalid = false;
function CurveInput({ initial, onPoints }: { initial: string; onPoints: (pts: Array<{ t: number; users: number }>) => void }) {
    const [text, setText] = React.useState(initial);
    const problems = curveProblems(text);
    curveInvalid = problems.length > 0;
    React.useEffect(() => () => { curveInvalid = false; }, []);
    return <>
        <Input.TextArea className="mono" autoSize={{ minRows: 3, maxRows: 10 }} aria-label="Custom curve points" value={text} status={problems.length ? 'error' : undefined}
            onChange={(e) => { setText(e.target.value); if (!curveProblems(e.target.value).length) onPoints(curveFromCsv(e.target.value)); }} />
        {problems.slice(0, 5).map((x) => <Typography.Text key={x} type="danger" style={{ fontSize: 12, display: 'block' }}>{x}</Typography.Text>)}{problems.length > 5 && <Typography.Text type="danger" style={{ fontSize: 12, display: 'block' }}>… and {problems.length - 5} more</Typography.Text>}
    </>;
}
