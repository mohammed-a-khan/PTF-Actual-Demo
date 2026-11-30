import type { Ingestor, IngestorContext, RequirementsDoc, RequirementsSource } from './types';
import { v4Error } from '../runtime/typed-errors';
import { AdoWorkItemIngestor } from './ado-work-item';

const REGISTRY = new Map<RequirementsSource['kind'], Ingestor>();

export function registerIngestor(ing: Ingestor): void {
    REGISTRY.set(ing.kind, ing);
}

export function getIngestor(kind: RequirementsSource['kind']): Ingestor | undefined {
    return REGISTRY.get(kind);
}

export function listIngestors(): ReadonlyArray<Ingestor> {
    return Array.from(REGISTRY.values());
}

export async function ingest(
    source: RequirementsSource,
    ctx: IngestorContext,
): Promise<RequirementsDoc[]> {
    const ing = REGISTRY.get(source.kind);
    if (!ing) {
        throw v4Error(
            'ingestor-unsupported-source',
            `No ingestor registered for source kind '${source.kind}'. Supported: [${Array.from(REGISTRY.keys()).join(', ')}]`,
            'source.kind',
            { kind: source.kind, supported: Array.from(REGISTRY.keys()) },
        );
    }
    return ing.ingest(source, ctx);
}

// Register built-in ingestors on module load
registerIngestor(AdoWorkItemIngestor);

// Test-only
export function _clearIngestors(): void {
    REGISTRY.clear();
}

export function _reregisterDefaults(): void {
    _clearIngestors();
    registerIngestor(AdoWorkItemIngestor);
}
