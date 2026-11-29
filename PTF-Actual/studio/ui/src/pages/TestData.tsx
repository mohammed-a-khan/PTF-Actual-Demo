/**
 * Test data: rows generated from a table's schema (realistic values, valid keys), masked copies of real-like rows
 * (personal data found and replaced consistently), and snapshots of a data state (keep it, see what a test
 * changed, put it back). Writing needs a confirmation and never happens on a protected environment.
 */
import React from 'react';
import { Alert, App, Button, Checkbox, Descriptions, Drawer, Empty, Form, Input, InputNumber, Modal, Popconfirm, Radio, Select, Space, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import { CameraOutlined, DeleteOutlined, DiffOutlined, EyeOutlined, FileAddOutlined, ReloadOutlined, RollbackOutlined, SafetyOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { api, DbConnections, DbObject, TdChangeDef, TdGenerateDef, TdMaskRule, TdPiiDef, TdSnapshotRow, TdStrategy, TdTarget, TdValue } from '../api';
import { errText } from '../state';
import { useKept } from '../kept';
import '../styles-datagit.css';

const STRATEGIES: Array<{ value: TdStrategy; label: string; about: string }> = [
    { value: 'pseudonym', label: 'Fake of the same kind', about: 'A realistic fake (a name for a name). The same value always gets the same fake, so joins still work.' },
    { value: 'digits', label: 'Other digits, same shape', about: 'Phone, account and card numbers keep their format; cards keep passing the Luhn check.' },
    { value: 'shift-date', label: 'Shift the date', about: 'Moved by up to 180 days, the same shift for the same value.' },
    { value: 'redact', label: 'Hide (****)', about: 'Replaced by stars.' },
    { value: 'null', label: 'Empty (NULL)', about: '' },
    { value: 'fixed', label: 'A fixed value', about: '' },
    { value: 'keep', label: 'Keep', about: 'Not personal: copied as it is.' },
];
const show = (v: unknown) => (v === null || v === undefined ? <Typography.Text type="secondary">NULL</Typography.Text> : typeof v === 'object' ? JSON.stringify(v) : String(v));
const defaultSchema = (type?: string) => (type === 'sqlserver' ? 'dbo' : type === 'postgresql' ? 'public' : '');

function rowsTable(columns: string[], rows: TdValue[][] | Array<Record<string, unknown>>, max = 50) {
    const data = (rows as unknown[]).slice(0, max).map((r, i) => ({ key: i, ...(Array.isArray(r) ? Object.fromEntries(columns.map((c, k) => [c, r[k]])) : r as Record<string, unknown>) }));
    return <Table size="small" pagination={false} scroll={{ x: true }} dataSource={data} columns={columns.map((c) => ({ title: c, dataIndex: c, key: c, ellipsis: true, render: show }))} />;
}

function Generate({ t, tables, prot }: { t: TdTarget; tables: DbObject[]; prot: string | null }) {
    const { message, modal } = App.useApp();
    const [pick, setPick] = useKept<Array<{ table: string; rows: number }>>('testdata.gen', []);
    const [seed, setSeed] = useKept<number | null>('testdata.seed', 1);
    const [nullRate, setNullRate] = React.useState(0);
    const [plan, setPlan] = React.useState<TdGenerateDef | null>(null);
    const [busy, setBusy] = React.useState(false);
    const valid = pick.filter((p) => tables.some((x) => x.name === p.table));
    const run = async (write: boolean) => {
        if (!valid.length) { message.warning('Choose a table.'); return; }
        if (write && !(await new Promise<boolean>((ok) => modal.confirm({ title: `Write ${valid.map((p) => `${p.rows} rows into ${p.table}`).join(', ')}?`, content: `Connection ${t.alias} on ${t.env}. Parents are written first; the rows stay (keep a snapshot first to put the data back later).`, okText: 'Write', onOk: () => ok(true), onCancel: () => ok(false) })))) return;
        setBusy(true);
        try {
            const r = await api.tdGenerate({ ...t, tables: valid, ...(seed !== null ? { seed } : {}), ...(nullRate ? { nullRate } : {}), write, ...(write ? { confirm: true } : {}) });
            setPlan(r);
            if (write) message.success(`Written: ${Object.entries(r.inserted).map(([k, n]) => `${n} rows in ${k}`).join(', ')}.`);
        } catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    const saveFile = (table: string, rows: number) => {
        let file = `test/${t.project}/data/${table}.json`;
        modal.confirm({
            title: `Save ${rows} generated rows of ${table} as a data file`, okText: 'Save', icon: <FileAddOutlined />,
            content: <Space direction="vertical" style={{ width: '100%' }}><Typography.Text type="secondary">For the framework's data sources (Examples, data-driven steps). .json, .csv or .xlsx.</Typography.Text><Input defaultValue={file} onChange={(e) => { file = e.target.value; }} aria-label="Data file" /></Space>,
            onOk: async () => { try { const r = await api.tdGenerateFile({ ...t, table, rows, ...(seed !== null ? { seed } : {}), file }); message.success(`Saved ${r.rows} rows to ${r.file}.`); } catch (e) { if (/exists/.test(errText(e)) && await new Promise<boolean>((ok) => modal.confirm({ title: `${file} exists. Replace it?`, onOk: () => ok(true), onCancel: () => ok(false) }))) { const r = await api.tdGenerateFile({ ...t, table, rows, ...(seed !== null ? { seed } : {}), file, overwrite: true }); message.success(`Saved ${r.rows} rows to ${r.file}.`); } else message.error(errText(e)); } },
        });
    };
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Space wrap align="start">
                <Select mode="multiple" style={{ minWidth: 320 }} placeholder="Tables" aria-label="Tables to generate" value={valid.map((p) => p.table)}
                    onChange={(v: string[]) => setPick(v.map((x) => pick.find((p) => p.table === x) ?? { table: x, rows: 10 }))}
                    options={tables.filter((x) => x.kind === 'table').map((x) => ({ value: x.name, label: `${x.name}${x.rows ? ` (about ${x.rows} rows)` : ''}` }))} />
                {valid.map((p) => <Space key={p.table} size={4}><Typography.Text>{p.table}</Typography.Text><InputNumber size="small" min={1} max={10000} value={p.rows} onChange={(v) => setPick(pick.map((x) => (x.table === p.table ? { ...x, rows: Number(v) || 1 } : x)))} aria-label={`Rows for ${p.table}`} style={{ width: 90 }} /></Space>)}
            </Space>
            <Space wrap>
                <Tooltip title="The same seed gives the same rows. Empty: new rows each time."><span><Typography.Text type="secondary">Seed </Typography.Text><InputNumber size="small" value={seed} onChange={(v) => setSeed(v === null ? null : Number(v))} aria-label="Seed" style={{ width: 90 }} /></span></Tooltip>
                <span><Typography.Text type="secondary">Empty values </Typography.Text><Select size="small" value={nullRate} onChange={setNullRate} style={{ width: 110 }} aria-label="Share of empty values" options={[0, 0.1, 0.3].map((v) => ({ value: v, label: v ? `${v * 100}% of optional` : 'none' }))} /></span>
                <Button size="small" icon={<EyeOutlined />} loading={busy} onClick={() => void run(false)}>Preview</Button>
                <Tooltip title={prot ? `Only reads on this environment: ${prot}` : ''}><Button size="small" type="primary" icon={<ThunderboltOutlined />} disabled={!!prot} loading={busy} onClick={() => void run(true)}>Write to the database</Button></Tooltip>
            </Space>
            {plan && <>
                {plan.notes.map((n) => <Alert key={n} type="info" showIcon message={n} />)}
                <Tabs size="small" items={plan.tables.map((x) => ({
                    key: x.table, label: `${x.table} (${x.result.total})`,
                    children: <Space direction="vertical" style={{ width: '100%' }}>
                        <Descriptions size="small" column={2} bordered items={Object.entries(x.result.how).map(([c, h]) => ({ key: c, label: c, children: h }))} />
                        {x.result.skipped.length > 0 && <Typography.Text type="secondary">Left to the database: {x.result.skipped.map((s) => `${s.column} (${s.why})`).join(', ')}</Typography.Text>}
                        {x.result.warnings.map((w) => <Alert key={w} type="warning" showIcon message={w} />)}
                        {rowsTable(x.result.columns, x.result.rows)}
                        <Button size="small" icon={<FileAddOutlined />} onClick={() => saveFile(x.table, x.rows)}>Save as a data file…</Button>
                    </Space>,
                }))} />
            </>}
        </Space>
    );
}

function Mask({ t, tables, envs }: { t: TdTarget; tables: DbObject[]; envs: string[] }) {
    const { message, modal } = App.useApp();
    const [table, setTable] = useKept<string | undefined>('testdata.mask.table', undefined);
    const [pii, setPii] = React.useState<TdPiiDef | null>(null);
    const [rules, setRules] = React.useState<TdMaskRule[]>([]);
    const [rows, setRows] = React.useState(1000);
    const [out, setOut] = React.useState<'preview' | 'file' | 'table'>('preview');
    const [file, setFile] = React.useState('');
    const [toEnv, setToEnv] = React.useState<string | undefined>();
    const [replace, setReplace] = React.useState(false);
    const [result, setResult] = React.useState<{ columns: string[]; rows: Array<Record<string, unknown>>; total: number } | null>(null);
    const [busy, setBusy] = React.useState(false);
    const find = async () => {
        if (!table) return;
        setBusy(true); setResult(null);
        try {
            const r = await api.tdPii({ ...t, table });
            setPii(r);
            setRules(r.columns.map((c) => { const f = r.found.find((x) => x.column === c.name); return { column: c.name, strategy: f?.strategy ?? 'keep', ...(f ? { kind: f.kind } : {}) }; }));
            setFile(`test/${t.project}/data/${table}-masked.json`);
        } catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    React.useEffect(() => { setPii(null); setResult(null); }, [table, t.env, t.alias]);
    const go = async () => {
        if (!table) return;
        const active = rules.filter((r) => r.strategy !== 'keep');
        if (out === 'table') {
            if (!toEnv) { message.warning('Choose the environment to copy to.'); return; }
            if (!(await new Promise<boolean>((ok) => modal.confirm({ title: `Copy up to ${rows} masked rows of ${table} to ${toEnv}?`, content: `${replace ? `The rows of ${table} on ${toEnv} are deleted first. ` : ''}Masked: ${active.map((r) => r.column).join(', ') || 'nothing'}.`, okText: 'Copy', onOk: () => ok(true), onCancel: () => ok(false) })))) return;
        }
        setBusy(true);
        try {
            const r = await api.tdMask({ ...t, table, rules: active, rows, to: out === 'file' ? { kind: 'file', file } : out === 'table' ? { kind: 'table', env: toEnv!, replace, confirm: true } : { kind: 'preview' } });
            if (r.rows) setResult({ columns: (r.columns ?? []).map((c) => c.name), rows: r.rows, total: r.total ?? r.rows.length });
            else message.success(r.file ? `Saved ${r.written} masked rows to ${r.file}.` : `Copied ${r.written} masked rows to ${r.table} on ${r.env}.`);
        } catch (e) { message.error(errText(e)); } finally { setBusy(false); }
    };
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Space wrap>
                <Select showSearch style={{ width: 260 }} placeholder="Table" aria-label="Table to mask" value={table} onChange={setTable} options={tables.filter((x) => x.kind === 'table' || x.kind === 'view').map((x) => ({ value: x.name, label: x.name }))} />
                <Button size="small" icon={<SafetyOutlined />} loading={busy} disabled={!table} onClick={() => void find()}>Find personal data</Button>
            </Space>
            {pii && <>
                <Typography.Text type="secondary">{pii.found.length ? `${pii.found.length} column${pii.found.length === 1 ? '' : 's'} look personal (from ${pii.sample} rows). Check each column's masking.` : `Nothing looks personal in ${pii.sample} rows: choose the masking of the columns yourself.`}</Typography.Text>
                <Table size="small" pagination={false} rowKey="column" dataSource={rules}
                    columns={[
                        { title: 'Column', dataIndex: 'column', render: (c: string) => { const f = pii.found.find((x) => x.column === c); return <span>{c} {f && <Tooltip title={`Found by ${f.why}`}><Tag bordered={false} color="orange">{f.kind}</Tag></Tooltip>}</span>; } },
                        { title: 'Masking', key: 's', width: 260, render: (_, r) => <Select size="small" style={{ width: 240 }} value={r.strategy} aria-label={`Masking of ${r.column}`} onChange={(v: TdStrategy) => setRules(rules.map((x) => (x.column === r.column ? { ...x, strategy: v } : x)))} options={STRATEGIES.map((s) => ({ value: s.value, label: <Tooltip title={s.about} placement="left"><span>{s.label}</span></Tooltip> }))} /> },
                        { title: 'Value', key: 'v', width: 160, render: (_, r) => r.strategy === 'fixed' ? <Input size="small" value={r.value} onChange={(e) => setRules(rules.map((x) => (x.column === r.column ? { ...x, value: e.target.value } : x)))} aria-label={`Fixed value of ${r.column}`} /> : null },
                        { title: 'Example', key: 'e', ellipsis: true, render: (_, r) => { const i = 0; const b = pii.preview.before[i]?.[r.column], a = pii.preview.after[i]?.[r.column]; return pii.found.some((f) => f.column === r.column) ? <span className="mono" style={{ fontSize: 12 }}>{String(b ?? '')} → {String(a ?? '')}</span> : null; } },
                    ]} />
                <Form layout="inline" size="small">
                    <Form.Item label="Rows"><InputNumber min={1} max={100000} value={rows} onChange={(v) => setRows(Number(v) || 1)} aria-label="Rows to copy" /></Form.Item>
                    <Form.Item><Radio.Group value={out} onChange={(e) => setOut(e.target.value)} options={[{ value: 'preview', label: 'Preview' }, { value: 'file', label: 'Data file' }, { value: 'table', label: 'Another environment' }]} optionType="button" /></Form.Item>
                    {out === 'file' && <Form.Item><Input style={{ width: 320 }} value={file} onChange={(e) => setFile(e.target.value)} aria-label="Data file" /></Form.Item>}
                    {out === 'table' && <><Form.Item><Select style={{ width: 140 }} placeholder="Environment" value={toEnv} onChange={setToEnv} aria-label="Copy to environment" options={envs.filter((e) => e !== t.env).map((e) => ({ value: e, label: e }))} /></Form.Item>
                        <Form.Item><Checkbox checked={replace} onChange={(e) => setReplace(e.target.checked)}>Empty its table first</Checkbox></Form.Item></>}
                    <Form.Item><Button type="primary" loading={busy} onClick={() => void go()}>{out === 'preview' ? 'Show' : out === 'file' ? 'Save' : 'Copy'}</Button></Form.Item>
                </Form>
                {result && <><Typography.Text type="secondary">{result.total} rows masked{result.total > result.rows.length ? ` (first ${result.rows.length} shown)` : ''}.</Typography.Text>{rowsTable(result.columns, result.rows)}</>}
            </>}
        </Space>
    );
}

function Snapshots({ t, tables, prot }: { t: TdTarget; tables: DbObject[]; prot: string | null }) {
    const { message, modal } = App.useApp();
    const [list, setList] = React.useState<TdSnapshotRow[] | null>(null);
    const [newOpen, setNewOpen] = React.useState(false);
    const [name, setName] = React.useState('');
    const [pick, setPick] = React.useState<string[]>([]);
    const [note, setNote] = React.useState('');
    const [changes, setChanges] = React.useState<{ name: string; tables: TdChangeDef[] } | null>(null);
    const [busy, setBusy] = React.useState<string | null>(null);
    const load = React.useCallback(async () => { try { setList(await api.tdSnapshots(t.project)); } catch (e) { message.error(errText(e)); } }, [t.project, message]);
    React.useEffect(() => { void load(); }, [load]);
    const take = async () => {
        setBusy('new');
        try {
            const r = await api.tdSnapshot({ ...t, name: name.trim(), tables: pick, ...(note.trim() ? { note: note.trim() } : {}) });
            message.success(`Kept "${r.name}": ${r.tables.map((x) => `${x.rows} rows of ${x.name}`).join(', ')}.`);
            r.notes.forEach((n) => message.warning(n, 8));
            setNewOpen(false); setName(''); setNote(''); void load();
        } catch (e) { message.error(errText(e)); } finally { setBusy(null); }
    };
    const restore = (s: TdSnapshotRow) => modal.confirm({
        title: `Put back "${s.name}"?`, okText: 'Restore', okButtonProps: { danger: true }, icon: <RollbackOutlined />,
        content: `${s.tables.map((x) => x.name).join(', ')} on ${s.env} (${s.alias}): their rows now are deleted and the ${s.tables.reduce((a, x) => a + x.rows, 0)} kept rows put back, in one transaction.`,
        onOk: async () => { try { const r = await api.tdRestore(t.project, s.name); message.success(`Restored ${r.rows} rows in ${r.order.join(', ')}.`); r.notes.forEach((n) => message.warning(n, 8)); } catch (e) { message.error(errText(e)); throw e; } },
    });
    const showChanges = async (s: TdSnapshotRow) => { setBusy(s.name); try { const r = await api.tdChanges(t.project, s.name); setChanges({ name: s.name, tables: r.tables }); } catch (e) { message.error(errText(e)); } finally { setBusy(null); } };
    return (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Space><Button size="small" type="primary" icon={<CameraOutlined />} onClick={() => setNewOpen(true)}>Keep the data now</Button><Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} aria-label="Refresh snapshots" /></Space>
            {!list?.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No snapshots. Keep the data before a test run, then see what it changed and put it back." />
                : <Table<TdSnapshotRow> size="small" rowKey="name" pagination={false} dataSource={list}
                    columns={[
                        { title: 'Snapshot', key: 'n', render: (_, s) => <div className="q-name"><span>{s.name}</span><Typography.Text type="secondary" style={{ fontSize: 12 }}>{s.env} · {s.alias} · {new Date(s.createdAt).toLocaleString()} · {s.by}{s.note ? ` · ${s.note}` : ''}</Typography.Text></div> },
                        { title: 'Tables', key: 't', render: (_, s) => <Space size={4} wrap>{s.tables.map((x) => <Tag key={x.name} bordered={false} color={x.truncated ? 'warning' : undefined}>{x.name} {x.rows}</Tag>)}</Space> },
                        { title: '', key: 'a', width: 300, render: (_, s) => <Space>
                            <Button size="small" icon={<DiffOutlined />} loading={busy === s.name} onClick={() => void showChanges(s)}>What changed</Button>
                            <Tooltip title={s.env !== t.env ? `Kept on ${s.env}` : prot ? `Only reads here: ${prot}` : ''}><Button size="small" icon={<RollbackOutlined />} disabled={!!prot && s.env === t.env} onClick={() => restore(s)}>Restore</Button></Tooltip>
                            <Popconfirm title={`Delete "${s.name}"?`} onConfirm={() => void api.tdDeleteSnapshot(t.project, s.name).then(load).catch((e) => message.error(errText(e)))}><Button size="small" type="text" icon={<DeleteOutlined />} aria-label={`Delete ${s.name}`} /></Popconfirm>
                        </Space> },
                    ]} />}
            <Modal open={newOpen} onCancel={() => setNewOpen(false)} title="Keep the data now" okText="Keep" confirmLoading={busy === 'new'} onOk={() => void take()} okButtonProps={{ disabled: !name.trim() || !pick.length }}>
                <Form layout="vertical" size="small">
                    <Form.Item label="Name" required><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="before checkout tests" aria-label="Snapshot name" /></Form.Item>
                    <Form.Item label="Tables" required extra="Up to 100,000 rows a table. Kept on this computer (in the repository's .git folder), not committed."><Select mode="multiple" value={pick} onChange={setPick} aria-label="Tables to keep" options={tables.filter((x) => x.kind === 'table').map((x) => ({ value: x.name, label: x.name }))} /></Form.Item>
                    <Form.Item label="Note"><Input value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" /></Form.Item>
                </Form>
            </Modal>
            <Drawer open={!!changes} onClose={() => setChanges(null)} width={720} title={`Since "${changes?.name}"`}>
                {changes?.tables.map((c) => <div key={c.table} style={{ marginBottom: 16 }}>
                    <Space><b>{c.table}</b>{c.same ? <Tag color="success" bordered={false}>no change</Tag> : <><Tag bordered={false} color="green">+{c.added} added</Tag><Tag bordered={false} color="red">−{c.removed} removed</Tag><Tag bordered={false} color="orange">{c.changed} changed</Tag></>}</Space>
                    {!!c.examples.added.length && <div><Typography.Text type="secondary">Added: </Typography.Text><span className="mono" style={{ fontSize: 12 }}>{c.examples.added.join(', ')}</span></div>}
                    {!!c.examples.removed.length && <div><Typography.Text type="secondary">Removed: </Typography.Text><span className="mono" style={{ fontSize: 12 }}>{c.examples.removed.join(', ')}</span></div>}
                    {!!c.examples.changed.length && <Table size="small" pagination={false} rowKey={(d) => `${d.key}.${d.column}`} dataSource={c.examples.changed} columns={[{ title: 'Row', dataIndex: 'key' }, { title: 'Column', dataIndex: 'column' }, { title: 'Was', dataIndex: 'source', render: show }, { title: 'Now', dataIndex: 'target', render: show }]} />}
                </div>)}
            </Drawer>
        </Space>
    );
}

export function TestData() {
    const { message } = App.useApp();
    const [project, setProject] = useKept<string | undefined>('testdata.project', undefined);
    const [env, setEnv] = useKept<string | undefined>('testdata.env', undefined);
    const [alias, setAlias] = useKept<string | undefined>('testdata.alias', undefined);
    const [schema, setSchema] = useKept<string>('testdata.schema', '');
    const [conns, setConns] = React.useState<DbConnections | null>(null);
    const [objects, setObjects] = React.useState<DbObject[]>([]);
    const [objError, setObjError] = React.useState<string | null>(null);
    const [tab, setTab] = useKept('testdata.tab', 'generate');
    React.useEffect(() => {
        let live = true;
        api.dbConnections(project, env).then((c) => {
            if (!live) return;
            setConns(c);
            if (!project && c.projects.length) setProject(c.projects[0]);
            if (project && !env && c.environment) setEnv(c.environment);
            // A connection that works first (one with missing settings shows what is missing when chosen).
            const sql = c.connections.filter((x) => x.type !== 'mongodb' && x.type !== 'redis');
            if (sql.length && !sql.some((x) => x.alias === alias)) setAlias((sql.find((x) => !x.problems.length && x.driverInstalled) ?? sql[0]).alias);
        }).catch((e) => message.error(errText(e)));
        return () => { live = false; };
    }, [project, env]); // eslint-disable-line react-hooks/exhaustive-deps
    const conn = conns?.connections.find((c) => c.alias === alias);
    // Another connection: its database's usual schema (dbo, public), unless the person typed one for it.
    const lastConn = React.useRef<string | undefined>(alias);
    React.useEffect(() => {
        if (!conn) return;
        if (lastConn.current !== conn.alias || !schema) setSchema(defaultSchema(conn.type));
        lastConn.current = conn.alias;
    }, [conn?.alias, conn?.type]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => {
        setObjects([]); setObjError(null);
        if (!project || !env || !alias || !conn) return;
        if (conn.problems.length || !conn.driverInstalled) return;
        let live = true;
        api.dbObjects(project, env, alias).then((r) => live && setObjects(r.objects)).catch((e) => live && setObjError(errText(e)));
        return () => { live = false; };
    }, [project, env, alias, conn?.type]); // eslint-disable-line react-hooks/exhaustive-deps
    const shown = objects.filter((o) => !schema || !o.schema || o.schema === schema);
    const t: TdTarget | null = project && env && alias ? { project, env, alias, schema } : null;
    const prot = conns?.protected ?? (conn?.readOnlyByConfig ? `DB_${conn.alias}_STUDIO_READONLY=true` : null);
    return (
        <div className="panel" style={{ height: 'calc(100vh - var(--chrome))', display: 'flex', flexDirection: 'column' }}>
            <div className="toolbar">
                <Select size="small" style={{ width: 150 }} value={project} onChange={(v) => { setProject(v); setEnv(undefined); }} aria-label="Project" options={(conns?.projects ?? []).map((p) => ({ value: p, label: p }))} placeholder="Project" />
                <Select size="small" style={{ width: 120 }} value={env} onChange={setEnv} aria-label="Environment" options={(project ? conns?.environments[project] ?? [] : []).map((e) => ({ value: e, label: e }))} placeholder="Environment" />
                <Select size="small" style={{ width: 200 }} value={alias} onChange={setAlias} aria-label="Connection" placeholder="Connection" options={(conns?.connections ?? []).filter((c) => c.type !== 'mongodb' && c.type !== 'redis').map((c) => ({ value: c.alias, label: `${c.alias} (${c.type})${c.problems.length ? ' – settings missing' : ''}` }))} />
                <Input size="small" style={{ width: 120 }} value={schema} onChange={(e) => setSchema(e.target.value)} placeholder="Schema" aria-label="Schema" />
                {prot && <Tag color="warning" bordered={false}>Read only: {prot}</Tag>}
            </div>
            <div style={{ flex: 1, overflow: 'auto', padding: 12 }}>
                {conn && (conn.problems.length > 0 || !conn.driverInstalled) ? <Alert type="warning" showIcon message={`${conn.alias} cannot be used yet`} description={conn.problems.length ? conn.problems.join(' ') : `The ${conn.driver} driver is not installed in this repository: npm install ${conn.driver}`} />
                    : objError ? <Alert type="error" showIcon message={`Cannot read the tables of ${alias}`} description={objError} />
                    : !t || !conn ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={conns && !conns.connections.length ? `No database connections for ${project}/${env} (DB_<NAME>_TYPE in its config).` : 'Choose a project, environment and connection.'} />
                    : <Tabs activeKey={tab} onChange={setTab} items={[
                        { key: 'generate', label: 'Generate', children: <Generate t={t} tables={shown} prot={prot} /> },
                        { key: 'mask', label: 'Masked copy', children: <Mask t={t} tables={shown} envs={(conns?.environments[t.project] ?? [])} /> },
                        { key: 'snapshots', label: 'Snapshots', children: <Snapshots t={t} tables={shown} prot={prot} /> },
                    ]} />}
            </div>
        </div>
    );
}
