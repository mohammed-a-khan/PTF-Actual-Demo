/**
 * WebSocket steps: connect (with the API context's headers), send messages, wait for expected ones, save values from
 * them for the next steps ({{name}}), close. As CS Test Studio's WebSocket requests run them (send / expect / save).
 *
 *   Given user is working with "Chat" API
 *   And the API base URL is "https://chat.example/api"
 *   When user connects to WebSocket "/ws?room={{room}}"
 *   And user sends WebSocket message "{\"type\":\"join\",\"room\":\"{{room}}\"}"
 *   Then user should receive a WebSocket message containing "joined" within 10 seconds
 *   And user saves "$.user.id" of the WebSocket message as "userId"
 *   And user closes the WebSocket
 *
 * A URL that is not absolute is the API base URL's (http → ws, https → wss). {{name}} is filled from the API context's
 * variables. WS_TIMEOUT_SECONDS (default 30) is the wait when a step names none. Sockets still open are closed after
 * each scenario.
 */
import WebSocket from 'ws';
import { CSBDDStepDef } from '../../bdd/CSStepRegistry';
import { CSAfter } from '../../bdd/CSBDDDecorators';
import { CSApiContextManager } from '../../api/context/CSApiContextManager';
import { CSConfigurationManager } from '../../core/CSConfigurationManager';
import { CSJsonPath } from '../../api/utils/CSJsonPath';
import { CSReporter } from '../../reporter/CSReporter';

interface Socket { ws: WebSocket; url: string; inbox: string[]; last: string | null; closed: string | null; waiters: Array<() => void> }

/** The scenario's socket (one at a time; a new connection closes the one before). */
let current: Socket | null = null;
const open = new Set<Socket>();

const wake = (s: Socket) => { const w = s.waiters.splice(0); for (const f of w) f(); };
const closeSocket = (s: Socket) => { try { s.ws.close(); } catch { /* closed */ } try { s.ws.terminate(); } catch { /* closed */ } open.delete(s); if (current === s) current = null; };

/** {{name}} from the API context's variables (a name not set is left as it is). */
function fill(text: string): string {
    const ctx = CSApiContextManager.getInstance().getCurrentContext();
    return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, n: string) => { const v = ctx?.getVariable(n); return v === undefined || v === null ? m : typeof v === 'string' ? v : JSON.stringify(v); });
}

function urlOf(target: string): string {
    const t = fill(target.trim());
    if (/^wss?:\/\//i.test(t)) return t;
    if (/^https?:\/\//i.test(t)) return t.replace(/^http(s?):\/\//i, 'ws$1://');
    const base = CSApiContextManager.getInstance().getCurrentContext()?.baseUrl ?? '';
    if (!/^https?:\/\/|^wss?:\/\//i.test(base)) throw new Error(`"${target}" is not a ws:// or wss:// address and the API base URL is not set.`);
    return `${base.replace(/\/+$/, '')}/${t.replace(/^\/+/, '')}`.replace(/^http(s?):\/\//i, 'ws$1://');
}

const seconds = (s?: number) => Math.max(1, Math.min(600, s ?? CSConfigurationManager.getInstance().getNumber('WS_TIMEOUT_SECONDS', 30)));

function need(): Socket {
    if (!current) throw new Error('No WebSocket is open: connect first ("user connects to WebSocket …").');
    return current;
}

/** Wait until ok() or the time is up or the socket closed. */
function until(s: Socket, ok: () => boolean, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
        if (ok()) return resolve(true);
        const timer = setTimeout(() => { s.waiters = s.waiters.filter((w) => w !== check); resolve(ok()); }, ms);
        const check = () => { if (ok() || s.closed) { clearTimeout(timer); resolve(ok()); } else s.waiters.push(check); };
        s.waiters.push(check);
    });
}

export class CSWebSocketSteps {
    @CSBDDStepDef('user connects to WebSocket {string}')
    async connect(target: string): Promise<void> {
        if (current) closeSocket(current);
        const url = urlOf(target);
        const ctx = CSApiContextManager.getInstance().getCurrentContext();
        // The API context's headers (handshake headers the client sets itself are left to it).
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(ctx?.headers ?? {})) {
            if (v === undefined || /^(host|connection|upgrade|sec-websocket-.*|content-type|content-length)$/i.test(k)) continue;
            headers[k] = fill(Array.isArray(v) ? v.join(', ') : String(v));
        }
        const auth = ctx?.auth as { type?: string; credentials?: { token?: string; username?: string; password?: string } } | undefined;
        if (auth?.type === 'bearer' && auth.credentials?.token && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) headers.Authorization = `Bearer ${fill(auth.credentials.token)}`;
        if (auth?.type === 'basic' && auth.credentials?.username !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) headers.Authorization = `Basic ${Buffer.from(`${auth.credentials.username}:${auth.credentials.password ?? ''}`).toString('base64')}`;
        const ws = new WebSocket(url, { headers, handshakeTimeout: seconds() * 1000, rejectUnauthorized: !CSConfigurationManager.getInstance().getBoolean('IGNORE_HTTPS_ERRORS', false) });
        const s: Socket = { ws, url, inbox: [], last: null, closed: null, waiters: [] };
        open.add(s); current = s;
        ws.on('message', (data, binary) => { const t = binary ? `(binary, ${(data as Buffer).length} bytes)` : data.toString(); s.inbox.push(t); CSReporter.debug(`WebSocket ← ${t.slice(0, 500)}`); wake(s); });
        ws.on('close', (code, reason) => { s.closed = `closed (code ${code}${reason?.length ? `: ${reason.toString()}` : ''})`; wake(s); });
        ws.on('error', (e) => { s.closed = s.closed ?? `error: ${e.message}`; wake(s); });
        ws.on('open', () => wake(s));
        const ok = await until(s, () => ws.readyState === WebSocket.OPEN, seconds() * 1000);
        if (!ok) { closeSocket(s); throw new Error(`Could not connect to ${url}${s.closed ? `: ${s.closed}` : ` within ${seconds()} seconds`}.`); }
        CSReporter.pass(`Connected to WebSocket ${url}`);
    }

    @CSBDDStepDef('user sends WebSocket message {string}')
    async send(text: string): Promise<void> {
        const s = need();
        if (s.ws.readyState !== WebSocket.OPEN) throw new Error(`Cannot send: the WebSocket is ${s.closed ?? 'not open'}.`);
        const t = fill(text);
        await new Promise<void>((resolve, reject) => s.ws.send(t, (e) => (e ? reject(e) : resolve())));
        CSReporter.info(`WebSocket → ${t.slice(0, 500)}`);
    }

    @CSBDDStepDef('user sends WebSocket message:')
    async sendDoc(docString: string): Promise<void> {
        await this.send(typeof docString === 'string' ? docString : String((docString as unknown as { content?: string })?.content ?? ''));
    }

    /** The first message not taken by an earlier step that contains the text (messages before it are passed over). */
    private async receive(text: string, within?: number): Promise<string> {
        const s = need();
        const t = fill(text);
        let found = -1;
        const ok = await until(s, () => (found = s.inbox.findIndex((m) => m.includes(t))) >= 0, seconds(within) * 1000);
        if (!ok) throw new Error(`No WebSocket message${t ? ` containing "${t}"` : ''} within ${seconds(within)} seconds${s.closed ? ` (${s.closed})` : ''}.${s.inbox.length ? ` Received: ${s.inbox.slice(-3).map((m) => m.slice(0, 200)).join(' | ')}` : ''}`);
        const msg = s.inbox[found];
        s.inbox.splice(0, found + 1);
        s.last = msg;
        return msg;
    }

    @CSBDDStepDef('user should receive a WebSocket message containing {string}')
    async expectContaining(text: string): Promise<void> {
        await this.receive(text);
        CSReporter.pass(`Received a WebSocket message containing "${fill(text)}"`);
    }

    @CSBDDStepDef('user should receive a WebSocket message containing {string} within {int} seconds')
    async expectContainingWithin(text: string, within: number): Promise<void> {
        await this.receive(text, within);
        CSReporter.pass(`Received a WebSocket message containing "${fill(text)}"`);
    }

    @CSBDDStepDef('user should receive a WebSocket message within {int} seconds')
    async expectAny(within: number): Promise<void> {
        await this.receive('', within);
        CSReporter.pass('Received a WebSocket message');
    }

    @CSBDDStepDef('user saves {string} of the WebSocket message as {string}')
    async save(path: string, name: string): Promise<void> {
        const s = need();
        if (s.last === null) throw new Error('No WebSocket message received yet to save a value from.');
        let data: unknown;
        try { data = JSON.parse(s.last); } catch { throw new Error(`The last WebSocket message is not JSON: ${s.last.slice(0, 200)}`); }
        const value = CSJsonPath.value(data, path);
        if (value === undefined || value === null) throw new Error(`The last WebSocket message has no ${path}: ${s.last.slice(0, 200)}`);
        const ctx = CSApiContextManager.getInstance().getCurrentContext();
        if (!ctx) throw new Error('No API context: use "user is working with … API" first.');
        ctx.setVariable(name, typeof value === 'string' ? value : JSON.stringify(value));
        CSReporter.pass(`Saved ${path} of the WebSocket message as {{${name}}}`);
    }

    @CSBDDStepDef('user closes the WebSocket')
    async close(): Promise<void> {
        if (current) closeSocket(current);
    }

    @CSAfter()
    async closeAll(): Promise<void> {
        for (const s of [...open]) closeSocket(s);
    }
}
