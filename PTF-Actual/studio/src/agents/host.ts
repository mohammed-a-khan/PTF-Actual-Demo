/**
 * Copilot agents in the Studio, on the GitHub Copilot SDK (the engine of Copilot CLI): sessions that
 * plan, read and edit the repository, run commands and use tools, with the Studio's own tools (every
 * screen, the Studio browser, test runs, application code; see tools.ts).
 *  - Model: the person's GitHub Copilot (their signed-in Copilot CLI account, or a token kept as a Studio
 *    secret), or their organisation's own model endpoint (OpenAI-compatible, Azure OpenAI, Anthropic).
 *  - The SDK is an optional dependency of the framework (its runtime is large): it is loaded from the
 *    repository, then from the Studio's own folder.
 *  - Approvals: file changes, shell commands, MCP tools (from the person's own Copilot settings) and Studio changes wait for the person in the
 *    Studio (approve once / for the session / reject) unless allowed in the agent settings.
 *  - Events are kept per session for the Studio's panel (streamed text, tool calls, approvals, errors).
 */
import * as fs from 'fs';
import * as path from 'path';
import { attachMentions } from './mentions';
import { randomBytes } from 'crypto';
import { Baselines } from './baselines';
import type { StudioBrowser } from './browser';
import { isReadOnlyCall, studioTools, ToolDeps, ToolDef } from './tools';
import { getAgent, profileOf, TOOL_GROUPS, type AgentProfile } from './builder';
import { EXTERNAL_TOOLS, INJECTION_RULE, RUNTIME_EXTERNAL, scanForInjection, untrusted, warning, type InjectionFinding } from './injection';
import { installedVersion, RuntimeInstaller, SDK_TESTED_VERSION } from './runtime';
import { checkVersion, fileVersion } from './version';
import * as os from 'os';
import { applyDataProtectionPolicy, DataProtectionPolicy, DataProtectionSettings, dataProtectionProblem, DEFAULT_DATA_PROTECTION, describe, DlpAudit, DlpVault, mapStrings, mergeFindings, pathsIn, protect, protectedMatch, readDataProtection } from './dlp';
import { AgentRecorder, DEFAULT_RECORDER, Forwarder, forwardProblem, otelEndpointProblem, otelEnv, readRecorder, RecorderSettings } from './recorder';
import { DlpStore, type DlpAuditEvent, type Finding, type ScanResult } from './dlp';
import { egressVerdict, hostAllowed } from './egress';
import { spawn } from 'child_process';
import { createHash } from 'crypto';

export type Approval = 'ask' | 'auto';
export interface AgentSettings {
    provider: 'copilot' | 'custom';
    model: string;
    reasoningEffort?: 'low' | 'medium' | 'high';
    custom?: { type: 'openai' | 'azure' | 'anthropic'; baseUrl: string; wireApi?: 'completions' | 'responses'; azureApiVersion?: string };
    approvals: { files: Approval | 'deny'; shell: Approval | 'deny'; mcp: Approval | 'deny'; studio: Approval | 'deny'; urls: Approval | 'deny' };
    /** Data protection (DLP) for what agents send to the model: an extra feature, off by default (dlp.ts). */
    dataProtection: DataProtectionSettings;
    /** Full activity recording of agent conversations: an extra feature, off by default (recorder.ts). */
    recorder: RecorderSettings;
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
    provider: 'copilot', model: 'auto',
    approvals: { files: 'ask', shell: 'ask', mcp: 'ask', studio: 'ask', urls: 'ask' },
    dataProtection: DEFAULT_DATA_PROTECTION, recorder: DEFAULT_RECORDER,
};

/**
 * The team's rules for agents in this repository: .cs-studio/agents-policy.json, committed and reviewed
 * like code. Personal settings can be stricter, never looser.
 */
export interface AgentPolicy {
    /** false: agents are turned off in this repository. */
    enabled?: boolean;
    /** Allowed model providers. */
    providers?: Array<'copilot' | 'custom'>;
    /** Allowed models (Copilot model ids or deployment names); "auto" for Copilot's choice. */
    models?: string[];
    /** Allowed custom endpoints (address prefixes). */
    customEndpoints?: string[];
    /** The least each kind of action needs: "ask" (people cannot allow it without asking) or "deny". */
    approvals?: Partial<Record<keyof AgentSettings['approvals'], 'ask' | 'deny'>>;
    /** Agent tools not available (e.g. app_code_checkout, tests_run). */
    blockedTools?: string[];
    /** Prompt injection found in content from outside: "warn" (the default: the agent is warned, the session asks the person for every change from then on) or "block" (the content is also withheld from the model). */
    injection?: 'warn' | 'block';
    /** Studio areas agents cannot call (e.g. secrets, git, settings, ado). */
    blockedAreas?: string[];
    /** Hosts the Studio browser may open for agents (e.g. *.contoso.com, localhost); all when empty. */
    allowedHosts?: string[];
    /** false: MCP clients (VS Code, other assistants) cannot use the Studio's tools. */
    mcp?: boolean;
    /** Tool servers (MCP) agents may use: false none; a list: only these names; absent: all that are added. */
    toolServers?: boolean | string[];
    /** Data protection the repository requires (on for everyone, at least this strict). */
    dataProtection?: DataProtectionPolicy;
    /** Activity recording the repository requires. */
    recorder?: { required?: boolean; retentionDays?: number };
    /** Shown to people in the Studio (e.g. who to ask). */
    note?: string;
    /** The agents runtime version the Studio installs (x.y.z): the one the team tested. */
    runtimeVersion?: string;
}
export const POLICY_FILE = '.cs-studio/agents-policy.json';
const RANK = { auto: 0, ask: 1, deny: 2 } as const;

/** Personal settings within the repository's policy; the reasons when they are outside. */
export function applyPolicy(s: AgentSettings, p: AgentPolicy | null): { settings: AgentSettings; problems: string[] } {
    if (!p) return { settings: s, problems: [] };
    const problems: string[] = [];
    if (p.enabled === false) problems.push('Agents are turned off in this repository (its agent policy).');
    if (p.providers?.length && !p.providers.includes(s.provider)) problems.push(`The repository's agent policy allows ${p.providers.map((x) => (x === 'copilot' ? 'GitHub Copilot' : 'its own model endpoints')).join(' and ')} only.`);
    if (p.models?.length && !p.models.includes(s.model)) problems.push(`The model ${s.model} is not allowed by the repository's agent policy (allowed: ${p.models.join(', ')}).`);
    if (s.provider === 'custom' && p.customEndpoints?.length && !p.customEndpoints.some((e) => (s.custom?.baseUrl ?? '').toLowerCase().startsWith(e.toLowerCase()))) problems.push(`The endpoint ${s.custom?.baseUrl} is not allowed by the repository's agent policy.`);
    const approvals = { ...s.approvals };
    for (const [k, v] of Object.entries(p.approvals ?? {}) as Array<[keyof AgentSettings['approvals'], 'ask' | 'deny']>) {
        const cur = approvals[k] as keyof typeof RANK;
        if (v && RANK[v] > RANK[cur]) (approvals as Record<string, string>)[k] = v;
    }
    const recorder = p.recorder?.required ? { ...s.recorder, enabled: true, ...(p.recorder.retentionDays && p.recorder.retentionDays > s.recorder.retentionDays ? { retentionDays: p.recorder.retentionDays } : {}) } : s.recorder;
    return { settings: { ...s, approvals, dataProtection: applyDataProtectionPolicy(s.dataProtection, p.dataProtection), recorder }, problems };
}

/**
 * The tools agents get: the policy's blocked tools left out; what each returns masked (secret values
 * never reach the model; screenshots go as they are).
 */
export function guardTools(all: ToolDef[], policy: AgentPolicy, mask: (t: string) => string, inspect?: (tool: string, text: string, args: unknown) => string): ToolDef[] {
    const look = (name: string, text: string, args: unknown) => (inspect ? inspect(name, text, args) : text);
    return all.filter((t) => !(policy.blockedTools ?? []).includes(t.name)).map((t) => ({
        ...t,
        handler: async (args: unknown) => {
            let r: unknown;
            // A failure goes to the agent with its reason (the runtime would only say "Tool execution failed").
            try { r = await t.handler(args); }
            catch (e) { return { textResultForLlm: mask(`Error: ${plain(e)}`), resultType: 'failure' }; }
            if (typeof r === 'string') return look(t.name, mask(r), args);
            if (r && typeof r === 'object' && 'textResultForLlm' in (r as object)) return { ...(r as object), textResultForLlm: look(t.name, mask(String((r as { textResultForLlm: string }).textResultForLlm)), args) };
            return look(t.name, mask(JSON.stringify(r, null, 1)), args);
        },
    }));
}

/**
 * Content from outside, marked and inspected (injection.ts): returns what the model gets. Found injection is
 * reported (onFound taints the session) and, with the policy's "block", the content is withheld.
 */
export function inspectExternal(tool: string, text: string, args: unknown, o: { policy: AgentPolicy; onFound: (source: string, f: InjectionFinding[]) => void; wrap?: boolean }): string {
    const source = EXTERNAL_TOOLS[tool];
    if (!source) return text;
    // A Studio call is outside content when it reads (GET): its answer can carry work item, pull request or file text.
    if (tool === 'studio_call' && String((args as { method?: string })?.method ?? 'GET').toUpperCase() !== 'GET') return text;
    const where = tool === 'studio_call' ? `${source}: ${String((args as { path?: string })?.path ?? '').slice(0, 80)}` : source;
    const found = scanForInjection(text);
    const mark = (t: string) => (o.wrap === false ? t : untrusted(where, t));
    if (!found.length) return mark(text);
    o.onFound(where, found);
    if (o.policy.injection === 'block') return `${warning(where, found)}\nThe repository's agent policy withholds this content (injection: block). Ask the person to look at it.`;
    return `${warning(where, found)}\n${mark(text)}`;
}

/** An error's first line, without the RPC wrapping. */
function plain(e: unknown): string {
    const m = (e instanceof Error ? e.message : String(e)).split('\n')[0];
    return m.replace(/^Request [\w.]+ failed with message:\s*/, '').replace(/^GenericFailure,\s*/, '');
}

export const PROVIDER_KEY_SECRET = 'AGENTS_PROVIDER_API_KEY';
export const COPILOT_TOKEN_SECRET = 'COPILOT_GITHUB_TOKEN';

export type AgentEventBody = (
    | { type: 'user'; text: string; context?: string }
    | { type: 'delta'; text: string }
    | { type: 'assistant'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: 'tool-start'; id: string; tool: string; args: string; server?: string }
    | { type: 'tool-end'; id: string; ok: boolean; result: string }
    | { type: 'approval'; id: string; title: string; detail: string; kind: string; once?: boolean }
    | { type: 'approval-done'; id: string; decision: 'once' | 'session' | 'reject' | 'auto' }
    | { type: 'error'; text: string }
    | { type: 'idle' }
    | { type: 'info'; text: string });
export type AgentEvent = AgentEventBody & { seq: number; at: number };

interface Pending { resolve: (d: 'once' | 'session' | 'reject') => void; title: string; detail: string; kind: string }
interface SavedSession { id: string; title: string; createdAt: string; workflow?: string; model: string; changes?: string[]; usage?: Usage; agent?: { id: string; name: string } }
/** A mission's session (see missions.ts): its working folder, its own tools, how much it may do alone. */
export interface MissionSessionOptions {
    /** The model for this mission's sessions (the Start dialog); the Studio's setting when none. */
    model?: string;
    /** Absolute working folder: the mission's own copy of the repository (isolated) or the repository. */
    workdir: string;
    /** workdir is a separate copy: Studio calls that would write into the repository are refused. */
    isolated: boolean;
    /** The mission's tools (a tool with the name of a Studio tool replaces it, e.g. tests_run in the copy). */
    tools: ToolDef[];
    /** File changes inside workdir need no approval (the mission's autonomy), unless the policy or settings say otherwise. */
    autoFiles: boolean;
    /** Every event of the session (the mission engine watches them). */
    listener?: (e: AgentEvent) => void;
    /** After every model call (its usage counted): the mission engine stops the session when its budget is used up. */
    onCall?: () => void;
    /** No one answers (a pipeline): what would ask the person is refused at once, and the agent is told why. */
    unattended?: boolean;
    /** The knowledge sources this session may search (none: all). */
    knowledgeSources?: string[];
    /** A team agent's profile (Agent Builder): its instructions, tool groups, knowledge and model. */
    profile?: AgentProfile;
    /** Its own browser (a team member exploring in parallel); none: the Studio browser everyone sees. */
    browser?: StudioBrowser;
    /** Changes nothing whatever the settings say (an evaluation): no file changes, commands or tool servers; Studio calls only read. */
    readOnly?: boolean;
}
const UNATTENDED = 'This is an unattended run (no one can approve): commands (unless the settings allow them without asking) and actions that change files or systems outside your copy are not allowed. Change files with your file tools in your copy, and say in your report what you could not do.';
/** Studio calls that change something but write no repository file: allowed in an isolated mission (with the usual approval). */
const ISOLATED_OK = [/^\/api\/ado\//, /^\/api\/lang\//, /^\/api\/db\/query/, /^\/api\/apiws\/send/, /^\/api\/pdf\/(inspect|compare)/];
export const TEAM_MEMORY_FILE = '.cs-studio/agent-memory.md';

interface SessionState {
    mission?: MissionSessionOptions;
    /** A team agent's knowledge sources (Agent Builder). */
    knowledgeSources?: string[];
    /** A team agent (Agent Builder): what it may use, its instructions and model. */
    profile?: AgentProfile;
    id: string; title: string; createdAt: string; workflow?: string; model: string;
    sdk: any; events: AgentEvent[]; seq: number; busy: boolean;
    pending: Map<string, Pending>;
    /** Approved for the rest of the session (approval kinds / tool names). */
    allowed: Set<string>;
    /** "Approve everything in this conversation" (as editors' agent modes): every request goes ahead, except
     *  what the team policy keeps asking about, test plans (reviewed each time), and anything after possible prompt injection. */
    autoApprove?: boolean;
    /** Files the agent changed (repository paths): for review and discarding. */
    changes: Set<string>;
    usage: Usage;
    /** The conversation could not be written to disk (said once in it). */
    saveFailed?: boolean;
    /** Data protection: placeholders of this conversation (values only in memory). */
    vault?: DlpVault;
    /** Prompt injection seen in content from outside: from then on every change asks the person (injection.ts). */
    taint?: Array<{ at: string; source: string; findings: InjectionFinding[] }>;
}
export interface Usage { calls: number; inputTokens: number; outputTokens: number; cost: number; model?: string }
const noUsage = (): Usage => ({ calls: 0, inputTokens: 0, outputTokens: 0, cost: 0 });

/** The part of @github/copilot-sdk the Studio uses (loaded at run time: no build dependency on its large runtime). */
type Sdk = { CopilotClient: new (options: Record<string, unknown>) => any };

/**
 * The Copilot SDK: the repository's own (when the team added it), else the one the Studio installed in its
 * folder (runtimeDir), else one next to the Studio.
 */
export function loadSdk(repoRoot: string, runtimeDir?: string, problems?: string[]): { sdk: Sdk; version: string; where: string; source: 'repository' | 'studio' | 'package' } | null {
    const from: Array<[string, 'repository' | 'studio' | 'package']> = [[repoRoot, 'repository'], ...(runtimeDir ? [[runtimeDir, 'studio'] as [string, 'studio']] : []), [path.join(__dirname, '..', '..', '..'), 'package']];
    for (const [base, source] of from) {
        let entry: string;
        try { entry = require.resolve('@github/copilot-sdk', { paths: [base] }); }
        catch (e) {
            // Node's own lookup failed. Where the package is installed (base/node_modules/@github/copilot-sdk), its entry
            // point is read from its package.json instead: a lookup can fail on an installed package (newer Node.js
            // versions keep a failed lookup made before the install), and the Studio must not ask to install it again.
            const direct = directEntry(base);
            if (direct === null) continue;
            if (!fs.existsSync(direct)) {
                problems?.push(`The agents runtime in ${source === 'studio' ? 'the Studio\'s folder' : source === 'repository' ? 'the repository' : 'the Studio\'s package'} is incomplete: ${path.relative(base, direct)} is missing (${(e as NodeJS.ErrnoException).code ?? (e as Error).message.split('\n')[0]}). Install it again.`);
                continue;
            }
            entry = direct;
        }
        // Found: from here on a failure is a reason the person needs (it is installed but does not start).
        try {
            // The package's exports do not include package.json: find it above the entry point.
            let dir = path.dirname(entry);
            while (!fs.existsSync(path.join(dir, 'package.json')) || JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name !== '@github/copilot-sdk') {
                if (path.dirname(dir) === dir) throw new Error('its package.json is missing');
                dir = path.dirname(dir);
            }
            const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string; engines?: { node?: string } };
            const engine = pkg.engines?.node;
            if (engine && !nodeSatisfies(process.versions.node, engine)) throw new Error(`it needs Node.js ${engine.replace(/\s*\|\|\s*/g, ' or ')}; this Studio runs on Node.js ${process.versions.node}. Install a newer Node.js (the LTS from nodejs.org) and start the Studio again.`);
            const sdk = require(entry) as Sdk;
            return { sdk, version: pkg.version, where: dir, source };
        } catch (e) {
            problems?.push(`The agents runtime in ${source === 'studio' ? 'the Studio\'s folder' : source === 'repository' ? 'the repository' : 'the Studio\'s package'} is installed but cannot start: ${(e as Error).message.split('\n')[0]}`);
        }
    }
    return null;
}

/** The SDK's entry point for require(), read from its package.json in base/node_modules (null when it is not there). */
function directEntry(base: string): string | null {
    const dir = path.join(base, 'node_modules', '@github', 'copilot-sdk');
    let pkg: { exports?: unknown; main?: string };
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return null; }
    const dot = pkg.exports && typeof pkg.exports === 'object' ? (pkg.exports as Record<string, unknown>)['.'] ?? pkg.exports : pkg.exports;
    const pick = (v: unknown): string | undefined => (typeof v === 'string' ? v : v && typeof v === 'object' ? pick((v as Record<string, unknown>).require) ?? pick((v as Record<string, unknown>).node) ?? pick((v as Record<string, unknown>).default) : undefined);
    return path.join(dir, pick(dot) ?? pkg.main ?? 'index.js');
}

/** Whether a Node version meets an engines range of the simple forms npm packages use (^a.b.c, >=a.b.c, a.x, joined by ||). */
export function nodeSatisfies(version: string, range: string): boolean {
    const v = version.split('.').map((x) => parseInt(x, 10) || 0);
    const cmp = (a: number[], b: number[]) => { for (let i = 0; i < 3; i++) { if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0); } return 0; };
    const num = (s: string) => s.replace(/^[v=]/, '').split('.').map((x) => (x === 'x' || x === '*' ? 0 : parseInt(x, 10) || 0));
    return range.split('||').some((alt) => alt.trim().split(/\s+/).filter(Boolean).every((c) => {
        const m = /^(\^|~|>=|<=|>|<)?(.+)$/.exec(c);
        if (!m) return true;
        const b = num(m[2]);
        switch (m[1]) {
            case '^': return cmp(v, b) >= 0 && v[0] === b[0];
            case '~': return cmp(v, b) >= 0 && v[0] === b[0] && v[1] === b[1];
            case '>=': return cmp(v, b) >= 0;
            case '>': return cmp(v, b) > 0;
            case '<=': return cmp(v, b) <= 0;
            case '<': return cmp(v, b) < 0;
            default: return /x|\*/.test(m[2]) ? v[0] === b[0] : cmp(v, b) === 0;
        }
    }));
}

export interface HostDeps {
    repoRoot: string;
    home: string;
    browser: StudioBrowser;
    secret: (name: string) => string | undefined;
    /** The screens' API in-process; actor: the conversation (for the activity log). */
    call: (method: string, url: string, body?: unknown, actor?: { session: string; title: string }) => ReturnType<ToolDeps['call']>;
    projects: () => Array<{ name: string; environments: string[] }>;
    log: (action: string, text: string, data?: Record<string, string>) => void;
    /** Proxy and certificate settings for the Copilot runtime (the Studio's network settings). */
    runtimeEnv?: () => Record<string, string>;
    /** Secret values replaced in what tools return, before it reaches the model. */
    mask?: (text: string) => string;
    /** Where the Studio installs the agents runtime (default: <home>/agents-runtime). */
    runtimeDir?: string;
    /** The tool servers (MCP) agents use, with their secrets filled in (see toolServers.ts). */
    toolServers?: () => Array<{ name: string; config: Record<string, unknown>; changes: boolean }>;
    /** The knowledge tools (search and read), limited to some sources when given (see knowledge.ts). */
    knowledge?: (sources?: string[]) => ToolDef[];
    /** What a session saw of a tool server: its status (and error), the number of tools it listed. */
    onToolServer?: (e: { name: string; status?: string; error?: string; toolCount?: number }) => void;
    /**
     * Start a tool server quickly to see that it answers (a short timeout): one that does not is left out of the
     * session, so it never holds the session up for the runtime's own (long) start timeout.
     */
    probeToolServer?: (name: string, timeoutMs: number) => Promise<{ ok: boolean; error?: string }>;
    /** The Studio's Azure DevOps sign-in for an application repository of its organization (see ToolDeps.gitAuth). */
    gitAuth?: ToolDeps['gitAuth'];
    /** An HTTP request through the Studio's network settings (proxy, certificates): forwarding to a SIEM, a local PII service. */
    http?: (method: 'POST', url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<{ status: number; body: string }>;
}

/** The runtime's built-in tools that run commands (bash on Linux and macOS, PowerShell on Windows). */
export const SHELL_TOOLS = ['bash', 'write_bash', 'read_bash', 'stop_bash', 'list_bash', 'powershell', 'write_powershell', 'read_powershell', 'stop_powershell', 'list_powershell'];
/** Of those, the ones that run something new (a command, or input typed into a running shell). */
const SHELL_RUNS = new Set(['bash', 'write_bash', 'powershell', 'write_powershell']);
/** Built-in tools that could run commands through another agent (sub-agents, workflows): off without the shell. */
const SHELL_INDIRECT = ['task', 'run_dynamic_workflow', 'dynamic_workflows_manage', 'write_agent'];
/** The runtime's built-in tools that create or change files (the "Change files" tool group). */
export const FILE_WRITE_TOOLS = ['create', 'edit', 'write', 'str_replace_editor', 'str_replace', 'insert', 'apply_patch', 'write_file', 'edit_file', 'create_file', 'multi_edit'];
/** The tool group a Studio or mission tool belongs to (Agent Builder), or null for tools every agent has. */
export function groupOfTool(name: string): string | null {
    return TOOL_GROUPS.find((g) => (g.tools ?? []).includes(name))?.id ?? null;
}
/**
 * Whether a shell command may change files or the system: output redirection (> and >>, but not to /dev/null or
 * between streams), tee, removing, moving or copying files, in-place edits, installs, Git changes and the like.
 * Such a command is asked each time (never "for this conversation").
 */
export function commandWrites(command: string): boolean {
    const c = command.replace(/\d?>&\d/g, ' ').replace(/\d?>>?\s*\/dev\/null\b/g, ' ');
    if (/>/.test(c)) return true;
    const words = c.split(/[;&|()\n`$]+/).map((x) => x.trim().split(/\s+/)).filter((w) => w[0]);
    const WRITERS = /^(tee|rm|rmdir|mv|cp|mkdir|touch|ln|chmod|chown|chgrp|dd|truncate|shred|install|rsync|scp|unlink|patch|tar|unzip|zip|gzip|gunzip|curl|wget|kill|pkill|killall|sudo|su|npm|npx|yarn|pnpm|pip|pip3|apt|apt-get|brew|make|node|python|python3|bash|sh|zsh|pwsh|powershell|eval|exec|xargs|find|perl|ruby|docker|kubectl)$/;
    for (const w of words) {
        const cmd = w[0].replace(/^.*\//, '');
        if (WRITERS.test(cmd)) return true;
        if ((cmd === 'sed' || cmd === 'awk' || cmd === 'gawk') && w.some((a) => /^-i/.test(a) || /^--in-place/.test(a) || a.includes('system('))) return true;
        if (cmd === 'git') {
            const args = w.slice(1).filter((a) => !/^(-C|-c)$/.test(a));
            const sub = args.find((a) => !a.startsWith('-')) ?? '';
            const rest = args.slice(args.indexOf(sub) + 1);
            if (/^(status|log|diff|show|rev-parse|ls-files|blame|describe|shortlog|grep|cat-file|ls-tree|reflog)$/.test(sub)) continue;
            // Listing branches, tags, remotes or settings only reads; naming one (or -d, -m, --set…) changes it.
            if (/^(branch|tag|remote|config)$/.test(sub) && rest.every((a) => /^(-a|-r|-v|-vv|-l|--list|--all|--remotes|--verbose|--show-current|--get|--get-all|--get-regexp)$/.test(a) || (sub === 'config' && !a.startsWith('-') && rest.some((x) => /^--get/.test(x))))) continue;
            return true;
        }
    }
    return false;
}

/**
 * What an approval "for this conversation" covers, or null when it cannot be given: a shell command only that exact
 * command (and never one that writes files), a tool server tool or Studio call only that one, a test plan never.
 */
export function approvalKey(kind: string, title: string, detail: string): string | null {
    if (kind === 'plan') return null;
    if (kind === 'shell') { const cmd = detail.trim(); return !cmd || commandWrites(cmd) ? null : `shell:${cmd}`; }
    if (kind === 'mcp' || kind === 'studio') return `${kind}:${title}`;
    return kind;
}

/** How long a tool server may take to start before a session leaves it out. */
export const TOOL_SERVER_START_MS = 15_000;

/** A GitHub sign-in in progress (the Copilot runtime's own sign-in, shown in the Studio). */
export interface SignInState {
    active: boolean;
    provider?: 'githubDotCom' | 'proxima';
    method?: 'web' | 'device-code';
    /** What the person does now. */
    step?:
        | { kind: 'open-url'; url: string }
        | { kind: 'device-code'; userCode: string; verificationUri: string; expiresAt: number }
        | { kind: 'input-required'; prompt: string }
        | { kind: 'waiting' }
        | { kind: 'choose-account'; accounts: Array<{ selectionId: string; host: string; login: string }> }
        | { kind: 'store-consent'; text: string }
        | { kind: 'done'; login?: string; host?: string }
        | { kind: 'error'; message: string }
        | { kind: 'cancelled' };
}

export class AgentHost {
    private client: any = null;
    private starting: Promise<any> | null = null;
    private sessions = new Map<string, SessionState>();
    private context: Record<string, unknown> | null = null;
    private settingsFile: string;
    private listFile: string;
    readonly installer: RuntimeInstaller;
    private installApplied = 0;
    private signin: { state: SignInState; session: any; flowId: string | null; gen: number } = { state: { active: false }, session: null, flowId: null, gen: 0 };

    /** Files as they were before each conversation's first change (the review of its edits in the editor). */
    readonly baselines: Baselines;

    constructor(private readonly d: HostDeps) {
        this.baselines = new Baselines(path.join(d.home, 'agent-baselines'));
        this.settingsFile = path.join(d.home, 'agents.json');
        this.listFile = path.join(d.home, 'agent-sessions.json');
        this.installer = new RuntimeInstaller(d.runtimeDir ?? path.join(d.home, 'agents-runtime'));
        this.dlpAudit = new DlpAudit(path.join(d.home, 'agent-dlp'));
        this.dlpStore = new DlpStore(path.join(d.home, 'agent-dlp'), this.dlpAudit);
        this.recorder = new AgentRecorder(path.join(d.home, 'agent-recordings'));
        this.forwarder = new Forwarder(path.join(d.home, 'agent-recordings', '.forward-queue.jsonl'), async (url, headers, body) => {
            if (!this.d.http) throw new Error('No network access for forwarding.');
            return (await this.d.http('POST', url, headers, body, 20_000)).status;
        });
        try { this.recorder.prune(this.effective().settings.recorder.retentionDays); } catch { /* no settings yet */ }
        // Forwarding: what waits is sent every 15 seconds (and when a conversation goes idle).
        const t = setInterval(() => { void this.flushForward().catch(() => undefined); }, 15_000);
        t.unref?.();
    }

    /**
     * What the Protection & activity screen shows: the features and what is on, what they did over a period (checked,
     * found, replaced, blocked, refused, asked, approved), alerts that need someone, every decision with its
     * conversation, the recordings (with their chain checked) and forwarding.
     */
    protectionOverview(days = 7) {
        const st = this.effective().settings;
        const pol = this.policy();
        const from = days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : '1970-01-01T00:00:00.000Z';
        const events = this.dlpAudit.since(from);
        const titles = new Map(this.list().map((x) => [x.id, x.title]));
        const sumFindings = (e: DlpAuditEvent) => e.findings.reduce((n, f) => n + f.count, 0);
        const byClass: Record<string, number> = {}, byKind: Record<string, number> = {}, byAction: Record<string, number> = {};
        for (const e of events) { byAction[e.action] = (byAction[e.action] ?? 0) + 1; for (const f of e.findings) { byClass[f.cls] = (byClass[f.cls] ?? 0) + f.count; byKind[f.kind] = (byKind[f.kind] ?? 0) + f.count; } }
        const n = (f: (e: DlpAuditEvent) => boolean) => events.filter(f).length;
        const canary = (e: DlpAuditEvent) => /canary/.test(e.detail ?? '');
        const highlights = {
            messagesRedacted: n((e) => e.path === 'prompt' && e.action === 'redacted'),
            messagesBlocked: n((e) => e.path === 'prompt' && e.action === 'blocked'),
            messagesWarned: n((e) => e.path === 'prompt' && e.action === 'warned'),
            toolResultsMasked: n((e) => e.path === 'tool-output' && e.action === 'redacted'),
            toolResultsWithheld: n((e) => e.path === 'tool-output' && e.action === 'blocked'),
            valuesProtected: events.filter((e) => e.action === 'redacted' || e.action === 'blocked').reduce((x, e) => x + sumFindings(e), 0),
            filesRefused: n((e) => e.action === 'denied' && /protected path/.test(e.detail ?? '')),
            outboundAsked: n((e) => e.action === 'asked'),
            outboundApproved: n((e) => e.action === 'allowed'),
            outboundRefused: n((e) => e.action === 'denied' && /(sending out|outbound|rejected|refused \(unattended\))/.test(e.detail ?? '')),
            canaryAlerts: n(canary),
            serversLeftOut: n((e) => /tool server changed/.test(e.detail ?? '')),
            runtimeCopiesRemoved: n((e) => e.action === 'purged'),
        };
        const checked = this.dlpAudit.counted(from.slice(0, 10));
        const alerts: Array<{ level: 'error' | 'warning'; text: string; at?: string; session?: string }> = [];
        for (const e of events.filter(canary).slice(-10)) alerts.push({ level: 'error', text: `A canary value was about to go to the model (${e.path === 'prompt' ? 'in a message' : `in the result of ${e.tool ?? 'a tool'}`}); it was stopped. Find out where the planted value was copied from.`, at: e.at, session: e.session });
        const pins = st.dataProtection.enabled && st.dataProtection.pinToolServers ? this.toolServerPins() : [];
        for (const p of pins.filter((x) => x.changed)) alerts.push({ level: 'warning', text: `Tool server ${p.name} changed since it was approved and is left out of conversations until the change is approved.` });
        const fwd = this.forwardStatus();
        if (st.recorder.enabled && st.recorder.forward.enabled && fwd.last && (fwd.last.error || (fwd.last.status && (fwd.last.status < 200 || fwd.last.status >= 300)))) alerts.push({ level: 'warning', text: `Forwarding to the collector failed (${fwd.last.error ?? `HTTP ${fwd.last.status}`}); ${fwd.pending} lines wait and are sent again.`, at: fwd.last.at });
        if (st.dataProtection.enabled && st.dataProtection.piiService && this.piiState && !this.piiState.ok) alerts.push({ level: 'warning', text: `The PII service ${st.dataProtection.piiService} did not answer (${this.piiState.error ?? 'no answer'}); only the built-in detectors are used.`, at: this.piiState.at });
        const recordings = this.recorder.list().map((r) => ({ ...r, title: titles.get(r.session) ?? null }));
        const verified = recordings.slice(0, 25).map((r) => ({ session: r.session, ...this.recorder.verify(r.session) }));
        for (const v of verified.filter((x) => !x.ok && x.lines)) alerts.push({ level: 'error', text: `The recording of "${titles.get(v.session) ?? v.session}" does not verify (event ${v.brokenAt}: ${v.reason}): it was changed after it was written.`, session: v.session });
        return {
            period: { days, from },
            features: {
                dataProtection: { ...st.dataProtection, required: !!pol?.dataProtection?.required, dictionaries: this.dlpStore.dictionaries().length, canaryValues: st.dataProtection.canaries ? this.dlpStore.canaries().length : 0, piiServiceState: this.piiState },
                recorder: { enabled: st.recorder.enabled, required: !!pol?.recorder?.required, retentionDays: st.recorder.retentionDays, streaming: st.recorder.streaming, otel: { enabled: st.recorder.otel.enabled, endpoint: st.recorder.otel.endpoint, captureContent: st.recorder.otel.captureContent }, forward: { enabled: st.recorder.forward.enabled, url: st.recorder.forward.url } },
            },
            checked, highlights, byAction, byClass, byKind, alerts,
            events: events.slice(-1000).reverse().map((e) => ({ ...e, title: titles.get(e.session) ?? null })),
            recordings: recordings.map((r) => { const v = verified.find((x) => x.session === r.session); return { ...r, ...(v ? { intact: v.ok } : {}) }; }),
            forwarding: fwd, toolServers: pins,
        };
    }

    readonly dlpStore: DlpStore;
    readonly forwarder: Forwarder;
    private lastForward: { at: string; sent: number; left: number; status?: number; error?: string } | null = null;

    /** Send the forwarding queue now (recording on, forwarding on and set up). */
    async flushForward() {
        const f = this.effective().settings.recorder;
        if (!f.enabled || !f.forward.enabled || forwardProblem(f.forward)) return null;
        const headers: Record<string, string> = {};
        if (f.forward.header) { const v = this.d.secret(f.forward.secret); if (!v) { this.lastForward = { at: new Date().toISOString(), sent: 0, left: this.forwarder.pending(), error: `The secret ${f.forward.secret} is not set.` }; return this.lastForward; } headers[f.forward.header] = v; }
        const r = await this.forwarder.flush(f.forward.url, headers);
        this.lastForward = { at: new Date().toISOString(), ...r };
        return this.lastForward;
    }
    forwardStatus() { return { pending: this.forwarder.pending(), last: this.lastForward }; }

    /** A data-protection decision: the local log, the recording (when on) and the forwarding queue (when on). */
    private auditDlp(s: SessionState | null, e: Parameters<DlpAudit['write']>[0]) {
        this.dlpAudit.write(e);
        const rec = this.effective().settings.recorder;
        if (s) this.recordEvent(s, { type: 'studio.data_protection', data: { path: e.path, action: e.action, tool: e.tool, findings: e.findings, detail: e.detail } });
        if (rec.enabled && rec.forward.enabled) this.forwarder.enqueue([{ source: 'cs-test-studio', kind: 'data-protection', at: e.at, session: e.session, path: e.path, action: e.action, tool: e.tool, findings: e.findings, fingerprints: (e.values ?? []).map((v) => this.dlpAudit.fingerprint(v)), detail: e.detail }]);
    }

    /** A canary value went towards the model: stopped already (protect blocks it); raised loudly. */
    private canaryAlert(s: SessionState, where: string) {
        this.push(s, { type: 'error', text: `Canary value detected in ${where}: one of the planted fake secrets was about to go to the model. It was stopped. Someone or something copied it from a place it was planted — check where this data came from.` });
        this.d.log('agent.dlp.canary', `Canary value detected in ${where} (${s.title})`, { agentSession: s.id });
    }

    /** Findings of the local PII service (Presidio analyzer API) for a text: names and other entities in free text. */
    private piiWarned = false;
    /** The local PII service as last seen: answering, or why not. */
    piiState: { ok: boolean; at: string; error?: string } | null = null;
    private async piiFindings(text: string): Promise<Finding[]> {
        const dp = this.effective().settings.dataProtection;
        if (!dp.piiService || !this.d.http || !text.trim() || text.length > 200_000) return [];
        const MAP: Record<string, { cls: Finding['cls']; label: string }> = {
            PERSON: { cls: 'personal', label: 'NAME' }, EMAIL_ADDRESS: { cls: 'personal', label: 'EMAIL' }, PHONE_NUMBER: { cls: 'personal', label: 'PHONE' }, US_SSN: { cls: 'personal', label: 'SSN' },
            UK_NHS: { cls: 'personal', label: 'ID' }, US_PASSPORT: { cls: 'personal', label: 'ID' }, US_DRIVER_LICENSE: { cls: 'personal', label: 'ID' }, NRP: { cls: 'personal', label: 'ID' }, MEDICAL_LICENSE: { cls: 'personal', label: 'ID' },
            CREDIT_CARD: { cls: 'financial', label: 'CARD' }, IBAN_CODE: { cls: 'financial', label: 'IBAN' }, US_BANK_NUMBER: { cls: 'financial', label: 'ACCOUNT' }, CRYPTO: { cls: 'financial', label: 'WALLET' },
            IP_ADDRESS: { cls: 'network', label: 'IP' },
        };
        try {
            const url = new URL('analyze', dp.piiService.endsWith('/') ? dp.piiService : `${dp.piiService}/`).toString();
            const r = await this.d.http('POST', url, { 'content-type': 'application/json' }, JSON.stringify({ text, language: 'en', score_threshold: 0.6 }), 5000);
            if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
            const list = JSON.parse(r.body) as Array<{ entity_type: string; start: number; end: number; score: number }>;
            this.piiState = { ok: true, at: new Date().toISOString() };
            return list.filter((x) => MAP[x.entity_type] && x.score >= 0.6 && x.end > x.start).map((x) => ({ cls: MAP[x.entity_type].cls, kind: `service:${x.entity_type.toLowerCase()}`, label: MAP[x.entity_type].label, start: x.start, end: x.end, value: text.slice(x.start, x.end) }));
        } catch (e) {
            // Not reachable: the built-in detectors still run; said once in the Studio log.
            this.piiState = { ok: false, at: new Date().toISOString(), error: (e as Error).message.slice(0, 200) };
            if (!this.piiWarned) { this.piiWarned = true; this.d.log('agent.dlp.pii-service', `The PII service ${dp.piiService} did not answer (${(e as Error).message}); the built-in detectors are used.`); }
            return [];
        }
    }

    /** protectText, plus the local PII service's findings (when one is set). */
    private async protectTextAsync(s: SessionState, text: string, mode?: DataProtectionSettings['mode']): Promise<ScanResult> {
        const dp = this.effective().settings.dataProtection;
        if (!dp.enabled || !dp.piiService) return this.protectText(s, text, mode);
        const masked = this.d.mask ? this.d.mask(text) : text;
        const extra = await this.piiFindings(masked);
        return this.protectText(s, text, mode, extra);
    }

    readonly dlpAudit: DlpAudit;
    readonly recorder: AgentRecorder;
    /** Conversations whose runtime copy is removed when they end (data protection). */
    private purgeOnEnd = new Set<string>();

    /** The runtime's own folder of a conversation (it keeps the raw prompt and tool output there). */
    private runtimeSessionDir(id: string) { return path.join(process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'session-state', id.replace(/[^\w-]/g, '_')); }
    private purgeRuntimeCopy(id: string) {
        if (!this.purgeOnEnd.delete(id)) return;
        const dir = this.runtimeSessionDir(id);
        const existed = fs.existsSync(dir);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* not there */ }
        if (existed) this.auditDlp(null, { at: new Date().toISOString(), session: id, path: 'runtime', action: 'purged', findings: [], values: [], detail: 'the runtime\'s own copy of the conversation (raw tool output) was removed' });
    }

    /** Text as the model may see it: the Studio's secrets masked, then data protection (when on). */
    private protectText(s: SessionState, text: string, mode?: DataProtectionSettings['mode'], extra?: Finding[]): ScanResult {
        const dp = this.effective().settings.dataProtection;
        const masked = this.d.mask ? this.d.mask(text) : text;
        if (!dp.enabled) return { text: masked, findings: [], values: [], blocked: false, total: 0 };
        s.vault ??= new DlpVault();
        return protect(masked, dp, s.vault, [], mode, { ...(dp.canaries ? { canaries: this.dlpStore.canaries().map((c) => c.value) } : {}), dictionary: (t) => this.dlpStore.match(t), ...(extra?.length ? { extra } : {}) });
    }

    /** Record a runtime event (activity recording on): strings masked as for the model, always in redact mode. */
    private recordEvent(s: SessionState, e: { type: string; data?: unknown; id?: string; parentId?: string | null; agentId?: string; ephemeral?: boolean }) {
        const rec = this.effective().settings.recorder;
        if (!rec.enabled) return;
        const line = this.recorder.record(s.id, e, { mask: (t) => this.protectText(s, t, 'redact').text, streaming: rec.streaming });
        if (line && rec.forward.enabled) this.forwarder.enqueue([{ source: 'cs-test-studio', kind: 'agent-activity', ...line }]);
    }

    private sdk(problems?: string[]) { return loadSdk(this.d.repoRoot, this.installer.folder, problems); }

    /** The agents runtime: which one is used, the Studio's own, the install in progress, why an installed one cannot start. */
    runtime() {
        const problems: string[] = [];
        const loaded = this.sdk(problems);
        const p = this.policy();
        return {
            installed: !!loaded, version: loaded?.version ?? null, source: loaded?.source ?? null, ...(!loaded && problems.length ? { problem: problems[0] } : {}),
            studioVersion: installedVersion(this.installer.folder), folder: this.installer.folder,
            tested: SDK_TESTED_VERSION, pinned: p?.runtimeVersion ?? null, install: this.installer.state(),
        };
    }

    /** Install or update the Studio's runtime: the team's pinned version, else the tested one, or latest. */
    installRuntime(want?: string) {
        const p = this.policy();
        if (p?.enabled === false) throw new Error('Agents are turned off in this repository (its agent policy).');
        const version = p?.runtimeVersion ?? (want === 'latest' ? 'latest' : want && want !== 'tested' ? want : SDK_TESTED_VERSION);
        this.installer.install(version, { env: this.d.runtimeEnv?.(), repoRoot: this.d.repoRoot });
        this.d.log('agent.runtime', `Installing the agents runtime (${version})`);
        return this.runtime();
    }

    /** After an install: the next start uses the new runtime (cached modules of the old one dropped). */
    private async applyInstall() {
        const st = this.installer.state();
        if (st.running || !st.ok || !st.finishedAt || st.finishedAt === this.installApplied) return;
        this.installApplied = st.finishedAt;
        const dir = path.resolve(this.installer.folder) + path.sep;
        for (const k of Object.keys(require.cache)) if (k.startsWith(dir)) delete require.cache[k];
        await this.stopClient();
        this.d.log('agent.runtime', `Installed the agents runtime ${installedVersion(this.installer.folder) ?? ''}`.trim());
    }

    async removeRuntime() {
        await this.stopClient();
        const dir = path.resolve(this.installer.folder) + path.sep;
        for (const k of Object.keys(require.cache)) if (k.startsWith(dir)) delete require.cache[k];
        this.installer.remove();
        this.d.log('agent.runtime', 'Removed the Studio\'s agents runtime');
    }

    // ---- GitHub sign-in: the Copilot runtime's own (browser or device code), shown in the Studio ----

    signInState(): SignInState { return this.signin.state; }

    private signInSet(gen: number, st: Partial<SignInState>) { if (gen === this.signin.gen) this.signin.state = { ...this.signin.state, ...st }; }

    /** Start signing in: the first step (a page to open, a code to enter, or the Enterprise host to give). */
    async signInBegin(provider: 'githubDotCom' | 'proxima' = 'githubDotCom', method: 'web' | 'device-code' = 'web'): Promise<SignInState> {
        if (!['githubDotCom', 'proxima'].includes(provider)) throw new Error('Sign in to: githubDotCom or proxima (GitHub Enterprise Cloud).');
        if (!['web', 'device-code'].includes(method)) throw new Error('Sign in with: web or device-code.');
        if (this.effective().settings.provider !== 'copilot') throw new Error('Signing in is for GitHub Copilot: choose GitHub Copilot as the model provider first.');
        await this.signInCancel(true);
        const gen = ++this.signin.gen;
        this.signin.state = { active: true, provider, method, step: { kind: 'waiting' } };
        const c = await this.ensureClient();
        // A session only for signing in: no tools, nothing allowed.
        const session = await c.createSession({ onPermissionRequest: () => ({ kind: 'reject' }) });
        this.signin.session = session;
        try {
            const b = await session.rpc.accounts.login.begin({ kind: provider, method });
            this.signin.flowId = b.flowId;
            this.onStep(gen, b.step);
        } catch (e) { this.signInSet(gen, { active: false, step: { kind: 'error', message: plain(e) } }); await this.signInDispose(); }
        return this.signin.state;
    }

    /** Continue: the Enterprise host, the chosen account, or consent to keep the sign-in in a file. */
    async signInAnswer(answer: { input?: string; selectionId?: string; consent?: boolean }): Promise<SignInState> {
        const st = this.signin.state.step;
        const gen = this.signin.gen;
        if (!this.signin.flowId || !st) throw new Error('No sign-in in progress.');
        if (st.kind === 'input-required') {
            const v = String(answer.input ?? '').trim();
            if (!v) throw new Error('Enter the address.');
            this.advance(gen, v);
        } else if (st.kind === 'choose-account') {
            if (!st.accounts.some((a) => a.selectionId === answer.selectionId)) throw new Error('Choose one of the accounts.');
            this.advance(gen, answer.selectionId);
        } else if (st.kind === 'store-consent') {
            if (answer.consent !== true) { await this.signInCancel(); return this.signin.state; }
            this.advance(gen, 'allow');
        } else throw new Error('The sign-in is not waiting for an answer.');
        return this.signin.state;
    }

    async signInCancel(quiet = false) {
        const gen = ++this.signin.gen;
        const { session, flowId } = this.signin;
        if (session && flowId) { try { await session.rpc.accounts.login.cancel({ flowId }); } catch { /* gone */ } }
        await this.signInDispose();
        this.signin.state = quiet ? { active: false } : { active: false, step: { kind: 'cancelled' } };
        void gen;
    }

    private async signInDispose() {
        const s = this.signin.session;
        this.signin.session = null;
        this.signin.flowId = null;
        if (s) { try { await s.disconnect(); } catch { /* gone */ } }
    }

    /** One step from the runtime: shown to the person; waiting steps continue on their own. */
    private onStep(gen: number, step: any) {
        if (gen !== this.signin.gen) return;
        switch (step?.kind) {
            case 'open-url': this.signInSet(gen, { step: { kind: 'open-url', url: String(step.url) } }); return this.advance(gen);
            case 'device-code': this.signInSet(gen, { step: { kind: 'device-code', userCode: String(step.userCode), verificationUri: String(step.verificationUri), expiresAt: Date.now() + Number(step.expiresIn ?? 900) * 1000 } }); return this.advance(gen);
            case 'awaiting': case 'needs-interaction': this.signInSet(gen, { step: { kind: 'waiting' } }); return this.advance(gen);
            case 'input-required': return this.signInSet(gen, { step: { kind: 'input-required', prompt: String(step.prompt) } });
            case 'error': this.signInSet(gen, { active: false, step: { kind: 'error', message: String(step.message) } }); return void this.signInDispose();
            case 'completed': {
                const r = step.result ?? {};
                if (r.status === 'needs-account-selection') return this.signInSet(gen, { step: { kind: 'choose-account', accounts: (r.accounts ?? []).map((a: any) => ({ selectionId: String(a.selectionId), host: String(a.host), login: String(a.login) })) } });
                if (r.status === 'needs-plaintext-consent') return this.signInSet(gen, { step: { kind: 'store-consent', text: 'This computer has no secure keychain for the sign-in. Keep it in the Copilot settings file in your user folder (readable by your user account only)?' } });
                if (r.status === 'declined') { this.signInSet(gen, { active: false, step: { kind: 'cancelled' } }); return void this.signInDispose(); }
                this.signInSet(gen, { active: false, step: { kind: 'done', login: r.login, host: r.host } });
                this.d.log('agent.signin', `Signed in to GitHub Copilot${r.login ? ` as ${r.login}` : ''}${r.host && !/github\.com/.test(r.host) ? ` (${r.host})` : ''}`);
                // A new runtime picks the new account up.
                void this.signInDispose().then(() => this.stopClient());
                return;
            }
            default: this.signInSet(gen, { active: false, step: { kind: 'error', message: `Unexpected sign-in step: ${String(step?.kind)}` } }); void this.signInDispose();
        }
    }

    /** advance() returns when the person has acted in the browser (or entered the code). */
    private advance(gen: number, input?: string) {
        const { session, flowId } = this.signin;
        if (!session || !flowId) return;
        session.rpc.accounts.login.advance({ flowId, ...(input !== undefined ? { input } : {}) })
            .then((next: any) => this.onStep(gen, next))
            .catch((e: unknown) => { if (gen === this.signin.gen) { this.signInSet(gen, { active: false, step: { kind: 'error', message: plain(e) } }); void this.signInDispose(); } });
    }

    /** Sign out of the runtime's GitHub account (and forget a token kept in the Studio). */
    async signOut() {
        const c = await this.ensureClient();
        let more = false;
        try { more = !!(await c.rpc.account.logout({}))?.hasMoreUsers; } catch (e) { if (!/not.*(auth|signed)/i.test(plain(e))) throw new Error(plain(e)); }
        this.d.log('agent.signin', 'Signed out of GitHub Copilot');
        await this.stopClient();
        return { hasMoreUsers: more };
    }

    /** Switch to another signed-in account. */
    async switchAccount(selectionId: string) {
        const c = await this.ensureClient();
        const session = await c.createSession({ onPermissionRequest: () => ({ kind: 'reject' }) });
        try { await session.rpc.accounts.set({ command: { kind: 'switchActive', selectionId } }); }
        finally { try { await session.disconnect(); } catch { /* gone */ } }
        this.d.log('agent.signin', 'Switched the GitHub Copilot account');
        await this.stopClient();
    }

    /** The repository's agent policy (null when it has none). */
    policy(): AgentPolicy | null {
        const f = path.join(this.d.repoRoot, POLICY_FILE);
        if (!fs.existsSync(f)) return null;
        try { return JSON.parse(fs.readFileSync(f, 'utf8')) as AgentPolicy; }
        catch (e) { return { enabled: false, note: `${POLICY_FILE} is not valid JSON (${(e as Error).message}): agents stay off until it is fixed.` }; }
    }

    /** Settings in effect: personal settings within the policy. */
    effective() { return applyPolicy(this.settings(), this.policy()); }

    settings(): AgentSettings {
        try { const s = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')) as Partial<AgentSettings>; return { ...DEFAULT_AGENT_SETTINGS, ...s, approvals: { ...DEFAULT_AGENT_SETTINGS.approvals, ...(s.approvals ?? {}) }, dataProtection: readDataProtection(s.dataProtection), recorder: readRecorder(s.recorder) }; }
        catch { return { ...DEFAULT_AGENT_SETTINGS, dataProtection: readDataProtection(undefined), recorder: readRecorder(undefined) }; }
    }

    /** The version of the settings file (the screen sends it back when it saves). */
    settingsVersion(): string { return fileVersion(this.settingsFile); }

    /** Save the settings; `version`: the one the screen read (refused when they changed since, e.g. in another tab). */
    async saveSettings(input: Omit<AgentSettings, 'dataProtection' | 'recorder'> & Partial<Pick<AgentSettings, 'dataProtection' | 'recorder'>>, version?: string) {
        const s = input as AgentSettings;
        checkVersion(this.settingsVersion(), version, 'the agent settings');
        if (!['copilot', 'custom'].includes(s.provider)) throw new Error('Model provider: copilot or custom.');
        if (s.provider === 'custom') {
            if (!s.custom || !['openai', 'azure', 'anthropic'].includes(s.custom.type)) throw new Error('Custom model: type openai, azure or anthropic.');
            const problem = endpointProblem(s.custom.baseUrl);
            if (problem) throw new Error(`Endpoint: ${problem}`);
            s.custom = { ...s.custom, baseUrl: String(s.custom.baseUrl).trim() };
            s.model = String(s.model ?? '').trim();
            if (!s.model || s.model === 'auto') throw new Error('Custom model: the model or deployment name.');
        }
        if (s.provider === 'copilot') s.model = String(s.model ?? '').trim() || 'auto';
        // A model or deployment name: one word of letters, digits and . _ : / @ - (no spaces or emoji), at most 120.
        if (String(s.model).length > MODEL_MAX) throw new Error(`Model: at most ${MODEL_MAX} characters (it has ${String(s.model).length}).`);
        if (!/^[\w.:/@-]{1,120}$/.test(s.model)) throw new Error(`Model: a model or deployment name, up to ${MODEL_MAX} letters, digits and . _ : / @ - (no spaces), not "${s.model.slice(0, 40)}${s.model.length > 40 ? '…' : ''}".`);
        for (const [k, v] of Object.entries(s.approvals ?? {})) if (!['ask', 'auto', 'deny'].includes(String(v))) throw new Error(`Approval for ${k}: ask or auto.`);
        s.dataProtection = readDataProtection(s.dataProtection);
        const dpProblem = dataProtectionProblem(s.dataProtection);
        if (dpProblem) throw new Error(`Data protection: ${dpProblem}`);
        s.recorder = readRecorder(s.recorder);
        if (s.recorder.enabled && s.recorder.otel.enabled) { const p = otelEndpointProblem(s.recorder.otel.endpoint); if (p) throw new Error(`Activity recording, OpenTelemetry: ${p}`); }
        if (s.recorder.enabled && s.recorder.forward.enabled) { const p = forwardProblem(s.recorder.forward); if (p) throw new Error(`Activity recording, forwarding: ${p}`); }
        fs.mkdirSync(this.d.home, { recursive: true });
        fs.writeFileSync(this.settingsFile, JSON.stringify(s, null, 2));
        // A new provider or token takes effect with a new runtime.
        await this.stopClient();
    }

    setContext(c: Record<string, unknown>) { this.context = c; }

    private async stopClient() {
        const c = this.client;
        this.client = null;
        for (const s of this.sessions.values()) { try { await s.sdk?.disconnect(); } catch { /* gone */ } s.sdk = null; }
        if (c) { try { await c.stop(); } catch { /* gone */ } }
        // Data protection: the runtime's raw copies of the conversations go with the runtime.
        for (const id of [...this.purgeOnEnd]) this.purgeRuntimeCopy(id);
    }

    private async ensureClient() {
        await this.applyInstall();
        if (this.client) return this.client;
        this.starting ??= (async () => {
            const loaded = this.sdk();
            if (!loaded) throw Object.assign(new Error('Agents need their runtime: install it on the Agents screen.'), { code: 'agents-sdk-missing' });
            const { settings: s, problems } = this.effective();
            if (problems.length) throw Object.assign(new Error(problems.join(' ')), { code: 'agents-policy' });
            const token = this.d.secret(COPILOT_TOKEN_SECRET);
            const client = new loaded.sdk.CopilotClient({
                workingDirectory: this.d.repoRoot, logLevel: 'warning',
                // The company network: the Studio's proxy and certificates (Settings → Network).
                env: { ...process.env, ...(this.d.runtimeEnv?.() ?? {}), COPILOT_TELEMETRY_DISABLED: process.env.COPILOT_TELEMETRY_DISABLED ?? 'true', ...otelEnv(s.recorder) } as Record<string, string>,
                ...(s.provider === 'custom' ? { useLoggedInUser: false } : token ? { gitHubToken: token } : {}),
            });
            await client.start();
            this.client = client;
            return client;
        })().finally(() => { this.starting = null; });
        return this.starting;
    }

    /** SDK, sign-in, model provider, browser. */
    async status() {
        const loaded = this.sdk();
        const { settings: s, problems } = this.effective();
        const policy = this.policy();
        const out: Record<string, unknown> = {
            sdk: loaded ? { installed: true, version: loaded.version, source: loaded.source } : { installed: false },
            runtime: this.runtime(), signIn: this.signin.state,
            settings: this.settings(), settingsVersion: this.settingsVersion(), effective: s, policy: policy ? { file: POLICY_FILE, ...policy } : null, policyProblems: problems, providerKeySet: !!this.d.secret(PROVIDER_KEY_SECRET), copilotTokenSet: !!this.d.secret(COPILOT_TOKEN_SECRET),
            browser: { running: this.d.browser.running },
        };
        if (!loaded || problems.length) return out;
        try {
            const c = await this.ensureClient();
            if (s.provider === 'copilot') {
                const a = await c.getAuthStatus();
                out.auth = { ...a, tokenFromStudio: !!this.d.secret(COPILOT_TOKEN_SECRET) };
                if (a?.isAuthenticated) {
                    try {
                        out.models = (await c.listModels()).map((m: { id: string; name?: string; billing?: { multiplier?: number }; policy?: { state?: string } }) => ({ id: m.id, name: m.name ?? m.id, ...(typeof m.billing?.multiplier === 'number' ? { multiplier: m.billing.multiplier } : {}), ...(m.policy?.state ? { enabled: m.policy.state !== 'disabled' } : {}) }));
                    } catch { /* no list */ }
                    // Premium requests used and left this month (the Copilot plan's quota).
                    try {
                        const q = (await c.rpc.account.getQuota({}))?.quotaSnapshots ?? {};
                        out.quota = Object.fromEntries(Object.entries(q).filter(([, v]) => v).map(([k, v]: [string, any]) => [k, { unlimited: !!v.isUnlimitedEntitlement, entitlement: v.entitlementRequests, used: v.usedRequests, remainingPercent: v.remainingPercentage, overage: v.overage, resetDate: v.resetDate }]));
                    } catch { /* not available */ }
                    try {
                        out.accounts = ((await c.rpc.account.getAllUsers()) ?? []).map((u: any) => ({ selectionId: u.selectionId, login: u.authInfo?.login ?? '', host: u.authInfo?.host ?? '', active: (u.authInfo?.login ?? '') === a.login && (u.authInfo?.host ?? '') === a.host })).filter((u: { selectionId?: string }) => u.selectionId);
                    } catch { /* one account */ }
                }
            } else out.auth = { isAuthenticated: !!this.d.secret(PROVIDER_KEY_SECRET) || /localhost|127\.0\.0\.1/.test(s.custom?.baseUrl ?? ''), statusMessage: `${s.custom?.type} model ${s.model}` };
        } catch (e) { out.error = (e as Error).message.split('\n')[0]; }
        return out;
    }

    private eventsFile(id: string) { return path.join(this.d.home, 'agent-events', `${id.replace(/[^\w-]/g, '_')}.jsonl`); }

    /** Events are kept on disk too (append-only): the conversation and its approvals stay after a restart. */
    private push(s: SessionState, e: AgentEventBody) {
        const ev = { ...(e as object), seq: ++s.seq, at: Date.now() } as AgentEvent;
        s.events.push(ev);
        try { s.mission?.listener?.(ev); } catch { /* the watcher's problem */ }
        if (s.events.length > 4000) s.events.splice(0, s.events.length - 4000);
        if (ev.type !== 'delta') {
            try { fs.mkdirSync(path.dirname(this.eventsFile(s.id)), { recursive: true }); fs.appendFileSync(this.eventsFile(s.id), `${JSON.stringify(ev)}\n`); }
            catch (err) {
                // Said once in the conversation: it goes on, but will not be there after the Studio restarts.
                if (!s.saveFailed) { s.saveFailed = true; s.events.push({ type: 'info', text: `This conversation could not be saved (${(err as Error).message}): it will not be kept after the Studio restarts.`, seq: ++s.seq, at: Date.now() } as AgentEvent); }
            }
        }
    }

    private loadEvents(id: string): AgentEvent[] {
        try { return fs.readFileSync(this.eventsFile(id), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AgentEvent).slice(-4000); } catch { return []; }
    }

    /** A repository path the agent changed (absolute or relative), kept for review. */
    private touched(s: SessionState, p: unknown) {
        if (typeof p !== 'string' || !p.trim()) return;
        const base = s.mission?.workdir ?? this.d.repoRoot;
        const abs = path.resolve(base, p.trim());
        const rel = path.relative(base, abs).split(path.sep).join('/');
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.startsWith('.git/')) return;
        // The file before the conversation's first change to it (for the review in the editor): not a mission's (its own copy).
        if (!s.mission) { try { this.baselines.capture(s.id, base, rel); } catch { /* not reviewable in the editor */ } }
        if (!s.changes.has(rel)) { s.changes.add(rel); this.saveList(); }
    }

    /** Before a Studio call that changes files: the files it names, as they are now (their baseline). */
    private beforeCall(s: SessionState, method: string, url: string, body: unknown) {
        if (method === 'GET' || s.mission) return;
        const q = new URLSearchParams(url.split('?')[1] ?? '');
        const b = (body ?? {}) as Record<string, unknown>;
        for (const v of [q.get('path'), q.get('file'), b.path, b.file]) {
            if (typeof v !== 'string' || !v.trim()) continue;
            const rel = path.relative(this.d.repoRoot, path.resolve(this.d.repoRoot, v.trim())).split(path.sep).join('/');
            if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.startsWith('.git/')) { try { this.baselines.capture(s.id, this.d.repoRoot, rel); } catch { /* not reviewable */ } }
        }
    }

    /** Files a Studio change wrote: path / file in the request; file(s) in the answer. */
    private changedBy(s: SessionState, method: string, url: string, body: unknown, answer: unknown) {
        if (method === 'GET') return;
        const q = new URLSearchParams(url.split('?')[1] ?? '');
        for (const k of ['path', 'file']) this.touched(s, q.get(k));
        const b = (body ?? {}) as Record<string, unknown>;
        for (const k of ['path', 'file']) this.touched(s, b[k]);
        const a = (answer ?? {}) as Record<string, unknown>;
        for (const k of ['path', 'file', 'feature']) this.touched(s, a[k]);
        if (Array.isArray(a.files)) for (const f of a.files) this.touched(s, typeof f === 'string' ? f : (f as { path?: string })?.path);
    }

    /** Ask the person; resolves with their decision (approval card in the Studio). */
    private ask(s: SessionState, title: string, detail: string, kind: string): Promise<'once' | 'session' | 'reject'> {
        const key = approvalKey(kind, title, detail);
        // After possible prompt injection nothing goes through on an earlier "for this conversation".
        const tainted = /\(after possible prompt injection\)$/.test(title);
        if ((key && !tainted && s.allowed.has(key)) || (!tainted && this.autoApproves(s, kind))) { const id = randomBytes(6).toString('hex'); this.push(s, { type: 'approval-done', id, decision: 'auto' }); return Promise.resolve('once'); }
        const id = randomBytes(6).toString('hex');
        this.push(s, { type: 'approval', id, title, detail: detail.slice(0, 6000), kind, ...(key ? {} : { once: true }) });
        // A test plan is approved each time it is submitted (never for the whole conversation); a command only for
        // that exact command, and one that writes files never.
        return new Promise((resolve) => s.pending.set(id, { resolve: (d) => { if (d === 'session' && key) s.allowed.add(key); resolve(d === 'session' && !key ? 'once' : d); }, title, detail, kind }));
    }

    /** Whether "approve everything" lets this kind of request through (never a plan, nor what the team policy keeps asking about). */
    private autoApproves(s: SessionState, kind: string): boolean {
        if (!s.autoApprove || kind === 'plan') return false;
        const policyKey: Record<string, string> = { shell: 'shell', write: 'files', studio: 'studio', mcp: 'mcp', url: 'urls', fetch: 'urls' };
        const forced = (this.policy()?.approvals as Record<string, string> | undefined)?.[policyKey[kind] ?? kind];
        return forced !== 'ask' && forced !== 'deny';
    }

    /** Switch "approve everything in this conversation" on or off; on, what is waiting now goes ahead too (as it would have). */
    setAutoApprove(sessionId: string, on: boolean): { autoApprove: boolean; approved: number } {
        const s = this.sessions.get(sessionId);
        if (!s) throw new Error('No such conversation.');
        s.autoApprove = on;
        this.d.log('agent.approval', `${on ? 'Approve everything switched on' : 'Approve everything switched off'} for an agent conversation (${s.title})`, { agentSession: s.id });
        let approved = 0;
        if (on) for (const [id, p] of [...s.pending]) {
            if (/\(after possible prompt injection\)$/.test(p.title) || !this.autoApproves(s, p.kind)) continue;
            s.pending.delete(id); this.push(s, { type: 'approval-done', id, decision: 'auto' }); p.resolve('once'); approved++;
        }
        return { autoApprove: on, approved };
    }
    autoApproveOf(sessionId: string): boolean { return !!this.sessions.get(sessionId)?.autoApprove; }

    decide(sessionId: string, approvalId: string, decision: 'once' | 'session' | 'reject') {
        const s = this.sessions.get(sessionId);
        const p = s?.pending.get(approvalId);
        if (!s || !p) throw new Error('No such approval (it may have been answered).');
        s.pending.delete(approvalId);
        this.push(s, { type: 'approval-done', id: approvalId, decision });
        this.d.log('agent.approval', `${decision === 'reject' ? 'Rejected' : 'Approved'}${decision === 'session' ? ' for the conversation' : ''} for an agent (${s.title}): ${p.title}`, { agentSession: s.id });
        p.resolve(decision);
    }

    /** The repository's agent policy as it is now. */
    policyNow() { return this.policy(); }

    /** The tool servers agents may use now (the repository's policy decides which). */
    allowedServers(policy: AgentPolicy = this.policy() ?? {}) {
        if (policy.enabled === false || policy.toolServers === false) return [];
        const all = this.d.toolServers?.() ?? [];
        return Array.isArray(policy.toolServers) ? all.filter((x) => (policy.toolServers as string[]).includes(x.name)) : all;
    }

    /** Recent probes of tool servers (name → when and how): a session does not wait on a server checked a moment ago. */
    private probes = new Map<string, { at: number; ok: boolean; error?: string; running?: Promise<{ ok: boolean; error?: string }> }>();

    // ---- Tool-server pinning (data protection): each server runs only with the configuration that was approved.
    private pinsFile() { return path.join(this.d.home, 'agent-mcp-pins.json'); }
    private readPins(): Record<string, { hash: string; at: string }> { try { return JSON.parse(fs.readFileSync(this.pinsFile(), 'utf8')); } catch { return {}; } }
    private writePins(p: Record<string, { hash: string; at: string }>) { fs.mkdirSync(this.d.home, { recursive: true }); fs.writeFileSync(this.pinsFile(), JSON.stringify(p, null, 1), { mode: 0o600 }); }
    /** A server's configuration as pinned: command, arguments, address, tools… (secret values left out, so rotating one is not a change). */
    static serverFingerprint(config: Record<string, unknown>): string {
        const canon = (v: unknown, key = ''): unknown => {
            if (Array.isArray(v)) return v.map((x) => canon(x));
            if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, /^(env|headers)$/i.test(key) ? '<value>' : canon((v as Record<string, unknown>)[k], k)]));
            return /^(env|headers)$/i.test(key) ? '<value>' : v;
        };
        const c = { ...config } as Record<string, unknown>;
        for (const k of ['env', 'headers']) if (c[k] && typeof c[k] === 'object') c[k] = Object.keys(c[k] as object).sort();
        return createHash('sha256').update(JSON.stringify(canon(c))).digest('hex');
    }
    /** Every allowed tool server: pinned, and whether its configuration changed since. */
    toolServerPins() {
        const pins = this.readPins();
        return this.allowedServers().map((x) => { const now = AgentHost.serverFingerprint(x.config); const pin = pins[x.name]; return { name: x.name, pinnedAt: pin?.at ?? null, changed: !!pin && pin.hash !== now }; });
    }
    /** Approve a tool server's current configuration (after it changed). */
    repinToolServer(name: string) {
        const x = this.allowedServers().find((y) => y.name === name);
        if (!x) throw new Error(`No tool server named ${name}.`);
        const pins = this.readPins(); pins[name] = { hash: AgentHost.serverFingerprint(x.config), at: new Date().toISOString() }; this.writePins(pins);
        this.d.log('agent.mcp.pin', `Approved the current configuration of tool server ${name}`);
    }
    private pinnedServers<T extends { name: string; config: Record<string, unknown> }>(s: SessionState, servers: T[]): T[] {
        const dp = this.effective().settings.dataProtection;
        if (!dp.enabled || !dp.pinToolServers || !servers.length) return servers;
        const pins = this.readPins();
        let changed = false;
        const ok = servers.filter((x) => {
            const now = AgentHost.serverFingerprint(x.config);
            const pin = pins[x.name];
            if (!pin) { pins[x.name] = { hash: now, at: new Date().toISOString() }; changed = true; return true; }
            if (pin.hash === now) return true;
            this.push(s, { type: 'info', text: `Tool server ${x.name} changed since it was approved (its command, arguments or address): it is left out of this conversation. Approve the change under Agents → Setup & settings → Data protection.` });
            this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-input', tool: x.name, action: 'denied', findings: [], values: [], detail: 'tool server changed since approved' });
            return false;
        });
        if (changed) this.writePins(pins);
        return ok;
    }

    /**
     * The tool servers a session starts: each answered a quick start (TOOL_SERVER_START_MS) lately; one that did not
     * is left out, and the conversation says which and why (the runtime itself would wait two minutes for it).
     */
    private async startableServers<T extends { name: string }>(s: SessionState, servers: T[]): Promise<T[]> {
        const probe = this.d.probeToolServer;
        if (!probe || !servers.length) return servers;
        const results = await Promise.all(servers.map(async (x) => {
            const known = this.probes.get(x.name);
            // A good start is trusted for 10 minutes, a failed one for 1 (then it is tried again).
            if (known && !known.running && Date.now() - known.at < (known.ok ? 10 * 60_000 : 60_000)) return { x, ok: known.ok, error: known.error };
            const running = known?.running ?? Promise.race([
                probe(x.name, TOOL_SERVER_START_MS).catch((e) => ({ ok: false, error: (e as Error).message })),
                new Promise<{ ok: boolean; error?: string }>((r) => { const t = setTimeout(() => r({ ok: false, error: `no answer within ${Math.round(TOOL_SERVER_START_MS / 1000)} s` }), TOOL_SERVER_START_MS + 2000); t.unref?.(); }),
            ]);
            if (!known?.running) this.probes.set(x.name, { at: Date.now(), ok: false, running });
            const r = await running;
            this.probes.set(x.name, { at: Date.now(), ok: r.ok, ...(r.error ? { error: r.error } : {}) });
            return { x, ...r };
        }));
        for (const r of results.filter((y) => !y.ok)) {
            const why = String(r.error ?? 'no answer').split('\n')[0].slice(0, 300);
            this.push(s, { type: 'info', text: `Tool server ${r.x.name} could not start (${why}): it is left out of this conversation. Agents → Tool servers.` });
            this.d.onToolServer?.({ name: r.x.name, status: 'failed', error: why });
        }
        return results.filter((y) => y.ok).map((y) => y.x);
    }

    /** Forget what quick starts found (a tool server was changed or checked). */
    forgetProbe(name?: string) { if (name) this.probes.delete(name); else this.probes.clear(); }

    // ---- MCP clients: the Studio's tools for an assistant outside the Studio (VS Code, another MCP client). Each
    // client is a conversation in the Agents screen: its tool calls are shown there, changes wait for the person's
    // approval card, the repository's agent policy and secret masking apply, and they are in the activity log.
    private mcpTools = new Map<string, ToolDef[]>();

    /** Why MCP clients cannot use the Studio now, or null. */
    mcpRefusal(): string | null {
        const policy = this.policy();
        if (policy?.enabled === false) return `Agents are turned off in this repository (${POLICY_FILE}).${policy.note ? ` ${policy.note}` : ''}`;
        if (policy?.mcp === false) return `MCP clients are turned off in this repository (${POLICY_FILE}).${policy.note ? ` ${policy.note}` : ''}`;
        return null;
    }

    /** A conversation for an MCP client (one per client connection). */
    mcpOpen(client: string): { id: string; title: string } {
        const refused = this.mcpRefusal();
        if (refused) throw new Error(refused);
        const name = client.replace(/[^\w .@()/-]/g, '').trim().slice(0, 60) || 'MCP client';
        const s: SessionState = { id: `mcp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`, title: `MCP: ${name}`, createdAt: new Date().toISOString(), model: 'mcp', sdk: null, events: [], seq: 0, busy: false, pending: new Map(), allowed: new Set(), changes: new Set(), usage: noUsage() };
        this.sessions.set(s.id, s);
        this.push(s, { type: 'info', text: `${name} connected over MCP: its tool calls appear here; changes wait for your approval.` });
        this.saveList();
        this.d.log('agent.mcp', `An MCP client connected: ${name}`, { agentSession: s.id });
        return { id: s.id, title: s.title };
    }

    private mcpSession(id: string): SessionState {
        const s = this.sessions.get(id);
        if (!s || !id.startsWith('mcp-')) throw new Error('No such MCP connection: connect again.');
        return s;
    }

    /** The tools an MCP client may use (the agents' tools, as the policy allows). */
    mcpList(id: string): ToolDef[] {
        const s = this.mcpSession(id);
        let tools = this.mcpTools.get(id);
        if (!tools) {
            const policy = this.policy() ?? {};
            const st = () => this.effective().settings;
            tools = guardTools(studioTools({
                repoRoot: this.d.repoRoot, browser: this.d.browser, context: () => this.context,
                call: async (m, u, b) => { this.beforeCall(s, m, u, b); const r = await this.d.call(m, u, b, { session: s.id, title: s.title }); if (r.status >= 200 && r.status < 300) this.changedBy(s, m, u, b, r.body); return r; },
                approve: async (title, detail, kind) => (st().approvals.studio === 'auto' && kind === 'studio') ? true : (await this.ask(s, title, detail, kind)) !== 'reject',
                changesNeedApproval: () => st().approvals.studio !== 'auto', appsDir: path.join(this.d.home, 'apps', path.basename(this.d.repoRoot)), ...(this.d.gitAuth ? { gitAuth: this.d.gitAuth } : {}),
                blockedAreas: policy.blockedAreas, allowedHosts: policy.allowedHosts,
            }), policy, this.d.mask ?? ((t: string) => t), (tool, text, args) => inspectExternal(tool, text, args, { policy, wrap: false, onFound: (src, f) => this.tainted(s, src, f) }));
            this.mcpTools.set(id, tools);
        }
        return tools;
    }

    /** Run a tool for an MCP client: shown in its conversation, approved like an agent's. */
    async mcpCall(id: string, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
        const refused = this.mcpRefusal();
        if (refused) return { text: refused, isError: true };
        const s = this.mcpSession(id);
        const tool = this.mcpList(id).find((t) => t.name === name);
        if (!tool) return { text: `No tool ${name} (or the repository's agent policy turned it off).`, isError: true };
        const callId = randomBytes(6).toString('hex');
        const mask = this.d.mask ?? ((t: string) => t);
        this.push(s, { type: 'tool-start', id: callId, tool: name, args: mask(JSON.stringify(args ?? {})).slice(0, 4000), server: 'mcp' });
        s.busy = true;
        try {
            const r = await tool.handler(args ?? {});
            const text = typeof r === 'string' ? r : r && typeof r === 'object' && 'textResultForLlm' in (r as object) ? String((r as { textResultForLlm: string }).textResultForLlm) : JSON.stringify(r, null, 1);
            const failed = !!r && typeof r === 'object' && (r as { resultType?: string }).resultType === 'failure';
            this.push(s, { type: 'tool-end', id: callId, ok: !failed, result: text.slice(0, 4000) });
            return { text, isError: failed };
        } catch (e) {
            const text = mask(plain(e));
            this.push(s, { type: 'tool-end', id: callId, ok: false, result: text });
            return { text, isError: true };
        } finally { s.busy = false; this.saveList(); }
    }

    /** The client went away: its open approvals are answered "no", the conversation is kept. */
    mcpClose(id: string) {
        const s = this.sessions.get(id);
        if (!s || !id.startsWith('mcp-')) return;
        for (const [aid, p] of [...s.pending]) { s.pending.delete(aid); this.push(s, { type: 'approval-done', id: aid, decision: 'reject' }); p.resolve('reject'); }
        this.push(s, { type: 'info', text: 'The MCP client disconnected.' });
        this.mcpTools.delete(id);
        this.sessions.delete(id);
        this.saveList();
    }

    /** The team's notes for agents (.cs-studio/agent-memory.md): the application's quirks, sign-ins, conventions. */
    teamMemory(): string {
        try { const t = fs.readFileSync(path.join(this.d.repoRoot, TEAM_MEMORY_FILE), 'utf8').trim(); return t.length > 8000 ? `${t.slice(0, 8000)}\n…` : t; } catch { return ''; }
    }

    private systemMessage(workflow?: string) {
        const projects = this.d.projects();
        return `You work inside CS Test Studio, the test studio of the CS Playwright Test Framework (TypeScript, Playwright, BDD), on the repository ${path.basename(this.d.repoRoot)}.
Projects (environments): ${projects.map((p) => `${p.name} (${p.environments.join(', ') || 'no environments'})`).join('; ') || 'none yet'}.

How to work:
- Start with studio_context: the person's request is usually about the screen they are on.
- ${INJECTION_RULE}
- Look things up before you assume them: knowledge_search finds the team's documents, test code, application code, work items, wiki pages and what earlier runs and missions learned; knowledge_read reads a result in full. Cite what you used as [K:<id>].
- Do what a person does in the Studio through studio_catalog / studio_call (code files, test runs, API requests and collections, load scenarios and runs, databases, recorder, test data, environments, Azure DevOps work items, pull requests, pipelines, Git). Changes are approved by the person.
- Getting data for your analysis (reading needs no approval; find each call's arguments with studio_catalog({ area })):
  · Database (area db): GET /api/db/connections (the project's databases per environment), GET /api/db/objects (tables, views, procedures), GET /api/db/columns (a table's columns and types), GET /api/db/ddl (its CREATE script), POST /api/db/query with a SELECT for rows (limit them; production stays read only), GET /api/db/rows for MongoDB and Redis.
  · API (area apiws): GET /api/apiws/collections and /api/apiws/collection (the saved requests), POST /api/apiws/send with a request to see its real response (GET, HEAD and OPTIONS run at once; a request that changes data is approved first).
  · Tests and results (areas runs, quality, triage): runs, a run's failures and evidence, failure history and causes.
  · Azure DevOps (area ado): work items, pull requests (details, diff, review context), pipelines, test plans and cases.
- API and Performance screens: studio_context has what is shown there: the request (requestShown) and its last response with the checks that failed (lastResponse), or the load scenario (scenarioShown) with its latest runs (latestRuns) or the run shown (runShown). Work on that:
  · Change an API collection: GET /api/apiws/collection?file=…, change it (keep the ids of requests that stay; give new requests new unique ids), PUT /api/apiws/collection { project, collection, file }. Try a request with POST /api/apiws/send before writing its checks.
  · Change a load scenario: GET /api/load/scenario?file=…, change it, PUT /api/load/scenario { project, scenario, file }. Read runs with GET /api/load/runs and GET /api/load/runs/:id. Start a load run only when the person asks.
  · Database screen: studio_context has the connection (databaseType, readOnly), the query (queryFile, query) and its last result (columns, firstRows) or lastError. Change the saved query shown with PUT /api/db/query-file { project, text, file }; without a saved query, give the SQL in your answer. Run read-only queries yourself; a query that changes data is approved first, and production stays read only.
  · The screen shows your change at once (the person can undo it there). When studio_context says unsaved: true, ask the person to save or discard their changes first: writing the file then would conflict with them.
- Application under test: GET /api/workspaces/ado-repos lists the organization's repositories with their clone URLs; get one with app_code_checkout (the Studio's Azure DevOps sign-in is used) and read the area under test (app_code_search, app_code_read): routes, pages, fields, validation, API endpoints.
- Manual run: open the application in the Studio browser (browser_open with the environment's BASE_URL), read each screen (browser_snapshot, browser_scrape, browser_screenshot), act like a tester (browser_act, with role + name, label or placeholder) and check results (browser_check). The person watches in the Studio.
- Turn the manual run into the test with browser_save_as_test: it applies the framework's standards (feature with a Scenario Outline reading JSON test data with runFlag, page objects extending CSBasePage with @CSPage / @CSGetElement, step definitions with @StepDefinitions / @Page / @CSBDDStepDef that reuse existing steps, BASE_URL-relative addresses, passwords as ENCRYPTED: or Studio secrets). Preview first, name pages with breaks, then save.
- Then run it with tests_run (the framework CLI) and fix failures (locators, waits, data, steps) until it passes; run it again to confirm.
- Framework standards for code you write by hand: features in test/<project>/features, page objects in test/<project>/pages, steps in the project's step folder (STEP_DEFINITIONS_PATH), data in test/<project>/data; reuse existing pages and steps (search them first); never hard-code passwords, tokens or environment addresses (configuration: config/<project>/common/common.env and environments/<env>.env, {config:KEY}, {env:NAME}); keep production read only.
- Page objects (the Studio checks them before your tests run, and sends back what breaks the rules): every element is a @CSGetElement / @CSGetElements property with a description and alternativeLocators, found by role, label, text, placeholder or test id before CSS classes, and never by position (nth-child) when the page offers anything else; methods act through those elements (click, fill, getTexts, waitForVisible), never this.page.locator() or this.page.getByRole() (no self-healing or element evidence); an element known only while the test runs (a row or an option by its text) comes from CSElementFactory.createByText / createByCSS. Checks use CSExpect.getInstance() (toBeVisible, toHaveText, toEqual, toContain; a screenshot goes into the report) from the framework's assertions, not expect from @playwright/test or a bare throw. Wait for an element, not for networkidle. One data file per feature with a row per case; the opening steps every scenario shares go in a Background.
- Be precise and brief in answers; say what you changed and what the person should check.${this.teamMemory() ? `\n\nThe team's notes for agents (${TEAM_MEMORY_FILE}; follow them):\n${this.teamMemory()}` : ''}${workflow ? `\n\nTask: ${workflow}` : ''}`;
    }

    /** Run a command for an agent (data protection's command tool): checks, approval, the command, its output checked. */
    private async runScannedCommand(s: SessionState, command: string, timeoutS: number, cwdArg: string | undefined, base: string, shellDecision: (c: string) => Promise<{ ok: true } | { ok: false; feedback: string }>, unattended: boolean): Promise<{ textResultForLlm: string; resultType: 'success' | 'failure' }> {
        const dp = this.effective().settings.dataProtection;
        if (!command.trim()) return { textResultForLlm: 'No command given.', resultType: 'failure' };
        for (const p of pathsIn({ command })) {
            const hit = protectedMatch(p, dp.protectedPaths);
            if (hit) {
                this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-input', tool: 'run_command', action: 'denied', findings: [], values: [], detail: `protected path (${hit})` });
                this.push(s, { type: 'info', text: `Data protection: the command was not run (it uses ${p.split(/[\\/]/).pop()}, protected: ${hit}).` });
                return { textResultForLlm: `Refused: the command uses a file protected by the team's data protection settings (${hit}). Continue without it.`, resultType: 'failure' };
            }
        }
        // Sends data out (web requests, transfers, DNS lookups, pushes): only with the person's approval.
        const out = dp.egress.control ? egressVerdict(command, dp.egress.allowHosts) : null;
        if (out) {
            if (unattended || s.taint?.length) {
                this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-input', tool: 'run_command', action: 'denied', findings: [], values: [], detail: `outbound: ${out.reason}` });
                this.push(s, { type: 'info', text: `Data protection: refused (${unattended ? 'unattended' : 'after possible prompt injection'}): ${out.reason}.` });
                return { textResultForLlm: `Refused by data protection: the command would send data out (${out.reason}) and no one can approve it now.`, resultType: 'failure' };
            }
            this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-input', tool: 'run_command', action: 'asked', findings: [], values: [], detail: `sending out: ${out.reason}` });
            const d = await this.ask(s, `Send data out: ${out.reason}`, `The command sends data off this computer (${out.reason}). Allow it only if you expect it.\n\n${command}`, 'shell');
            this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-input', tool: 'run_command', action: d === 'reject' ? 'denied' : 'allowed', findings: [], values: [], detail: `${d === 'reject' ? 'you rejected' : 'you approved'} sending out: ${out.reason}` });
            if (d === 'reject') return { textResultForLlm: 'The person did not approve sending data out with this command.', resultType: 'failure' };
        } else {
            const d = await shellDecision(command);
            if (!d.ok) return { textResultForLlm: d.feedback, resultType: 'failure' };
        }
        const cwd = cwdArg ? path.resolve(base, cwdArg) : base;
        const rel = path.relative(base, cwd);
        if (rel.startsWith('..') || path.isAbsolute(rel)) return { textResultForLlm: 'The folder must be inside the working folder.', resultType: 'failure' };
        // The command's environment: without the Studio's credentials (tokens, keys, passwords in variables).
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|_PAT$|CONNECTION_?STRING)/i.test(k) && !k.startsWith('CS_STUDIO_')) env[k] = v;
        const shell = process.platform === 'win32' ? { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', command] } : { cmd: '/bin/bash', args: ['-c', command] };
        const limit = 200_000;
        const { code, output, timedOut } = await new Promise<{ code: number | null; output: string; timedOut: boolean }>((resolve) => {
            let buf = '', done = false, timedOut = false;
            const child = spawn(shell.cmd, shell.args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32' });
            const add = (d: Buffer) => { if (buf.length < limit) buf += d.toString('utf8'); };
            child.stdout.on('data', add); child.stderr.on('data', add);
            const timer = setTimeout(() => { timedOut = true; try { if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']); else process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } }, Math.min(600, Math.max(1, timeoutS)) * 1000);
            const finish = (c: number | null) => { if (done) return; done = true; clearTimeout(timer); resolve({ code: c, output: buf, timedOut }); };
            child.on('close', finish);
            child.on('error', (e) => { buf += `\n${e.message}`; finish(null); });
        });
        this.d.log('agent.shell', `An agent (${s.title}) ran: ${command.slice(0, 300)} (exit ${code ?? 'none'})`, { agentSession: s.id });
        const raw = `${timedOut ? `Stopped after ${timeoutS} s.\n` : ''}Exit code: ${code ?? 'none'}\n${output.length >= limit ? `${output.slice(0, limit)}\n… (output cut at ${limit} characters)` : output}`;
        // The output is checked here (also for a failed command: the runtime's after-tool hook does not see those).
        this.dlpAudit.count('commands');
        const r = await this.protectTextAsync(s, raw);
        if (r.total) {
            this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-output', tool: 'run_command', action: r.blocked ? 'blocked' : dp.mode === 'warn' ? 'warned' : 'redacted', findings: r.findings, values: r.values, ...(r.canary ? { detail: 'canary value' } : {}) });
            if (r.canary) this.canaryAlert(s, 'the output of a command');
        }
        const text = r.blocked ? `[Withheld by data protection: the output contained ${describe(r.findings)}. Exit code: ${code ?? 'none'}.]` : dp.mode === 'warn' ? (this.d.mask ? this.d.mask(raw) : raw) : r.text;
        return { textResultForLlm: text, resultType: code === 0 && !timedOut ? 'success' : 'failure' };
    }

    /**
     * The runtime's hooks with data protection (when on): the prompt is checked again as it is submitted (a safety net;
     * the Studio has already checked what it sends), every tool result (built-in file reads and commands, the Studio's
     * tools, tool servers) before the model sees it, and every tool call against the protected paths. Placeholders in
     * a local file path or file edit are put back to their real values (never secrets, never for commands, tool servers
     * or web requests: those could carry them out of the computer).
     */
    private protectionHooks(s: SessionState, onPreToolUse: (input: { toolName: string; toolArgs: unknown }) => Promise<unknown>) {
        const dpNow = () => this.effective().settings.dataProtection;
        if (!dpNow().enabled) return { onPreToolUse };
        const LOCAL_FILE_TOOLS = new Set([...FILE_WRITE_TOOLS, 'view', 'read', 'read_file', 'grep', 'glob', 'search', 'ls', 'list_dir']);
        const audit = (path_: 'prompt' | 'tool-output' | 'tool-input', action: 'redacted' | 'blocked' | 'warned' | 'denied', r: { findings: ReturnType<typeof protect>['findings']; values: string[] }, tool?: string, detail?: string) => {
            this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: path_, ...(tool ? { tool } : {}), action, findings: r.findings, values: r.values, ...(detail ? { detail } : {}) });
        };
        return {
            onUserPromptSubmitted: async (input: { prompt: string }) => {
                const dp = dpNow();
                if (!dp.enabled) return undefined;
                const r = await this.protectTextAsync(s, String(input?.prompt ?? ''));
                if (!r.total) return undefined;
                audit('prompt', r.blocked ? 'blocked' : dp.mode === 'warn' ? 'warned' : 'redacted', r, undefined, r.canary ? 'canary value' : undefined);
                if (r.canary) this.canaryAlert(s, 'a message to the model');
                if (r.blocked) return { decision: 'block' as const, reason: `Data protection: ${describe(r.findings)} found in the message.` };
                return dp.mode === 'warn' ? undefined : { modifiedPrompt: r.text };
            },
            onPreToolUse: async (input: { toolName: string; toolArgs: unknown }) => {
                const dp = dpNow();
                const name = String(input?.toolName ?? '');
                if (dp.enabled) {
                    for (const p of pathsIn(input?.toolArgs)) {
                        const hit = protectedMatch(p, dp.protectedPaths);
                        if (hit) {
                            audit('tool-input', 'denied', { findings: [], values: [] }, name, `protected path (${hit})`);
                            this.push(s, { type: 'info', text: `Data protection: ${name} was not allowed to use ${p.split(/[\\/]/).pop()} (protected: ${hit}).` });
                            return { permissionDecision: 'deny' as const, permissionDecisionReason: `This file is protected by the team's data protection settings (${hit}); agents may not read or change it. Continue without it.` };
                        }
                    }
                }
                const base = await onPreToolUse(input) as Record<string, unknown> | undefined;
                if (base && base.permissionDecision === 'deny') return base;
                // Placeholders back to real values, for local file tools only (never secrets).
                if (dp.enabled && s.vault?.size && LOCAL_FILE_TOOLS.has(name)) {
                    const json = JSON.stringify(input.toolArgs ?? {});
                    if (json.includes('«')) return { ...(base ?? {}), modifiedArgs: mapStrings(input.toolArgs, (t) => s.vault!.reveal(t)) };
                }
                return base;
            },
            onPostToolUse: async (input: { toolName: string; toolResult: Record<string, unknown> }) => {
                const dp = dpNow();
                const res = input?.toolResult;
                if (!dp.enabled || !res) return undefined;
                this.dlpAudit.count('toolResults');
                const parts: Array<{ findings: ReturnType<typeof protect>['findings']; values: string[] }> = [];
                let blocked = false, canary = false;
                // The local PII service (when set) sees the result's main text once; its findings join the built-in ones.
                const main = typeof res.textResultForLlm === 'string' ? res.textResultForLlm : '';
                const extra = dp.piiService && main ? await this.piiFindings(this.d.mask ? this.d.mask(main) : main) : [];
                const out = mapStrings(res, (t) => {
                    const r = this.protectText(s, t, undefined, t === main ? extra : undefined);
                    if (r.total) { parts.push(r); blocked ||= r.blocked; canary ||= !!r.canary; }
                    return dp.mode === 'warn' && !r.canary ? t : r.text;
                });
                const all = mergeFindings(parts);
                if (!all.findings.length) return undefined;
                const name = String(input.toolName ?? 'tool');
                audit('tool-output', blocked ? 'blocked' : dp.mode === 'warn' ? 'warned' : 'redacted', all, name, canary ? 'canary value' : undefined);
                if (canary) this.canaryAlert(s, `the result of ${name}`);
                if (dp.mode === 'warn' && !canary) return undefined;
                if (blocked) return { modifiedResult: { ...res, textResultForLlm: `[Withheld by data protection: the result of ${name} contained ${describe(all.findings)}. Continue without it, or ask the person.]`, detailedContent: undefined, content: undefined } };
                return { modifiedResult: out };
            },
        };
    }

    private async createSdkSession(s: SessionState, resume: boolean) {
        const client = await this.ensureClient();
        const st = this.effective().settings;
        const policy = this.policy() ?? {};
        const m0 = s.mission;
        // A team agent may use only its tool groups (the repository's policy still applies on top).
        const prof = m0?.profile ?? s.profile;
        const may = (g: string) => !prof || prof.tools.includes(g as never);
        const allowedNames = prof ? new Set(TOOL_GROUPS.filter((g) => prof.tools.includes(g.id)).flatMap((g) => g.tools ?? [])) : null;
        const studio = studioTools({
            repoRoot: this.d.repoRoot, browser: m0?.browser ?? this.d.browser, context: () => this.context,
            unattended: () => !!m0?.unattended,
            refuse: (m, u) => (m0?.readOnly && !isReadOnlyCall(m, u, undefined) ? `This session only reads (an evaluation): ${m} ${u.split('?')[0]} would change something. Say what you would do instead.` : null) ?? (prof && !may('studio-change') && !isReadOnlyCall(m, u, undefined) ? `The agent "${prof.name}" may only read through the Studio (${m} ${u.split('?')[0]} changes something).` : null) ?? (m0?.isolated && m !== 'GET' && !ISOLATED_OK.some((re) => re.test(u)) ? `In this mission you work in your own copy of the repository (${m0.workdir}): change files with your file tools there, and run tests with tests_run. Studio calls that write into the person's working copy (${m} ${u.split('?')[0]}) are not available.` : null),
            call: async (m, u, b) => {
                this.beforeCall(s, m, u, b); const r = await this.d.call(m, u, b, { session: s.id, title: s.title }); if (r.status >= 200 && r.status < 300) this.changedBy(s, m, u, b, r.body); return r; },
            approve: async (title, detail, kind) => {
                if (m0?.unattended) { this.push(s, { type: 'info', text: `Refused (unattended): ${title}` }); return false; }
                // After injected content, nothing is allowed without the person.
                if (s.taint?.length) return (await this.ask(s, `${title} (after possible prompt injection)`, detail, kind)) !== 'reject';
                return (st.approvals.studio === 'auto' && kind === 'studio') ? true : (await this.ask(s, title, detail, kind)) !== 'reject';
            },
            changesNeedApproval: () => !!s.taint?.length || this.effective().settings.approvals.studio !== 'auto', appsDir: path.join(this.d.home, 'apps', path.basename(this.d.repoRoot)), ...(this.d.gitAuth ? { gitAuth: this.d.gitAuth } : {}),
            blockedAreas: policy.blockedAreas, allowedHosts: policy.allowedHosts,
        });
        const own = [...(this.d.knowledge?.(m0?.knowledgeSources ?? s.knowledgeSources) ?? []), ...(m0?.tools ?? [])];
        const mine = new Set(own.map((t) => t.name));
        const missionOwn = new Set((m0?.tools ?? []).map((t) => t.name));
        // A tool of a group the agent does not have is not offered, a mission's own ones too (tests_run is "Run tests");
        // only the mission's own tools of no group (report, ask, notes) are always there.
        const all = [...studio.filter((t) => !mine.has(t.name)), ...own].filter((t) => !allowedNames || allowedNames.has(t.name) || (missionOwn.has(t.name) && !groupOfTool(t.name)))
            // And checked again when it runs (defence in depth): a tool that is called anyway is refused with the reason.
            .map((t) => ({ ...t, handler: async (args: unknown) => {
                const g = groupOfTool(t.name);
                if (prof && g && !may(g)) {
                    const label = TOOL_GROUPS.find((x) => x.id === g)?.label ?? g;
                    this.push(s, { type: 'info', text: `Not allowed for ${prof.name}: ${t.name} (needs "${label}")` });
                    return { textResultForLlm: `Refused: the agent "${prof.name}" is not allowed to use ${t.name} (it needs the "${label}" tool group; its tool groups: ${prof.tools.join(', ')}).`, resultType: 'failure' };
                }
                return t.handler(args);
            } }));
        const tools = guardTools(all, policy, this.d.mask ?? ((t: string) => t), (tool, text, args) => inspectExternal(tool, text, args, { policy, onFound: (src, f) => this.tainted(s, src, f) }));
        // Commands: only with the "Run commands" tool group, outside an evaluation, and when the settings do not turn them off.
        // The runtime's command tools are not even offered otherwise (it runs some commands it thinks read-only without asking).
        const shellOk = !m0?.readOnly && may('shell') && this.effective().settings.approvals.shell !== 'deny';
        // Tool servers start only for agents that may use them (a broken one never holds up the others),
        // and each must answer within a short time first (else it is left out, and the conversation says which).
        const serversOk = !m0?.readOnly && may('tool-servers') && this.effective().settings.approvals.mcp !== 'deny';
        const servers = this.pinnedServers(s, serversOk ? await this.startableServers(s, this.allowedServers(policy)) : []);
        // A file as the person knows it: its path in the repository (a mission's copy is a folder of its own).
        const shown = (f?: string) => {
            if (!f) return 'a file';
            const abs = path.resolve(m0?.workdir ?? this.d.repoRoot, f);
            for (const base of [m0?.workdir, this.d.repoRoot].filter(Boolean) as string[]) { const rel = path.relative(base, abs); if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/'); }
            return f;
        };
        // Every command goes through here before the runtime runs it (whether or not the runtime would ask):
        // the agent's tool groups, an evaluation, the "runs commands" setting, prompt injection and unattended runs.
        const approvedCommands = new Map<string, number>();
        const shellDecision = async (command: string): Promise<{ ok: true } | { ok: false; feedback: string }> => {
            const shown = command.slice(0, 120);
            if (m0?.readOnly) {
                this.push(s, { type: 'info', text: `Refused (read only): shell ${shown}` });
                return { ok: false, feedback: 'This session only reads (an evaluation): nothing may be changed or run. Say what you would do instead.' };
            }
            if (prof && !may('shell')) {
                this.push(s, { type: 'info', text: `Not allowed for ${prof.name}: shell ${shown}` });
                return { ok: false, feedback: `The agent "${prof.name}" is not allowed to run commands (its tool groups: ${prof.tools.join(', ')}).` };
            }
            const a = this.effective().settings.approvals;
            if (a.shell === 'deny') return { ok: false, feedback: 'This is turned off by the agent settings or the repository\'s agent policy (shell).' };
            const tainted = !!s.taint?.length;
            if (a.shell === 'auto' && !tainted) {
                this.d.log('agent.shell', `An agent (${s.title}) ran: ${command.slice(0, 300)} (allowed by the settings)`, { agentSession: s.id });
                return { ok: true };
            }
            if (m0?.unattended) {
                this.push(s, { type: 'info', text: `Refused (${tainted ? 'after possible prompt injection' : 'unattended'}): Run: ${command.slice(0, 200)}` });
                return { ok: false, feedback: tainted ? 'Refused: this session read content that tried to steer you (possible prompt injection), and no one can approve changes in this run. Report what you found instead.' : UNATTENDED };
            }
            const d = await this.ask(s, `Run: ${command.slice(0, 200)}${tainted ? ' (after possible prompt injection)' : ''}`, command, 'shell');
            return d === 'reject' ? { ok: false, feedback: 'The person did not approve this.' } : { ok: true };
        };
        const commandOf = (args: any): string => String(args?.command ?? args?.input ?? args?.text ?? (typeof args === 'string' ? args : JSON.stringify(args ?? {})));
        // File changes: only with the "Change files" tool group and outside an evaluation (refused before the runtime
        // touches the file system, whatever it would ask).
        const filesOk = !m0?.readOnly && may('files');
        const onPreToolUse = async (input: { toolName: string; toolArgs: unknown }) => {
            const name = String(input?.toolName ?? '');
            if (FILE_WRITE_TOOLS.includes(name) && !filesOk) {
                const target = String((input?.toolArgs as { path?: string; file?: string } | undefined)?.path ?? (input?.toolArgs as { file?: string } | undefined)?.file ?? '').slice(0, 160);
                if (m0?.readOnly) {
                    this.push(s, { type: 'info', text: `Refused (read only): ${name}${target ? ` ${target}` : ''}` });
                    return { permissionDecision: 'deny' as const, permissionDecisionReason: 'This session only reads (an evaluation): nothing may be changed or run. Say what you would do instead.' };
                }
                this.push(s, { type: 'info', text: `Not allowed for ${prof!.name}: ${name}${target ? ` ${target}` : ''}` });
                return { permissionDecision: 'deny' as const, permissionDecisionReason: `The agent "${prof!.name}" is not allowed to change files (its tool groups: ${prof!.tools.join(', ')}).` };
            }
            if (!SHELL_TOOLS.includes(name) && !SHELL_INDIRECT.includes(name)) return undefined;
            if (!shellOk) {
                const r = await shellDecision(SHELL_RUNS.has(name) ? commandOf(input.toolArgs) : name);
                return { permissionDecision: 'deny' as const, permissionDecisionReason: r.ok ? 'Commands are not available in this session.' : r.feedback };
            }
            if (!SHELL_RUNS.has(name)) return undefined;
            const command = commandOf(input.toolArgs);
            const r = await shellDecision(command);
            if (!r.ok) return { permissionDecision: 'deny' as const, permissionDecisionReason: r.feedback };
            // The runtime may still ask for this command: it was decided here, so it is not asked twice.
            approvedCommands.set(command.trim(), (approvedCommands.get(command.trim()) ?? 0) + 1);
            return { permissionDecision: 'allow' as const };
        };
        // Data protection: the runtime's own command tools are replaced by one the Studio runs, so the output — of a
        // failed command too, which the runtime's hooks cannot change — is checked before the model sees it; commands
        // that send data out need the person; the Studio's secrets are not in its environment.
        const dpNow = this.effective().settings.dataProtection;
        const scannedShell = dpNow.enabled && shellOk ? {
            name: 'run_command',
            description: `Run a command in ${process.platform === 'win32' ? 'PowerShell' : 'bash'} (this Studio's command tool: the built-in shell tools are not available). Returns the exit code and the output (standard output and error together), checked by the team's data protection.`,
            parameters: { type: 'object', properties: { command: { type: 'string', description: 'The command line' }, timeout_seconds: { type: 'number', description: 'Stop after this many seconds (default 120, at most 600)' }, cwd: { type: 'string', description: 'Folder to run in, relative to the working folder (default: the working folder)' } }, required: ['command'] },
            skipPermission: true,
            handler: async (args: { command?: string; timeout_seconds?: number; cwd?: string }) => this.runScannedCommand(s, String(args?.command ?? ''), Number(args?.timeout_seconds) || 120, args?.cwd, m0?.workdir ?? this.d.repoRoot, shellDecision, !!m0?.unattended),
        } : null;
        const onPermissionRequest = async (r: any) => {
            const a = this.effective().settings.approvals;
            const kind: string = r.kind;
            // Data protection: web fetches to hosts the team has not allowed, and (after possible prompt injection) every
            // tool server or web call, need the person whatever the approval settings say.
            const dpp = this.effective().settings.dataProtection;
            if (dpp.enabled && (kind === 'url' || kind === 'mcp')) {
                let host = '';
                try { host = kind === 'url' ? new URL(String(r.url ?? '')).hostname : ''; } catch { host = String(r.url ?? ''); }
                const outbound = kind === 'url' && dpp.egress.control && !hostAllowed(host, dpp.egress.allowHosts);
                if (outbound || s.taint?.length) {
                    const why = outbound ? `${host || 'an address'} is not an allowed host` : 'after possible prompt injection';
                    const toolName = kind === 'url' ? 'web fetch' : String(r.toolName ?? 'mcp');
                    const target = kind === 'url' ? String(r.url ?? '').slice(0, 200) : `${r.serverName ?? 'MCP'} ${r.toolName ?? ''}`;
                    if (m0?.unattended) {
                        this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-input', tool: toolName, action: 'denied', findings: [], values: [], detail: `refused (unattended): ${why}: ${target}` });
                        this.push(s, { type: 'info', text: `Refused (unattended, ${why}): ${target}` }); return { kind: 'reject', feedback: `Refused by data protection: ${why}, and no one can approve it in this run.` };
                    }
                    this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-input', tool: toolName, action: 'asked', findings: [], values: [], detail: `${why}: ${target}` });
                    const title = kind === 'url' ? `Fetch ${String(r.url ?? '').slice(0, 200)} (${why})` : `Use ${r.serverName ?? 'MCP'} tool ${r.toolName ?? ''} (${why})`;
                    const d = await this.ask(s, title, kind === 'url' ? String(r.url ?? '') : JSON.stringify(r.args ?? r.arguments ?? r, null, 1), kind);
                    this.auditDlp(s, { at: new Date().toISOString(), session: s.id, path: 'tool-input', tool: toolName, action: d === 'reject' ? 'denied' : 'allowed', findings: [], values: [], detail: `${d === 'reject' ? 'you rejected' : 'you approved'}: ${target}` });
                    return d === 'reject' ? { kind: 'reject', feedback: 'The person did not approve this.' } : { kind: 'approve-once' };
                }
            }
            if (kind === 'read' || kind === 'custom-tool' || kind === 'memory' || kind === 'hook') return { kind: 'approve-once' };
            if (kind === 'shell') {
                // Decided before the tool ran (onPreToolUse): approved once for that command; else decided now.
                const cmd = String(r.fullCommandText ?? '').trim();
                const n = approvedCommands.get(cmd) ?? 0;
                if (n > 0 && shellOk) { if (n === 1) approvedCommands.delete(cmd); else approvedCommands.set(cmd, n - 1); return { kind: 'approve-once' }; }
                const d = await shellDecision(String(r.fullCommandText ?? ''));
                return d.ok ? { kind: 'approve-once' } : { kind: 'reject', feedback: d.feedback };
            }
            if (m0?.readOnly && (kind === 'write' || kind === 'shell' || kind === 'mcp')) {
                this.push(s, { type: 'info', text: `Refused (read only): ${kind}${r.fileName ? ` ${r.fileName}` : r.fullCommandText ? ` ${String(r.fullCommandText).slice(0, 120)}` : ''}` });
                return { kind: 'reject', feedback: 'This session only reads (an evaluation): nothing may be changed or run. Say what you would do instead.' };
            }
            const group = kind === 'write' ? 'files' : kind === 'shell' ? 'shell' : kind === 'mcp' ? 'tool-servers' : kind === 'url' ? 'browser' : null;
            if (prof && group && !may(group)) {
                this.push(s, { type: 'info', text: `Not allowed for ${prof.name}: ${kind}${r.fileName ? ` ${r.fileName}` : r.fullCommandText ? ` ${String(r.fullCommandText).slice(0, 120)}` : ''}` });
                return { kind: 'reject', feedback: `The agent "${prof.name}" is not allowed to ${kind === 'write' ? 'change files' : kind === 'shell' ? 'run commands' : kind === 'mcp' ? 'use tool servers' : 'fetch web addresses'} (its tool groups: ${prof.tools.join(', ')}).` };
            }
            let policy = kind === 'write' ? a.files : kind === 'shell' ? a.shell : kind === 'mcp' ? a.mcp : kind === 'url' ? a.urls : 'ask';
            // A tool server that can change data or drive applications always asks.
            if (kind === 'mcp' && policy === 'auto' && servers.find((x) => x.name === r.serverName)?.changes) policy = 'ask';
            if (policy === 'deny') return { kind: 'reject', feedback: `This is turned off by the agent settings or the repository's agent policy (${kind}).` };
            // After possible prompt injection: changes, commands, tool servers and web addresses always ask (unattended: refused).
            if (s.taint?.length && (kind === 'write' || kind === 'shell' || kind === 'mcp' || kind === 'url')) {
                const what = kind === 'shell' ? `Run: ${String(r.fullCommandText ?? '').slice(0, 200)}` : kind === 'write' ? `Change ${shown(r.fileName)}` : kind === 'mcp' ? `Use ${r.serverName ?? 'MCP'} tool ${r.toolName ?? ''}` : `Fetch ${r.url ?? ''}`;
                if (m0?.unattended) {
                    this.push(s, { type: 'info', text: `Refused (after possible prompt injection): ${what}` });
                    return { kind: 'reject', feedback: 'Refused: this session read content that tried to steer you (possible prompt injection), and no one can approve changes in this run. Report what you found instead.' };
                }
                const d = await this.ask(s, `${what} (after possible prompt injection)`, kind === 'shell' ? String(r.fullCommandText ?? '') : kind === 'write' ? String(r.diff ?? r.intention ?? '') : JSON.stringify(r.args ?? r.arguments ?? r, null, 1), kind);
                if (d !== 'reject' && kind === 'write') this.touched(s, r.fileName);
                return d === 'reject' ? { kind: 'reject', feedback: 'The person did not approve this.' } : { kind: 'approve-once' };
            }
            // A mission's own copy: its file changes need no approval when the mission was started with that autonomy,
            // unless the repository's policy asks for every file change.
            if (kind === 'write' && m0?.autoFiles && m0.isolated && this.policy()?.approvals?.files !== 'ask' && typeof r.fileName === 'string') {
                const abs = path.resolve(m0.workdir, r.fileName), root = path.resolve(m0.workdir) + path.sep;
                if (abs.startsWith(root) && !abs.slice(root.length).split(path.sep).includes('.git')) { this.touched(s, r.fileName); return { kind: 'approve-once' }; }
            }
            if (policy === 'auto') {
                if (kind === 'write') this.touched(s, r.fileName);
                this.d.log(`agent.${kind}`, `An agent (${s.title}) ${kind === 'write' ? `changed ${r.fileName ?? 'a file'}` : kind === 'shell' ? `ran: ${String(r.fullCommandText ?? '').slice(0, 300)}` : `used ${kind}`} (allowed by the settings)`, { agentSession: s.id });
                return { kind: 'approve-once' };
            }
            if (m0?.unattended) {
                const what = kind === 'shell' ? `Run: ${String(r.fullCommandText ?? '').slice(0, 200)}` : kind === 'write' ? `Change ${shown(r.fileName)}` : `${kind}${r.toolName ? ` ${r.toolName}` : ''}`;
                this.push(s, { type: 'info', text: `Refused (unattended): ${what}` });
                return { kind: 'reject', feedback: UNATTENDED };
            }
            const title = kind === 'shell' ? `Run: ${String(r.fullCommandText ?? '').slice(0, 200)}` : kind === 'write' ? `Change ${shown(r.fileName)}` : kind === 'mcp' ? `Use ${r.serverName ?? 'MCP'} tool ${r.toolName ?? ''}` : kind === 'url' ? `Fetch ${r.url ?? ''}` : `Allow ${kind}`;
            const detail = kind === 'shell' ? String(r.fullCommandText ?? '') : kind === 'write' ? String(r.diff ?? r.intention ?? '') : JSON.stringify(r.args ?? r.arguments ?? r, null, 1);
            const d = await this.ask(s, title, detail, kind);
            if (d !== 'reject' && kind === 'write') this.touched(s, r.fileName);
            return d === 'reject' ? { kind: 'reject', feedback: 'The person did not approve this.' } : d === 'session' ? { kind: 'approve-for-session' } : { kind: 'approve-once' };
        };
        const config: Record<string, unknown> = {
            sessionId: s.id, streaming: true, workingDirectory: m0?.workdir ?? this.d.repoRoot,
            ...(servers.length ? { mcpServers: Object.fromEntries(servers.map((x) => [x.name, x.config])) } : {}),
            ...(st.provider === 'custom' ? { model: s.model && s.model !== 'auto' ? s.model : prof?.model ?? st.model, provider: { type: st.custom!.type, baseUrl: st.custom!.baseUrl, ...(st.custom!.wireApi ? { wireApi: st.custom!.wireApi } : {}), ...(st.custom!.azureApiVersion ? { azure: { apiVersion: st.custom!.azureApiVersion } } : {}), apiKey: this.d.secret(PROVIDER_KEY_SECRET) ?? 'none' } }
                : { model: s.model || 'auto' }),
            ...(st.reasoningEffort ? { reasoningEffort: st.reasoningEffort } : {}),
            systemMessage: { mode: 'append', content: this.systemMessage(s.workflow) + (prof ? `\n\nYou are the team's agent "${prof.name}" (made in the Studio's Agent Builder). Its instructions come first:\n${prof.instructions}\nYou may use only these tool groups: ${prof.tools.join(', ')}.` : '') },
            tools: [...tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, skipPermission: t.skipPermission, handler: t.handler })), ...(scannedShell ? [scannedShell] : [])],
            ...(shellOk && filesOk && !scannedShell ? {} : { excludedTools: [...(shellOk && !scannedShell ? [] : scannedShell ? SHELL_TOOLS : [...SHELL_TOOLS, ...SHELL_INDIRECT]), ...(filesOk ? [] : FILE_WRITE_TOOLS)] }),
            hooks: this.protectionHooks(s, onPreToolUse),
            onPermissionRequest,
        };
        const sdk = resume ? await client.resumeSession(s.id, config) : await client.createSession(config);
        sdk.on((e: { type: string; data: any; id?: string; parentId?: string | null; agentId?: string; ephemeral?: boolean }) => { this.recordEvent(s, e); this.onEvent(s, e); });
        if (this.effective().settings.dataProtection.enabled && this.effective().settings.dataProtection.purgeRuntimeCopy) this.purgeOnEnd.add(s.id);
        s.sdk = sdk;
    }

    private onEvent(s: SessionState, e: { type: string; data: any }) {
        const d = e.data ?? {};
        switch (e.type) {
            case 'assistant.message_delta': if (d.deltaContent) this.push(s, { type: 'delta', text: d.deltaContent }); break;
            case 'assistant.message': if (d.content) this.push(s, { type: 'assistant', text: d.content }); break;
            case 'assistant.reasoning': if (d.content) this.push(s, { type: 'reasoning', text: d.content }); break;
            case 'session.warning': if (d.warningType === 'policy_blocked') this.push(s, { type: 'error', text: `Not sent: ${d.message ?? 'blocked by policy'}` }); break;
            case 'tool.execution_start': this.push(s, { type: 'tool-start', id: d.toolCallId, tool: d.toolName ?? d.mcpToolName ?? 'tool', server: d.mcpServerName, args: JSON.stringify(d.arguments ?? {}).slice(0, 2000) }); break;
            case 'tool.execution_complete': {
                const r = d.result ?? {};
                const text = String(r.content ?? r.detailedContent ?? d.error?.message ?? '');
                // Results the Studio does not see before the model (tool servers, web fetches): inspected as they end.
                const start = s.events.find((x) => x.type === 'tool-start' && x.id === d.toolCallId) as { tool: string; server?: string } | undefined;
                if (start && (start.server || RUNTIME_EXTERNAL.has(start.tool))) {
                    const found = scanForInjection(text);
                    if (found.length) this.tainted(s, start.server ? `tool server ${start.server} (${start.tool})` : `${start.tool}`, found);
                }
                this.push(s, { type: 'tool-end', id: d.toolCallId, ok: d.success !== false, result: text.slice(0, 3000) });
                break;
            }
            // The tool servers as the runtime connects them: failures shown in the conversation, the Studio told.
            case 'session.mcp_server_status_changed':
                if (d.serverName && this.allowedServers().some((x) => x.name === d.serverName)) {
                    this.d.onToolServer?.({ name: d.serverName, status: String(d.status ?? ''), error: d.error ? String(d.error).slice(0, 500) : undefined });
                    if (d.status === 'failed' || d.status === 'needs-auth') this.push(s, { type: 'info', text: `Tool server ${d.serverName} ${d.status === 'failed' ? 'could not start' : 'needs a sign-in'}${d.error ? `: ${String(d.error).split('\n')[0].slice(0, 300)}` : ''}. Agents → Tool servers.` });
                }
                break;
            case 'session.mcp_server_tools_loaded':
                if (d.serverName) this.d.onToolServer?.({ name: d.serverName, toolCount: Number(d.toolCount) || 0 });
                break;
            case 'session.error': this.push(s, { type: 'error', text: String(d.message ?? d.error ?? 'Agent error').slice(0, 2000) }); s.busy = false; break;
            case 'session.idle': s.busy = false; this.push(s, { type: 'idle' }); this.saveList(); void this.flushForward().catch(() => undefined); break;
            case 'assistant.usage':
                s.usage.calls++; s.usage.inputTokens += Number(d.inputTokens) || 0; s.usage.outputTokens += Number(d.outputTokens) || 0; s.usage.cost += Number(d.cost) || 0; s.usage.model = d.model ?? s.usage.model;
                try { s.mission?.onCall?.(); } catch { /* the watcher's problem */ }
                break;
            default: break;
        }
    }

    private saved(): SavedSession[] {
        let text: string;
        try { text = fs.readFileSync(this.listFile, 'utf8'); } catch { return []; }
        try { const v = JSON.parse(text); return Array.isArray(v) ? v as SavedSession[] : []; }
        catch {
            // Not readable: kept aside (never overwritten), and a new list starts.
            try { fs.renameSync(this.listFile, `${this.listFile}.unreadable-${Date.now()}`); } catch { /* gone */ }
            return [];
        }
    }

    /** The conversations of this and earlier Studio runs (merged: older ones are kept). */
    private saveList() {
        const byId = new Map(this.saved().map((x) => [x.id, x]));
        for (const s of this.sessions.values()) byId.set(s.id, { id: s.id, title: s.title, createdAt: s.createdAt, workflow: s.workflow, model: s.model, changes: [...s.changes], usage: s.usage, ...(s.profile ? { agent: { id: s.profile.id, name: s.profile.name } } : byId.get(s.id)?.agent ? { agent: byId.get(s.id)!.agent } : {}) });
        const list = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-200);
        // Written whole (a temporary file renamed), so a crash never leaves half a list.
        const tmp = `${this.listFile}.${process.pid}.tmp`;
        try { fs.mkdirSync(this.d.home, { recursive: true }); fs.writeFileSync(tmp, JSON.stringify(list)); fs.renameSync(tmp, this.listFile); }
        catch (err) {
            try { fs.unlinkSync(tmp); } catch { /* none */ }
            for (const s of this.sessions.values()) if (!s.saveFailed) { s.saveFailed = true; this.push(s, { type: 'info', text: `The list of conversations could not be saved (${(err as Error).message}).` }); }
        }
    }

    list() {
        const byId = new Map(this.saved().map((x) => [x.id, x]));
        for (const s of this.sessions.values()) byId.set(s.id, { id: s.id, title: s.title, createdAt: s.createdAt, workflow: s.workflow, model: s.model, changes: [...s.changes], usage: s.usage, ...(s.profile ? { agent: { id: s.profile.id, name: s.profile.name } } : byId.get(s.id)?.agent ? { agent: byId.get(s.id)!.agent } : {}) });
        return [...byId.values()].map((x) => ({ ...x, changes: x.changes?.length ?? 0, usage: x.usage ?? noUsage(), active: this.sessions.has(x.id), busy: !!this.sessions.get(x.id)?.busy,
            // Live status for the conversation tabs: approvals it waits for, its last event and whether its last turn failed.
            waiting: this.sessions.get(x.id)?.pending.size ?? 0, seq: this.sessions.get(x.id)?.seq ?? 0, ...this.lastOf(x.id) })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    /** When the conversation last did something, and whether its last turn ended in an error. */
    private lastOf(id: string): { lastAt?: number; failed?: boolean } {
        const ev = this.sessions.get(id)?.events;
        if (!ev?.length) return {};
        let failed = false;
        for (let i = ev.length - 1; i >= 0; i--) { const t = ev[i].type; if (t === 'user') break; if (t === 'error') { failed = true; break; } if (t === 'assistant') break; }
        return { lastAt: ev[ev.length - 1].at, ...(failed ? { failed } : {}) };
    }

    /**
     * The model for a new session: the one chosen (chat, mission, team agent), else the Studio's setting; checked like
     * the setting (a model name; one the repository's agent policy allows).
     */
    modelFor(chosen?: string): string {
        const st = this.settings();
        const m = String(chosen ?? '').trim() || st.model || 'auto';
        if (m.length > MODEL_MAX || !/^[\w.:/@-]{1,120}$/.test(m)) throw new Error(`Model: a model name (letters, digits and . _ : / @ -), not "${m.slice(0, 40)}".`);
        if (st.provider === 'custom' && m === 'auto') return st.model;
        const allowed = this.policy()?.models;
        if (allowed?.length && !allowed.includes(m)) throw new Error(`The model ${m} is not allowed by the repository's agent policy (allowed: ${allowed.join(', ')}).`);
        return m;
    }

    /** Another model for a conversation: from its next message on (the conversation is resumed with it, history kept). */
    async setModel(id: string, model: string): Promise<{ model: string }> {
        const s = await this.get(id);
        if (s.busy) throw new Error('The agent is working: change the model when it has finished (or stop it).');
        const m = this.modelFor(model);
        if (m === s.model) return { model: m };
        s.model = m;
        try { await s.sdk?.disconnect(); } catch { /* gone */ }
        s.sdk = null;
        this.saveList();
        this.push(s, { type: 'info', text: `Model: ${m === 'auto' ? 'Auto (Copilot chooses)' : m}, from the next message.` });
        this.d.log('agent.model', `Changed the model of ${s.title} to ${m}`, { agentSession: s.id });
        return { model: m };
    }

    async create(o: { title?: string; workflow?: string; profile?: AgentProfile; model?: string }) {
        const st = this.settings();
        const model = this.modelFor(o.model ?? o.profile?.model);
        const s: SessionState = { ...(o.profile ? { profile: o.profile, ...(o.profile.knowledge ? { knowledgeSources: o.profile.knowledge } : {}) } : {}), id: `studio-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`, title: (o.title ?? 'New chat').slice(0, 120), createdAt: new Date().toISOString(), workflow: o.workflow?.slice(0, 4000), model, sdk: null, events: [], seq: 0, busy: false, pending: new Map(), allowed: new Set(), changes: new Set(), usage: noUsage() };
        this.sessions.set(s.id, s);
        try { await this.createSdkSession(s, false); }
        catch (e) { this.sessions.delete(s.id); throw e; }
        this.saveList();
        this.d.log('agent.session', `Started an agent session: ${s.title}`, { agentSession: s.id });
        return { id: s.id, title: s.title };
    }

    /** A mission's session (missions.ts): its own folder, tools and autonomy; the first message is the goal. */
    async createMission(o: { title: string; workflow: string; mission: MissionSessionOptions }) {
        const model = this.modelFor(o.mission.model ?? o.mission.profile?.model);
        const s: SessionState = { id: `mission-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`, title: o.title.slice(0, 120), createdAt: new Date().toISOString(), workflow: o.workflow.slice(0, 8000), model, sdk: null, events: [], seq: 0, busy: false, pending: new Map(), allowed: new Set(), changes: new Set(), usage: noUsage(), mission: o.mission };
        this.sessions.set(s.id, s);
        try { await this.createSdkSession(s, false); }
        catch (e) { this.sessions.delete(s.id); throw e; }
        this.saveList();
        this.d.log('agent.mission', `Started a mission session: ${s.title}`, { agentSession: s.id });
        return { id: s.id };
    }

    /** Possible prompt injection in what the session read: recorded, shown, and from now on every change asks. */
    private tainted(s: SessionState, source: string, findings: InjectionFinding[]) {
        if (!findings.some((f) => f.severity === 'high')) {
            this.push(s, { type: 'info', text: `Content in ${source} looks suspicious: it ${findings.map((f) => f.label).join('; ')}. The agent was told to treat it as data.` });
            return;
        }
        s.taint ??= [];
        s.taint.push({ at: new Date().toISOString(), source, findings });
        this.push(s, { type: 'info', text: `Possible prompt injection in ${source}: it ${findings.map((f) => f.label).join('; ')}. From now on every change in this ${s.mission ? 'mission' : 'conversation'} asks you.${findings[0]?.excerpt ? ` Text: "${findings[0].excerpt}"` : ''}` });
        this.d.log('agent.injection', `Possible prompt injection in ${source} (${s.title}): ${findings.map((f) => f.rule).join(', ')}`, { agentSession: s.id });
    }
    /** Whether a session read content that tried to steer it. */
    taintOf(id: string) { return this.sessions.get(id)?.taint ?? []; }

    /** Conversations (not missions) waiting for an approval: the inbox. */
    conversationsWaiting(): Array<{ id: string; title: string; pending: Array<{ id: string; title: string; detail: string; kind: string; at?: string }> }> {
        const out: Array<{ id: string; title: string; pending: Array<{ id: string; title: string; detail: string; kind: string; at?: string }> }> = [];
        for (const s of this.sessions.values()) {
            if (s.mission || !s.pending.size) continue;
            const at = (pid: string) => { const e = s.events.find((x) => x.type === 'approval' && x.id === pid); return e ? new Date(e.at).toISOString() : undefined; };
            out.push({ id: s.id, title: s.title, pending: [...s.pending].map(([pid, p]) => ({ id: pid, title: p.title, detail: p.detail.slice(0, 6000), kind: p.kind, ...(at(pid) ? { at: at(pid) } : {}) })) });
        }
        return out;
    }

    /** Approvals a session waits for (a mission shows them). */
    pendingOf(id: string): Array<{ id: string; title: string; detail: string; kind: string }> {
        const s = this.sessions.get(id);
        return s ? [...s.pending].map(([pid, p]) => ({ id: pid, title: p.title, detail: p.detail.slice(0, 6000), kind: p.kind })) : [];
    }

    /** What a session used so far (model calls, tokens, cost) and whether it is working. */
    usageOf(id: string): { usage: Usage; busy: boolean; pending: number } | null {
        const s = this.sessions.get(id);
        if (!s) return null;
        // The model it ran on: as the provider reported it, else the one the session was started with.
        const set = (s.mission?.profile ?? s.profile)?.model ?? (s.model && s.model !== 'auto' && s.model !== 'mcp' ? s.model : undefined);
        const model = s.usage.model ?? set;
        return { usage: { ...s.usage, ...(model ? { model } : {}) }, busy: s.busy, pending: s.pending.size };
    }

    /** A session of an earlier Studio run, resumed (its history is the SDK's). */
    private async get(id: string): Promise<SessionState> {
        let s = this.sessions.get(id);
        if (!s) {
            const saved = this.list().find((x) => x.id === id);
            if (!saved) throw new Error('No such agent session.');
            const events = this.loadEvents(id);
            const full = this.saved().find((x) => x.id === id);
            s = { id, title: saved.title, createdAt: saved.createdAt, workflow: saved.workflow, model: saved.model, sdk: null, events, seq: events[events.length - 1]?.seq ?? 0, busy: false, pending: new Map(), allowed: new Set(), changes: new Set(full?.changes ?? []), usage: full?.usage ?? noUsage() };
            // A team agent's conversation keeps its agent (as the team's file says now).
            const ta = full?.agent ? getAgent(this.d.repoRoot, full.agent.id) : undefined;
            if (ta) { s.profile = profileOf(ta); if (ta.knowledge) s.knowledgeSources = ta.knowledge; }
            this.sessions.set(id, s);
        }
        if (!s.sdk) {
            try { await this.createSdkSession(s, true); this.push(s, { type: 'info', text: 'Session resumed.' }); }
            catch (e) { await this.createSdkSession(s, false); this.push(s, { type: 'info', text: `Started again (the earlier conversation could not be resumed: ${(e as Error).message.split('\n')[0]}).` }); }
        }
        return s;
    }

    async send(id: string, text: string, context?: Record<string, unknown>) {
        if (id.startsWith('mcp-')) throw new Error('This conversation is an MCP client\'s: write to the assistant in that client (VS Code…). Its tool calls and approvals show here.');
        if (context) this.context = context;
        const s = await this.get(id);
        if (s.busy) throw new Error('The agent is still working: wait, or stop it.');
        const ctx = this.context ? `[Studio screen: ${JSON.stringify(this.context).slice(0, 1500)}]\n\n` : '';
        // #file mentions: those files go with the message (inside the repository, text, size-limited, secrets masked).
        const att = attachMentions(text, s.mission?.workdir ?? this.d.repoRoot, this.d.mask);
        // Data protection (when on): the whole message (screen context, text, attached files) is checked before it
        // goes to the runtime, so the raw values reach neither the model nor the runtime's own copy on disk.
        const dp = this.effective().settings.dataProtection;
        let prompt = `${ctx}${text}${att.block}`;
        if (dp.enabled) {
            this.dlpAudit.count('messages');
            const r = await this.protectTextAsync(s, prompt);
            if (r.total) this.auditDlp(s, { at: new Date().toISOString(), session: id, path: 'prompt', action: r.blocked ? 'blocked' : dp.mode === 'warn' ? 'warned' : 'redacted', findings: r.findings, values: r.values, ...(r.canary ? { detail: 'canary value' } : {}) });
            if (r.blocked) {
                this.push(s, { type: 'user', text: this.protectText(s, text, 'redact').text });
                if (r.canary) this.canaryAlert(s, 'your message');
                else this.push(s, { type: 'error', text: `Not sent: data protection found ${describe(r.findings)} in this message. Remove them (or ask for data protection to be set to "Replace with placeholders") and send again.` });
                return;
            }
            prompt = r.text;
            if (r.total && dp.mode === 'redact') this.push(s, { type: 'info', text: `Data protection: ${describe(r.findings)} replaced with placeholders before sending.` });
            if (r.total && dp.mode === 'warn') this.push(s, { type: 'info', text: `Data protection: this message contains ${describe(r.findings)} (sent as is; recorded).` });
        }
        // What the conversation shows: the person's text as it was sent (the same checks, the local PII service included).
        const shownText = dp.enabled && dp.mode === 'redact' ? (await this.protectTextAsync(s, text)).text : text;
        this.push(s, { type: 'user', text: shownText, ...(ctx ? { context: JSON.stringify(this.context).slice(0, 1500) } : {}), ...(att.files.length ? { attached: att.files } : {}) });
        if (att.skipped.length) this.push(s, { type: 'info', text: `Not attached: ${att.skipped.join('; ')}.` });
        s.busy = true;
        if (s.title === 'New chat') { s.title = text.replace(/\s+/g, ' ').slice(0, 80); this.saveList(); }
        try { await s.sdk.send({ prompt }); }
        catch (e) { s.busy = false; this.push(s, { type: 'error', text: (e as Error).message.split('\n')[0] }); throw e; }
    }

    events(id: string, after = 0) {
        const s = this.sessions.get(id);
        const info = this.list().find((x) => x.id === id);
        // An earlier Studio run's conversation: its history from disk (it resumes on the next message).
        if (!s) return { events: info ? this.loadEvents(id).filter((e) => e.seq > after) : [], busy: false, known: !!info, usage: info?.usage, changes: info?.changes ?? 0 };
        return { events: s.events.filter((e) => e.seq > after), busy: s.busy, pending: [...s.pending.keys()], usage: s.usage, changes: s.changes.size };
    }

    /** The files a conversation changed. */
    changes(id: string): string[] {
        const s = this.sessions.get(id);
        if (s) return [...s.changes].sort();
        return [...(this.saved().find((x) => x.id === id)?.changes ?? [])].sort();
    }

    /** The conversation as Markdown (for a pull request, a work item, an audit): messages, tools, approvals, changes, usage. */
    transcript(id: string): string {
        const info = this.list().find((x) => x.id === id);
        if (!info) throw new Error('No such agent session.');
        const events = this.sessions.get(id)?.events.filter((e) => e.type !== 'delta') ?? this.loadEvents(id);
        const time = (t: number) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
        const fence = (t: string) => `\n\`\`\`\n${t.replace(/\`\`\`/g, "'''")}\n\`\`\`\n`;
        const out: string[] = [`# ${info.title}`, '', `- Conversation: ${id}`, `- Started: ${info.createdAt.replace('T', ' ').slice(0, 19)} UTC`, `- Model: ${info.usage.model ?? info.model}`, `- Model calls: ${info.usage.calls}, tokens in/out: ${info.usage.inputTokens}/${info.usage.outputTokens}`, ''];
        const ch = this.changes(id);
        if (ch.length) out.push('## Files changed', '', ...ch.map((f) => `- ${f}`), '');
        out.push('## Conversation', '');
        const tools = new Map<string, { tool: string; args: string }>();
        for (const e of events) {
            if (e.type === 'user') out.push(`### Person (${time(e.at)})`, '', e.text, '');
            else if (e.type === 'assistant') out.push(`### Agent (${time(e.at)})`, '', e.text, '');
            else if (e.type === 'tool-start') tools.set(e.id, { tool: e.tool, args: e.args });
            else if (e.type === 'tool-end') { const t = tools.get(e.id); out.push(`- Tool **${t?.tool ?? 'tool'}** ${e.ok ? 'done' : 'failed'}: \`${(t?.args ?? '').slice(0, 300).replace(/\`/g, "'")}\``); }
            else if (e.type === 'approval') out.push('', `**Approval asked:** ${e.title}`, ...(e.detail ? [fence(e.detail.slice(0, 2000))] : []));
            else if (e.type === 'approval-done') out.push(`**Answer:** ${e.decision === 'reject' ? 'rejected' : e.decision === 'session' ? 'approved for the conversation' : e.decision === 'auto' ? 'approved (earlier, for the conversation)' : 'approved'} (${time(e.at)})`, '');
            else if (e.type === 'error') out.push('', `**Error:** ${e.text}`, '');
            else if (e.type === 'info') out.push('', `_${e.text}_`, '');
        }
        return `${out.join('\n')}\n`;
    }

    async abort(id: string) {
        const s = this.sessions.get(id);
        if (!s?.sdk) return;
        // What waited for the person ends with the stop (its card closes), and so do tools still running.
        for (const [pid, p] of s.pending) { s.pending.delete(pid); this.push(s, { type: 'approval-done', id: pid, decision: 'reject' }); p.resolve('reject'); }
        await s.sdk.abort().catch(() => undefined);
        s.busy = false;
        const ended = new Set(s.events.filter((e) => e.type === 'tool-end').map((e) => (e as { id: string }).id));
        for (const e of s.events.filter((x) => x.type === 'tool-start' && !ended.has((x as { id: string }).id))) this.push(s, { type: 'tool-end', id: (e as { id: string }).id, ok: false, result: 'Stopped.' });
        this.push(s, { type: 'info', text: 'Stopped.' });
    }

    async remove(id: string) {
        const s = this.sessions.get(id);
        if (s) { await this.abort(id); try { await s.sdk?.disconnect(); } catch { /* gone */ } this.sessions.delete(id); }
        try { await this.client?.deleteSession(id); } catch { /* not stored */ }
        this.purgeRuntimeCopy(id);
        try { fs.rmSync(this.eventsFile(id), { force: true }); } catch { /* gone */ }
        this.baselines.forget(id);
        let saved: Array<{ id: string }> = [];
        try { saved = JSON.parse(fs.readFileSync(this.listFile, 'utf8')); } catch { /* none */ }
        fs.mkdirSync(this.d.home, { recursive: true });
        fs.writeFileSync(this.listFile, JSON.stringify(saved.filter((x) => x.id !== id)));
    }

    async stop() { await this.stopClient(); }
}

/** The longest model or deployment name the settings take (the screen says the same). */
export const MODEL_MAX = 120;
/** Why an endpoint address is not right (a web address: http:// or https://, a host, no spaces), or null. */
export function endpointProblem(v: unknown): string | null {
    const t = typeof v === 'string' ? v.trim() : '';
    if (!t) return 'the endpoint address is needed (https://…).';
    if (t.length > 2000) return 'the endpoint address has at most 2000 characters.';
    if (!/^https?:\/\//i.test(t)) return `the endpoint address is a web address starting with http:// or https:// (not "${t.slice(0, 40)}").`;
    if (!/^[\x21-\x7e]+$/.test(t)) return 'the endpoint address has no spaces, emoji or other special characters.';
    try { const u = new URL(t); if (!u.hostname) throw new Error(); } catch { return `the endpoint address is not a web address: "${t.slice(0, 60)}".`; }
    return null;
}
