/**
 * Loaded first in a test run started from the Studio (node --require), when the run goes through the Studio's
 * test-run gateway (core/runGateway.ts, CS_STUDIO_RUN_GATEWAY). It sends the run's HTTP(S) requests — the framework's
 * API steps, its OAuth token calls, anything using Node's http / https — through the gateway, which reaches each
 * server the way the API screen does (the computer's proxy, PAC file, proxy sign-in, certificates). Works with any
 * framework version: nothing in the project changes.
 *
 * Left alone: this computer (localhost, 127.x, ::1), Unix sockets, requests that bring their own connection or a
 * proxy agent of their own. HTTPS is a CONNECT tunnel: TLS is end to end, certificate checks are the request's own.
 * Node built-ins only.
 */
// The modules themselves (not an import wrapper): their request / get are replaced for every caller.
/* eslint-disable @typescript-eslint/no-require-imports */
const http = require('http') as typeof import('http');
const https = require('https') as typeof import('https');
const net = require('net') as typeof import('net');
const tls = require('tls') as typeof import('tls');

type Opts = import('http').RequestOptions & import('https').RequestOptions & { createConnection?: unknown; href?: string };
type Cb = ((res: import('http').IncomingMessage) => void) | undefined;

(function install(): void {
    const raw = process.env.CS_STUDIO_RUN_GATEWAY;
    if (!raw || (globalThis as { __csRunGateway?: boolean }).__csRunGateway) return;
    (globalThis as { __csRunGateway?: boolean }).__csRunGateway = true;
    let gw: URL;
    try { gw = new URL(raw); } catch { return; }
    const gwHost = gw.hostname, gwPort = Number(gw.port);
    const auth = `Basic ${Buffer.from(`${decodeURIComponent(gw.username)}:${decodeURIComponent(gw.password)}`).toString('base64')}`;

    const local = (host: string) => { const h = host.replace(/^\[|\]$/g, '').toLowerCase(); return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h) || h === '0.0.0.0' || h === ''; };
    const hostOf = (o: Opts) => String(o.hostname ?? o.host ?? 'localhost').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const ownProxy = (a: unknown) => !!a && typeof a === 'object' && ('proxy' in (a as object) || (a as { __csGateway?: boolean }).__csGateway === true);

    const fromUrl = (u: URL): Opts => ({ protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port ? Number(u.port) : undefined, path: `${u.pathname}${u.search}`, ...(u.username ? { auth: `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` } : {}) });
    const normalise = (args: unknown[]): { opts: Opts; cb: Cb } => {
        const [a, b, c] = args;
        if (typeof a === 'string' || a instanceof URL) {
            const base = fromUrl(new URL(String(a)));
            if (typeof b === 'function') return { opts: base, cb: b as Cb };
            return { opts: { ...base, ...((b as Opts) ?? {}) }, cb: c as Cb };
        }
        return { opts: { ...((a as Opts) ?? {}) }, cb: b as Cb };
    };

    /** HTTPS through the gateway: each connection a CONNECT tunnel, then TLS with the request's own settings. */
    class GatewayTunnelAgent extends https.Agent {
        __csGateway = true;
        constructor(private readonly base: import('https').AgentOptions) { super({ ...base, keepAlive: base.keepAlive ?? true }); }
        override createConnection(o: import('http').RequestOptions, cb?: (err: Error | null, stream: import('stream').Duplex) => void): undefined {
            const options = o as import('tls').ConnectionOptions & { host?: string; port?: number | string; servername?: string };
            const host = String(options.host ?? 'localhost').replace(/^\[|\]$/g, '');
            const port = Number(options.port) || 443;
            const target = `${host.includes(':') ? `[${host}]` : host}:${port}`;
            const s = net.connect(gwPort, gwHost);
            let buf = Buffer.alloc(0);
            const fail = (e: Error) => { s.destroy(); cb?.(e, undefined as never); };
            s.once('error', fail);
            s.once('connect', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${auth}\r\n\r\n`));
            const onData = (d: Buffer) => {
                buf = Buffer.concat([buf, d]);
                const end = buf.indexOf('\r\n\r\n');
                if (end < 0) { if (buf.length > 16384) fail(new Error('The Studio gateway gave a malformed answer.')); return; }
                s.removeListener('data', onData); s.removeListener('error', fail);
                const head = buf.subarray(0, end).toString('latin1');
                const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1]);
                if (status !== 200) {
                    const body = buf.subarray(end + 4).toString('utf8');
                    fail(new Error(body.trim() || `The Studio gateway answered ${status || '?'} for ${target}.`));
                    return;
                }
                const rest = buf.subarray(end + 4);
                if (rest.length) s.unshift(rest);
                const t = tls.connect({ ...this.base, ...options, socket: s, ...(net.isIP(host) ? {} : { servername: options.servername || host }) } as import('tls').ConnectionOptions);
                cb?.(null, t);
            };
            s.on('data', onData);
            return undefined;
        }
    }
    const tunnels = new WeakMap<object, GatewayTunnelAgent>();
    const fresh = new GatewayTunnelAgent({});
    const tunnelFor = (a: unknown): GatewayTunnelAgent => {
        if (a === false || a === undefined || a === null) return a === false ? new GatewayTunnelAgent({ keepAlive: false }) : fresh;
        let t = tunnels.get(a as object);
        if (!t) { t = new GatewayTunnelAgent({ ...(((a as { options?: import('https').AgentOptions }).options) ?? {}) }); tunnels.set(a as object, t); }
        return t;
    };
    const plain = new http.Agent({ keepAlive: true });

    const origHttpReq = http.request, origHttpsReq = https.request;
    const route = (secure: boolean, args: unknown[]): import('http').ClientRequest => {
        const { opts, cb } = normalise(args);
        const orig = secure ? origHttpsReq : origHttpReq;
        const host = hostOf(opts);
        if (opts.socketPath || opts.createConnection || local(host) || ownProxy(opts.agent)) return (orig as (o: Opts, cb?: Cb) => import('http').ClientRequest)(opts, cb);
        if (secure) return (orig as (o: Opts, cb?: Cb) => import('http').ClientRequest)({ ...opts, agent: tunnelFor(opts.agent) }, cb);
        // Plain HTTP: the absolute address to the gateway.
        const port = Number(opts.port) || 80;
        const hostHeader = port === 80 ? host : `${host.includes(':') ? `[${host}]` : host}:${port}`;
        const headers = { ...(opts.headers as Record<string, string> | undefined ?? {}) };
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) headers.Host = hostHeader;
        headers['Proxy-Authorization'] = auth;
        const path = `http://${hostHeader}${opts.path ?? '/'}`;
        return origHttpReq({ ...opts, protocol: 'http:', host: gwHost, hostname: gwHost, port: gwPort, path, headers, agent: opts.agent === false ? false : plain }, cb);
    };
    const patch = (mod: typeof import('http') | typeof import('https'), secure: boolean) => {
        (mod as { request: unknown }).request = (...args: unknown[]) => route(secure, args);
        (mod as { get: unknown }).get = (...args: unknown[]) => { const r = route(secure, args); r.end(); return r; };
    };
    patch(http, false);
    patch(https, true);
})();
