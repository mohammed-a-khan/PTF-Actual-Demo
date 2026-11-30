import { getAdoAdapter } from '../../v3/adapters/factory';
import { v4Error } from '../runtime/typed-errors';
import type {
    Ingestor,
    IngestorContext,
    RequirementsDoc,
    RequirementsSource,
    AcceptanceCriterion,
} from './types';

export const AdoWorkItemIngestor: Ingestor = {
    kind: 'ado-work-item',
    async ingest(source: RequirementsSource): Promise<RequirementsDoc[]> {
        if (source.kind !== 'ado-work-item') {
            throw v4Error('ingestor-unsupported-source', `Expected ado-work-item, got ${source.kind}`, 'source.kind');
        }
        const id = source.id;
        const ado = getAdoAdapter();

        let wi;
        try {
            wi = await ado.getWorkItem(id);
        } catch (e) {
            throw v4Error(
                'ado-network-error',
                `Failed to fetch work item ${id}: ${(e as Error).message}`,
                'source.id',
                { id },
            );
        }
        if (!wi) {
            throw v4Error('ado-not-found', `Work item ${id} not found`, 'source.id', { id });
        }

        const fields = (wi.fields ?? {}) as Record<string, unknown>;
        const rawAc = extractField(fields, 'Microsoft.VSTS.Common.AcceptanceCriteria');
        const rawDesc = extractField(fields, 'System.Description');
        const description = stripHtml(rawDesc ?? '');
        const acs = parseAcceptanceCriteria(rawAc ?? rawDesc ?? '');

        let comments: Awaited<ReturnType<typeof ado.getWorkItemComments>> = [];
        try {
            comments = await ado.getWorkItemComments(id);
        } catch { /* non-fatal */ }

        let relations: Awaited<ReturnType<typeof ado.getWorkItemRelations>> = [];
        try {
            relations = await ado.getWorkItemRelations(id);
        } catch { /* non-fatal */ }

        const doc: RequirementsDoc = {
            id: String(id),
            title: wi.title ?? '',
            description,
            acceptanceCriteria: acs,
            comments: comments.slice(0, 50).map((c) => ({
                id: c.id,
                author: c.createdBy,
                createdIso: c.createdDateMs ? new Date(c.createdDateMs).toISOString() : undefined,
                text: (c.text || '').slice(0, 2000),
            })),
            relations: relations.slice(0, 50).map((r) => ({
                relType: r.relType,
                targetId: r.targetId,
                comment: r.comment,
            })),
            sourceKind: 'ado-work-item',
            sourceRef: { id, url: (wi as { _links?: { html?: { href?: string } } })._links?.html?.href },
            meta: {
                workItemType: wi.type,
                state: wi.state,
                assignedTo: wi.assignedTo,
                tags: wi.tags,
                areaPath: extractField(fields, 'System.AreaPath'),
                iterationPath: extractField(fields, 'System.IterationPath'),
            },
        };
        return [doc];
    },
};

function extractField(fields: Record<string, unknown>, key: string): string | undefined {
    const v = fields[key];
    return typeof v === 'string' ? v : undefined;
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

function parseAcceptanceCriteria(raw: string): AcceptanceCriterion[] {
    if (!raw) return [];
    const text = stripHtml(raw);
    if (!text) return [];
    const numberedRe = /^\s*(?:\(?)(\d+)(?:[.)])\s+([\s\S]*?)(?=\n\s*(?:\(?)\d+(?:[.)])\s+|$)/gm;
    const numbered: AcceptanceCriterion[] = [];
    let m: RegExpExecArray | null;
    while ((m = numberedRe.exec(text)) !== null) {
        numbered.push({ number: parseInt(m[1], 10), text: m[2].trim().replace(/\n{3,}/g, '\n\n') });
    }
    if (numbered.length >= 2) return numbered;

    const bulletRe = /^\s*[-*]\s+([\s\S]*?)(?=\n\s*[-*]\s+|$)/gm;
    const bulleted: AcceptanceCriterion[] = [];
    let idx = 1;
    while ((m = bulletRe.exec(text)) !== null) {
        bulleted.push({ number: idx++, text: m[1].trim() });
    }
    if (bulleted.length >= 2) return bulleted;

    const paras = text.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean);
    if (paras.length >= 2) return paras.map((t, i) => ({ number: i + 1, text: t }));

    return text ? [{ number: 1, text }] : [];
}
