import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { attachMentions, mentionedPaths, MENTION_LIMITS } from '../src/agents/mentions';

test('#file mentions: repository files attached (secrets masked), plain # words left alone, nothing from outside the repository', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-out-'));
    try {
        fs.mkdirSync(path.join(dir, 'test', 'shop', 'features'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'test', 'shop', 'features', 'cart.feature'), 'Feature: Cart\n  Scenario: Add\n    Given I sign in with "S3cret!"\n');
        fs.writeFileSync(path.join(dir, 'README.md'), '# Shop tests');
        fs.writeFileSync(path.join(dir, 'big.json'), 'x'.repeat(MENTION_LIMITS.perFile + 1));
        fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0x89, 0x50, 0, 1, 2]));
        fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
        fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'));
        assert.deepEqual(mentionedPaths('Fix #test/shop/features/cart.feature and see #README.md, not #1 or #todo (#test/shop/)'), ['test/shop/features/cart.feature', 'README.md', 'test/shop/']);
        const r = attachMentions('Look at #test/shop/features/cart.feature, #test/shop/ and #README.md; ticket #42; #../x.txt #big.json #logo.png #link.txt #nothing/here.ts', dir, (t) => t.replace('S3cret!', '••••'));
        assert.deepEqual(r.files, ['test/shop/features/cart.feature', 'test/shop/', 'README.md']);
        assert.match(r.block, /### test\/shop\/features\/cart\.feature\n```feature\nFeature: Cart/);
        assert.ok(!r.block.includes('S3cret!') && r.block.includes('••••'), 'secret values masked');
        assert.match(r.block, /### test\/shop\/ \(folder\)\nfeatures\//);
        assert.deepEqual(r.skipped.map((x) => x.split(':')[0]), ['../x.txt', 'big.json', 'logo.png', 'link.txt']);
        assert.match(r.skipped.join(' '), /outside the repository.*larger than.*not a text file.*outside the repository/);
        assert.deepEqual(attachMentions('No files here, #1', dir), { block: '', files: [], skipped: [] });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('a message with #file: the runtime gets the file, the conversation shows it as attached', async () => {
    const { AgentHost } = await import('../src/agents/host');
    const { writeFakeCopilotSdk } = await import('./fakeCopilot');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-host-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-repo-'));
    fs.mkdirSync(path.join(repoDir, 'test', 'shop'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'test', 'shop', 'cart.feature'), 'Feature: Cart\n  Scenario: Add an item\n');
    writeFakeCopilotSdk(path.join(home, 'rt'));
    const host = new AgentHost({ repoRoot: repoDir, home, runtimeDir: path.join(home, 'rt'), browser: { running: false } as never, secret: () => undefined, call: async () => ({ status: 200, body: {} }), projects: () => [], log: () => undefined });
    try {
        const { id } = await host.create({ title: 'Mentions' });
        await host.send(id, 'Add a scenario to #test/shop/cart.feature for removing an item');
        const prompt = (global as unknown as { __fakeCopilot: { lastPrompt?: string } }).__fakeCopilot.lastPrompt ?? '';
        assert.match(prompt, /^Add a scenario to #test\/shop\/cart\.feature for removing an item\n\nFiles the person attached with #/);
        assert.match(prompt, /### test\/shop\/cart\.feature\n```feature\nFeature: Cart\n  Scenario: Add an item/);
        const user = host.events(id).events.find((e) => (e as { type: string }).type === 'user') as { attached?: string[] } | undefined;
        assert.deepEqual(user?.attached, ['test/shop/cart.feature']);
    } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repoDir, { recursive: true, force: true }); }
});
