/**
 * Browser paths for UI load tests, made without the performance app:
 *  - from a recording of the Studio's recorder (the same recording a UI test is saved from): each recorded step
 *    becomes a step every browser user replays, with the recorder's own Playwright selectors (role and name, test id,
 *    text; frames entered the way Playwright does). The recorder's sign-in steps are done once per user.
 *  - from a list of pages: each user opens them in turn (page-load times and Web Vitals of each page under load).
 * Steps a load test cannot replay the same way (values remembered for later steps, table and data checks…) are left
 * out and listed, never silently dropped.
 */
import type { Action, Target } from '../recorder/convert';
import type { BrowserPathDef, RecordedAction } from './browserPath';

export interface MadePath {
    path: BrowserPathDef; skipped: string[];
    /** Each recorded step (its index in the recording, for the sign-in choice), in words; skipped: not replayed. */
    steps: Array<{ index: number; text: string; skipped?: boolean }>;
    /** The step that looks like the end of a sign-in (it types a password): offered as the sign-in choice. */
    signInGuess?: number;
}

/** The selector of a recorded element, frames included (Playwright's own way of entering a frame in a selector). */
export function selectorOfTarget(t: Target): string {
    return [...t.frames.map((f) => `${f} >> internal:control=enter-frame`), t.selector].join(' >> ');
}

const named = (t?: Target): string => (t ? (t.name ? `"${t.name}"` : t.testId ? `"${t.testId}"` : t.selector) : '');

/** One recorded action as browser-path steps ([] with a reason: not replayed under load). */
function stepsOf(a: Action): RecordedAction[] | string {
    const sel = a.target ? selectorOfTarget(a.target) : undefined;
    const d = (verb: string) => `${verb} ${named(a.target)}`.trim();
    const check = (assertionType: string, expectedValue: string, comparisonType = 'equals', what = 'Check'): RecordedAction[] =>
        (sel ? [{ type: 'assertion', selector: sel, assertionType, expectedValue, comparisonType, description: `${what} ${named(a.target)}`.trim() }] : []);
    switch (a.kind) {
        case 'goto': return a.value ? [{ type: 'navigate', url: a.value, description: `Open ${a.value}` }] : [];
        case 'click': return sel ? [{ type: 'click', selector: sel, description: d('Click') }] : [];
        case 'dblclick': return sel ? [{ type: 'double_click', selector: sel, description: d('Double-click') }] : [];
        case 'rightclick': return sel ? [{ type: 'right_click', selector: sel, description: d('Right-click') }] : [];
        case 'fill': return sel ? [{ type: 'fill', selector: sel, value: a.value ?? '', description: d('Fill') }] : [];
        case 'press': return [{ type: 'press', ...(sel ? { selector: sel } : {}), key: a.value ?? 'Enter', description: `Press ${a.value ?? 'Enter'}` }];
        case 'pressKey': return [{ type: 'press', key: a.value ?? 'Enter', description: `Press ${a.value ?? 'Enter'}` }];
        case 'check': return sel ? [{ type: 'check', selector: sel, description: d('Check') }] : [];
        case 'uncheck': return sel ? [{ type: 'uncheck', selector: sel, description: d('Uncheck') }] : [];
        case 'select': { const v = a.values?.[0] ?? a.value; return sel && v ? [{ type: 'select', selector: sel, value: v, description: d('Select') }] : []; }
        case 'hover': return sel ? [{ type: 'hover', selector: sel, description: d('Hover') }] : [];
        case 'upload': return sel && a.values?.length ? [{ type: 'upload', selector: sel, filePaths: a.values, description: d('Upload to') }] : 'a file upload with no file';
        case 'drag': return sel && a.target2 ? [{ type: 'drag_drop', selector: sel, targetSelector: selectorOfTarget(a.target2), description: d('Drag') }] : 'a drag within one element (a slider)';
        // dialog: attribute is the answer (accept / dismiss), values[0] the text typed into a prompt.
        case 'dialog': return [{ type: a.attribute === 'dismiss' ? 'dialog_dismiss' : 'dialog_accept', ...(a.values?.[0] !== undefined ? { value: a.values[0] } : {}), description: a.attribute === 'dismiss' ? 'Dismiss the next dialog' : 'Accept the next dialog' }];
        case 'switchTab': return [{ type: 'switch_tab', description: 'Go to the new tab' }];
        case 'closeTab': return [{ type: 'close_tab', description: 'Close the tab' }];
        case 'expectVisible': return check('visible', 'true');
        case 'expectHidden': return check('visible', 'false');
        case 'expectChecked': return check('checked', 'true');
        case 'expectEnabled': return check('enabled', 'true');
        case 'expectDisabled': return check('enabled', 'false');
        case 'expectCount': return check('count', a.value ?? '0');
        case 'expectText': return a.regex ? 'a text check with a pattern' : check('text', a.value ?? '', 'equals');
        case 'expectContains': return a.regex ? 'a text check with a pattern' : check('text', a.value ?? '', 'contains');
        // waitFor: attribute is the mode (visible / hidden / contains, value the text).
        case 'waitFor':
            if (!sel || a.wait?.reload) return 'a wait that refreshes the page';
            return [{ type: 'conditional', condition: a.attribute === 'contains' ? { type: 'elementHasText', selector: sel, value: a.value ?? '', timeout: (a.wait?.seconds ?? 30) * 1000 } : { type: a.attribute === 'hidden' ? 'elementHidden' : 'elementVisible', selector: sel, timeout: (a.wait?.seconds ?? 30) * 1000 }, thenActions: [], elseActions: [], description: d('Wait for') }];
        default: return ({
            remember: 'a value remembered for later steps', expectNumber: 'a number comparison', expectColumn: 'a table column check', dataCheck: 'a test-data check',
            expectValue: 'a field value check', expectUrl: 'an address check', expectTitle: 'a page title check', expectAttribute: 'an attribute check', expectDownload: 'a download check',
        } as Record<string, string>)[a.kind] ?? `a "${a.kind}" step`;
    }
}

/**
 * A browser path from recorded actions. `signInUntil`: the index of the last sign-in action (the recorder's sign-in
 * marker); those actions are done once per user, the rest on every iteration. The first page opened is the start page.
 */
export function browserPathFromActions(name: string, actions: Action[], o: { signInUntil?: number | null; browser?: BrowserPathDef['browser'] } = {}): MadePath {
    const first = actions.findIndex((a) => a.kind === 'goto' && !!a.value);
    if (first < 0) throw new Error('The recording opens no page: record from the start page of the app.');
    const startUrl = actions[first].value!;
    if (!/^https?:\/\//.test(startUrl)) throw new Error(`The start page is not a web address: ${startUrl}`);
    const signIn: RecordedAction[] = []; const steps: RecordedAction[] = []; const skipped: string[] = [];
    const list: MadePath['steps'] = [];
    actions.forEach((a, i) => {
        if (i === first) { list.push({ index: i, text: `Open ${startUrl}` }); return; }
        const r = stepsOf(a);
        if (typeof r === 'string') { skipped.push(`Step ${i + 1} (${r}) is not replayed under load.`); list.push({ index: i, text: r[0].toUpperCase() + r.slice(1), skipped: true }); return; }
        list.push({ index: i, text: r.map((x) => x.description ?? x.type).join(', ') || a.kind });
        (o.signInUntil !== undefined && o.signInUntil !== null && i <= o.signInUntil ? signIn : steps).push(...r);
    });
    if (!steps.length && !signIn.length) skipped.push('Only the start page is opened: each user loads that page again and again.');
    return { path: { format: 'cs-studio-browser-path/1', name, startUrl, signIn, actions: steps, browser: o.browser ?? 'chromium' }, skipped, steps: list };
}

/** A browser path that opens pages in turn (one address per line; relative ones from the first page's site). */
export function browserPathFromPages(name: string, pages: string[], browser: BrowserPathDef['browser'] = 'chromium'): MadePath {
    const list = pages.map((p) => p.trim()).filter(Boolean);
    if (!list.length) throw new Error('Give at least one page address.');
    if (list.length > 100) throw new Error('At most 100 pages in one path.');
    if (!/^https?:\/\//.test(list[0])) throw new Error('The first page needs a full address (http:// or https://).');
    const urls = list.map((p) => { try { return new URL(p, list[0]).href; } catch { throw new Error(`Not a page address: ${p}`); } });
    const bad = urls.find((u) => !/^https?:\/\//.test(u));
    if (bad) throw new Error(`Not a web page: ${bad}`);
    const label = (u: string) => { const x = new URL(u); return `${x.pathname}${x.search}` || '/'; };
    return { path: { format: 'cs-studio-browser-path/1', name, startUrl: urls[0], signIn: [], actions: urls.slice(1).map((url) => ({ type: 'navigate', url, description: `Open ${label(url)}` })), browser }, skipped: [], steps: urls.map((u, index) => ({ index, text: `Open ${label(u)}` })) };
}
