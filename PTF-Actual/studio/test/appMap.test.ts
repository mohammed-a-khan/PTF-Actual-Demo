import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { crawlApp, planText, sampleValue, screenPattern, testedPatterns, testIdeas } from '../src/explore/appMap';
import { TEMPLATES } from '../src/agents/missions';
import { isReadOnlyCall } from '../src/agents/tools';

test('screens of the same kind are one screen', () => {
    assert.equal(screenPattern('https://a.example/orders/17?tab=2&x=1'), '/orders/:id?tab&x');
    assert.equal(screenPattern('https://a.example/u/3f2b1c9e-8a4d-4b1e-9c2d-1a2b3c4d5e6f/edit'), '/u/:id/edit');
    assert.equal(screenPattern('https://a.example/'), '/');
    assert.deepEqual([...testedPatterns([{ url: 'https://a.example/orders/5', contentType: 'text/html' }, { url: 'https://a.example/api/x', contentType: 'application/json' }, { url: 'https://b.example/', contentType: 'text/html' }], 'https://a.example')], ['/orders/:id']);
    assert.equal(sampleValue({ name: 'email', label: 'E-mail', type: 'email', required: true }), 'test.user@example.com');
    assert.equal(sampleValue({ name: 'first_name', label: 'First name', type: 'text', required: true }), 'Ana');
    assert.equal(sampleValue({ name: 'country', label: 'Country', type: 'select', required: false, options: ['Choose…', 'France'] }), 'France');
});

/** A small application: a home, a product list with details, a search, a sign-in form and a contact form outside a <form>. */
function labApp() {
    const page = (t: string, b: string) => `<!doctype html><html><head><title>${t}</title></head><body><nav><a href="/">Home</a> <a href="/products">Products</a> <a href="/login">Sign in</a> <a href="/contact">Contact</a> <a href="/logout">Sign out</a> <a href="/brochure.pdf">Brochure</a></nav>${b}</body></html>`;
    const hits: string[] = [];
    const s = http.createServer((q, r) => {
        hits.push(q.url!);
        const u = new URL(q.url!, 'http://x');
        const html = (t: string, b: string) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end(page(t, b)); };
        if (u.pathname === '/') return html('Lab shop', '<h1>Welcome</h1>');
        if (u.pathname === '/products') return html('Products', `<h1>Products</h1>${[1, 2, 3, 4].map((i) => `<a href="/products/${i}">Item ${i}</a>`).join(' ')}<form role="search" action="/search"><input type="search" name="q" aria-label="Search products"><button>Search</button></form>`);
        if (/^\/products\/\d+$/.test(u.pathname)) return html('Item', `<h1>Item ${u.pathname.split('/')[2]}</h1>`);
        if (u.pathname === '/search') return html('Search', '<h1>Results</h1>');
        if (u.pathname === '/login') return html('Sign in', '<h1>Sign in</h1><form method="post" action="/session"><label for="e">E-mail</label><input id="e" name="email" type="email" required><label for="p">Password</label><input id="p" name="password" type="password" required><button type="submit">Sign in</button></form>');
        if (u.pathname === '/contact') return html('Contact', '<h1>Contact us</h1><input name="full_name" aria-label="Your name" required maxlength="50"><textarea name="message" aria-label="Message"></textarea><button>Send message</button>');
        r.writeHead(404); r.end();
    });
    return { s, hits };
}

test('the map of an application: screens, forms and fields, same-kind screens grouped, sign-out and files not opened; ideas for what is not tested', { timeout: 90_000 }, async (t) => {
    let pw: unknown;
    try { pw = require('playwright'); } catch { t.skip('Playwright is not installed'); return; }
    const { s, hits } = labApp();
    const port = await new Promise<number>((res) => s.listen(0, '127.0.0.1', () => res((s.address() as { port: number }).port)));
    try {
        const r = await crawlApp(pw, { url: `http://127.0.0.1:${port}/`, maxPages: 30, perPattern: 2 });
        const pats = r.screens.map((x) => x.pattern).sort();
        // Forms are never sent while mapping: the search results page is not opened.
        assert.deepEqual(pats, ['/', '/contact', '/login', '/products', '/products/:id'].sort());
        assert.ok(!hits.some((h) => h.startsWith('/search') || h.startsWith('/session')));
        assert.ok(!hits.includes('/logout') && !hits.includes('/brochure.pdf'), 'sign-out and files are not opened');
        assert.equal(hits.filter((h) => /^\/products\/\d+$/.test(h)).length, 2, 'two of the same kind at most');
        const login = r.screens.find((x) => x.pattern === '/login')!;
        assert.deepEqual(login.forms[0].fields.map((f) => [f.label, f.type, f.required]), [['E-mail', 'email', true], ['Password', 'password', true]]);
        assert.equal(login.forms[0].password, true);
        assert.equal(login.forms[0].submit, 'Sign in');
        const contact = r.screens.find((x) => x.pattern === '/contact')!;
        assert.equal(contact.forms[0].method, 'js', 'fields outside a form: the page\'s form');
        assert.equal(contact.forms[0].submit, 'Send message');
        assert.equal(contact.forms[0].fields[0].maxLength, 50);
        assert.equal(r.screens.find((x) => x.pattern === '/products')!.forms[0].search, true);

        // The home and the product list are opened by the tests.
        const tested = testedPatterns([{ url: `http://127.0.0.1:${port}/`, contentType: 'text/html' }, { url: `http://127.0.0.1:${port}/products`, contentType: 'text/html' }], `http://127.0.0.1:${port}`);
        for (const x of r.screens) x.tested = tested.has(x.pattern);
        const ideas = testIdeas(r.screens);
        assert.ok(ideas.every((i) => !['/', '/products'].includes(i.screen)), 'no ideas for tested screens');
        assert.equal(ideas[0].risk, 'high');
        const titles = ideas.map((i) => i.title);
        for (const want of ['Sign in with valid values', 'Sign-in with a wrong password is refused', 'Sign in: E-mail is required', 'Sign in: a wrong E-mail is refused', 'Send the Contact us form with valid values', 'Contact us: Your name is required', 'Contact us: Your name stops at 50 characters']) assert.ok(titles.includes(want), `${want} in ${titles.join(' | ')}`);
        const valid = ideas.find((i) => i.title === 'Sign in with valid values')!;
        assert.deepEqual(valid.steps, ['Open /login', 'Enter "test.user@example.com" in E-mail', 'Enter "<a valid password from the secret store>" in Password', 'Press Sign in', 'The signed-in home screen is shown']);
        assert.ok(ideas.some((i) => i.screen === '/products/:id' && i.risk === 'medium'));
        const plan = planText('the lab shop', ideas.slice(0, 2));
        assert.match(plan, /^Test plan for the lab shop/);
        assert.match(plan, /1\. \[high\] /);
    } finally { await new Promise<void>((res) => s.close(() => res())); }
});

test('the explore-and-automate mission: proved by running the features it wrote; the map is a read for agents', () => {
    const m = TEMPLATES.find((x) => x.key === 'automate-app')!;
    assert.ok(m && m.writes);
    const ctx = (changed: string[], inputs: Record<string, string> = { project: 'shop', env: 'qa', plan: '1. [high] Sign in' }) => ({ inputs, changedFiles: changed } as never);
    assert.equal(m.verify(ctx([]), {} as never).kind, 'fail');
    const v = m.verify(ctx(['test/shop/features/signin.feature', 'test/shop/pages/SignInPage.ts']), {} as never) as { kind: string; request: { features: string[]; project: string; env: string } };
    assert.equal(v.kind, 'tests');
    assert.deepEqual(v.request.features, ['test/shop/features/signin.feature']);
    assert.match(m.goal(ctx([])), /already approved: automate them/);
    assert.match(m.goal(ctx([], { project: 'shop', env: 'qa' })), /studio_call POST \/api\/explore\/map/);
    assert.equal(isReadOnlyCall('POST', '/api/explore/map', {}), true);
});
