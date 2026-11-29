import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { attribute, closeShared, CoverageRecorder, inspectorSocket, linesRun, Slice, testsForFiles } from '../src/coverage/appCoverage';

test('lines that ran, from V8 function ranges (inner ranges with count 0 did not run)', () => {
    const src = 'function a(x) {\n  if (x) {\n    return 1;\n  }\n  return 2;\n}\nfunction b() {\n  return 3;\n}\na(0);\n';
    const iIf = src.indexOf('{\n    return 1'), iIfEnd = src.indexOf('}\n  return 2') + 1;
    const fns = [
        { functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: src.length, count: 1 }] },
        { functionName: 'a', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: src.indexOf('function b'), count: 1 }, { startOffset: iIf, endOffset: iIfEnd, count: 0 }] },
        { functionName: 'b', isBlockCoverage: true, ranges: [{ startOffset: src.indexOf('function b'), endOffset: src.indexOf('a(0)'), count: 0 }] },
    ];
    const { ran, known } = linesRun(src, fns);
    // Line 4 is the if-block's closing brace: part of the block that did not run.
    assert.deepEqual([...ran].sort((x, y) => x - y), [1, 2, 5, 6]);
    assert.deepEqual([...known].sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('slices of time go to the scenario running then; the tests that run a file', () => {
    const t0 = 1_000_000;
    const slices: Slice[] = [
        { at: t0 + 100, files: { 'src/cart.js': [3, 4] } },
        { at: t0 + 1100, files: { 'src/cart.js': [5], 'src/price.js': [2] } },
        { at: t0 + 2600, files: { 'src/orders.js': [10] } },
        { at: t0 + 9000, files: { 'src/cron.js': [1] } },
    ];
    const times = [{ name: 'Add to cart', feature: 'Cart', start: t0, end: t0 + 1500, status: 'passed' }, { name: 'Place order', feature: 'Orders', start: t0 + 2000, end: t0 + 3000, status: 'failed' }];
    const r = attribute(slices, times, { 'src/cart.js': [3, 4, 5, 6], 'src/price.js': [2, 3], 'src/orders.js': [10, 11], 'src/unused.js': [1, 2] });
    assert.deepEqual(r.scenarios[0].files, { 'src/cart.js': [3, 4, 5], 'src/price.js': [2] });
    assert.deepEqual(r.scenarios[1].files, { 'src/orders.js': [10] });
    assert.equal(r.outside, 1, 'code that ran outside the scenarios (a timer) is not given to one');
    const unused = r.files.find((f) => f.file === 'src/unused.js')!;
    assert.deepEqual([unused.ran, unused.percent], [0, 0]);
    assert.deepEqual(r.files.find((f) => f.file === 'src/cart.js')!.scenarios, ['Add to cart']);
    assert.equal(r.total.known, 10);
    assert.deepEqual(testsForFiles([r], ['cart.js']).map((x) => x.name), ['Add to cart']);
    assert.deepEqual(testsForFiles([r], ['./src/orders.js', 'src/nothing.js']).map((x) => [x.name, x.files]), [['Place order', ['src/orders.js']]]);
});

test('a real Node.js application with its inspector open: what each request ran', { timeout: 60_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-cov-'));
    fs.writeFileSync(path.join(dir, 'price.js'), "exports.total = (items) => {\n  let t = 0;\n  for (const i of items) t += i.price * i.qty;\n  return Math.round(t * 100) / 100;\n};\nexports.discount = (t, code) => {\n  if (code === 'TEN') return t * 0.9;\n  return t;\n};\n");
    fs.writeFileSync(path.join(dir, 'app.js'), "const http = require('http');\nconst price = require('./price');\nhttp.createServer((q, r) => {\n  if (q.url === '/cart') {\n    r.end(String(price.total([{ price: 2, qty: 3 }])));\n    return;\n  }\n  if (q.url === '/discount') {\n    r.end(String(price.discount(10, 'TEN')));\n    return;\n  }\n  r.end('home');\n}).listen(0, '127.0.0.1', function () { console.log('PORT ' + this.address().port); });\n");
    const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', path.join(dir, 'app.js')], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        const { port, inspector } = await new Promise<{ port: number; inspector: string }>((resolve, reject) => {
            let out = '', err = '';
            const t = setTimeout(() => reject(new Error(`no start: ${out} ${err}`)), 15_000);
            const check = () => { const p = /PORT (\d+)/.exec(out), i = /(ws:\/\/127\.0\.0\.1:\d+\/[\w-]+)/.exec(err); if (p && i) { clearTimeout(t); resolve({ port: Number(p[1]), inspector: i[1] }); } };
            child.stdout.on('data', (d) => { out += d; check(); });
            child.stderr.on('data', (d) => { err += d; check(); });
        });
        // The inspector found from its http address too.
        const http = inspector.replace(/^ws:\/\/([^/]+)\/.*$/, 'http://$1');
        assert.equal(await inspectorSocket(http), inspector);
        const rec = new CoverageRecorder(inspector, { appRoot: dir, include: [dir], intervalMs: 100 });
        await rec.start();
        rec.poll();
        const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`).then((r) => r.text());
        const t1 = Date.now();
        assert.equal(await get('/cart'), '6');
        await rec.take();
        const t2 = Date.now();
        await new Promise((r) => setTimeout(r, 200));
        const t3 = Date.now();
        assert.equal(await get('/discount'), '9');
        await rec.take();
        const t4 = Date.now();
        const res = await rec.stop();
        assert.deepEqual(rec.errors, []);
        const r = attribute(res.slices, [{ name: 'Cart total', feature: 'Shop', start: t1, end: t2, status: 'passed' }, { name: 'Discount code', feature: 'Shop', start: t3, end: t4, status: 'passed' }], res.known);
        const cart = r.scenarios[0].files, disc = r.scenarios[1].files;
        assert.deepEqual(cart['price.js'], [1, 2, 3, 4, 5], JSON.stringify(res.slices));
        assert.ok(cart['app.js'].includes(5) && !cart['app.js'].includes(9), 'the /cart branch, not the /discount one');
        assert.deepEqual(disc['price.js'], [6, 7, 9], 'line 8 (no code) did not run');
        assert.ok(disc['app.js'].includes(9) && !disc['app.js'].includes(5));
        const priceFile = r.files.find((f) => f.file === 'price.js')!;
        assert.deepEqual(priceFile.scenarios, ['Cart total', 'Discount code']);
        assert.ok(priceFile.knownLines.includes(8) && !priceFile.lines.includes(8), 'line 8 (no discount) never ran');
        assert.match(res.sources['price.js'], /exports\.discount/);
        assert.deepEqual(testsForFiles([r], ['price.js']).map((x) => x.name), ['Cart total', 'Discount code']);
    } finally { closeShared(); child.kill(); }
});
