/**
 * ADO PR / Git module — 7 tools.
 *
 * PR mutations (create, comment) use the HMAC preview+confirm pattern from
 * ../../hmac as defense-in-depth. Reads (get_diff, list) don't need previews.
 */

import { z } from 'zod';
import { registerToolIf } from '../registry';
import { getAdoAdapter } from '../../adapters/factory';
import { issueToken, verifyOrThrow } from '../../hmac';
import { loadEnv } from '../../config/env';import { adoDomainEnabled } from './domain-gate';

const ENABLED = adoDomainEnabled('pr-git');


const PrLite = z.object({
    id: z.number(),
    title: z.string(),
    status: z.string(),
    sourceBranch: z.string(),
    targetBranch: z.string(),
    createdBy: z.string().optional(),
});

const PrChangeLite = z.object({
    path: z.string(),
    changeType: z.string(),
});

// ---------------------------------------------------------------------------
// 1. cs_qa_ado_pr_get_diff
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_pr_get_diff',
    description: 'Get file change list for a PR — path + change type only, NOT full file bodies. Feed paths to cs_qa_ado_repo_read_file if you need content for specific files.',
    inputSchema: z.object({
        repositoryId: z.string().min(1).describe('Repo id (GUID) or name.'),
        pullRequestId: z.number().int().positive(),
    }).strict(),
    outputSchema: z.object({
        pullRequestId: z.number(),
        changes: z.array(PrChangeLite),
        count: z.number(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const changes = await ado.getPullRequestChanges(input.repositoryId, input.pullRequestId);
        return {
            pullRequestId: input.pullRequestId,
            changes: changes.map((c) => ({ path: c.path, changeType: c.changeType })),
            count: changes.length,
        };
    },
});

// ---------------------------------------------------------------------------
// 2. cs_qa_ado_pr_list
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_pr_list',
    description: 'List PRs in a repo, optionally filtered by status.',
    inputSchema: z.object({
        repositoryId: z.string().min(1),
        status: z.enum(['active', 'abandoned', 'completed', 'all']).optional().default('active'),
        topN: z.number().int().min(1).max(100).optional().default(20),
    }).strict(),
    outputSchema: z.object({
        pullRequests: z.array(PrLite),
        count: z.number(),
    }),
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const prs = await ado.listPullRequests({
            repositoryId: input.repositoryId,
            status: input.status,
            top: input.topN,
        });
        return { pullRequests: prs, count: prs.length };
    },
});

// ---------------------------------------------------------------------------
// 3. cs_qa_preview_pr_comment  → issues HMAC token
// ---------------------------------------------------------------------------

const PrCommentParams = z.object({
    repositoryId: z.string().min(1),
    pullRequestId: z.number().int().positive(),
    content: z.string().min(1).max(4000),
    filePath: z.string().optional(),
    line: z.number().int().positive().optional(),
});

registerToolIf(ENABLED, {
    name: 'cs_qa_preview_pr_comment',
    description: 'Preview a PR comment. Returns a preview + HMAC token (TTL 15 min). Follow up with cs_qa_confirm_pr_comment({token, ...same params}) to actually post.',
    inputSchema: PrCommentParams.strict(),
    outputSchema: z.object({
        preview: z.object({
            repositoryId: z.string(),
            pullRequestId: z.number(),
            content: z.string(),
            filePath: z.string().optional(),
            line: z.number().optional(),
        }),
        token: z.string(),
        note: z.string(),
    }),
    payloadCategory: 'ado-write',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const token = issueToken('cs_qa_confirm_pr_comment', input, ctx.actor, env.hmacSecret);
        return {
            preview: {
                repositoryId: input.repositoryId,
                pullRequestId: input.pullRequestId,
                content: input.content,
                filePath: input.filePath,
                line: input.line,
            },
            token,
            note: 'Review the preview. To post, call cs_qa_confirm_pr_comment with { token, ...identical params }. Token expires in 15 min.',
        };
    },
});

// ---------------------------------------------------------------------------
// 4. cs_qa_confirm_pr_comment  → posts after HMAC verify
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_confirm_pr_comment',
    description: 'Post a PR comment previously previewed via cs_qa_preview_pr_comment. Requires the exact same params + the HMAC token from the preview.',
    inputSchema: PrCommentParams.extend({ token: z.string().min(1) }).strict(),
    outputSchema: z.object({ threadId: z.number(), pullRequestId: z.number() }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const { token, ...rest } = input;
        verifyOrThrow(token, 'cs_qa_confirm_pr_comment', rest, ctx.actor, env.hmacSecret);
        const ado = getAdoAdapter();
        const r = await ado.addPullRequestComment(rest);
        return { threadId: r.threadId, pullRequestId: input.pullRequestId };
    },
});

// ---------------------------------------------------------------------------
// 5. cs_qa_preview_pr_create  → issues HMAC token
// ---------------------------------------------------------------------------

const PrCreateParams = z.object({
    repositoryId: z.string().min(1),
    sourceBranch: z.string().min(1).describe('Source branch name (with or without refs/heads/ prefix).'),
    targetBranch: z.string().min(1).describe('Target branch, typically main/master.'),
    title: z.string().min(1).max(400),
    description: z.string().max(4000).optional(),
    workItemIds: z.array(z.number().int().positive()).optional(),
    isDraft: z.boolean().optional().default(false),
});

registerToolIf(ENABLED, {
    name: 'cs_qa_preview_pr_create',
    description: 'Preview a PR create. Returns preview + HMAC token (TTL 15 min). Follow up with cs_qa_confirm_pr_create({token, ...same params}) to open.',
    inputSchema: PrCreateParams.strict(),
    outputSchema: z.object({
        preview: PrCreateParams,
        token: z.string(),
        note: z.string(),
    }),
    payloadCategory: 'ado-write',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const token = issueToken('cs_qa_confirm_pr_create', input, ctx.actor, env.hmacSecret);
        return {
            preview: input,
            token,
            note: 'Review the preview. To open the PR, call cs_qa_confirm_pr_create with { token, ...identical params }. Token expires in 15 min.',
        };
    },
});

// ---------------------------------------------------------------------------
// 6. cs_qa_confirm_pr_create
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_confirm_pr_create',
    description: 'Open a PR previously previewed via cs_qa_preview_pr_create. Requires the exact same params + the HMAC token.',
    inputSchema: PrCreateParams.extend({ token: z.string().min(1) }).strict(),
    outputSchema: z.object({
        pullRequestId: z.number(),
        url: z.string(),
        sourceBranch: z.string(),
        targetBranch: z.string(),
    }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input, ctx) => {
        const env = loadEnv();
        const { token, ...rest } = input;
        verifyOrThrow(token, 'cs_qa_confirm_pr_create', rest, ctx.actor, env.hmacSecret);
        const ado = getAdoAdapter();
        const pr = await ado.createPullRequest(rest);
        return {
            pullRequestId: pr.id,
            url: pr.url,
            sourceBranch: pr.sourceBranch,
            targetBranch: pr.targetBranch,
        };
    },
});

// ---------------------------------------------------------------------------
// 7. cs_qa_ado_pr_vote  (approval + rejection surface)
// ---------------------------------------------------------------------------

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_pr_vote',
    description: 'Set a PR vote (approval or rejection) as the specified reviewer. vote codes: 10=Approve, 5=ApproveWithSuggestions, 0=NoVote, -5=WaitForAuthor, -10=Reject.',
    inputSchema: z.object({
        repositoryId: z.string().min(1),
        pullRequestId: z.number().int().positive(),
        reviewerId: z.string().min(1).describe('Reviewer descriptor id (GUID) OR user unique name.'),
        vote: z.union([z.literal(10), z.literal(5), z.literal(0), z.literal(-5), z.literal(-10)]),
    }).strict(),
    outputSchema: z.object({ ok: z.literal(true), pullRequestId: z.number(), vote: z.number() }),
    payloadCategory: 'ado-write',
    annotations: { destructiveHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        await ado.setPullRequestVote({
            repositoryId: input.repositoryId,
            pullRequestId: input.pullRequestId,
            reviewerId: input.reviewerId,
            vote: input.vote,
        });
        return { ok: true as const, pullRequestId: input.pullRequestId, vote: input.vote };
    },
});
