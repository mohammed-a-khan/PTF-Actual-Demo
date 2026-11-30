/**
 * Where the traffic for the passive checks comes from:
 *   UI test runs    the Playwright traces the framework keeps (trace.network: every request of the browser,
 *                   with headers; text answers from the trace's resources)
 *   API runs        the runner's kept exchanges (the first steps of a run, secrets already masked)
 *   a page scan     the Studio's own browser opens a site and follows its links (same site only, a page limit),
 *                   reading every answer; on request it also asks each site whether it trusts a made-up origin
 *                   (one GET with Origin: https://cors-probe.invalid: no attack, the same request a browser makes)
 */
import { listZip, readZipEntry } from '../core/zip';
import type { RunnerJob } from '../api/runner';
import type { Exchange } from './passive';
import { originOf } from './passive';

const TEXT = /^text\/|json|xml|javascript|ecmascript|html|svg|x-www-form-urlencoded/i;
const BODY_MAX = 1024 * 1024;

interface HarHeader { name: string; value: string }
interface HarEntry {
    request?: { method?: string; url?: string; headers?: HarHeader[]; postData?: { text?: string } };
    response?: { status?: number; headers?: HarHeader[]; content?: { mimeType?: string; text?: string; _sha1?: string; _file?: string; encoding?: string } };
}
const join = (hs: HarHeader[] = []) => {
    const o: Record<string, string> = {}; const cookies: string[] = [];
    for (const h of hs) {
        const k = h.name.toLowerCase();
        if (k === 'set-cookie') { cookies.push(...String(h.value).split('\n').filter(Boolean)); continue; }
        // HTTP/2 pseudo headers are not headers of the answer.
        if (k.startsWith(':')) continue;
        o[k] = o[k] ? `${o[k]}, ${h.value}` : String(h.value);
    }
    return { headers: o, cookies };
};

function fromHar(entries: HarEntry[], source: string, body: (e: HarEntry) => string | undefined): Exchange[] {
    const out: Exchange[] = [];
    for (const e of entries) {
        const url = e.request?.url ?? '';
        if (!/^https?:/i.test(url)) continue;
        const rq = join(e.request?.headers), rs = join(e.response?.headers);
        out.push({
            url, method: (e.request?.method ?? 'GET').toUpperCase(), status: e.response?.status ?? 0,
            requestHeaders: rq.headers, responseHeaders: rs.headers, setCookies: rs.cookies,
            ...(e.request?.postData?.text ? { requestBody: e.request.postData.text.slice(0, 20_000) } : {}),
            ...(() => { const b = body(e); return b !== undefined ? { body: b } : {}; })(),
            source,
        });
    }
    return out;
}

/** The exchanges of a Playwright trace (zip). */
export function exchangesFromTrace(zip: Buffer, source: string): Exchange[] {
    const net = readZipEntry(zip, 'trace.network', 200 * 1024 * 1024);
    if (!net) return [];
    const names = new Set(listZip(zip).map((x) => x.name));
    const entries: HarEntry[] = [];
    for (const line of net.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const j = JSON.parse(line) as { type?: string; snapshot?: HarEntry }; if (j.type === 'resource-snapshot' && j.snapshot) entries.push(j.snapshot); } catch { /* a cut line */ }
    }
    return fromHar(entries, source, (e) => {
        const c = e.response?.content;
        if (!c || !TEXT.test(c.mimeType ?? '')) return undefined;
        if (c.text !== undefined) return c.encoding === 'base64' ? Buffer.from(c.text, 'base64').toString('utf8') : c.text;
        // Newer traces name the file (resources/<sha1>.<ext>); older ones give the sha1.
        const name = c._file ? (c._file.startsWith('resources/') ? c._file : `resources/${c._file}`) : c._sha1 ? `resources/${c._sha1}` : '';
        if (!name || !names.has(name)) return undefined;
        try { return readZipEntry(zip, name, BODY_MAX)?.toString('utf8'); } catch { return undefined; }
    });
}

/** The exchanges of a HAR file (a browser's or a proxy's recording). */
export function exchangesFromHar(har: { log?: { entries?: HarEntry[] } }, source: string): Exchange[] {
    return fromHar(har.log?.entries ?? [], source, (e) => {
        const c = e.response?.content;
        if (!c?.text || !TEXT.test(c.mimeType ?? '')) return undefined;
        return c.encoding === 'base64' ? Buffer.from(c.text, 'base64').toString('utf8') : c.text;
    });
}

/** The exchanges an API run kept (its first steps; secrets are masked already). */
export function exchangesFromApiJob(job: Pick<RunnerJob, 'name' | 'steps'>): Exchange[] {
    const out: Exchange[] = [];
    for (const s of job.steps) {
        if (!s.detail?.response || !/^https?:/i.test(s.url)) continue;
        const rs: Record<string, string> = {}; const cookies: string[] = [];
        for (const [k, v] of Object.entries(s.detail.response.headers)) {
            if (k.toLowerCase() === 'set-cookie') cookies.push(...String(v).split(/\n/).filter(Boolean));
            else rs[k.toLowerCase()] = String(v);
        }
        out.push({
            url: s.url, method: s.method, status: s.status ?? 0, requestHeaders: s.detail.request.headers, responseHeaders: rs, setCookies: cookies,
            ...(s.detail.request.body ? { requestBody: s.detail.request.body } : {}),
            body: s.detail.response.body, source: `API run ${job.name}: ${s.name}`,
        });
    }
    return out;
}

export interface PageScanOptions {
    url: string;
    /** Pages to open at most (links of the same site, breadth first). */
    maxPages?: number;
    /** Ask each site seen whether it trusts a made-up origin (CORS). */
    probeCors?: boolean;
    ignoreHttpsErrors?: boolean;
    proxy?: { server: string; bypass?: string };
    /** Each page, as it is opened. */
    onPage?: (url: string, n: number) => void;
    timeoutMs?: number;
    /** Stop early (the person stopped the scan). */
    signal?: AbortSignal;
    /** Extra browser switches (e.g. --host-resolver-rules for a site known by another name). */
    launchArgs?: string[];
}
export interface PageScanResult { exchanges: Exchange[]; pages: string[]; errors: Array<{ url: string; error: string }> }

/** A site opened in a browser, link by link: every answer, for the passive checks. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function scanPages(pw: any, o: PageScanOptions): Promise<PageScanResult> {
    const start = new URL(o.url);
    if (!/^https?:$/.test(start.protocol)) throw new Error('A page scan needs an http(s) address.');
    const max = Math.max(1, Math.min(200, o.maxPages ?? 20));
    const browser = await pw.chromium.launch({ headless: true, ...(o.launchArgs?.length ? { args: o.launchArgs } : {}), ...(o.proxy ? { proxy: o.proxy } : {}), ...(process.env.CS_BROWSER_EXECUTABLE ? { executablePath: process.env.CS_BROWSER_EXECUTABLE } : {}) });
    const exchanges: Exchange[] = [], pages: string[] = [], errors: PageScanResult['errors'] = [];
    try {
        const ctx = await browser.newContext({ ignoreHTTPSErrors: !!o.ignoreHttpsErrors });
        const pending: Array<Promise<void>> = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ctx.on('response', (res: any) => {
            pending.push((async () => {
                try {
                    const req = res.request();
                    const url: string = res.url();
                    if (!/^https?:/i.test(url)) return;
                    const rsArr: HarHeader[] = await res.headersArray();
                    const rq: Record<string, string> = await req.allHeaders();
                    const rs = join(rsArr);
                    const ct = rs.headers['content-type'] ?? '';
                    let body: string | undefined;
                    const redirect = res.status() >= 300 && res.status() < 400;
                    if (!redirect && TEXT.test(ct)) { try { const b: Buffer = await res.body(); body = b.length <= BODY_MAX ? b.toString('utf8') : b.subarray(0, BODY_MAX).toString('utf8'); } catch { /* gone */ } }
                    exchanges.push({ url, method: req.method(), status: res.status(), requestHeaders: rq, responseHeaders: rs.headers, setCookies: rs.cookies, ...(req.postData() ? { requestBody: String(req.postData()).slice(0, 20_000) } : {}), ...(body !== undefined ? { body } : {}), source: 'page scan' });
                } catch { /* the page closed */ }
            })());
        });
        const page = await ctx.newPage();
        const seen = new Set<string>(), queue = [start.toString().split('#')[0]];
        while (queue.length && pages.length < max && !o.signal?.aborted) {
            const u = queue.shift()!;
            if (seen.has(u)) continue;
            seen.add(u);
            o.onPage?.(u, pages.length + 1);
            try {
                await page.goto(u, { waitUntil: 'load', timeout: o.timeoutMs ?? 30_000 });
                await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
                pages.push(page.url());
                const links: string[] = await page.$$eval('a[href]', (as: Array<{ href: string }>) => as.map((a) => a.href));
                for (const l of links) {
                    try {
                        const x = new URL(l);
                        // The same site, a page (not a download or a sign-out link).
                        if (x.origin !== start.origin || /\.(pdf|zip|png|jpe?g|gif|svg|ico|css|js|woff2?|mp4|xlsx?|docx?)$/i.test(x.pathname) || /log-?out|sign-?out/i.test(x.pathname)) continue;
                        const k = `${x.origin}${x.pathname}${x.search}`;
                        if (!seen.has(k) && !queue.includes(k)) queue.push(k);
                    } catch { /* not an address */ }
                }
            } catch (e) { errors.push({ url: u, error: (e as Error).message.split('\n')[0] }); }
        }
        await Promise.all(pending);
        if (o.probeCors && !o.signal?.aborted) {
            // One GET per site with a made-up origin: does the answer trust it?
            const origins = [...new Set(exchanges.map((e) => originOf(e.url)))].slice(0, 20);
            for (const or of origins) {
                const sample = exchanges.find((e) => originOf(e.url) === or && /json/i.test(e.responseHeaders['content-type'] ?? '')) ?? exchanges.find((e) => originOf(e.url) === or);
                if (!sample) continue;
                try {
                    const probe = 'https://cors-probe.invalid';
                    const r = await ctx.request.get(sample.url, { headers: { Origin: probe }, maxRedirects: 0, timeout: 15_000 });
                    const h: HarHeader[] = r.headersArray();
                    const rs = join(h);
                    exchanges.push({ url: sample.url, method: 'GET', status: r.status(), requestHeaders: { origin: probe }, responseHeaders: rs.headers, setCookies: [], source: 'CORS probe' });
                } catch (e) { errors.push({ url: sample.url, error: `CORS probe: ${(e as Error).message.split('\n')[0]}` }); }
            }
        }
    } finally { await browser.close().catch(() => undefined); }
    return { exchanges, pages, errors };
}
