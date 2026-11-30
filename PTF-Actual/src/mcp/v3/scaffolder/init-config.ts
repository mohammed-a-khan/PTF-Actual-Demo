/**
 * `cs-playwright-mcp init-config` — writes cs-playwright-mcp.config.json into
 * the consumer repo with a fully-scaffolded default template. Users then run
 * `cs-playwright-mcp encrypt <secret>` to obtain ENCRYPTED: values for the
 * PAT + any proxy password + the HMAC secret.
 *
 * Usage:
 *   npx cs-playwright-mcp init-config
 *   npx cs-playwright-mcp init-config --target-dir=/path/to/consumer/repo
 *   npx cs-playwright-mcp init-config --force
 *   npx cs-playwright-mcp init-config --dry-run
 */

import * as fs from 'fs';
import * as path from 'path';
import { CONFIG_FILENAME, starterConfigTemplate } from '../config/config-file';

export interface InitConfigOptions {
    targetDir: string;
    force: boolean;
    dryRun: boolean;
}

export interface InitConfigResult {
    written: boolean;
    reason?: string;
    filePath: string;
    dryRun: boolean;
    gitignoreUpdated: boolean;
}

const GITIGNORE_HEADER = '# CS Playwright MCP';
const GITIGNORE_ENTRIES = [CONFIG_FILENAME, '.cct-qa/'];

export function runInitConfig(opts: InitConfigOptions): InitConfigResult {
    const filePath = path.join(opts.targetDir, CONFIG_FILENAME);
    if (fs.existsSync(filePath) && !opts.force) {
        return { written: false, reason: 'exists (use --force to overwrite)', filePath, dryRun: opts.dryRun, gitignoreUpdated: false };
    }
    const template = starterConfigTemplate();
    const contents = JSON.stringify(template, null, 2) + '\n';

    if (opts.dryRun) {
        return { written: true, reason: 'dry-run', filePath, dryRun: true, gitignoreUpdated: false };
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, contents, { mode: 0o600 });
    // Best-effort chmod (mode arg on writeFileSync is honoured on POSIX; on
    // Windows it's a no-op — leave as-is).
    if (process.platform !== 'win32') {
        try { fs.chmodSync(filePath, 0o600); } catch { /* non-fatal */ }
    }

    const gitignoreUpdated = ensureGitignoreEntries(opts.targetDir);
    return { written: true, filePath, dryRun: false, gitignoreUpdated };
}

/**
 * Append CS-Playwright-MCP entries to an existing .gitignore. Never CREATES
 * .gitignore (many repos have policy against auto-created ones) — only extends
 * an existing file. Returns true if any entries were appended.
 */
function ensureGitignoreEntries(targetDir: string): boolean {
    const p = path.join(targetDir, '.gitignore');
    if (!fs.existsSync(p)) return false;
    const existing = fs.readFileSync(p, 'utf-8');
    const missing = GITIGNORE_ENTRIES.filter(e => !hasGitignoreLine(existing, e));
    if (missing.length === 0) return false;
    const addition = (existing.endsWith('\n') ? '' : '\n')
        + '\n' + GITIGNORE_HEADER + '\n'
        + missing.join('\n') + '\n';
    fs.appendFileSync(p, addition);
    return true;
}

function hasGitignoreLine(contents: string, entry: string): boolean {
    return contents.split('\n').some(line => line.trim() === entry);
}

export function parseInitConfigArgs(argv: string[]): InitConfigOptions {
    const opts: InitConfigOptions = { targetDir: process.cwd(), force: false, dryRun: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--force') opts.force = true;
        else if (a === '--dry-run') opts.dryRun = true;
        else if (a.startsWith('--target-dir=')) opts.targetDir = path.resolve(a.slice('--target-dir='.length));
        else if (a === '--target-dir') opts.targetDir = path.resolve(argv[++i] || '');
        else if (a === '--help' || a === '-h') {
            printInitConfigHelpAndExit();
        } else {
            throw new Error(`unrecognized init-config arg: ${a}`);
        }
    }
    return opts;
}

function printInitConfigHelpAndExit(): never {
    process.stdout.write(`
cs-playwright-mcp init-config — write cs-playwright-mcp.config.json with defaults.

Usage:
  npx cs-playwright-mcp init-config [options]

Options:
  --target-dir=<path>   Where to write the file (default: cwd).
  --force               Overwrite existing config (defaults to skip).
  --dry-run             Report what WOULD be written, don't write.
  --help, -h            This message.

After writing, encrypt your PAT + secrets:
  npx cs-playwright-mcp encrypt "your-pat-value"
Paste the ENCRYPTED: output into the config file.
`);
    process.exit(0);
}
