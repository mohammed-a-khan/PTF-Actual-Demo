/**
 * One question to the model, one answer: a short session without tools (the agent cannot read or change
 * anything), for a screen that wants text written (a test case's wording, a bug's summary). The session
 * ends as soon as the answer is there.
 */
import type { MissionAgent } from './missions';
import type { AgentEvent, MissionSessionOptions } from './host';

export interface OneShotResult { answer: string; error?: string; calls: number; model?: string; ms: number }

export async function askOnce(agent: MissionAgent, o: { repoRoot: string; title: string; instructions: string; message: string; timeoutMs?: number; model?: string }): Promise<OneShotResult> {
    const t0 = Date.now();
    let answer = '', error: string | undefined, id = '';
    await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { error = `No answer within ${Math.round((o.timeoutMs ?? 120_000) / 1000)} s.`; resolve(); }, o.timeoutMs ?? 120_000);
        const listener = (e: AgentEvent) => {
            if (e.type === 'assistant' && e.text.trim()) answer = e.text;
            else if (e.type === 'error') error = e.text;
            else if (e.type === 'idle') { clearTimeout(timer); resolve(); }
        };
        const mission: MissionSessionOptions = {
            workdir: o.repoRoot, isolated: true, autoFiles: false, unattended: true, readOnly: true, tools: [],
            profile: { id: 'writer', name: o.title, instructions: o.instructions, tools: [], ...(o.model ? { model: o.model } : {}) }, listener,
        };
        void agent.start({ title: o.title, workflow: o.instructions, mission }).then(async (s) => { id = s.id; await agent.send(id, o.message); })
            .catch((e) => { error = (e as Error).message; clearTimeout(timer); resolve(); });
    });
    const used = id ? agent.usageOf(id) : null;
    if (id) await agent.abort(id).catch(() => undefined);
    return { answer, ...(error && !answer ? { error } : {}), calls: used?.usage.calls ?? 0, ...(used?.usage.model ? { model: used.usage.model } : {}), ms: Date.now() - t0 };
}

/** The first JSON object in a model's answer (it may wrap it in a code fence or a sentence). */
export function jsonIn(answer: string): unknown {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(answer)?.[1];
    for (const t of [fenced, answer]) {
        if (!t) continue;
        const a = t.indexOf('{'), b = t.lastIndexOf('}');
        if (a < 0 || b <= a) continue;
        try { return JSON.parse(t.slice(a, b + 1)); } catch { /* next */ }
    }
    return undefined;
}
