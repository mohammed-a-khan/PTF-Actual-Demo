import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as ts from 'typescript';
import { convertScript } from '../src/recorder/convert';
import { browserPathFromActions, browserPathFromPages } from '../src/load/browserFromRecording';
import { validBrowserPath } from '../src/load/browserPath';

const SCRIPT = `import { test, expect } from '@playwright/test';
test('test', async ({ page }) => {
  await page.goto('https://shop.example.test/login');
  await page.getByLabel('User name').fill('buyer1');
  await page.getByLabel('Password').fill('secret');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Welcome')).toBeVisible();
  await page.getByRole('link', { name: 'Products' }).click();
  await page.locator('#frame').contentFrame().getByRole('button', { name: 'Add' }).click();
  const total = await page.getByTestId('total').textContent();
  await expect(page.getByTestId('cart-count')).toHaveText('1');
});
`;

test('a recording becomes a browser path: the start page, sign-in once per user, steps every iteration, frames entered, what cannot be replayed listed', () => {
    const conv = convertScript(ts, SCRIPT);
    const signedIn = conv.actions.findIndex((a) => a.kind === 'expectVisible');
    const made = browserPathFromActions('Buy a product', conv.actions, { signInUntil: signedIn });
    const p = validBrowserPath(made.path);
    assert.equal(p.startUrl, 'https://shop.example.test/login');
    assert.deepEqual(p.signIn.map((a) => a.type), ['fill', 'fill', 'click', 'assertion'], 'the sign-in steps, up to the "signed in" check');
    assert.equal(p.signIn[2].selector, 'internal:role=button[name="Sign in"i]', 'the recorder\'s own selector');
    assert.deepEqual(p.actions.map((a) => a.type), ['click', 'click', 'assertion']);
    assert.match(p.actions[1].selector!, /^#frame >> internal:control=enter-frame >> internal:role=button\[name="Add"i\]$/, 'a step inside a frame');
    assert.deepEqual([p.actions[2].assertionType, p.actions[2].expectedValue], ['text', '1']);
    assert.equal(made.skipped.length, 1);
    assert.match(made.skipped[0], /remembered for later steps/);
    assert.ok(made.steps.some((x) => x.skipped), 'listed, crossed out in the preview');
    // No sign-in chosen: every step on every iteration.
    assert.equal(browserPathFromActions('x', conv.actions).path.signIn.length, 0);
    assert.throws(() => browserPathFromActions('x', conv.actions.filter((a) => a.kind !== 'goto')), /opens no page/);
});

test('pages to visit: the first one is the start page, the others are opened in turn (relative ones on the same site)', () => {
    const made = browserPathFromPages('Browse', ['https://shop.example.test/', '/products', '', 'https://shop.example.test/cart?x=1']);
    const p = validBrowserPath(made.path);
    assert.equal(p.startUrl, 'https://shop.example.test/');
    assert.deepEqual(p.actions.map((a) => [a.type, a.url, a.description]), [['navigate', 'https://shop.example.test/products', 'Open /products'], ['navigate', 'https://shop.example.test/cart?x=1', 'Open /cart?x=1']]);
    assert.throws(() => browserPathFromPages('x', ['/products']), /full address/);
    assert.throws(() => browserPathFromPages('x', ['  ']), /at least one/);
    assert.throws(() => browserPathFromPages('x', ['https://a.test/', 'javascript:alert(1)']), /Not a web page/);
});

test('Web Vitals are rows of their own, not requests: the totals count only the page steps', async () => {
    const { RunMetrics } = await import('../src/load/metrics');
    const m = new RunMetrics(0);
    m.record('a0', 'Open /products', 120, null, 100, 1);
    m.record('cwv:lcp:Open /products', 'Web vitals › LCP', 900, null, 200, 1);
    m.record('p1:cwv:cls:Open /', 'Web vitals › CLS ×1000', 50, null, 300, 1);
    m.finish();
    assert.equal(m.all.count, 1, 'only the page step');
    assert.equal(m.timeline[0].requests, 1);
    assert.deepEqual(m.transactions(1).map((t) => [t.id, t.count]), [['a0', 1], ['cwv:lcp:Open /products', 1], ['p1:cwv:cls:Open /', 1]], 'each still a row with its values');
});
