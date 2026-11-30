import { z } from 'zod';

export const AcceptanceCriterionSchema = z.object({
    number: z.number().int().positive(),
    text: z.string(),
});
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterionSchema>;

export const RequirementsCommentSchema = z.object({
    id: z.number().optional(),
    author: z.string().optional(),
    createdIso: z.string().optional(),
    text: z.string(),
});
export type RequirementsComment = z.infer<typeof RequirementsCommentSchema>;

export const RequirementsRelationSchema = z.object({
    relType: z.string(),
    targetId: z.number().optional(),
    comment: z.string().optional(),
});
export type RequirementsRelation = z.infer<typeof RequirementsRelationSchema>;

export const RequirementsDocSchema = z.object({
    id: z.string(),
    title: z.string(),
    description: z.string().default(''),
    acceptanceCriteria: z.array(AcceptanceCriterionSchema).default([]),
    comments: z.array(RequirementsCommentSchema).default([]),
    relations: z.array(RequirementsRelationSchema).default([]),
    sourceKind: z.string(),
    sourceRef: z.record(z.string(), z.unknown()),
    /** Extra source-specific metadata — kept as opaque record. */
    meta: z.record(z.string(), z.unknown()).default({}),
});
export type RequirementsDoc = z.infer<typeof RequirementsDocSchema>;

export const RequirementsSourceSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('ado-work-item'), id: z.number().int().positive() }),
    z.object({ kind: z.literal('ado-test-plan'), planId: z.number().int().positive(), suiteIds: z.array(z.number().int().positive()).optional() }),
    z.object({ kind: z.literal('ado-test-case'), id: z.number().int().positive() }),
    z.object({ kind: z.literal('doc-path'), path: z.string().min(1) }),
    z.object({ kind: z.literal('doc-folder'), path: z.string().min(1), recursive: z.boolean().optional(), glob: z.string().optional() }),
    z.object({ kind: z.literal('inline-text'), text: z.string().min(1), title: z.string().min(1) }),
]);
export type RequirementsSource = z.infer<typeof RequirementsSourceSchema>;

export interface IngestorContext {
    workspaceRoot: string;
}

export interface Ingestor {
    kind: RequirementsSource['kind'];
    ingest(source: RequirementsSource, ctx: IngestorContext): Promise<RequirementsDoc[]>;
}
