/**
 * The test-run gateway: a forward proxy on 127.0.0.1 that a test run started from the Studio sends its HTTP(S)
 * through, so a scenario reaches servers exactly the way the API screen does (Settings → Network: the computer's
 * proxy and PAC file, a manual proxy with its sign-in, certificates…). Without it the run connects directly, and a
 * corporate network often refuses that (403 / 407) although Send worked.
 *
 * Only callers that know the per-Studio key (Proxy-Authorization) may use it: other programs on the computer cannot
 * borrow the user's proxy sign-in through it. HTTPS goes through a CONNECT tunnel (end to end encrypted: the gateway
 * never sees the content); plain HTTP is forwarded.
 */
import * as http from 'http';
import * as net from 'net';
import { randomBytes, timingSafeEqual } from 'crypto';
import type { Connection } from './network';

export interface RunGateway {
    /** http://run:<key>@127.0.0.1:<port> */
    url: string;
    port: number;
    close(): Promise<void>;
    /** Connections forwarded and refused (for the run's log). */
    stats: { forwarded: number; refused: number; errors: number };
}

export async function startRunGateway(conn: () => Connection, o: { onError?: (target: string, message: string) => void } = {}): Promise<RunGateway> {
    const key = randomBytes(18).toString('base64url');
    const expected = Buffer.from(`Basic ${Buffer.from(`run:${key}`).toString('base64')}`);
    const allowed = (h: string | string[] | undefined) => { const b = Buffer.from(String(h ?? '')); return b.length === expected.length && timingSafeEqual(b, expected); };
    const stats = { forwarded: 0, refused: 0, errors: 0 };
    const sockets = new Set<net.Socket>();
    const server = http.createServer((req, res) => {
        if (!allowed(req.headers['proxy-authorization'])) { stats.refused++; res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="cs-test-studio run"' }); res.end(); return; }
        let target: URL;
        try { target = new URL(req.url ?? ''); if (target.protocol !== 'http:') throw new Error(); } catch { res.writeHead(400); res.end('Not a proxy request.'); return; }
        const headers = { ...req.headers };
        delete headers['proxy-authorization']; delete headers['proxy-connection'];
        stats.forwarded++;
        const up = http.request(target, { method: req.method, headers, agent: conn().agentFor(target.href) }, (r) => { res.writeHead(r.statusCode ?? 502, r.statusMessage, r.rawHeaders as never); r.pipe(res); });
        up.on('error', (e) => { stats.errors++; o.onError?.(target.host, e.message); if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end(`The Studio could not reach ${target.host}: ${e.message}`); } else res.destroy(); });
        req.pipe(up);
    });
    server.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
        sockets.add(client); client.on('close', () => sockets.delete(client));
        client.on('error', () => undefined);
        if (!allowed(req.headers['proxy-authorization'])) { stats.refused++; client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="cs-test-studio run"\r\n\r\n'); return; }
        const where = req.url ?? '';
        const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(where);
        if (!m) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
        const url = `${m[2] === '80' ? 'http' : 'https'}://${m[1].includes(':') ? `[${m[1]}]` : m[1]}:${m[2]}/`;
        stats.forwarded++;
        conn().tunnel(url).then((up) => {
            sockets.add(up); up.on('close', () => sockets.delete(up));
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length) up.write(head);
            up.pipe(client); client.pipe(up);
            up.on('error', () => client.destroy()); client.on('error', () => up.destroy());
        }).catch((e: Error) => {
            stats.errors++; o.onError?.(where, e.message);
            const body = `The Studio could not reach ${where}: ${e.message}`;
            client.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        });
    });
    server.on('clientError', (_e, s) => { try { s.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* gone */ } });
    await new Promise<void>((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });
    server.unref();
    const port = (server.address() as net.AddressInfo).port;
    return {
        url: `http://run:${key}@127.0.0.1:${port}`, port, stats,
        close: () => new Promise<void>((ok) => { for (const s of sockets) s.destroy(); server.close(() => ok()); }),
    };
}
