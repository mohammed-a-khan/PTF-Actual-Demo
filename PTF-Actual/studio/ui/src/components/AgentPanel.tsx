/**
 * Copilot in the Studio, on every screen: chat with an agent that knows the screen you are on (sent
 * with each message), uses the Studio's tools, the Studio browser (Browser tab, live) and the
 * framework's QA tools, and asks before changing anything (approval cards).
 *
 * Several conversations at once: each open conversation is a tab with its live state (working, needs you,
 * failed, new messages), and two can be shown side by side (split). Each keeps working while not shown.
 */
import React from 'react';
import { ModelPicker, nextModel, saveNextModel } from './ModelPicker';
import { Alert, App, Button, Dropdown, Empty, Input, Mentions, Spin, Switch, Tabs, Tag, Tooltip, Typography } from 'antd';
import { CheckOutlined, CloseOutlined, DeleteOutlined, DownloadOutlined, ExclamationCircleFilled, FileTextOutlined, PaperClipOutlined, RobotOutlined, HistoryOutlined, PlusOutlined, SendOutlined, SettingOutlined, SplitCellsOutlined, StopOutlined, ToolOutlined, UnorderedListOutlined } from '@ant-design/icons';
import { AgentEventDef, AgentSessionInfo, AgentStatus, AgentUsage, api, TeamAgentDef } from '../api';
import { AgentChanges } from './AgentChanges';
import { Replay } from './Replay';
import { AccountSetup, RuntimeSetup } from './AgentSetup';
import { errText } from '../state';
import { currentRoute, navigate } from '../route';
import { Markdown } from './Markdown';
import { AgentBrowser } from './AgentBrowser';
import { agentContext, subscribeAgentContext, takePendingAsk } from '../agentContext';
import { ChatState, chatState, tokens, toItems } from '../agentEvents';
import { WorkingSet } from './WorkingSet';
export { toItems };

const ctxLabel = (c: Record<string, unknown>) => [c.page, c.project, c.file ?? c.collection ?? c.scenario ?? c.connection ?? c.run].filter(Boolean).map(String).join(' · ');
const KEY_CURRENT = 'cs-studio-agent-session', KEY_TABS = 'cs-studio-agent-tabs', KEY_SEEN = 'cs-studio-agent-seen', KEY_SPLIT = 'cs-studio-agent-split';
const MAX_TABS = 8;
const load = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) as T : d; } catch { return d; } };
const keep = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };

const STATE_LABEL: Record<ChatState, string> = { waiting: 'Needs you: waiting for your approval', working: 'Working', failed: 'Its last answer failed', unread: 'New messages', idle: '' };
function StateMark({ state }: { state: ChatState }) {
    if (state === 'waiting') return <ExclamationCircleFilled className="agent-tab-mark agent-tab-waiting" aria-label={STATE_LABEL.waiting} />;
    if (state === 'working') return <Spin size="small" className="agent-tab-mark" aria-label={STATE_LABEL.working} />;
    if (state === 'failed') return <span className="agent-tab-dot agent-tab-failed" aria-label={STATE_LABEL.failed} />;
    if (state === 'unread') return <span className="agent-tab-dot agent-tab-unread" aria-label={STATE_LABEL.unread} />;
    return null;
}

export function AgentPanel({ open, initialSession, onClose, onWide }: { open: boolean; initialSession?: string | null; onClose?: () => void; onWide?: (wide: boolean) => void }) {
    const { message, modal } = App.useApp();
    const [status, setStatus] = React.useState<AgentStatus | null>(null);
    const [sessions, setSessions] = React.useState<AgentSessionInfo[]>([]);
    const [replaying, setReplaying] = React.useState(false);
    const [current, setCurrentRaw] = React.useState<string | null>(() => { try { return localStorage.getItem(KEY_CURRENT); } catch { return null; } });
    const [tabs, setTabs] = React.useState<string[]>(() => { const t = load<string[]>(KEY_TABS, []).filter((x) => typeof x === 'string'); const c = (() => { try { return localStorage.getItem(KEY_CURRENT); } catch { return null; } })(); return c && !t.includes(c) ? [c, ...t].slice(0, MAX_TABS) : t; });
    const [seen, setSeen] = React.useState<Record<string, number>>(() => load(KEY_SEEN, {}));
    /** The conversation shown beside the current one (split), or null. */
    const [second, setSecond] = React.useState<string | null>(() => load<string | null>(KEY_SPLIT, null));
    const [tab, setTab] = React.useState('chat');
    const [loading, setLoading] = React.useState(false);
    const [changes, setChanges] = React.useState(0);
    const [paneSeq, setPaneSeq] = React.useState(0);
    const rootRef = React.useRef<HTMLDivElement>(null);

    // Opening a conversation puts it in a tab (the oldest tab not shown makes room).
    const setCurrent = React.useCallback((id: string | null) => {
        setCurrentRaw(id);
        if (id) setTabs((t) => {
            if (t.includes(id)) return t;
            const next = [...t, id];
            while (next.length > MAX_TABS) { const i = next.findIndex((x) => x !== id && x !== second); if (i < 0) break; next.splice(i, 1); }
            return next;
        });
    }, [second]);
    React.useEffect(() => keep(KEY_TABS, tabs), [tabs]);
    React.useEffect(() => keep(KEY_SEEN, seen), [seen]);
    React.useEffect(() => keep(KEY_SPLIT, second), [second]);
    React.useEffect(() => { try { if (current) localStorage.setItem(KEY_CURRENT, current); else localStorage.removeItem(KEY_CURRENT); } catch { /* private mode */ } }, [current]);
    // The side by side view never shows one conversation twice.
    React.useEffect(() => { if (second && (second === current || !tabs.includes(second))) setSecond(null); }, [second, current, tabs]);
    const split = !!second && !!current;
    // The two panes keep their places: the one you click becomes the current one without moving.
    const orderRef = React.useRef<string[]>([]);
    const order = React.useMemo(() => {
        if (!split) return (orderRef.current = []);
        const pair = [current!, second!];
        const prev = orderRef.current;
        // A conversation opened into the split takes the place of the one it replaces.
        if (prev.length !== 2) orderRef.current = pair;
        else {
            const kept = prev.map((x) => (pair.includes(x) ? x : null));
            const rest = pair.filter((x) => !kept.includes(x));
            orderRef.current = kept.map((x) => x ?? rest.shift()!);
        }
        return orderRef.current;
    }, [split, current, second]);
    React.useEffect(() => { onWide?.(open && split); }, [open, split, onWide]);

    // Esc closes the panel when it is the top layer (also over a mission's drawer), not while a dialog or a list is open.
    React.useEffect(() => {
        if (!open || !onClose) return;
        const f = (e: KeyboardEvent) => {
            if (e.key !== 'Escape' || e.defaultPrevented) return;
            if (document.querySelector('.ant-modal-wrap:not([style*="display: none"]) .ant-modal, .ant-select-dropdown:not(.ant-select-dropdown-hidden), .ant-dropdown:not(.ant-dropdown-hidden), .ant-popover:not(.ant-popover-hidden), .ant-image-preview-wrap')) return;
            const mine = rootRef.current?.closest('.ant-drawer');
            const drawers = [...document.querySelectorAll('.ant-drawer.ant-drawer-open')];
            if (!mine || drawers[drawers.length - 1] !== mine) return;
            e.stopPropagation();
            onClose();
        };
        window.addEventListener('keydown', f, true);
        return () => window.removeEventListener('keydown', f, true);
    }, [open, onClose]);

    // A screen asks the panel to close (the Inbox, when Back undoes its "Open" of a conversation).
    React.useEffect(() => {
        if (!open || !onClose) return;
        const f = () => onClose();
        window.addEventListener('cs-studio:close-copilot', f);
        return () => window.removeEventListener('cs-studio:close-copilot', f);
    }, [open, onClose]);
    React.useEffect(() => { if (initialSession) setCurrent(initialSession); }, [initialSession]); // eslint-disable-line react-hooks/exhaustive-deps
    const refresh = React.useCallback(() => api.agentSessions().then((r) => { setSessions(r.sessions); window.dispatchEvent(new Event('cs-studio:agent-sessions-changed')); }).catch(() => {}), []);
    // Closed while its address names the conversation (#/agents/conversations/<id>): the address goes back to the list.
    const wasOpen = React.useRef(open);
    React.useEffect(() => {
        if (wasOpen.current && !open) { const r = currentRoute(); if (r[0] === 'agents' && r[1] === 'conversations' && r[2]) navigate(['agents', 'conversations'], true); }
        wasOpen.current = open;
    }, [open]);
    const reload = React.useCallback(() => { api.agentStatus().then(setStatus).catch((e) => setStatus({ error: errText(e) } as AgentStatus)); }, []);
    React.useEffect(() => {
        if (!open) return;
        setLoading(true);
        api.agentStatus().then(setStatus).catch((e) => setStatus({ error: errText(e) } as AgentStatus)).finally(() => setLoading(false));
        void refresh();
    }, [open, refresh]);
    // The tabs' live state: every few seconds while the panel is open (faster while one works or waits).
    const anyLive = sessions.some((s) => tabs.includes(s.id) && (s.busy || s.waiting));
    React.useEffect(() => {
        if (!open) return;
        const t = setInterval(() => void refresh(), anyLive ? 1500 : 4000);
        return () => clearInterval(t);
    }, [open, anyLive, refresh]);
    // Conversations deleted elsewhere leave the tabs (once the list is known).
    React.useEffect(() => {
        if (!sessions.length && !loading) return;
        const known = new Set(sessions.map((s) => s.id));
        setTabs((t) => { const n = t.filter((x) => known.has(x) || x === current); return n.length === t.length ? t : n; });
    }, [sessions]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => { setChanges(0); }, [current]);

    // Conversations only: missions, their team members and evaluation runs have their own screens.
    const chats = sessions.filter((s) => !s.id.startsWith('mission-'));
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const ready = !!(status?.sdk?.installed && status.auth?.isAuthenticated !== false && !status.error && !status.policyProblems?.length);
    // Why the message box is off, in the box itself.
    const notReady = !status ? 'Checking the agents…' : status.policyProblems?.length ? 'Agents are not allowed by this repository\'s policy (see above)' : status.runtime?.install.running ? 'Wait for the agents runtime to finish installing…'
        : !status.sdk?.installed ? (status.runtime?.problem ? 'The agents runtime cannot start (see above)' : 'Install the agents runtime above to start') : status.auth?.isAuthenticated === false ? 'Sign in to GitHub Copilot above to start (or choose another model provider in Agents → Settings)' : status.error ? 'The agents could not start (see above)' : '';

    // One conversation per click: a double click (or a click while one is being made) makes no second one.
    const creating = React.useRef<Promise<string | null> | null>(null);
    const [makingChat, setMakingChat] = React.useState(false);
    const create = React.useCallback((): Promise<string | null> => {
        if (creating.current) return creating.current;
        setMakingChat(true);
        const p = api.agentCreate(undefined, undefined, undefined, nextModel() || undefined).then(async (s) => { setCurrent(s.id); await refresh(); return s.id; })
            .catch((e) => { message.error(errText(e)); return null; })
            .finally(() => { creating.current = null; setMakingChat(false); });
        creating.current = p;
        return p;
    }, [refresh, setCurrent, message]);

    const closeTab = (id: string) => {
        const rest = tabs.filter((x) => x !== id);
        setTabs(rest);
        if (second === id) setSecond(null);
        if (current === id) setCurrentRaw(second && second !== id ? second : rest[rest.length - 1] ?? null);
        if (current === id && second && second !== id) setSecond(null);
    };
    const toggleSplit = () => {
        if (split) { setSecond(null); return; }
        const other = tabs.find((x) => x !== current);
        if (other) setSecond(other);
    };
    const markSeen = React.useCallback((id: string, s: number) => setSeen((x) => (x[id] === s ? x : { ...x, [id]: s })), []);
    const removed = (id: string) => {
        try { if (localStorage.getItem(KEY_CURRENT) === id) localStorage.removeItem(KEY_CURRENT); } catch { /* private mode */ }
        setTabs((t) => t.filter((x) => x !== id));
        if (second === id) setSecond(null);
        if (current === id) setCurrentRaw(null);
    };

    const exportTranscript = async () => {
        if (!current) return;
        try {
            const md = await api.agentTranscript(current);
            const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' })); a.download = `agent-conversation-${current}.md`; a.click(); URL.revokeObjectURL(a.href);
        } catch (e) { message.error(errText(e)); }
    };
    const titleOf = (id: string) => byId.get(id)?.title ?? (id.startsWith('mcp-') ? 'MCP client' : 'Conversation');
    const others = chats.filter((s) => !tabs.includes(s.id));
    const dup = (s: AgentSessionInfo) => chats.filter((x) => x.title === s.title).length > 1 ? ` · ${new Date(s.createdAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}` : '';

    const strip = (
        <div className="agent-tabs-strip" role="tablist" aria-label="Open conversations">
            {tabs.map((id) => {
                const st = chatState(byId.get(id), seen[id]);
                const shown = id === current || id === second;
                const label = `${titleOf(id)}${st !== 'idle' ? ` (${STATE_LABEL[st]})` : ''}`;
                return (
                    <Tooltip key={id} title={label} mouseEnterDelay={0.6}>
                        <div role="tab" aria-selected={id === current} aria-label={label} tabIndex={0} data-state={st}
                            className={`agent-tab${id === current ? ' agent-tab-current' : shown ? ' agent-tab-shown' : ''}`}
                            onClick={() => { if (id !== second) setCurrent(id); else { setSecond(current); setCurrentRaw(id); } }}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCurrent(id); } }}
                            onAuxClick={(e) => { if (e.button === 1) closeTab(id); }}>
                            <StateMark state={st} />
                            <span className="agent-tab-title">{titleOf(id)}</span>
                            <CloseOutlined className="agent-tab-close" aria-label={`Close the tab ${titleOf(id)}`} role="button" onClick={(e) => { e.stopPropagation(); closeTab(id); }} />
                        </div>
                    </Tooltip>
                );
            })}
            <Tooltip title="New conversation"><Button size="small" type="text" icon={<PlusOutlined />} aria-label="New conversation" disabled={!ready} loading={makingChat} onClick={() => void create()} /></Tooltip>
            <Dropdown trigger={['click']} disabled={!others.length} menu={{ items: others.slice(0, 40).map((s) => ({ key: s.id, label: `${s.busy ? '● ' : ''}${s.title}${dup(s)}` })), onClick: ({ key }) => setCurrent(key) }}>
                <Tooltip title={others.length ? `Open another conversation (${others.length})` : 'Every conversation is open'}><Button size="small" type="text" icon={<UnorderedListOutlined />} aria-label="Open another conversation" disabled={!others.length} /></Tooltip>
            </Dropdown>
        </div>
    );

    const head = (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <Typography.Text strong ellipsis style={{ flex: 1, minWidth: 0 }} title={current ? titleOf(current) : undefined}>{current ? titleOf(current) : 'No conversation'}</Typography.Text>
            <Tooltip title={split ? 'Show one conversation' : tabs.length > 1 ? 'Show two conversations side by side' : 'Open a second conversation to show two side by side'}>
                <Button size="small" type={split ? 'primary' : 'default'} icon={<SplitCellsOutlined />} aria-label={split ? 'Show one conversation' : 'Side by side'} aria-pressed={split} disabled={!split && (tabs.length < 2 || !current)} onClick={toggleSplit} /></Tooltip>
            <Tooltip title="Delete this conversation"><Button size="small" icon={<DeleteOutlined />} aria-label="Delete conversation" disabled={!current}
                onClick={() => modal.confirm({ title: 'Delete this conversation?', okText: 'Delete', okButtonProps: { danger: true }, onOk: async () => { try { const gone = current!; await api.agentDelete(gone); removed(gone); const r = currentRoute(); if (r[0] === 'agents' && r[1] === 'conversations' && r[2] === gone) navigate(['agents', 'conversations'], true); await refresh(); } catch (e) { message.error(errText(e)); } } })} /></Tooltip>
            <Tooltip title="Export the conversation (Markdown: messages, tools, approvals, changed files, usage)"><Button size="small" icon={<DownloadOutlined />} aria-label="Export conversation" disabled={!current} onClick={() => void exportTranscript()} /></Tooltip>
            <Tooltip title="Replay the conversation step by step"><Button size="small" icon={<HistoryOutlined />} aria-label="Replay conversation" disabled={!current} onClick={() => setReplaying(true)} /></Tooltip>
            <Tooltip title="Agents: setup & settings"><Button size="small" icon={<SettingOutlined />} aria-label="Agent settings" onClick={() => navigate(['agents', 'setup'])} /></Tooltip>
        </div>
    );

    // An MCP client's conversation needs no runtime or sign-in here (the assistant runs in its own app).
    const setup = !status || current?.startsWith('mcp-') ? null : !status.sdk?.installed || status.runtime?.install.running
        ? <RuntimeSetup status={status} onChange={reload} compact />
        : status.policyProblems?.length ? <Alert type="error" showIcon message="Not allowed by this repository's agent policy" description={status.policyProblems.join(' ')} />
        : status.error ? <Alert type="error" showIcon message="The agent runtime could not start" description={status.error} />
            : <AccountSetup status={status} onChange={reload} compact />;

    const pane = (id: string | null, focused: boolean, compact: boolean) => (
        <ChatPane key={id ?? 'new'} session={id} open={open} ready={ready} notReady={notReady} focused={focused} compact={compact}
            agent={id ? byId.get(id)?.agent : undefined} title={id ? titleOf(id) : undefined}
            onFocus={() => { if (id && id !== current) { setSecond(current); setCurrentRaw(id); } }}
            onCreate={create} creating={makingChat} onSent={() => void refresh()} onMissing={(gone) => { message.warning(`Conversation "${gone.slice(0, 80)}" not found: it may have been deleted.`); removed(gone); }}
            onSeen={markSeen} onChanges={focused ? (n) => { setChanges(n); setPaneSeq((x) => x + 1); } : undefined}
            agentStatus={status} model={id ? byId.get(id)?.model : undefined}
            onDelegate={async (a, t) => {
                const s = await api.agentCreate(a.name, undefined, a.id, nextModel() || undefined);
                await refresh(); setCurrent(s.id);
                await api.agentSend(s.id, t, agentContext());
                message.success(`Sent to ${a.name} in its own conversation`);
            }}
            onModel={(m) => {
                saveNextModel(m); // new conversations start with it too
                if (!id) { setSessions((x) => [...x]); return; }
                void api.agentSetModel(id, m).then(() => refresh(), (e) => message.error(errText(e)));
            }} />
    );

    return (
        <div ref={rootRef} style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 8, minHeight: 0 }}>
            {strip}
            {head}
            {replaying && current && <Replay session={current} title={titleOf(current)} onClose={() => setReplaying(false)} />}
            {loading && !status ? <Spin /> : setup}
            {split ? (
                <div className="agent-split" data-testid="agent-split">
                    {order.map((id) => pane(id, id === current, true))}
                </div>
            ) : (
                <Tabs size="small" activeKey={tab} onChange={setTab} style={{ flex: 1, minHeight: 0 }} className="agent-tabs" items={[
                    { key: 'chat', label: 'Chat', children: pane(current, true, false) },
                    { key: 'changes', label: <span>Changes{changes ? <Tag bordered={false} color="gold" style={{ marginLeft: 6, marginInlineEnd: 0 }}>{changes}</Tag> : null}</span>, children: <AgentChanges session={current} active={open && tab === 'changes'} version={changes + paneSeq} /> },
                    { key: 'browser', label: 'Browser', children: <AgentBrowser active={open && tab === 'browser'} /> },
                ]} />
            )}
        </div>
    );
}

/** One conversation: its messages, tools and approvals, live, and its message box. */
function ChatPane({ session, open, ready, notReady, focused, compact, agent, title, onFocus, onCreate, creating, onSent, onMissing, onSeen, onChanges, agentStatus, model, onModel, onDelegate }: {
    /** "@agent message": the message to that team agent, in its own conversation. */
    onDelegate: (a: { id: string; name: string }, text: string) => Promise<void>;
    session: string | null; open: boolean; ready: boolean; notReady: string; focused: boolean; compact: boolean;
    /** The agents' status (models offered) and this conversation's model; onModel: another one chosen. */
    agentStatus: AgentStatus | null; model?: string; onModel: (m: string) => void;
    agent?: { id: string; name: string }; title?: string;
    onFocus: () => void; onCreate: () => Promise<string | null>; creating: boolean; onSent: () => void; onMissing: (id: string) => void;
    onSeen: (id: string, seq: number) => void; onChanges?: (n: number) => void;
}) {
    const { message } = App.useApp();
    const [events, setEvents] = React.useState<AgentEventDef[]>([]);
    const [busy, setBusy] = React.useState(false);
    const [text, setText] = React.useState('');
    const [ctx, setCtx] = React.useState(agentContext());
    const [usage, setUsage] = React.useState<AgentUsage | null>(null);
    const [changes, setChanges] = React.useState(0);
    const seq = React.useRef(0);
    const bottom = React.useRef<HTMLDivElement>(null);
    const textRef = React.useRef('');
    textRef.current = text;
    React.useEffect(() => subscribeAgentContext(() => setCtx(agentContext())), []);
    React.useEffect(() => { onChanges?.(changes); }, [changes]); // eslint-disable-line react-hooks/exhaustive-deps

    // Follow the session: fast while it works or waits for an approval.
    React.useEffect(() => {
        if (!open || !session) return;
        let stop = false;
        const tick = async () => {
            try {
                const r = await api.agentEvents(session, seq.current);
                if (stop) return;
                // Not a conversation (a mistyped or old address, or deleted elsewhere): said, and not shown as an empty one.
                if (r.known === false && !r.events.length && seq.current === 0) { onMissing(session); return; }
                if (r.events.length) { seq.current = r.events[r.events.length - 1].seq; setEvents((x) => [...x, ...r.events]); }
                onSeen(session, seq.current);
                setBusy(r.busy);
                if (r.usage) setUsage(r.usage);
                setChanges(r.changes ?? 0);
                if (!stop) setTimeout(tick, r.busy || r.events.length ? 500 : 2000);
            } catch { if (!stop) setTimeout(tick, 3000); }
        };
        void tick();
        return () => { stop = true; };
    }, [open, session]); // eslint-disable-line react-hooks/exhaustive-deps
    React.useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }); }, [events.length]);
    const items = React.useMemo(() => toItems(events), [events]);

    // A question handed over by a screen ("Explain with Copilot"): in the box of the conversation in front, ready to send.
    React.useEffect(() => {
        if (!focused) return;
        const first = takePendingAsk();
        if (first) setText(first);
        const f = (e: Event) => { setText((e as CustomEvent<string>).detail); takePendingAsk(); };
        window.addEventListener('cs-studio:ask-copilot', f);
        return () => window.removeEventListener('cs-studio:ask-copilot', f);
    }, [focused]);

    // A team agent's conversation: its description and starters (Agent Builder).
    const [teamAgent, setTeamAgent] = React.useState<TeamAgentDef | null>(null);
    React.useEffect(() => { if (!agent) { setTeamAgent(null); return; } api.agentBuilder().then((r) => setTeamAgent(r.agents.find((a) => a.id === agent.id) ?? null)).catch(() => setTeamAgent(null)); }, [agent?.id]); // eslint-disable-line react-hooks/exhaustive-deps

    // A message sent while the new conversation is starting (a slow tool server can take 15 s): kept and sent once it is ready.
    const [queuedSend, setQueuedSend] = React.useState(false);
    const sendTo = async (id: string, t: string) => { setText(''); setBusy(true); await api.agentSend(id, t, agentContext()); onSent(); };
    // #file / @agent suggestions: the repository's files (loaded once), the team agents of Agent builder.
    const [mention, setMention] = React.useState<{ q: string; prefix: '#' | '@' } | null>(null);
    const [files, setFiles] = React.useState<string[] | null>(null);
    const [teamAgents, setTeamAgents] = React.useState<Array<{ id: string; name: string; description?: string }> | null>(null);
    React.useEffect(() => {
        if (mention?.prefix === '#' && files === null) api.files().then(setFiles, () => setFiles([]));
        if (mention?.prefix === '@' && teamAgents === null) api.agentBuilder().then((r) => setTeamAgents(r.agents.map((a) => ({ id: a.id, name: a.name, description: a.description }))), () => setTeamAgents([]));
    }, [mention?.prefix]); // eslint-disable-line react-hooks/exhaustive-deps
    const mentionOptions = React.useMemo(() => {
        if (!mention) return [];
        const q = mention.q.toLowerCase();
        if (mention.prefix === '@') return (teamAgents ?? []).filter((a) => !q || a.id.toLowerCase().includes(q) || a.name.toLowerCase().includes(q)).slice(0, 20)
            .map((a) => ({ value: a.id, key: a.id, label: <span><RobotOutlined /> <b>{a.name}</b>{a.description ? <Typography.Text type="secondary" style={{ fontSize: 12 }}> · {a.description.slice(0, 60)}</Typography.Text> : null}</span> }));
        // Files: the name matching first, then the path; at most 30.
        const all = files ?? [];
        const hit = (f: string) => { const n = f.slice(f.lastIndexOf('/') + 1).toLowerCase(); return !q ? 2 : n.startsWith(q) ? 0 : n.includes(q) ? 1 : f.toLowerCase().includes(q) ? 2 : -1; };
        return all.map((f) => [f, hit(f)] as const).filter(([, r]) => r >= 0).sort((a, b) => a[1] - b[1] || a[0].length - b[0].length).slice(0, 30)
            .map(([f]) => ({ value: f, key: f, label: <span><FileTextOutlined /> {f.slice(f.lastIndexOf('/') + 1)} <Typography.Text type="secondary" style={{ fontSize: 11 }}>{f}</Typography.Text></span> }));
    }, [mention, files, teamAgents]);
    const send = async () => {
        const t = text.trim();
        if (!t) return;
        // "@agent …" first: the message goes to that team agent, in a conversation of its own.
        const to = /^@([\w.-]+)\s+([\s\S]+)$/.exec(t);
        if (to) {
            const list = teamAgents ?? await api.agentBuilder().then((r) => r.agents.map((a) => ({ id: a.id, name: a.name, description: a.description })), () => []);
            if (!teamAgents) setTeamAgents(list);
            const a = list.find((x) => x.id === to[1]);
            if (a) { try { await onDelegate(a, to[2].trim()); setText(''); } catch (e) { message.error(errText(e)); } return; }
        }
        try {
            if (session) { await sendTo(session, t); return; }
            setQueuedSend(true);
            const id = await onCreate();
            setQueuedSend(false);
            // The new conversation is shown by a new pane (its own key): it sends from there.
            if (id) { await api.agentSend(id, textRef.current.trim() || t, agentContext()); setText(''); onSent(); }
        } catch (e) { setBusy(false); setQueuedSend(false); message.error(errText(e)); }
    };

    // One answer per approval: a double click (or a second button) sends nothing more while the first is on its way.
    const deciding = React.useRef(new Set<string>());
    const [decidingIds, setDecidingIds] = React.useState<string[]>([]);
    const decide = async (id: string, d: 'once' | 'session' | 'reject') => {
        if (!session || deciding.current.has(id)) return;
        deciding.current.add(id); setDecidingIds([...deciding.current]);
        try { await api.agentDecide(session, id, d); } catch (e) { message.error(errText(e)); deciding.current.delete(id); setDecidingIds([...deciding.current]); }
    };
    // "Approve everything in this conversation" (as agent modes in editors): kept per conversation, on the server.
    const [autoApprove, setAutoApprove] = React.useState(false);
    React.useEffect(() => { setAutoApprove(false); if (session) void api.agentAutoApproveOf(session).then((r) => setAutoApprove(r.autoApprove)).catch(() => undefined); }, [session]);
    const switchAuto = async (on: boolean) => {
        if (!session) return;
        try { const r = await api.agentAutoApprove(session, on); setAutoApprove(r.autoApprove); if (on) message.success(r.approved ? `Approving everything in this conversation (${r.approved} waiting request${r.approved === 1 ? '' : 's'} approved)` : 'Approving everything in this conversation'); }
        catch (e) { message.error(errText(e)); }
    };

    return (
        <div className={`agent-pane${compact ? ' agent-pane-compact' : ''}${compact && focused ? ' agent-pane-focused' : ''}`} onMouseDown={compact && !focused ? onFocus : undefined} onFocusCapture={compact && !focused ? onFocus : undefined}
            style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0 }} data-session={session ?? ''}>
            {compact && <div className="agent-pane-title"><Typography.Text strong ellipsis>{title ?? 'New conversation'}</Typography.Text>{changes ? <Tag bordered={false} color="gold" style={{ marginInlineEnd: 0 }}>{changes} changed</Tag> : null}</div>}
            <div style={{ flex: 1, overflow: 'auto', paddingRight: 4 }} aria-live="polite">
                {!items.length && (teamAgent ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 12 }}>
                        <Typography.Text strong>{teamAgent.name}</Typography.Text>
                        {teamAgent.description && <Typography.Text type="secondary">{teamAgent.description}</Typography.Text>}
                        {(teamAgent.starters ?? []).map((st) => <Button key={st} size="small" style={{ textAlign: 'left', whiteSpace: 'normal', height: 'auto' }} onClick={() => setText(st)}>{st}</Button>)}
                    </div>
                ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span>Ask about this screen, or give a task: <i>"Automate story 1234 end to end"</i>, <i>"Add a negative test for this request"</i>, <i>"Why did this run fail? Fix it."</i></span>} />)}
                {items.map((it) => it.kind === 'user' ? <div key={it.seq} className="agent-msg agent-user">{it.text}
                    {!!it.attached?.length && <div style={{ marginTop: 4, display: 'flex', gap: 4, flexWrap: 'wrap' }}>{it.attached.map((f) => <Tooltip key={f} title={`Attached: ${f} (open in the editor)`}><Tag bordered={false} icon={<PaperClipOutlined />} style={{ cursor: 'pointer', marginInlineEnd: 0 }} onClick={() => navigate(['code', ...f.replace(/\/$/, '').split('/')])}>{f.split('/').filter(Boolean).pop()}</Tag></Tooltip>)}</div>}</div>
                    : it.kind === 'assistant' ? <div key={it.seq} className="agent-msg agent-assistant"><Markdown text={it.text} />{it.streaming && <span className="agent-caret" />}</div>
                        : it.kind === 'tool' ? <details key={it.seq} className="agent-tool">
                            <summary><ToolOutlined /> <b>{it.server ? `${it.server} › ` : ''}{it.tool}</b> {!it.done ? <Spin size="small" /> : it.done.ok ? <Tag color="green" bordered={false}>done</Tag> : it.done.refused ? <Tag color="orange" bordered={false}>refused</Tag> : <Tag color="red" bordered={false}>failed</Tag>}</summary>
                            <pre className="code-box" style={{ maxHeight: 160 }}>{it.args}</pre>{it.done && <pre className="code-box" style={{ maxHeight: 220 }}>{it.done.result}</pre>}</details>
                            : it.kind === 'approval' ? <div key={it.seq} className="agent-approval">
                                <Typography.Text strong>{it.title}</Typography.Text>
                                {it.detail && <pre className="code-box" style={{ maxHeight: it.what === 'plan' ? 420 : 200 }}>{it.detail}</pre>}
                                {it.decided ? <Tag color={it.decided === 'reject' ? 'red' : 'green'} bordered={false}>{it.decided === 'reject' ? 'Rejected' : it.decided === 'session' ? 'Approved for this conversation' : 'Approved'}</Tag>
                                    : <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
                                        {/* A test plan: read (and change) it in the editor, then approve or reject this one plan. */}
                                        {it.what === 'plan' && /: (.+\.feature)$/.test(it.title) && <Button size="small" onClick={() => navigate(['code', /: (.+\.feature)$/.exec(it.title)![1]])}>Open the plan</Button>}
                                        <Button size="small" type="primary" icon={<CheckOutlined />} disabled={decidingIds.includes(it.id)} onClick={() => void decide(it.id, 'once')}>Approve</Button>
                                        {/* For the conversation: a command only this exact command (one that writes files is asked each time), a tool or call only that one. */}
                                        {it.what !== 'plan' && !it.once && <Tooltip title={it.what === 'shell' ? 'Runs this exact command again without asking, in this conversation only. Other commands still ask.' : it.what === 'write' ? 'File changes in this conversation go ahead without asking.' : 'This same action goes ahead without asking, in this conversation only.'}>
                                            <Button size="small" disabled={decidingIds.includes(it.id)} onClick={() => void decide(it.id, 'session')}>{it.what === 'shell' ? 'Approve this command for the conversation' : 'Approve for this conversation'}</Button></Tooltip>}
                                        {it.what !== 'plan' && !autoApprove && <Tooltip title="Approve this and everything the agent asks next in this conversation (the Approve all switch below)"><Button size="small" disabled={decidingIds.includes(it.id)} onClick={() => void switchAuto(true)} data-testid="approve-all">Approve all in this conversation</Button></Tooltip>}
                                        <Button size="small" danger icon={<CloseOutlined />} disabled={decidingIds.includes(it.id)} onClick={() => void decide(it.id, 'reject')}>{it.what === 'plan' ? 'Change it' : 'Reject'}</Button>
                                        {it.once && it.what === 'shell' && <Typography.Text type="secondary" style={{ fontSize: 12 }}>This command can change files: it is asked each time.</Typography.Text>}</div>}
                            </div>
                                : <div key={it.seq} className={`agent-note${it.error ? ' agent-error' : ''}`}>{it.text}</div>)}
                {busy && <div className="agent-note"><Spin size="small" /> Working…</div>}
                <div ref={bottom} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                {usage && usage.calls > 0 && <Typography.Text type="secondary" style={{ fontSize: 11, flex: 1, minWidth: 0 }}>{usage.model ? `${usage.model} · ` : ''}{usage.calls} model call{usage.calls === 1 ? '' : 's'} · {tokens(usage.inputTokens + usage.outputTokens)}{usage.cost ? ` · ${Math.round(usage.cost * 100) / 100} premium requests` : ''}</Typography.Text>}
                {!session?.startsWith('mcp-') && <ModelPicker status={agentStatus} width={compact ? 150 : 200} label="Model of this conversation"
                    value={model ?? (nextModel() || (agentStatus?.effective ?? agentStatus?.settings)?.model || 'auto')}
                    disabled={busy || !agentStatus?.sdk?.installed} onChange={onModel} />}
                <Tooltip title={<span>Approve everything in this conversation: commands, file changes, Studio actions and tools go ahead without asking (as agent mode in VS Code). Still asked: test plans, what your team's agent policy keeps asking about, and anything after the agent may have read injected instructions. Off for new conversations.</span>}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, whiteSpace: 'nowrap', marginLeft: 'auto' }}><Switch size="small" checked={autoApprove} disabled={!session || session.startsWith('mcp-')} onChange={(v) => void switchAuto(v)} aria-label="Approve everything in this conversation" data-testid="auto-approve" />Approve all</span></Tooltip>
            </div>
            {!compact && ctxLabel(ctx) && <Tooltip title={<pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{JSON.stringify(ctx, null, 1)}</pre>}><Tag bordered={false} style={{ alignSelf: 'flex-start', marginTop: 6 }}>Screen: {ctxLabel(ctx)}</Tag></Tooltip>}
            {session && !compact && <WorkingSet session={session} />}
            {session?.startsWith('mcp-') ? <Typography.Text type="secondary" style={{ fontSize: 12, marginTop: 6 }}>An assistant outside the Studio (over MCP) works here: write to it in that app. Its tool calls show above; approve or reject its changes here.</Typography.Text>
                : <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    {/* # attaches a file of the repository, @ hands the message to a team agent (Agent builder). */}
                    <Mentions autoSize={{ minRows: compact ? 1 : 2, maxRows: 8 }} value={text} onChange={setText} prefix={['#', '@']} onSearch={(q, p) => setMention({ q, prefix: p as '#' | '@' })}
                        options={mentionOptions} notFoundContent={mention?.prefix === '#' ? (files === null ? 'Loading files…' : 'No file matches') : 'No team agent matches (Agent builder)'} filterOption={false} split=" "
                        placeholder={ready ? 'Ask or give a task · #file attaches a file · @agent asks a team agent (Enter sends, Shift+Enter: new line)' : notReady} aria-label="Message to the agent" disabled={!ready}
                        style={{ flex: 1 }}
                        onKeyDown={(e) => {
                            if (e.key !== 'Enter' || e.shiftKey) return;
                            // Picking a suggestion: Enter chooses it (the list handles it); otherwise Enter sends.
                            const el = e.target as HTMLTextAreaElement;
                            if (/(^|\s)[#@][^\s]*$/.test(el.value.slice(0, el.selectionStart ?? el.value.length)) && mentionOptions.length) return;
                            // "@agent …" goes to another conversation: it does not wait for this one to finish.
                            e.preventDefault(); if ((!busy || /^@[\w.-]+\s/.test(text.trim())) && !queuedSend) void send();
                        }} />
                    {busy ? <Tooltip title="Stop"><Button danger icon={<StopOutlined />} aria-label="Stop the agent" onClick={() => session && void api.agentAbort(session)} /></Tooltip>
                        : <Tooltip title="Send"><Button type="primary" icon={<SendOutlined />} aria-label="Send" disabled={!ready || !text.trim() || queuedSend} onClick={() => void send()} /></Tooltip>}
                </div>}
            {(creating && !session) && <Typography.Text type="secondary" role="status" style={{ fontSize: 12, marginTop: 4 }}><Spin size="small" /> Starting the conversation…{queuedSend ? ' Your message is sent as soon as it is ready.' : ' Enter sends your message as soon as it is ready.'}</Typography.Text>}
        </div>
    );
}
