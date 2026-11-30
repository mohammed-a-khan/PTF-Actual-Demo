/**
 * ADO Repository module — 4 tools.
 *
 * push_branch is deterministic local git — no ADO adapter call. It shells out
 * to `git`. Assumes the repo is already cloned + authenticated. Every push
 * writes a journal entry with sha + ref.
 */

import { z } from 'zod';
import { spawnSync } from 'child_process';
import { registerToolIf } from '../registry';
import { getAdoAdapter } from '../../adapters/factory';
import { loadEnv } from '../../config/env';
import { typedError } from '../../types/typed-errors';import { adoDomainEnabled } from './domain-gate';

const ENABLED = adoDomainEnabled('repo');


// ---------------------------------------------------------------------------
// 1. cs_qa_ado_repo_browse
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_repo_browse',
    description: 'Browse repo items at a path (default: repo root, one level). Returns list of files + folders + object ids.',
    inputSchema: z.object({
        repositoryId: z.string().min(1),
        scopePath: z.string().optional().describe('Path within repo. Default: root.'),
        recursionLevel: z.enum(['None', 'OneLevel', 'Full']).optional().default('OneLevel'),
        ref: z.string().optional().describe('Branch name. Default: repo default branch.'),
    }).strict(),
    outputSchema: z.object({
        items: z.array(z.object({
            path: z.string(),
            isFolder: z.boolean(),
            objectId: z.string(),
        })),
        count: z.number(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const items = await ado.browseRepoItems(input);
        return { items, count: items.length };
    },
});

// ---------------------------------------------------------------------------
// 2. cs_qa_ado_repo_read_file
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_repo_read_file',
    description: 'Read a file from a repo at a given ref. Content is tagged <provenance:external>. Bounded by ado-file-read-hunks cap (4KB); larger files truncate to resource URI.',
    inputSchema: z.object({
        repositoryId: z.string().min(1),
        filePath: z.string().min(1),
        ref: z.string().optional(),
    }).strict(),
    outputSchema: z.object({
        filePath: z.string(),
        ref: z.string().optional(),
        content: z.string().nullable(),
        bytes: z.number(),
    }),
    payloadCategory: 'ado-file-read-hunks',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input, ctx) => {
        const ado = getAdoAdapter();
        const raw = await ado.getRepoFileContent(input.repositoryId, input.filePath, input.ref);
        if (raw === null) return { filePath: input.filePath, ref: input.ref, content: null, bytes: 0 };
        const bytes = Buffer.byteLength(raw, 'utf-8');
        return { filePath: input.filePath, ref: input.ref, content: ctx.tagProvenance(raw, 'external'), bytes };
    },
});

// ---------------------------------------------------------------------------
// 3. cs_qa_ado_repo_create_branch
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_repo_create_branch',
    description: 'Create a new branch in an ADO repo, forked from an existing branch\'s tip. Idempotent-tolerant: creating an existing branch will fail with a clear error.',
    inputSchema: z.object({
        repositoryId: z.string().min(1),
        newBranchName: z.string().min(1).describe('New branch name (with or without refs/heads/ prefix).'),
        fromBranch: z.string().min(1).describe('Existing branch whose tip is the fork point (e.g. "main").'),
    }).strict(),
    outputSchema: z.object({ ref: z.string(), commitSha: z.string() }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const sha = await ado.getBranchTipSha({ repositoryId: input.repositoryId, branch: input.fromBranch });
        if (!sha) {
            throw typedError('ado-not-found', `Source branch not found: ${input.fromBranch}`, 'fromBranch');
        }
        const result = await ado.createBranch({
            repositoryId: input.repositoryId,
            newBranchName: input.newBranchName,
            fromCommitSha: sha,
        });
        return { ref: result.ref, commitSha: result.objectId };
    },
});

// ---------------------------------------------------------------------------
// 4. cs_qa_push_branch — local git shell-out
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_push_branch',
    description: 'Push a local branch to origin (`git push -u`). Does NOT commit — commit first. Runs in the workspace root with configured credentials.',
    inputSchema: z.object({
        branch: z.string().min(1).describe('Local branch name to push. Must already exist locally.'),
        remote: z.string().optional().default('origin'),
        force: z.boolean().optional().default(false),
    }).strict(),
    outputSchema: z.object({
        pushed: z.boolean(),
        branch: z.string(),
        remote: z.string(),
        stderr: z.string().optional(),
        stdout: z.string().optional(),
    }),
    payloadCategory: 'default',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const env = loadEnv();
        const args = ['push'];
        if (input.force) args.push('--force-with-lease');
        args.push('-u', input.remote, input.branch);
        const result = spawnSync('git', args, {
            cwd: env.workspaceRoot,
            encoding: 'utf-8',
            timeout: 60000,
        });
        return {
            pushed: result.status === 0,
            branch: input.branch,
            remote: input.remote,
            stdout: (result.stdout || '').slice(0, 1000),
            stderr: (result.stderr || '').slice(0, 1000),
        };
    },
});
