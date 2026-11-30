#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports */
async function main(): Promise<void> {
    const argv = process.argv.slice(2);
    const sub = argv[0];

    if (sub === 'init-agents') {
        const { parseInitAgentsArgs, runInitAgents } = require('../scaffolder/init-agents');
        try {
            const opts = parseInitAgentsArgs(argv.slice(1));
            const result = runInitAgents(opts);
            const verb = result.dryRun ? 'WOULD WRITE' : 'wrote';
            for (const p of result.copied) process.stdout.write(`  [${verb}] ${p}\n`);
            for (const s of result.skipped) process.stdout.write(`  [skip] ${s.path}  (${s.reason})\n`);
            process.stdout.write(
                `\n${result.dryRun ? '[dry-run] ' : ''}${result.copied.length} written, ${result.skipped.length} skipped → ${result.targetDir}\n`,
            );
            if (!result.dryRun && result.copied.length > 0 && result.loop === 'vscode') {
                process.stdout.write(`\nRestart VS Code (or reload the window). Copilot picks up .vscode/mcp.json and launches cs-qa automatically.\n`);
            }
            process.exit(0);
        } catch (e) {
            const err = e as Error;
            process.stderr.write(`[cs-playwright-mcp init-agents] ${err.message}\n`);
            process.exit(2);
        }
    }

    if (sub === 'report-spec') {
        const action = argv[1];
        if (action === 'init') {
            const {
                parseReportSpecInitArgs,
                runReportSpecInit,
            } = require('../../../report-validation/CSReportSimpleSpecGeneratorCli');
            try {
                const specOpts = parseReportSpecInitArgs(argv.slice(2));
                const result = await runReportSpecInit(specOpts);
                if (result.skippedReason) {
                    process.stderr.write(`[report-spec init] ${result.skippedReason}\n`);
                    process.exit(2);
                }
                const verb = result.dryRun ? '[dry-run] would write' : 'wrote';
                process.stdout.write(
                    `${verb} ${result.outPath} — ${result.fieldsEmitted} fields + ${result.tablesEmitted} tables (of which ${result.presenceMarkersEmitted} are presenceOfText markers)\n`,
                );
                for (const n of result.notes) process.stdout.write(`  ${n}\n`);
                process.exit(0);
            } catch (e) {
                const err = e as Error;
                process.stderr.write(`[cs-playwright-mcp report-spec init] ${err.message}\n`);
                process.exit(2);
            }
        }
        process.stderr.write(`unknown report-spec action: ${action ?? '(missing)'}. Try 'init --help'.\n`);
        process.exit(2);
    }

    // ENCRYPTED: values for configuration files (see utils/CSEncryptionUtil).
    if (sub === 'encrypt') {
        const { CSEncryptionUtil } = require('../../../utils/CSEncryptionUtil');
        const rest = argv.slice(1);
        if (rest.includes('--help') || rest.includes('-h')) {
            process.stdout.write(`cs-playwright-mcp encrypt [<value> | -] [--key <CS_ENCRYPTION_KEY_NAME>]

Prints the value as ENCRYPTED:... for a configuration file. Without a value (or with -) it is read from
standard input, so it stays out of the shell's history.

The key: --key names the environment variable (CS_ENCRYPTION_KEY or CS_ENCRYPTION_KEY_<NAME>); without it,
CS_ENCRYPTION_KEY or the file in CS_ENCRYPTION_KEY_FILE. With no key set, the framework's built-in key is used:
it ships with the package, so the value is only hidden, not protected. Make a key with: cs-playwright-mcp new-key
`);
            process.exit(0);
        }
        const ki = rest.indexOf('--key');
        const keyEnv = ki >= 0 ? rest[ki + 1] : undefined;
        if (ki >= 0 && !keyEnv) { process.stderr.write('--key needs the name of an environment variable (CS_ENCRYPTION_KEY_<NAME>).\n'); process.exit(2); }
        const positional = rest.filter((a, i) => !(ki >= 0 && (i === ki || i === ki + 1)));
        let value = positional[0];
        if (value === undefined || value === '-') {
            const chunks: Buffer[] = [];
            for await (const c of process.stdin) chunks.push(Buffer.from(c as Buffer));
            value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
        }
        if (!value) { process.stderr.write('Nothing to encrypt.\n'); process.exit(2); }
        let keys: Array<{ source: string; id: string }>;
        try { keys = CSEncryptionUtil.keys(); } catch (e) { process.stderr.write(`${(e as Error).message}\n`); process.exit(2); }
        const used = keyEnv ? keys.find((k) => k.source === keyEnv) : keys.find((k) => k.source === 'CS_ENCRYPTION_KEY') ?? keys.find((k) => k.source === 'CS_ENCRYPTION_KEY_FILE');
        if (keyEnv && !used) { process.stderr.write(`${keyEnv} is not set.\n`); process.exit(2); }
        const out = CSEncryptionUtil.getInstance().encrypt(value, keyEnv ? { keyEnv } : {});
        if (!out.startsWith('ENCRYPTED:')) { process.stderr.write('Could not encrypt (see the message above).\n'); process.exit(1); }
        process.stdout.write(`${out}\n`);
        process.stderr.write(used ? `(encrypted with ${used.source}, key id ${used.id})\n` : '(encrypted with the built-in key: hidden, not protected. Set CS_ENCRYPTION_KEY to protect values.)\n');
        process.exit(0);
    }
    if (sub === 'new-key') {
        const { CSEncryptionUtil } = require('../../../utils/CSEncryptionUtil');
        const key = require('crypto').randomBytes(32).toString('base64url');
        process.stdout.write(`${key}\n`);
        process.stderr.write(`(key id ${CSEncryptionUtil.keyId(key)}: keep it as a secret, e.g. a pipeline secret variable CS_ENCRYPTION_KEY, never in the repository)\n`);
        process.exit(0);
    }

    if (sub === '--help' || sub === '-h') {
        process.stdout.write(`cs-playwright-mcp — Playwright QA MCP server.

Usage:
  cs-playwright-mcp                                 Start the stdio MCP server (default).
  cs-playwright-mcp init-agents [options]           Scaffold consumer project (.github + .vscode).
  cs-playwright-mcp report-spec init [options]      Generate a starter SimpleReportSpec from a PDF.
  cs-playwright-mcp encrypt [<value> | -] [--key K]  Encrypt a value for a config file (ENCRYPTED:...).
  cs-playwright-mcp new-key                         Make a key for CS_ENCRYPTION_KEY.
  cs-playwright-mcp --help                          This message.

Run '<subcommand> --help' for subcommand options.
`);
        process.exit(0);
    }

    // Default: start the MCP server over stdio.
    const mod = require('./index');
    await mod.startV6Server();
}

main().catch((e: Error) => {
    process.stderr.write(`[cs-qa-v6] bin.js failed: ${e.stack ?? e.message}\n`);
    process.exit(1);
});
