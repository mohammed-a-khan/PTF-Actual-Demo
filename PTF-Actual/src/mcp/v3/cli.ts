#!/usr/bin/env node
/**
 * cs-playwright-mcp CLI — v3 entry point.
 *
 * Usage:
 *   cs-playwright-mcp                      # start MCP stdio server
 *   cs-playwright-mcp init-agents          # scaffold .github/ + .vscode/ + config
 *   cs-playwright-mcp init-config          # scaffold cs-playwright-mcp.config.json only
 *   cs-playwright-mcp encrypt <value>      # encrypt a secret for the config file
 *   cs-playwright-mcp --help
 *   cs-playwright-mcp --version
 */

import { startServer } from './server';
import { parseInitAgentsArgs, runInitAgents } from './scaffolder/init-agents';
import { parseInitConfigArgs, runInitConfig } from './scaffolder/init-config';

function help(): void {
    process.stdout.write(`
cs-playwright-mcp — CS QA agentic framework MCP server (v3)

Usage:
  cs-playwright-mcp                     Start stdio MCP server (this is what
                                        .vscode/mcp.json invokes).
  cs-playwright-mcp init-agents         Scaffold .github/ + .vscode/ + config file
    [--loop=vscode|intellij]            into the current dir (or --target-dir).
    [--target-dir=<path>]               --dry-run to see what would happen.
    [--force] [--dry-run]               --force to overwrite existing.
  cs-playwright-mcp init-config         Scaffold cs-playwright-mcp.config.json only.
    [--target-dir=<path>] [--force] [--dry-run]
  cs-playwright-mcp encrypt <value>     Encrypt a secret (PAT, proxy password,
                                        HMAC key). Paste output into config file.
  cs-playwright-mcp --help              Show this help.
  cs-playwright-mcp --version           Show version.

Configuration sources (highest priority first):
  1. process.env (ADO_ORG_URL, ADO_PAT, HTTPS_PROXY, CS_QA_* ...)
  2. cs-playwright-mcp.config.json — auto-loaded from cwd/workspaceRoot
  3. Baked-in defaults

Governance:
  All tool calls route through an interceptor that enforces Zod validation,
  per-category payload caps, secret redaction, content provenance, and
  JSONL audit + cost journals under CS_QA_JOURNAL_DIR.
  See docs/mcp/AGENTIC_QA_V3_ARCHITECTURE.md §7.
`);
}

async function main(): Promise<void> {
    const args = process.argv.slice(2);

    // Subcommand: init-agents
    if (args[0] === 'init-agents') {
        const opts = parseInitAgentsArgs(args.slice(1));
        const result = runInitAgents(opts);
        const header = result.dryRun ? '[dry-run] would copy' : 'copied';
        process.stdout.write(`${header} ${result.copied.length} file(s) to ${result.targetDir} (loop=${result.loop}):\n`);
        for (const f of result.copied) process.stdout.write(`  + ${f}\n`);
        if (result.skipped.length > 0) {
            process.stdout.write(`\nskipped ${result.skipped.length} file(s):\n`);
            for (const s of result.skipped) process.stdout.write(`  - ${s.path}  (${s.reason})\n`);
        }
        return;
    }

    // Subcommand: init-config
    if (args[0] === 'init-config') {
        const opts = parseInitConfigArgs(args.slice(1));
        const result = runInitConfig(opts);
        if (result.written) {
            const header = result.dryRun ? '[dry-run] would write' : 'wrote';
            process.stdout.write(`${header} ${result.filePath}\n`);
            if (result.gitignoreUpdated) process.stdout.write(`updated .gitignore in ${opts.targetDir}\n`);
            process.stdout.write(`\nNext steps:\n`);
            process.stdout.write(`  1. Encrypt your PAT:   npx cs-playwright-mcp encrypt "your-pat"\n`);
            process.stdout.write(`  2. Paste the ENCRYPTED: value into ado.personalAccessToken in the config file\n`);
            process.stdout.write(`  3. Fill in ado.organization, ado.project, and any proxy/defaults you need\n`);
            process.stdout.write(`  4. Restart VSCode — the MCP server picks up the file on next launch\n`);
        } else {
            process.stdout.write(`skipped ${result.filePath}: ${result.reason}\n`);
        }
        return;
    }

    // Subcommand: encrypt
    if (args[0] === 'encrypt') {
        const value = args[1];
        if (!value) {
            process.stderr.write('usage: cs-playwright-mcp encrypt <value>\n');
            process.exit(2);
        }
        const encrypted = encryptValue(value);
        process.stdout.write(encrypted + '\n');
        return;
    }

    if (args.includes('--help') || args.includes('-h')) {
        help();
        return;
    }
    if (args.includes('--version') || args.includes('-v')) {
        process.stdout.write('v3-phase-1\n');
        return;
    }
    await startServer();
    // Server holds the process open via the stdio transport.
}

function encryptValue(plain: string): string {
    // Lazy-require so tests that stub the module don't force the util load.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CSEncryptionUtil } = require('../../utils/CSEncryptionUtil');
    const util = CSEncryptionUtil.getInstance();
    return util.encrypt(plain);
}

main().catch((err) => {
    process.stderr.write(`[cs-qa] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exit(1);
});
