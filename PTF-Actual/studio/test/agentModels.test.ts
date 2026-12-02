import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentHost } from '../src/agents/host';
import { writeFakeCopilotSdk } from './fakeCopilot';

const fake = () => (global as unknown as { __fakeCopilot: { lastConfig?: { model?: string }; resumed?: number } }).__fakeCopilot;

test('each conversation its own model: chosen at the start, changed later (resumed with it, history kept), checked against the policy', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agmodel-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agmodel-repo-'));
    writeFakeCopilotSdk(path.join(home, 'rt'));
    const host = new AgentHost({ repoRoot: repoDir, home, runtimeDir: path.join(home, 'rt'), browser: { running: false } as never, secret: () => undefined, call: async () => ({ status: 200, body: {} }), projects: () => [], log: () => undefined });
    try {
        const a = await host.create({ title: 'Auto' });
        assert.equal(fake().lastConfig?.model, 'auto', 'none chosen: the Studio setting (Auto)');
        const b = await host.create({ title: 'Picked', model: 'claude-sonnet-4.5' });
        assert.equal(fake().lastConfig?.model, 'claude-sonnet-4.5', 'the model chosen for the conversation');
        assert.equal(host.list().find((x) => x.id === b.id)?.model, 'claude-sonnet-4.5');
        // Changed: the next message resumes the same conversation with the new model.
        const before = fake().resumed ?? 0;
        assert.deepEqual(await host.setModel(a.id, 'gpt-5'), { model: 'gpt-5' });
        await (host as unknown as { get(id: string): Promise<unknown> }).get(a.id); // the next message opens it
        assert.equal(fake().resumed, before + 1);
        assert.equal(fake().lastConfig?.model, 'gpt-5');
        await assert.rejects(host.setModel(a.id, 'bad model name'), /model name/);
        // The repository's policy: only its models.
        fs.mkdirSync(path.join(repoDir, '.cs-studio'), { recursive: true });
        fs.writeFileSync(path.join(repoDir, '.cs-studio', 'agents-policy.json'), JSON.stringify({ models: ['auto', 'gpt-5'] }));
        assert.throws(() => host.modelFor('claude-sonnet-4.5'), /not allowed by the repository's agent policy/);
        assert.equal(host.modelFor('gpt-5'), 'gpt-5');
    } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(repoDir, { recursive: true, force: true }); }
});
