import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as ts from 'typescript';
import { parsePageObjects } from '../src/framework/code';
import { proposeEdit } from '../src/quality/healing';
import { guessFingerprint, homeScreen, locatorsFor, mapDiff, probePageObjects, selectorOf, similarity, totalsOf, type Baseline } from '../src/explore/uiChanges';
import type { MapScreen } from '../src/explore/appMap';

const screen = (pattern: string, o: Partial<MapScreen> = {}): MapScreen => ({ pattern, urls: [`http://x${pattern}`], title: 'Shop', headings: [], forms: [], buttons: [], links: 0, tested: false, ...o });

test('the screens: added, gone, and fields, buttons, headings changed', () => {
    const before = [
        screen('/'), screen('/old'),
        screen('/signup', { headings: ['Sign up'], buttons: ['Create account'], forms: [{ action: '', method: 'post', submit: 'Create account', password: true, search: false, fields: [
            { name: 'email', label: 'Email', type: 'email', required: true }, { name: 'phone', label: 'Phone', type: 'text', required: false }, { name: 'pw', label: 'Password', type: 'password', required: true }] }] }),
    ];
    const after = [
        screen('/'), screen('/new', { buttons: ['Go'] }),
        screen('/signup', { headings: ['Create your account'], buttons: ['Sign up', 'Cancel'], forms: [{ action: '', method: 'post', submit: 'Sign up', password: true, search: false, fields: [
            { name: 'email', label: 'Email address', type: 'email', required: true }, { name: 'pw', label: 'Password', type: 'password', required: true }, { name: 'terms', label: 'I agree', type: 'checkbox', required: true }] }] }),
    ];
    const d = mapDiff(before, after);
    assert.deepEqual(d.map((x) => [x.change, x.pattern]), [['removed', '/old'], ['changed', '/signup'], ['added', '/new']]);
    const s = d[1];
    assert.deepEqual(s.fields.map((f) => [f.change, f.field]), [['changed', 'email'], ['added', 'terms'], ['removed', 'phone']]);
    assert.equal(s.fields[0].before, 'Email · email · required');
    assert.equal(s.fields[0].after, 'Email address · email · required');
    assert.deepEqual([s.buttonsAdded, s.buttonsRemoved], [['Sign up', 'Cancel'], ['Create account']]);
    assert.deepEqual([s.headingsBefore, s.headingsAfter], [['Sign up'], ['Create your account']]);
    assert.deepEqual(mapDiff(before, before), []);
});

test('locators: page-object options to selectors and back; fingerprints compared', () => {
    assert.equal(selectorOf({ prop: 'a', testId: 'save' }), '[data-testid="save"]');
    assert.equal(selectorOf({ prop: 'a', role: 'button[name="Save"]' }), 'role=button[name="Save"]');
    assert.equal(selectorOf({ prop: 'a', xpath: '//h1' }), 'xpath=//h1');
    assert.equal(selectorOf({ prop: 'a' }), null);
    assert.deepEqual(guessFingerprint({ prop: 'p', css: 'nav a[href="/products"]', description: 'Products link' }), { tag: 'a', href: '/products', name: 'Products link' });
    assert.deepEqual(locatorsFor({ tag: 'button', role: 'button', name: 'Save', text: 'Save', id: 'ember1234', testId: 'save' }).map((l) => l.key), ['testId', 'role', 'text'], 'generated ids are skipped');
    assert.equal(locatorsFor({ tag: 'button', role: 'button', name: 'Pay "now"' })[0].value, 'button[name="Pay \\"now\\""s]');
    const old = { tag: 'a', role: 'link', name: 'Products', text: 'Products', href: '/products' };
    assert.ok(similarity(old, { tag: 'a', role: 'link', name: 'Products', text: 'Products', href: '/catalog' }) > 0.7);
    assert.ok(similarity(old, { tag: 'a', role: 'link', name: 'Help', text: 'Help', href: '/help' }) < 0.4);
    assert.equal(homeScreen({ u1: { a: 1, b: 0 }, u2: { a: 1, b: 1 } }), 'u2');
    assert.equal(homeScreen({ u1: { a: 1 }, u2: { a: 1 } }, 'u2'), 'u2', 'the baseline screen when it finds as many');
    assert.equal(homeScreen({ u1: { a: 0 } }, 'u9'), 'u9');
});

// A small application whose next build changes its screen.
const V1 = `<html><head><title>Shop</title></head><body><nav><a href="/products">Products</a></nav><h1>Shop</h1>
<button id="save-btn" data-testid="save">Save</button><input name="email" placeholder="Email"></body></html>`;
const V2 = `<html><head><title>Shop</title></head><body><header><a class="menu" href="/catalog">Products</a> <a href="/help">Help</a></header><h1>Our shop</h1>
<button id="save-button" data-testid="save">Save</button><input name="emailAddress" placeholder="Email"><p>Cart</p><p>Cart</p></body></html>`;
const PAGE = `import { CSBasePage, CSPage, CSGetElement } from '@x/core';
@CSPage('shop-home')
export class ShopHomePage extends CSBasePage {
    @CSGetElement({ css: 'nav a[href="/products"]', description: 'Products link' })
    public productsLink!: any;
    @CSGetElement({ css: 'h1', description: 'Page heading' })
    public heading!: any;
    @CSGetElement({ id: 'save-btn', description: 'Save button' })
    public save!: any;
    @CSGetElement({ css: 'input[name="email"]', description: 'Email field' })
    public email!: any;
    @CSGetElement({ css: '#help-link', description: 'Help link' })
    public help!: any;
}
@CSPage('elsewhere')
export class ElsewherePage extends CSBasePage {
    @CSGetElement({ css: '#nothing-here', description: 'Report button' })
    public report!: any;
}`;

test('page objects in a real browser: the next build moves things; new locators are proposed, checked to find one element, and edit the page object', { timeout: 120_000 }, async () => {
    let html = V1;
    const srv = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(html); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
    const pw = require('playwright');
    try {
        const pages = parsePageObjects(ts, PAGE, 'test/shop/pages/Shop.ts');
        assert.deepEqual(pages.map((p) => p.className), ['ShopHomePage', 'ElsewherePage']);
        const first = await probePageObjects(pw, { urls: [url], pages, baseline: null });
        const home = first.pages[0];
        assert.equal(home.url, url);
        assert.deepEqual(home.elements.map((e) => [e.prop, e.status]), [['productsLink', 'ok'], ['heading', 'ok'], ['save', 'ok'], ['email', 'ok'], ['help', 'missing']]);
        assert.match(home.elements[4].note ?? '', /Never found before, and nothing on the screen looks like it/);
        assert.equal(first.pages[1].notFound, true);
        assert.ok(first.baseline.pages.ShopHomePage.elements.save.testId === 'save');

        html = V2;
        const second = await probePageObjects(pw, { urls: [url], pages, baseline: JSON.parse(JSON.stringify(first.baseline)) as Baseline });
        const els = Object.fromEntries(second.pages[0].elements.map((e) => [e.prop, e]));
        assert.equal(els.heading.status, 'changed');
        assert.deepEqual(els.heading.changes, ['text: "Shop" → "Our shop"', 'accessible name: "Shop" → "Our shop"']);
        assert.equal(els.productsLink.status, 'missing');
        assert.deepEqual([els.productsLink.proposal?.key, els.productsLink.proposal?.value, els.productsLink.proposal?.weak], ['role', 'link[name="Products"s]', false]);
        assert.deepEqual([els.save.proposal?.key, els.save.proposal?.value], ['testId', 'save']);
        assert.deepEqual([els.email.proposal?.key, els.email.proposal?.value], ['role', 'textbox[name="Email"s]']);
        // Never found before: matched by its description, a weaker guess.
        assert.deepEqual([els.help.proposal?.key, els.help.proposal?.value, els.help.proposal?.weak], ['role', 'link[name="Help"s]', true]);
        assert.ok(els.help.proposal!.confidence < els.save.proposal!.confidence);
        const t = totalsOf(second.pages);
        assert.deepEqual([t.ok, t.changed, t.missing, t.proposals], [0, 1, 5, 4]);
        // Applying a proposal edits the decorator only.
        const e = proposeEdit(ts, PAGE, 'ShopHomePage', 'save', `${els.save.proposal!.key}:${els.save.proposal!.value}`)!;
        assert.match(e.text, /@CSGetElement\(\{ testId: 'save', description: 'Save button' \}\)/);
        // The baseline is what each element is now: the proposed element for what moved.
        assert.equal(second.baseline.pages.ShopHomePage.elements.productsLink.href, '/catalog');
        // With the new locators applied, the next check finds everything as it is (no "changed" for what was fixed).
        const fixed = parsePageObjects(ts, ['productsLink', 'save', 'email', 'help'].reduce((t, prop) => { const x = els[prop].proposal!; return proposeEdit(ts, t, 'ShopHomePage', prop, `${x.key}:${x.value}`)!.text; }, PAGE), 'test/shop/pages/Shop.ts');
        const third = await probePageObjects(pw, { urls: [url], pages: fixed, baseline: second.baseline });
        assert.deepEqual(third.pages[0].elements.map((e) => [e.prop, e.status]), [['productsLink', 'ok'], ['heading', 'ok'], ['save', 'ok'], ['email', 'ok'], ['help', 'ok']]);
    } finally { srv.close(); }
});
