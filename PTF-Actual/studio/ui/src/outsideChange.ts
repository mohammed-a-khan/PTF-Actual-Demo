/**
 * A file shown in a screen (an API collection, a load scenario) changed outside it: by Copilot in the chat, another
 * tab, a pull. Without unsaved changes the screen shows the new version at once and says what changed (and can
 * put the old one back); with unsaved changes it is said, and the person chooses.
 */
import React from 'react';

/** What changed between two lists of parts (requests, steps), by their ids. */
export interface PartsDiff { added: string[]; changed: string[]; removed: string[] }

export function diffParts<T>(before: T[], after: T[], id: (x: T) => string): PartsDiff {
    const b = new Map(before.map((x) => [id(x), JSON.stringify(x)]));
    const a = new Map(after.map((x) => [id(x), JSON.stringify(x)]));
    return {
        added: [...a.keys()].filter((k) => !b.has(k)),
        changed: [...a.keys()].filter((k) => b.has(k) && b.get(k) !== a.get(k)),
        removed: [...b.keys()].filter((k) => !a.has(k)),
    };
}

/** The top-level fields that differ (settings of a collection or scenario), in the order of `after`. */
export function diffFields(before: object, after: object, skip: string[] = []): string[] {
    const b = before as Record<string, unknown>, a = after as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !skip.includes(k));
    return keys.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
/** "2 requests added, 1 changed, 1 removed" (empty when nothing). */
export function partsSummary(d: PartsDiff, noun: string): string {
    const out: string[] = [];
    if (d.added.length) out.push(`${plural(d.added.length, noun)} added`);
    if (d.changed.length) out.push(`${out.length ? d.changed.length : plural(d.changed.length, noun)} changed`);
    if (d.removed.length) out.push(`${out.length ? d.removed.length : plural(d.removed.length, noun)} removed`);
    return out.join(', ');
}

export interface OutsideChange<T> { before: T; after: T }

/**
 * Watch the file shown: every few seconds while the screen is active (and the browser tab visible), read it again.
 *  - not changed (same version, or the same content: a save of this screen) → nothing;
 *  - changed and nothing unsaved here → onFresh(new) and `change` = { before, after } (until dismissed);
 *  - changed with unsaved changes here → `conflict` = the version saved elsewhere (until dismissed or shown).
 */
export function useOutsideChange<T>(o: {
    file: string | null | undefined; version: string | undefined; dirty: boolean; active: boolean; current: T | undefined;
    read: (file: string) => Promise<{ data: T; version?: string }>;
    onFresh: (data: T, version: string | undefined) => void;
    everyMs?: number;
}) {
    const [change, setChange] = React.useState<OutsideChange<T> | null>(null);
    const [conflict, setConflict] = React.useState<{ data: T; version?: string } | null>(null);
    const live = React.useRef(o);
    live.current = o;
    // Another file shown: what was said about the last one goes.
    React.useEffect(() => { setChange(null); setConflict(null); }, [o.file]);
    React.useEffect(() => {
        if (!o.active || !o.file) return;
        let busy = false;
        const tick = async () => {
            const x = live.current;
            if (busy || !x.file || x.current === undefined || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
            busy = true;
            try {
                const f = x.file;
                const r = await x.read(f);
                const now = live.current;
                if (now.file !== f || r.version === now.version || now.current === undefined) return;
                if (JSON.stringify(r.data) === JSON.stringify(now.current)) { if (!now.dirty) now.onFresh(r.data, r.version); return; }
                if (now.dirty) { setConflict((c) => (c?.version === r.version ? c : { data: r.data, version: r.version })); return; }
                const before = now.current;
                now.onFresh(r.data, r.version);
                // Several changes in a row (Copilot edits in steps): the first "before" is kept, so Undo puts back what was shown.
                setChange((c) => ({ before: c ? c.before : before, after: r.data }));
            } catch { /* the file is gone or not readable now: said when it is opened or saved */ } finally { busy = false; }
        };
        const t = setInterval(() => { void tick(); }, o.everyMs ?? 3000);
        return () => clearInterval(t);
    }, [o.active, o.file, o.everyMs]);
    return { change, conflict, dismiss: () => setChange(null), dismissConflict: () => setConflict(null) };
}
