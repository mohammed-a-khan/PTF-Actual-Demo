import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** A tiny PNG whose bytes say which file it is. */
const png = (tag: string) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(tag)]);

test('the logo follows the theme: logo.png (white) for dark, logo-light.png for light, logo.png when there is no light one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logo-'));
    const { createServer } = await import('../src/server/server');
    const s = createServer({ repoRoot: dir, userName: 'T', token: 'tk' } as Parameters<typeof createServer>[0]);
    const get = (theme?: string) => s.app.inject({ method: 'GET', url: `/api/branding/logo${theme ? `?theme=${theme}` : ''}`, headers: { authorization: 'Bearer tk' } });
    try {
        assert.equal((await get('light')).statusCode, 204, 'no logo: the CS mark');
        fs.writeFileSync(path.join(dir, 'logo.png'), png('white'));
        let r = await get('light');
        assert.deepEqual([r.statusCode, r.rawPayload.subarray(8).toString(), r.headers['x-logo-variant']], [200, 'white', 'dark'], 'no light logo: logo.png, said to be the dark one (the page backs it)');
        fs.writeFileSync(path.join(dir, 'logo-light.png'), png('colour'));
        r = await get('light');
        assert.deepEqual([r.rawPayload.subarray(8).toString(), r.headers['x-logo-variant']], ['colour', 'light']);
        for (const t of ['dark', undefined]) { r = await get(t); assert.deepEqual([r.rawPayload.subarray(8).toString(), r.headers['x-logo-variant']], ['white', 'dark']); }
        fs.writeFileSync(path.join(dir, 'logo-light.png'), 'not a png');
        assert.equal((await get('light')).rawPayload.subarray(8).toString(), 'white', 'a damaged light logo: logo.png instead');
    } finally { await s.app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
