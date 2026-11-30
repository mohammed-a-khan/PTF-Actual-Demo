/**
 * CLI subcommands wired to `cs-playwright-mcp`:
 *
 *   cs-playwright-mcp encrypt <value>              → prints ENCRYPTED:...
 *   cs-playwright-mcp mcp-config init [--force]    → scaffolds cs-ai-auto-assist.config.json
 *   cs-playwright-mcp mcp-config show              → prints resolved config with secrets redacted
 *
 * These are intentionally small — the loader + encryption util do the real
 * work; this file is just argument parsing + file writes + stdout formatting.
 *
 * All secret input paths (arguments, prompts) end up in a single call to
 * `CSEncryptionUtil.encrypt()` and never touch the log / stderr / journal.
 *
 * @module mcp/v2/config/CSMcpConfigCli
 */

import * as fs from 'fs';
import * as path from 'path';

import { loadCSMcpConfig, redactSecrets, starterConfigTemplate } from './CSMcpConfig';

// ---------------------------------------------------------------------------
// encrypt <value>
// ---------------------------------------------------------------------------

export interface EncryptCommandResult {
    /** The ENCRYPTED: string to paste into config or .env. */
    encrypted: string;
}

export function encryptCommand(value: string): EncryptCommandResult {
    if (value === undefined || value === null || value === '') {
        throw new Error(
            'encrypt: value is required. Usage: cs-playwright-mcp encrypt <value>. ' +
            'Quote the value if it contains spaces or shell-special characters.',
        );
    }
    // Lazy-require so this module remains testable in isolation.
    const { CSEncryptionUtil } = require('../../../utils/CSEncryptionUtil');
    const util = CSEncryptionUtil.getInstance();
    const encrypted = util.encrypt(value);
    if (!encrypted || !encrypted.startsWith('ENCRYPTED:')) {
        throw new Error('Encryption failed. Check that Node.js crypto is available in this runtime.');
    }
    return { encrypted };
}

// ---------------------------------------------------------------------------
// mcp-config init [--force]
// ---------------------------------------------------------------------------

export interface InitConfigOptions {
    projectRoot?: string;
    force?: boolean;
    /** Filesystem shim for tests. */
    fs?: Pick<typeof fs, 'existsSync' | 'writeFileSync' | 'chmodSync' | 'readFileSync' | 'appendFileSync'>;
    /** Platform shim for tests (chmod is a no-op on win32). */
    platform?: NodeJS.Platform;
}

export interface InitConfigResult {
    configPath: string;
    /** Absolute path of the .gitignore we touched (or null when none exists). */
    gitignorePath: string | null;
    /** Whether we actually wrote the config (false when file existed and force=false). */
    wroteConfig: boolean;
    /** Whether we appended a gitignore entry (false when it was already present or missing). */
    appendedGitignore: boolean;
}

export function initConfigCommand(opts: InitConfigOptions = {}): InitConfigResult {
    const projectRoot = opts.projectRoot ?? process.cwd();
    const fsMod = opts.fs ?? fs;
    const platform = opts.platform ?? process.platform;
    const configPath = path.join(projectRoot, 'cs-ai-auto-assist.config.json');

    const configExists = fsMod.existsSync(configPath);
    if (configExists && !opts.force) {
        return { configPath, gitignorePath: null, wroteConfig: false, appendedGitignore: false };
    }

    const template = starterConfigTemplate();
    fsMod.writeFileSync(configPath, JSON.stringify(template, null, 2) + '\n');
    // 0600 on Linux/Mac. Chmod is a no-op on Windows filesystem-permission-wise;
    // guarding by platform keeps Windows CI clean.
    if (platform !== 'win32') {
        try { fsMod.chmodSync(configPath, 0o600); } catch { /* non-fatal — best-effort hardening */ }
    }

    // Append to .gitignore if one exists. We DON'T create a new .gitignore —
    // that would be a repo-wide side effect the user didn't ask for.
    const gitignorePath = path.join(projectRoot, '.gitignore');
    const gitignoreExists = fsMod.existsSync(gitignorePath);
    let appendedGitignore = false;
    if (gitignoreExists) {
        const gi = fsMod.readFileSync(gitignorePath, 'utf8');
        const lines = gi.split(/\r?\n/);
        const wanted = ['cs-ai-auto-assist.config.json', '.work/'];
        const missing = wanted.filter((entry) => !lines.some((l) => l.trim() === entry));
        if (missing.length > 0) {
            const suffix = (gi.endsWith('\n') ? '' : '\n')
                + '\n# CS Playwright MCP\n'
                + missing.map((m) => `${m}\n`).join('');
            fsMod.appendFileSync(gitignorePath, suffix);
            appendedGitignore = true;
        }
    }

    return {
        configPath,
        gitignorePath: gitignoreExists ? gitignorePath : null,
        wroteConfig: true,
        appendedGitignore,
    };
}

// ---------------------------------------------------------------------------
// mcp-config show
// ---------------------------------------------------------------------------

export interface ShowConfigResult {
    sourcePath: string | null;
    redacted: unknown;
}

export function showConfigCommand(opts: { projectRoot?: string; explicitPath?: string } = {}): ShowConfigResult {
    const loaded = loadCSMcpConfig({
        projectRoot: opts.projectRoot,
        explicitPath: opts.explicitPath,
    });
    if (!loaded) return { sourcePath: null, redacted: null };
    return { sourcePath: loaded.sourcePath, redacted: redactSecrets(loaded.config) };
}
