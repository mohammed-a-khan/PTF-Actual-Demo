/**
 * cs_qa_ado_story_read — one-call fetch of everything a QA needs to plan
 * tests for an ADO user story: title, cleaned description, cleaned +
 * numbered acceptance criteria list, comments (discussion thread),
 * linked work items (bugs, related stories, parent epic).
 *
 * Returns a COMPACT structured shape (typically 4-15KB) that fits well
 * under any payload cap. HTML is stripped from prose fields. AC parsing
 * handles numbered lists (1./1)/(1)), bulleted lists (-/*), <li> tags,
 * and blank-line paragraphs — returns them as `acceptanceCriteria: string[]`
 * so the caller doesn't have to re-parse HTML.
 *
 * This is the tool the /generate-from-story workflow uses in Phase 1.
 */

import { z } from 'zod';
import { registerToolIf } from '../registry';
import { getAdoAdapter } from '../../adapters/factory';
import { typedError } from '../../types/typed-errors';
import { adoDomainEnabled } from './domain-gate';

const ENABLED = adoDomainEnabled('work-items');

const InputSchema = z.object({
    id: z.number().int().positive().describe('ADO work-item id.'),
    includeComments: z.boolean().optional().default(true).describe('Fetch comments thread (default true — comments often carry clarifications).'),
    includeRelations: z.boolean().optional().default(true).describe('Fetch linked work items (bugs, related stories, parent epic).'),
    maxComments: z.number().int().min(0).max(200).optional().default(50),
    maxRelations: z.number().int().min(0).max(200).optional().default(50),
}).strict();
type Input = z.infer<typeof InputSchema>;

const AcOut = z.object({
    number: z.number().int().positive(),
    text: z.string(),
});

const CommentOut = z.object({
    id: z.number(),
    author: z.string().optional(),
    createdIso: z.string(),
    text: z.string(),
});

const RelationOut = z.object({
    relType: z.string(),
    targetId: z.number().optional(),
    comment: z.string().optional(),
});

const OutputSchema = z.object({
    id: z.number(),
    type: z.string(),
    title: z.string(),
    state: z.string(),
    assignedTo: z.string().optional(),
    tags: z.array(z.string()),
    priority: z.number().optional(),
    areaPath: z.string().optional(),
    iterationPath: z.string().optional(),
    description: z.string(),
    acceptanceCriteria: z.array(AcOut),
    acCount: z.number().int(),
    comments: z.array(CommentOut),
    commentCount: z.number().int(),
    relations: z.array(RelationOut),
    relationCount: z.number().int(),
    /** Compact summary the caller can use to verify parse completeness. */
    parseSummary: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

registerToolIf(ENABLED, {
    name: 'cs_qa_ado_story_read',
    description: 'Read a user story in full — title, description, parsed acceptance criteria (numbered), comments (discussion), linked items. Compact structured output. Use in generate-from-story Phase 1 instead of ado_workitem_get.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    payloadCategory: 'ado-read',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    handler: async (input) => {
        const ado = getAdoAdapter();
        const wi = await ado.getWorkItem(input.id);
        if (!wi) throw typedError('ado-not-found', `Work item ${input.id} not found`, 'id');

        const rawAc = extractField(wi.fields, 'Microsoft.VSTS.Common.AcceptanceCriteria');
        const rawDesc = extractField(wi.fields, 'System.Description');
        const description = stripHtml(rawDesc || '');
        const acs = parseAcceptanceCriteria(rawAc || rawDesc || '');

        let comments: Awaited<ReturnType<typeof ado.getWorkItemComments>> = [];
        if (input.includeComments !== false) {
            try {
                comments = await ado.getWorkItemComments(input.id);
            } catch {
                // Some ADO configs lock down the comments endpoint — non-fatal
            }
        }

        let relations: Awaited<ReturnType<typeof ado.getWorkItemRelations>> = [];
        if (input.includeRelations !== false) {
            try {
                relations = await ado.getWorkItemRelations(input.id);
            } catch {
                // Non-fatal
            }
        }

        const commentsOut = comments.slice(0, input.maxComments ?? 50).map(c => ({
            id: c.id,
            author: c.createdBy,
            createdIso: c.createdDateMs ? new Date(c.createdDateMs).toISOString() : '',
            text: c.text.slice(0, 2000), // per-comment safety cap
        }));
        const relationsOut = relations.slice(0, input.maxRelations ?? 50).map(r => ({
            relType: r.relType,
            targetId: r.targetId,
            comment: r.comment,
        }));

        const parseSummary = [
            `Story #${input.id}: "${wi.title}"`,
            `Type: ${wi.type} | State: ${wi.state}${wi.assignedTo ? ' | Assigned: ' + wi.assignedTo : ''}`,
            `Description: ${description.length} chars`,
            `Acceptance criteria: ${acs.length} parsed`,
            `Comments: ${comments.length}${input.includeComments === false ? ' (skipped)' : ''}`,
            `Related items: ${relations.length}${input.includeRelations === false ? ' (skipped)' : ''}`,
        ].join(' | ');

        return {
            id: wi.id,
            type: wi.type,
            title: wi.title,
            state: wi.state,
            assignedTo: wi.assignedTo,
            tags: wi.tags,
            priority: undefined,
            areaPath: extractField(wi.fields, 'System.AreaPath'),
            iterationPath: extractField(wi.fields, 'System.IterationPath'),
            description,
            acceptanceCriteria: acs,
            acCount: acs.length,
            comments: commentsOut,
            commentCount: comments.length,
            relations: relationsOut,
            relationCount: relations.length,
            parseSummary,
        };
    },
});

function extractField(fields: Record<string, unknown> | undefined, key: string): string | undefined {
    if (!fields) return undefined;
    const v = fields[key];
    if (typeof v === 'string') return v;
    return undefined;
}

function stripHtml(s: string): string {
    return String(s)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(li|p|div|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{2,}/g, '\n\n')
        .trim();
}

function parseAcceptanceCriteria(raw: string): Array<{ number: number; text: string }> {
    if (!raw) return [];
    const text = stripHtml(raw);
    if (!text) return [];
    // Try numbered list first: "1. ...", "1) ...", "(1) ..."
    const numberedRe = /^\s*(?:\(?)(\d+)(?:[.)])\s+([\s\S]*?)(?=\n\s*(?:\(?)\d+(?:[.)])\s+|$)/gm;
    const numbered: Array<{ number: number; text: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = numberedRe.exec(text)) !== null) {
        numbered.push({ number: parseInt(m[1], 10), text: m[2].trim().replace(/\n{3,}/g, '\n\n') });
    }
    if (numbered.length >= 2) return numbered;
    // Bulleted: "- ...", "* ..."
    const bulletRe = /^\s*[-*]\s+([\s\S]*?)(?=\n\s*[-*]\s+|$)/gm;
    const bulleted: Array<{ number: number; text: string }> = [];
    let idx = 1;
    while ((m = bulletRe.exec(text)) !== null) {
        bulleted.push({ number: idx++, text: m[1].trim() });
    }
    if (bulleted.length >= 2) return bulleted;
    // Blank-line paragraphs
    const paras = text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
    if (paras.length >= 2) return paras.map((t, i) => ({ number: i + 1, text: t }));
    // Single AC
    return text ? [{ number: 1, text }] : [];
}
