/** Data protection (DLP) and full activity recording for agent conversations: both extra features, off by default. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyDataProtectionPolicy, DEFAULT_DATA_PROTECTION, detect, DlpVault, pathsIn, protect, protectedMatch, readDataProtection, stripInvisible } from '../src/agents/dlp';
import { AgentRecorder, otelEndpointProblem, otelEnv, readRecorder } from '../src/agents/recorder';

const ALL = { secret: true, financial: true, personal: true, network: true, custom: true };
const kinds = (t: string, o: { customTerms?: string[]; internalDomains?: string[]; knownSecrets?: string[] } = {}) =>
    detect(t, ALL, { knownSecrets: o.knownSecrets ?? [], customTerms: o.customTerms ?? [], internalDomains: o.internalDomains ?? [] }).map((f) => `${f.kind}=${f.value}`);

test('detectors: secrets, check-digit-validated financial identifiers, personal data, internal hosts and addresses, own terms', () => {
    const gh = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
    assert.ok(kinds(`token: ${gh}`).includes(`github-token=${gh}`));
    assert.ok(kinds('Server=db1;Database=orders;User Id=qa;Password=Pa55word!;').some((k) => k.endsWith('=Pa55word!')), 'connection-string password');
    assert.ok(kinds('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abcdefghijklmnop').some((k) => k.startsWith('bearer-token=') || k.startsWith('jwt=')));
    assert.ok(kinds('postgres://qa:Secr3tPw@db.example.com/x').some((k) => k.endsWith('=Secr3tPw')), 'a password inside a URL');
    // Card numbers: only Luhn-valid ones; IBAN by MOD 97; ISIN by its check digit; routing numbers next to a routing word.
    assert.ok(kinds('card 4111 1111 1111 1111 exp').includes('card-number=4111 1111 1111 1111'));
    assert.deepEqual(kinds('order 4111111111111112 total'), [], 'a 16-digit number failing Luhn is not a card');
    assert.ok(kinds('pay to GB82 WEST 1234 5698 7654 32 today').some((k) => k.startsWith('iban=GB82')));
    assert.deepEqual(kinds('GB82WEST12345698765431').filter((k) => k.startsWith('iban')), [], 'wrong IBAN check digits');
    assert.ok(kinds('security US0378331005 traded').includes('isin=US0378331005'));
    assert.ok(kinds('ABA routing number: 021000021').includes('routing-number=021000021'));
    assert.deepEqual(kinds('order id 021000021').filter((k) => k.startsWith('routing')), [], 'nine digits without a routing word are not flagged');
    assert.ok(kinds('mail jane.doe@contoso-bank.com now').includes('email=jane.doe@contoso-bank.com'));
    assert.deepEqual(kinds('user@example.com and qa@test'), [], 'documentation domains are not data');
    assert.ok(kinds('call +44 20 7946 0958 or (212) 555-0100').length === 2);
    assert.ok(kinds('ssn 123-45-6789').includes('us-ssn=123-45-6789'));
    assert.ok(kinds('GET https://orders.svc.internal/api and api.payments.lan').filter((k) => k.startsWith('internal-host')).length === 2);
    assert.ok(kinds('see gw01.ops.acmebank.net', { internalDomains: ['acmebank.net'] }).includes('internal-host=gw01.ops.acmebank.net'));
    assert.deepEqual(kinds('public 8.8.8.8 private 10.20.30.40 and 192.168.1.5').filter((k) => k.startsWith('private-ip')), ['private-ip=10.20.30.40', 'private-ip=192.168.1.5']);
    assert.ok(kinds('The Project Falcon rollout', { customTerms: ['project falcon'] }).includes('custom-term=Project Falcon'));
    assert.ok(kinds('known value XyZ-123-secret here', { knownSecrets: ['XyZ-123-secret'] }).includes('known-secret=XyZ-123-secret'));
});

test('found in a real run: a password written in prose, and hosts with an internal label in the middle (each distinct value counted once)', () => {
    assert.deepEqual(kinds('Check the DB password Sup3rS3cretLabPw! on orders.internal.labcorp.test card 4111111111111111'),
        ['password-in-text=Sup3rS3cretLabPw!', 'internal-host=orders.internal.labcorp.test', 'card-number=4111111111111111']);
    assert.ok(kinds('reach a.b.corp.contoso.com').includes('internal-host=a.b.corp.contoso.com'));
    assert.deepEqual(kinds('the password field must be filled; password: changeme; token: ${TOKEN}; secret.yaml; config.internal.json; www.github.com'), []);
    const r = protect('pw: Password=Hunter2xx; again Password=Hunter2xx;', { ...DEFAULT_DATA_PROTECTION, enabled: true }, new DlpVault(), []);
    assert.equal(r.findings.reduce((n, f) => n + f.count, 0), 1, 'the same value twice is one finding');
    const v = new DlpVault();
    const once = protect('the DB password Sup3rS3cretLabPw! on orders.svc.internal', { ...DEFAULT_DATA_PROTECTION, enabled: true }, v, []);
    const twice = protect(once.text, { ...DEFAULT_DATA_PROTECTION, enabled: true }, v, []);
    assert.equal(twice.total, 0, 'a checked text checked again finds nothing (placeholders are not values)');
    assert.equal(twice.text, 'the DB password «SECRET_1» on «HOST_1»');
});

test('detectors stay quiet on ordinary test-automation text', () => {
    const fixture = [
        "await page.locator('#password').fill(config.get('APP_PASSWORD'));",
        'commit 3f5e2a9c8b7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f',
        'Scenario: Customer views order 1234567 on 2026-12-04 at 10:15:00',
        "const id = '550e8400-e29b-41d4-a716-446655440000';",
        'version 1.2.3.4 of the build, port 8080',
    ].join('\n');
    assert.deepEqual(kinds(fixture), []);
});

test('placeholders: the same value keeps its placeholder; secrets never come back, other values only on request', () => {
    const v = new DlpVault();
    const s = { ...DEFAULT_DATA_PROTECTION, enabled: true };
    const r1 = protect('host orders.svc.internal pw: Password=Hunter2xx; mail a.b@bank-mail.com', s, v, []);
    const r2 = protect('again orders.svc.internal', s, v, []);
    assert.match(r1.text, /host «HOST_1» pw: Password=«SECRET_1»; mail «EMAIL_1»/);
    assert.equal(r2.text, 'again «HOST_1»');
    assert.equal(v.reveal('open «HOST_1» with «SECRET_1» for «EMAIL_1» and «HOST_9»'), 'open orders.svc.internal with «SECRET_1» for a.b@bank-mail.com and «HOST_9»');
    // Modes: block flags (nothing replaced); warn keeps the text; both report what was found.
    const b = protect('Password=Hunter2xx;', s, new DlpVault(), [], 'block');
    assert.equal(b.blocked, true);
    const w = protect('Password=Hunter2xx;', s, new DlpVault(), [], 'warn');
    assert.equal(w.text, 'Password=Hunter2xx;');
    assert.equal(w.total, 1);
    // Invisible characters cannot split a value past the detector.
    assert.equal(stripInvisible('ord\u200Bers.svc.inter\u2060nal'), 'orders.svc.internal');
    assert.match(protect('ord\u200Bers.svc.internal', s, new DlpVault(), []).text, /«HOST_1»/);
});

test('protected paths: file-name patterns, folders anywhere, and file words of a shell command', () => {
    const g = DEFAULT_DATA_PROTECTION.protectedPaths;
    assert.equal(protectedMatch('/repo/config/.env', g), '.env');
    assert.equal(protectedMatch('C:\\repo\\.env.local', g), '.env.*');
    assert.equal(protectedMatch('test-results/run1/har/network.har', g), '*.har');
    assert.equal(protectedMatch('deploy/secrets/app.json', g), '**/secrets/**');
    assert.equal(protectedMatch('src/pages/Login.ts', g), null);
    assert.deepEqual(pathsIn({ command: 'cat ./config/.env | grep DB', description: 'x' }), ['./config/.env']);
    assert.deepEqual(pathsIn({ path: 'a/b.ts', paths: ['c.ts'] }), ['a/b.ts', 'c.ts']);
});

test('settings: off by default, read defensively; the repository policy can require protection and make it stricter', () => {
    assert.equal(readDataProtection(undefined).enabled, false);
    assert.equal(readDataProtection({ enabled: true, mode: 'nonsense', classes: { personal: false } }).mode, 'redact');
    assert.equal(readDataProtection({ classes: { personal: false } }).classes.personal, false);
    const mine = readDataProtection({ enabled: false, mode: 'warn', classes: { personal: false }, customTerms: ['alpha'] });
    const eff = applyDataProtectionPolicy(mine, { required: true, mode: 'block', customTerms: ['beta'], internalDomains: ['*.corp.example.net'] });
    assert.equal(eff.enabled, true);
    assert.equal(eff.mode, 'block');
    assert.equal(eff.classes.personal, true, 'a required policy keeps every class on');
    assert.deepEqual(eff.customTerms, ['alpha', 'beta']);
    assert.deepEqual(eff.internalDomains, ['corp.example.net']);
    assert.equal(applyDataProtectionPolicy({ ...mine, mode: 'block' }, { mode: 'warn' }).mode, 'block', 'a policy cannot loosen');
    assert.equal(readRecorder(undefined).enabled, false);
    assert.equal(readRecorder({ retentionDays: 0 }).retentionDays, 90);
    assert.equal(otelEndpointProblem('http://otel.example.com:4318')?.startsWith('Use https://'), true);
    assert.equal(otelEndpointProblem('http://localhost:4318'), null);
    assert.deepEqual(otelEnv(readRecorder({ enabled: true, otel: { enabled: true, endpoint: 'https://otel.example.com:4318' } })).OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT, 'NO_CONTENT');
    assert.deepEqual(otelEnv(readRecorder({ enabled: false, otel: { enabled: true, endpoint: 'https://otel.example.com:4318' } })), {});
});

test('recorder: masked lines in a hash chain; a changed, removed or reordered line is found; streaming pieces optional; old recordings pruned', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
    try {
        const r = new AgentRecorder(dir);
        const mask = (t: string) => t.replace(/Hunter2xx/g, '«SECRET_1»');
        r.record('s1', { type: 'user.message', data: { content: 'pw Hunter2xx' }, id: 'e1' }, { mask, streaming: false });
        r.record('s1', { type: 'assistant.message_delta', data: { deltaContent: 'x' }, ephemeral: true }, { mask, streaming: false });
        r.record('s1', { type: 'tool.execution_complete', data: { result: { content: 'ok' } }, id: 'e2', parentId: 'e1' }, { mask, streaming: false });
        r.record('s1', { type: 'assistant.usage', data: { inputTokens: 10 }, ephemeral: true }, { mask, streaming: false });
        const text = r.read('s1')!;
        assert.ok(!text.includes('Hunter2xx') && text.includes('«SECRET_1»'), 'values masked before writing');
        assert.equal(text.trim().split('\n').length, 3, 'the streaming piece is left out');
        assert.match(text, /"ephemeral":true/, 'events the runtime never saves are kept');
        assert.deepEqual(r.verify('s1'), { ok: true, lines: 3, last: JSON.parse(text.trim().split('\n')[2]).hash });
        // A new recorder (the Studio restarted) continues the chain.
        new AgentRecorder(dir).record('s1', { type: 'session.idle', data: {} }, { mask, streaming: false });
        assert.equal(r.verify('s1').ok, true);
        const lines = r.read('s1')!.trim().split('\n');
        fs.writeFileSync(r.file('s1'), [lines[0], lines[1].replace('"ok"', '"changed"'), ...lines.slice(2)].join('\n') + '\n');
        assert.deepEqual([r.verify('s1').ok, r.verify('s1').brokenAt], [false, 2]);
        fs.writeFileSync(r.file('s1'), [lines[0], ...lines.slice(2)].join('\n') + '\n');
        assert.equal(r.verify('s1').brokenAt, 2, 'a removed line');
        fs.writeFileSync(r.file('s1'), [lines[1], lines[0], ...lines.slice(2)].join('\n') + '\n');
        assert.equal(r.verify('s1').brokenAt, 1, 'reordered lines');
        const old = new Date(Date.now() - 100 * 86_400_000);
        fs.utimesSync(r.file('s1'), old, old);
        assert.equal(r.prune(90), 1);
        assert.deepEqual(r.list(), []);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

type Fake = { lastPrompt?: string; lastConfig?: { hooks?: Record<string, (i: unknown) => Promise<unknown>> }; handlers?: Array<(e: unknown) => void> };
const fake = () => (global as unknown as { __fakeCopilot: Fake }).__fakeCopilot;

async function hostWith(settings: Record<string, unknown>) {
    const { AgentHost, DEFAULT_AGENT_SETTINGS } = await import('../src/agents/host');
    const { writeFakeCopilotSdk } = await import('./fakeCopilot');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlp-host-'));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dlp-repo-'));
    writeFakeCopilotSdk(path.join(home, 'rt'));
    const host = new AgentHost({ repoRoot: repo, home, runtimeDir: path.join(home, 'rt'), browser: { running: false } as never, secret: () => undefined, call: async () => ({ status: 200, body: {} }), projects: () => [], log: () => undefined, mask: (t: string) => t.replace(/StoreSecret123/g, '••••••') } as never);
    await host.saveSettings({ ...DEFAULT_AGENT_SETTINGS, ...settings } as never);
    return { host, home, cleanup: () => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); } };
}

test('off (the default): the message goes as typed, no extra hooks, nothing recorded', async () => {
    const { host, home, cleanup } = await hostWith({});
    try {
        const { id } = await host.create({ title: 'Plain' });
        await host.send(id, 'Check orders.svc.internal with Password=Hunter2xx;');
        assert.equal(fake().lastPrompt, 'Check orders.svc.internal with Password=Hunter2xx;');
        assert.deepEqual(Object.keys(fake().lastConfig?.hooks ?? {}), ['onPreToolUse']);
        assert.equal(fs.existsSync(path.join(home, 'agent-recordings')), false);
    } finally { cleanup(); }
});

test('on: the message is replaced before the runtime sees it; tool results masked; protected files refused; placeholders back only for local files', async () => {
    const { host, home, cleanup } = await hostWith({ dataProtection: { enabled: true, mode: 'redact' }, recorder: { enabled: true }, approvals: { files: 'auto', shell: 'auto', mcp: 'ask', studio: 'ask', urls: 'ask' } });
    try {
        const { id } = await host.create({ title: 'Protected' });
        await host.send(id, 'Check orders.svc.internal with Password=Hunter2xx; and StoreSecret123');
        const sent = fake().lastPrompt ?? '';
        assert.equal(sent, 'Check «HOST_1» with Password=«SECRET_1»; and ••••••');
        const ev = host.events(id).events as Array<{ type: string; text?: string }>;
        assert.equal(ev.find((e) => e.type === 'user')?.text, 'Check «HOST_1» with Password=«SECRET_1»; and ••••••', 'the conversation shows what was sent');
        const note = ev.find((e) => e.type === 'info' && /Data protection/.test(e.text ?? ''))?.text ?? '';
        assert.ok(/1 secret/.test(note) && /1 internal host or address/.test(note) && /replaced with placeholders/.test(note), note);
        const hooks = fake().lastConfig!.hooks!;
        assert.deepEqual(Object.keys(hooks).sort(), ['onPostToolUse', 'onPreToolUse', 'onUserPromptSubmitted']);
        // Tool output: every string of the result masked before the model sees it.
        const post = await hooks.onPostToolUse({ toolName: 'view', toolResult: { resultType: 'success', textResultForLlm: 'API_HOST=orders.svc.internal\nDB_PASSWORD=Hunter2xx' } }) as { modifiedResult: { textResultForLlm: string } };
        assert.equal(post.modifiedResult.textResultForLlm, 'API_HOST=«HOST_1»\nDB_PASSWORD=«SECRET_1»');
        // Protected files: refused for any tool, also inside a command.
        assert.equal((await hooks.onPreToolUse({ toolName: 'view', toolArgs: { path: '/repo/.env' } }) as { permissionDecision: string }).permissionDecision, 'deny');
        assert.equal((await hooks.onPreToolUse({ toolName: 'bash', toolArgs: { command: 'cat config/.env' } }) as { permissionDecision: string }).permissionDecision, 'deny');
        // Placeholders back for a local file edit (not the secret); never for a command.
        const edit = await hooks.onPreToolUse({ toolName: 'edit', toolArgs: { path: 'src/config.ts', new_str: 'const host = "«HOST_1»"; const pw = "«SECRET_1»";' } }) as { modifiedArgs?: { new_str: string } };
        assert.equal(edit.modifiedArgs?.new_str, 'const host = "orders.svc.internal"; const pw = "«SECRET_1»";');
        const cmd = await hooks.onPreToolUse({ toolName: 'bash', toolArgs: { command: 'curl https://«HOST_1»/x' } }) as { modifiedArgs?: unknown } | undefined;
        assert.equal(cmd?.modifiedArgs, undefined);
        // The decision log: counts and fingerprints, never the values.
        const logText = fs.readdirSync(path.join(home, 'agent-dlp')).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(home, 'agent-dlp', f), 'utf8')).join('');
        assert.ok(!logText.includes('Hunter2xx') && !logText.includes('orders.svc.internal'));
        assert.equal(host.dlpAudit.recent().length >= 4, true);
        // Recording: runtime events (also ephemeral ones) masked, in a chain that verifies.
        for (const h of fake().handlers ?? []) h({ type: 'tool.execution_complete', id: 'ev1', data: { result: { detailedContent: 'DB_PASSWORD=Hunter2xx on orders.svc.internal' } } });
        for (const h of fake().handlers ?? []) h({ type: 'assistant.usage', ephemeral: true, data: { inputTokens: 5 } });
        const rec = host.recorder.read(id) ?? '';
        assert.ok(rec.includes('tool.execution_complete') && rec.includes('assistant.usage') && rec.includes('studio.data_protection'));
        assert.ok(!rec.includes('Hunter2xx') && !rec.includes('orders.svc.internal'), 'recorded values are masked');
        assert.equal(host.recorder.verify(id).ok, true);
    } finally { cleanup(); }
});

test('block mode: a message with findings is not sent at all; the person is told what (not the values)', async () => {
    const { host, cleanup } = await hostWith({ dataProtection: { enabled: true, mode: 'block' } });
    try {
        fake().lastPrompt = 'untouched';
        const { id } = await host.create({ title: 'Blocked' });
        await host.send(id, 'card 4111 1111 1111 1111 please');
        assert.equal(fake().lastPrompt, 'untouched');
        const ev = host.events(id).events as Array<{ type: string; text?: string }>;
        assert.match(ev.find((e) => e.type === 'error')?.text ?? '', /Not sent: data protection found 1 financial identifier/);
        assert.ok(!JSON.stringify(ev).includes('4111 1111 1111 1111'), 'the conversation does not keep the value');
        const blocked = await fake().lastConfig!.hooks!.onPostToolUse({ toolName: 'view', toolResult: { resultType: 'success', textResultForLlm: 'iban GB82 WEST 1234 5698 7654 32' } }) as { modifiedResult: { textResultForLlm: string } };
        assert.match(blocked.modifiedResult.textResultForLlm, /^\[Withheld by data protection: the result of view contained 1 financial identifier/);
        await host.send(id, 'nothing sensitive here');
        assert.equal(fake().lastPrompt, 'nothing sensitive here');
    } finally { cleanup(); }
});

test('the forwarding queue (a hidden file next to the recordings) is never listed or checked as a recording', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-q-'));
    try {
        const r = new AgentRecorder(dir);
        r.record('s1', { type: 'session.idle', data: {} }, { mask: (t) => t, streaming: false });
        fs.writeFileSync(path.join(dir, '.forward-queue.jsonl'), '{"x":1}\n');
        assert.deepEqual(r.list().map((x) => x.session), ['s1']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
