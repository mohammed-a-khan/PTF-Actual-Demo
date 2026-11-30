/**
 * Socket.IO, MQTT, Kafka and gRPC steps: connect (with the API context's headers and sign-in), send messages (to a
 * topic / event), wait for expected ones, save values from them for the next steps ({{name}}), close. As CS Test
 * Studio's message requests run them.
 *
 *   Given user is working with "Orders" API
 *   When user connects to "mqtt://broker.test:1883" over "MQTT" with:
 *     | subscribe | shop/# |
 *     | qos       | 1      |
 *   And user sends message "{\"orderId\":\"{{id}}\"}" to "shop/eu/orders"
 *   Then user should receive a message containing "created" on "shop/+/orders" within 10 seconds
 *   And user saves "$.orderId" of the message as "orderId"
 *   And user closes the connection
 *
 *   When user connects to "grpc://orders.test:50051" over "gRPC" with:
 *     | protoFile | protos/orders.proto    |
 *     | service   | shop.v1.Orders         |
 *     | method    | GetOrder               |
 *   And user sends message "{\"id\":\"{{id}}\"}"
 *   Then user should receive a message containing "total" within 10 seconds
 *
 * Addresses: Socket.IO http(s)://, MQTT mqtt:// mqtts:// ws:// wss://, Kafka kafka://broker:9092[,broker2:9092]
 * (kafkas:// TLS), gRPC grpc:// (grpcs:// TLS). The protocol's package is needed (socket.io-client, mqtt, kafkajs,
 * @grpc/grpc-js and @grpc/proto-loader). MSG_TIMEOUT_SECONDS (default 30) is the wait when a step names none.
 * Connections still open are closed after each scenario.
 */
import { CSBDDStepDef } from '../../bdd/CSStepRegistry';
import { CSAfter } from '../../bdd/CSBDDDecorators';
import { CSApiContextManager } from '../../api/context/CSApiContextManager';
import { CSConfigurationManager } from '../../core/CSConfigurationManager';
import { CSReporter } from '../../reporter/CSReporter';
import { Incoming, messageValue, MsgOptions, MsgProtocol, MsgSession, redactUrl } from '../../api/messaging/CSMessaging';

const PROTOCOLS: Record<string, MsgProtocol> = { 'socket.io': 'socketio', socketio: 'socketio', mqtt: 'mqtt', kafka: 'kafka', grpc: 'grpc', amqp: 'amqp', 'service bus': 'amqp', jms: 'amqp', mcp: 'mcp', sql: 'sql' };

let current: { session: MsgSession; last: Incoming | null } | null = null;
const open = new Set<MsgSession>();

/** {{name}} from the API context's variables (a name not set is left as it is). */
function fill(text: string): string {
    const ctx = CSApiContextManager.getInstance().getCurrentContext();
    return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, n: string) => { const v = ctx?.getVariable(n); return v === undefined || v === null ? m : typeof v === 'string' ? v : JSON.stringify(v); });
}
const seconds = (s?: number) => Math.max(1, Math.min(600, s ?? CSConfigurationManager.getInstance().getNumber('MSG_TIMEOUT_SECONDS', 30)));
const docText = (d: unknown) => (typeof d === 'string' ? d : String((d as { content?: string })?.content ?? ''));

function need(): { session: MsgSession; last: Incoming | null } {
    if (!current) throw new Error('No connection is open: connect first ("user connects to … over …").');
    return current;
}

/** The options of a two-column table (subscribe: comma-separated topics). */
function optionsOf(table: unknown): MsgOptions {
    const rows: string[][] = (table as { raw?: () => string[][] })?.raw?.() ?? (table as { rows?: string[][] })?.rows ?? (Array.isArray(table) ? table as string[][] : []);
    const o: Record<string, unknown> = {};
    for (const [k, v] of rows) {
        const key = String(k).trim(), val = fill(String(v ?? '').trim());
        if (key === 'subscribe') o.subscribe = val.split(',').map((x) => x.trim()).filter(Boolean);
        else if (key === 'qos') o.qos = Number(val);
        else if (key === 'reflection' || key === 'fromBeginning') o[key] = /^(true|yes|1)$/i.test(val);
        else if (['path', 'clientId', 'groupId', 'sasl', 'protoFile', 'service', 'method'].includes(key)) o[key] = val;
        else throw new Error(`Unknown connection option "${key}".`);
    }
    return o as MsgOptions;
}

export class CSMessagingSteps {
    @CSBDDStepDef('user connects to {string} over {string}')
    async connect(target: string, protocol: string, options: MsgOptions = {}): Promise<void> {
        const p = PROTOCOLS[protocol.trim().toLowerCase()];
        if (!p) throw new Error(`Unknown protocol "${protocol}": Socket.IO, MQTT, Kafka, gRPC, AMQP, MCP or SQL.`);
        if (current) { await current.session.close(); open.delete(current.session); current = null; }
        const ctx = CSApiContextManager.getInstance().getCurrentContext();
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(ctx?.headers ?? {})) if (v !== undefined) headers[k] = fill(Array.isArray(v) ? v.join(', ') : String(v));
        const auth = ctx?.auth as { type?: string; credentials?: { token?: string; username?: string; password?: string } } | undefined;
        const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
        if (auth?.type === 'bearer' && auth.credentials?.token && !hasAuth) headers.Authorization = `Bearer ${fill(auth.credentials.token)}`;
        if (auth?.type === 'basic' && auth.credentials?.username !== undefined && !hasAuth) headers.Authorization = `Basic ${Buffer.from(`${fill(auth.credentials.username)}:${fill(auth.credentials.password ?? '')}`).toString('base64')}`;
        const url = fill(target.trim());
        const session = new MsgSession(p, { url, headers, options, timeoutMs: seconds() * 1000, projectRoot: process.cwd() });
        await session.open();
        open.add(session);
        current = { session, last: null };
        CSReporter.pass(`Connected to ${redactUrl(url)} (${protocol})`);
    }

    @CSBDDStepDef('user connects to {string} over {string} with:')
    async connectWith(target: string, protocol: string, table: unknown): Promise<void> {
        await this.connect(target, protocol, optionsOf(table));
    }

    @CSBDDStepDef('user sends message {string}')
    async send(text: string): Promise<void> {
        const t = fill(text);
        await need().session.send(t);
        CSReporter.info(`→ ${t.slice(0, 500)}`);
    }

    @CSBDDStepDef('user sends message:')
    async sendDoc(doc: string): Promise<void> { await this.send(docText(doc)); }

    @CSBDDStepDef('user sends message {string} to {string}')
    async sendTo(text: string, topic: string): Promise<void> {
        const t = fill(text), to = fill(topic);
        await need().session.send(t, { topic: to });
        CSReporter.info(`→ [${to}] ${t.slice(0, 500)}`);
    }

    @CSBDDStepDef('user sends message to {string}:')
    async sendToDoc(topic: string, doc: string): Promise<void> { await this.sendTo(docText(doc), topic); }

    @CSBDDStepDef('user sends message {string} to {string} with key {string}')
    async sendKeyed(text: string, topic: string, key: string): Promise<void> {
        const t = fill(text), to = fill(topic);
        await need().session.send(t, { topic: to, key: fill(key) });
        CSReporter.info(`→ [${to}] ${t.slice(0, 500)}`);
    }

    private async receive(text: string, topic: string | undefined, within?: number): Promise<void> {
        const c = need();
        c.last = await c.session.expect(fill(text), topic === undefined ? undefined : fill(topic), seconds(within) * 1000);
        CSReporter.pass(`Received a message${c.last.topic ? ` on ${c.last.topic}` : ''}${text ? ` containing "${fill(text)}"` : ''}`);
    }

    @CSBDDStepDef('user should receive a message containing {string} within {int} seconds')
    async expect(text: string, within: number): Promise<void> { await this.receive(text, undefined, within); }

    @CSBDDStepDef('user should receive a message containing {string} on {string} within {int} seconds')
    async expectOn(text: string, topic: string, within: number): Promise<void> { await this.receive(text, topic, within); }

    @CSBDDStepDef('user should receive a message on {string} within {int} seconds')
    async expectAnyOn(topic: string, within: number): Promise<void> { await this.receive('', topic, within); }

    @CSBDDStepDef('user should receive a message within {int} seconds')
    async expectAny(within: number): Promise<void> { await this.receive('', undefined, within); }

    @CSBDDStepDef('user saves {string} of the message as {string}')
    async save(path: string, name: string): Promise<void> {
        const c = need();
        if (!c.last) throw new Error('No message received yet to save a value from.');
        const value = messageValue(c.last, path);
        if (value === undefined) throw new Error(`The last message has no ${path}: ${c.last.text.slice(0, 200)}`);
        const ctx = CSApiContextManager.getInstance().getCurrentContext();
        if (!ctx) throw new Error('No API context: use "user is working with … API" first.');
        ctx.setVariable(name, value);
        CSReporter.pass(`Saved ${path} of the message as {{${name}}}`);
    }

    @CSBDDStepDef('user closes the connection')
    async close(): Promise<void> {
        if (current) { await current.session.close(); open.delete(current.session); current = null; }
    }

    @CSAfter()
    async closeAll(): Promise<void> {
        for (const s of [...open]) await s.close();
        open.clear(); current = null;
    }
}
