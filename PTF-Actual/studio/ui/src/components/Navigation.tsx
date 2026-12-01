/**
 * Getting around the Studio:
 *  - Back / Forward, with this tab's history as a list (the clock, or a right-click on either arrow), like a browser;
 *  - pinned places: any screen or item (a run, a feature, a query…) kept one step away, on this computer;
 *  - "Go to anything" (Ctrl+K): screens, pinned and recent places, features and scenarios, files and actions in one box
 *    ("#" files only, ">" actions only);
 *  - "?" lists the keyboard shortcuts.
 */
import React from 'react';
import { Button, Dropdown, Empty, Input, Modal, Space, Tag, Tooltip, Typography } from 'antd';
import type { InputRef } from 'antd';
import { ArrowLeftOutlined, ArrowRightOutlined, AppstoreOutlined, ClockCircleOutlined, CodeOutlined, FileTextOutlined, PushpinFilled, PushpinOutlined, SearchOutlined, ThunderboltOutlined, ExperimentOutlined } from '@ant-design/icons';
import { api } from '../api';
import { navigate, useBackForward, useNavPlaces } from '../route';
import { matchRank } from '../navMatch';

// ---------------------------------------------------------------- pinned places
const PINS_KEY = 'cs-studio-pins';
const PINS_EVENT = 'cs-studio-pins';
export interface Pin { hash: string; name: string }
function readPins(): Pin[] { try { const v = JSON.parse(localStorage.getItem(PINS_KEY) ?? '[]'); return Array.isArray(v) ? v.filter((x) => x && typeof x.hash === 'string') : []; } catch { return []; } }
function writePins(p: Pin[]): void { try { localStorage.setItem(PINS_KEY, JSON.stringify(p.slice(0, 30))); } catch { /* private window */ } window.dispatchEvent(new Event(PINS_EVENT)); }
export function usePins(): [Pin[], (p: Pin) => void, (hash: string) => void] {
    const [pins, setPins] = React.useState(readPins);
    React.useEffect(() => { const h = () => setPins(readPins()); window.addEventListener(PINS_EVENT, h); window.addEventListener('storage', h); return () => { window.removeEventListener(PINS_EVENT, h); window.removeEventListener('storage', h); }; }, []);
    return [pins, (p) => writePins([p, ...readPins().filter((x) => x.hash !== p.hash)]), (hash) => writePins(readPins().filter((x) => x.hash !== hash))];
}
/** The address of the current place, without a one-off token. */
const hereHash = () => (/^#\/?token=/.test(window.location.hash) ? '#/' : window.location.hash || '#/');
const goHash = (h: string) => { if (window.location.hash !== h) window.location.hash = h; };

// ---------------------------------------------------------------- Back / Forward / history / pin / Go to
/** Distinct places of this tab's history, newest first (where the screen is now marked). */
function recentPlaces(entries: string[], idx: number, n = 15): Array<{ i: number; hash: string; current: boolean }> {
    const seen = new Set<string>(); const out: Array<{ i: number; hash: string; current: boolean }> = [];
    for (let i = entries.length - 1; i >= 0 && out.length < n; i--) {
        const h = entries[i]; if (!h || seen.has(h) || /token=/.test(h)) continue;
        seen.add(h); out.push({ i, hash: h, current: i === idx });
    }
    return out;
}

export function NavControls({ placeName, onGoTo }: { placeName: (hash: string) => string; onGoTo: () => void }) {
    const { back, forward, go } = useBackForward();
    const { entries, idx, goTo } = useNavPlaces();
    const [pins, pin, unpin] = usePins();
    const here = hereHash();
    const pinned = pins.some((p) => p.hash === here);
    const history = recentPlaces(entries, idx);
    const historyMenu = { items: history.length ? history.map((x) => ({ key: String(x.i), label: <span style={{ fontWeight: x.current ? 600 : 400 }}>{placeName(x.hash)}{x.current ? <Typography.Text type="secondary" style={{ fontSize: 11 }}> · here</Typography.Text> : null}</span>, onClick: () => goTo(x.i) }))
        : [{ key: 'none', label: 'No places yet', disabled: true }] };
    const label = (h: string | null, what: string) => (h === null ? `Nothing to go ${what} to` : `${what === 'back' ? 'Back' : 'Forward'} to ${h ? placeName(h) : 'the previous screen'}`);
    return (
        <Space size={2} className="nav-controls">
            <Dropdown menu={historyMenu} trigger={['contextMenu']}>
                <Tooltip title={`${label(back, 'back')} (Alt+←) · right-click: history`}>
                    <Button type="text" shape="circle" icon={<ArrowLeftOutlined />} aria-label={label(back, 'back')} disabled={back === null} onClick={() => go(-1)} />
                </Tooltip>
            </Dropdown>
            <Dropdown menu={historyMenu} trigger={['contextMenu']}>
                <Tooltip title={`${label(forward, 'forward')} (Alt+→) · right-click: history`}>
                    <Button type="text" shape="circle" icon={<ArrowRightOutlined />} aria-label={label(forward, 'forward')} disabled={forward === null} onClick={() => go(1)} />
                </Tooltip>
            </Dropdown>
            <Dropdown menu={historyMenu} trigger={['click']}>
                <Tooltip title="Recent places in this tab"><Button type="text" shape="circle" icon={<ClockCircleOutlined />} aria-label="Recent places" /></Tooltip>
            </Dropdown>
            <Tooltip title={pinned ? 'Unpin this place' : 'Pin this place (it stays one step away: Go to anything, Ctrl+K)'}>
                <Button type="text" shape="circle" icon={pinned ? <PushpinFilled style={{ color: 'var(--accent, #93186C)' }} /> : <PushpinOutlined />} aria-label={pinned ? 'Unpin this place' : 'Pin this place'} aria-pressed={pinned}
                    onClick={() => (pinned ? unpin(here) : pin({ hash: here, name: placeName(here) }))} />
            </Tooltip>
            <Button className="goto-button" icon={<SearchOutlined />} onClick={onGoTo} aria-label="Go to anything (Ctrl+K)">
                <span className="goto-text">Go to…</span><Tag bordered={false} className="goto-key">Ctrl K</Tag>
            </Button>
        </Space>
    );
}

// ---------------------------------------------------------------- Go to anything
interface Item { key: string; group: string; label: string; hint?: string; icon: React.ReactNode; run: () => void }
export interface GoToAction { key: string; label: string; hint?: string; run: () => void }

const GROUPS = ['Pinned', 'Recent', 'Screens', 'Actions', 'Scenarios', 'Features', 'Files'];
const CAP: Record<string, number> = { Pinned: 30, Recent: 8, Screens: 8, Actions: 8, Scenarios: 8, Features: 8, Files: 12 };

export function GoToPalette({ open, onClose, screens, placeName, actions }: {
    open: boolean; onClose: () => void; screens: Array<{ page: string; title: string; about: string }>;
    placeName: (hash: string) => string; actions: GoToAction[];
}) {
    const [q, setQ] = React.useState('');
    const [active, setActive] = React.useState(0);
    const [files, setFiles] = React.useState<string[] | null>(null);
    const [features, setFeatures] = React.useState<Array<{ path: string; name: string; scenarios: Array<{ name: string; line: number }> }> | null>(null);
    const { entries, idx } = useNavPlaces();
    const [pins, , unpin] = usePins();
    const input = React.useRef<InputRef>(null);
    const list = React.useRef<HTMLDivElement>(null);
    React.useEffect(() => {
        if (!open) return;
        setQ(''); setActive(0);
        setTimeout(() => input.current?.focus(), 50);
        // Loaded when first opened, again when opened later (files and features change).
        api.files().then(setFiles, () => setFiles([]));
        api.runCatalog().then((c) => setFeatures(c.features.filter((f) => !f.parseError).map((f) => ({ path: f.path, name: f.name, scenarios: f.scenarios.map((s) => ({ name: s.name, line: s.line })) }))), () => setFeatures([]));
    }, [open]);
    const close = () => { onClose(); };
    const items = React.useMemo(() => {
        const mode = q.startsWith('>') ? 'actions' : q.startsWith('#') ? 'files' : 'all';
        const text = mode === 'all' ? q.trim() : q.slice(1).trim();
        const all: Item[] = [];
        const add = (it: Item) => all.push(it);
        if (mode === 'all') {
            for (const p of pins) add({ key: `pin:${p.hash}`, group: 'Pinned', label: p.name, hint: p.hash.replace(/^#\/?/, ''), icon: <PushpinFilled />, run: () => goHash(p.hash) });
            for (const r of recentPlaces(entries, idx, 12).filter((x) => !x.current)) add({ key: `recent:${r.hash}`, group: 'Recent', label: placeName(r.hash), hint: r.hash.replace(/^#\/?/, ''), icon: <ClockCircleOutlined />, run: () => goHash(r.hash) });
            for (const s of screens) add({ key: `screen:${s.page}`, group: 'Screens', label: s.title, hint: s.about, icon: <AppstoreOutlined />, run: () => navigate([s.page], false, { menu: true }) });
        }
        if (mode !== 'files') for (const a of actions) add({ key: `action:${a.key}`, group: 'Actions', label: a.label, hint: a.hint, icon: <ThunderboltOutlined />, run: a.run });
        if (mode === 'all' && text) for (const f of features ?? []) {
            add({ key: `feature:${f.path}`, group: 'Features', label: f.name, hint: f.path, icon: <ExperimentOutlined />, run: () => navigate(['code', f.path]) });
            for (const s of f.scenarios) add({ key: `scenario:${f.path}:${s.line}`, group: 'Scenarios', label: s.name, hint: `${f.name} · ${f.path}:${s.line}`, icon: <CodeOutlined />, run: () => navigate(['code', f.path, s.line]) });
        }
        if ((mode === 'all' && text) || mode === 'files') for (const f of files ?? []) {
            const name = f.slice(f.lastIndexOf('/') + 1);
            add({ key: `file:${f}`, group: 'Files', label: name, hint: f, icon: <FileTextOutlined />, run: () => navigate(['code', f]) });
        }
        const ranked = all.map((it) => ({ it, r: matchRank(text, it.label, it.hint) })).filter((x) => x.r >= 0);
        const out: Item[] = [];
        for (const g of GROUPS) {
            const inGroup = ranked.filter((x) => x.it.group === g).sort((a, b) => a.r - b.r || a.it.label.length - b.it.label.length);
            out.push(...inGroup.slice(0, text ? CAP[g] : g === 'Screens' ? 50 : CAP[g]).map((x) => x.it));
        }
        return out;
    }, [q, pins, entries, idx, screens, actions, features, files, placeName]);
    React.useEffect(() => { setActive((a) => Math.min(a, Math.max(0, items.length - 1))); }, [items.length]);
    React.useEffect(() => { list.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' }); }, [active]);
    const choose = (it?: Item) => { if (!it) return; close(); setTimeout(it.run, 0); };
    let lastGroup = '';
    return (
        <Modal open={open} onCancel={close} footer={null} closable={false} width={640} styles={{ body: { padding: 0 } }} style={{ top: 80 }} destroyOnClose aria-label="Go to anything">
            <Input ref={input} size="large" variant="borderless" prefix={<SearchOutlined />} value={q} placeholder="Go to a screen, feature, scenario, file or action · # files · > actions"
                aria-label="Go to anything" style={{ padding: '12px 14px', borderBottom: '1px solid var(--panel-border)', borderRadius: 0 }}
                onChange={(e) => { setQ(e.target.value); setActive(0); }}
                onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(items.length - 1, a + 1)); }
                    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
                    else if (e.key === 'Enter') { e.preventDefault(); choose(items[active]); }
                }} />
            <div ref={list} role="listbox" aria-label="Places" style={{ maxHeight: 440, overflow: 'auto', padding: '4px 0 8px' }}>
                {!items.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={files === null || features === null ? 'Looking…' : 'Nothing matches'} />}
                {items.map((it, i) => {
                    const head = it.group !== lastGroup ? <div key={`g:${it.group}`} className="goto-group">{it.group}</div> : null;
                    lastGroup = it.group;
                    return <React.Fragment key={it.key}>{head}
                        <div data-i={i} role="option" aria-selected={i === active} className={`goto-item${i === active ? ' active' : ''}`} onMouseMove={() => setActive(i)} onClick={() => choose(it)}>
                            <span className="goto-icon">{it.icon}</span>
                            <span className="goto-label">{it.label}</span>
                            {it.hint && <Typography.Text type="secondary" className="goto-hint" ellipsis>{it.hint}</Typography.Text>}
                            {it.group === 'Pinned' && <Button type="text" size="small" aria-label={`Unpin ${it.label}`} onClick={(e) => { e.stopPropagation(); unpin(it.key.slice(4)); }}>Unpin</Button>}
                        </div></React.Fragment>;
                })}
            </div>
            <div className="goto-foot">↑↓ choose · Enter go · Esc close · <b>#</b> files · <b>&gt;</b> actions · <b>?</b> all shortcuts</div>
        </Modal>
    );
}

// ---------------------------------------------------------------- shortcuts
export const SHORTCUTS: Array<[string, string]> = [
    ['Ctrl+K (or Ctrl+P)', 'Go to anything: screens, pinned and recent places, features, scenarios, files, actions'],
    ['Alt+← / Alt+→', 'Back / Forward (as the browser\'s buttons)'],
    ['Right-click ← or →', 'This tab\'s history: jump several steps at once'],
    ['Ctrl+I', 'Open or close Copilot'],
    ['Ctrl+Enter', 'Run (the Database query, the API request…)'],
    ['Ctrl+S', 'Save (the editor, a query, a request)'],
    ['?', 'This list'],
];
export function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
    return <Modal open={open} onCancel={onClose} footer={null} title="Keyboard shortcuts" width={560}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}><tbody>
            {SHORTCUTS.map(([k, what]) => <tr key={k}><td style={{ padding: '6px 12px 6px 0', whiteSpace: 'nowrap', verticalAlign: 'top' }}><Tag bordered={false}>{k}</Tag></td><td style={{ padding: '6px 0' }}>{what}</td></tr>)}
        </tbody></table>
    </Modal>;
}

/** Ctrl+K / Ctrl+P open Go to anything; "?" (not while typing) the shortcuts. */
export function useNavShortcuts(openGoTo: () => void, openHelp: () => void): void {
    React.useEffect(() => {
        const k = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'p')) {
                // Ctrl+P in the code editor stays the editor's own quick open.
                if (e.key.toLowerCase() === 'p' && (e.target as HTMLElement | null)?.closest?.('.monaco-editor')) return;
                e.preventDefault(); openGoTo(); return;
            }
            const t = e.target as HTMLElement | null;
            const typing = !!t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || !!t.closest?.('.monaco-editor'));
            if (e.key === '?' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); openHelp(); }
        };
        window.addEventListener('keydown', k);
        return () => window.removeEventListener('keydown', k);
    }, [openGoTo, openHelp]);
}
