import type { AuditEvent } from '../runtime/interfaces';
import { readAuditTrail } from './AuditWriter';
import { readRunState } from '../runtime/RunState';
import { getCsQaPaths, type CsQaPaths } from '../runtime/cs-qa-paths';

export interface RunReport {
    runId: string;
    workflow: string;
    sourceKind: string;
    phase: string;
    createdIso: string;
    updatedIso: string;
    durationMs: number;
    primitiveCount: number;
    errorCount: number;
    healingIterations: number;
    filesWritten: string[];
    adoWrites: number;
    verifierRejections: number;
    userCancels: number;
    costTotalCreditsEstimate: number;
    costBreakdown: Record<string, number>;
    decisionTrace: DecisionTraceEntry[];
    markdown: string;
}

export interface DecisionTraceEntry {
    tsIso: string;
    primitive: string;
    kind: 'apply' | 'prep' | 'elicit' | 'other';
    reasoning?: string;
    outcome: 'accepted' | 'rejected' | 'proposed' | 'na';
}

export async function generateReport(runId: string, paths: CsQaPaths = getCsQaPaths()): Promise<RunReport> {
    const events = readAuditTrail(runId, paths);
    const state = await readRunState(runId, paths);

    const primitiveCount = events.filter((e) => e.kind === 'primitive.end').length;
    const errorCount = events.filter((e) => e.kind === 'primitive.error').length;
    const filesWritten = events
        .filter((e) => e.kind === 'file.write')
        .map((e) => extractPath(e))
        .filter((p): p is string => Boolean(p));
    const adoWrites = events.filter((e) => e.kind === 'ado.write').length;
    const verifierRejections = events.filter((e) => e.kind === 'verify.reject').length;
    const userCancels = events.filter((e) => e.kind === 'user.cancel').length;

    const costBreakdown: Record<string, number> = {};
    let costTotal = 0;
    for (const e of events) {
        if (!e.costEstimate?.approxCreditsUsd) continue;
        const bucket = e.nodeId?.split('#')[0] ?? 'other';
        costBreakdown[bucket] = (costBreakdown[bucket] ?? 0) + e.costEstimate.approxCreditsUsd;
        costTotal += e.costEstimate.approxCreditsUsd;
    }

    const decisionTrace = buildDecisionTrace(events);

    const startMs = state.createdIso ? Date.parse(state.createdIso) : 0;
    const endMs = state.updatedIso ? Date.parse(state.updatedIso) : Date.now();
    const durationMs = Math.max(0, endMs - startMs);

    const md = renderMarkdown({
        runId,
        state,
        primitiveCount,
        errorCount,
        filesWritten,
        adoWrites,
        verifierRejections,
        userCancels,
        healingIterations: state.healingIterations,
        costTotal,
        costBreakdown,
        decisionTrace,
        durationMs,
    });

    return {
        runId,
        workflow: state.workflow,
        sourceKind: state.sourceKind,
        phase: state.phase,
        createdIso: state.createdIso,
        updatedIso: state.updatedIso,
        durationMs,
        primitiveCount,
        errorCount,
        healingIterations: state.healingIterations,
        filesWritten,
        adoWrites,
        verifierRejections,
        userCancels,
        costTotalCreditsEstimate: costTotal,
        costBreakdown,
        decisionTrace,
        markdown: md,
    };
}

function extractPath(e: AuditEvent): string | undefined {
    const out = e.output as Record<string, unknown> | undefined;
    if (out && typeof out === 'object') {
        const p = (out.path ?? out.filePath ?? out.file) as string | undefined;
        if (typeof p === 'string') return p;
    }
    const input = e.input as Record<string, unknown> | undefined;
    if (input && typeof input === 'object') {
        const p = (input.path ?? input.filePath) as string | undefined;
        if (typeof p === 'string') return p;
    }
    return undefined;
}

function buildDecisionTrace(events: AuditEvent[]): DecisionTraceEntry[] {
    const trace: DecisionTraceEntry[] = [];
    for (const e of events) {
        if (e.kind !== 'primitive.end' && e.kind !== 'primitive.error' && e.kind !== 'elicitation.response') continue;
        const primitive = (e.nodeId ?? '').split('#')[0];
        const kind = primitive.includes('apply')
            ? 'apply'
            : primitive.includes('prep')
                ? 'prep'
                : e.kind === 'elicitation.response'
                    ? 'elicit'
                    : 'other';
        const outcome: DecisionTraceEntry['outcome'] =
            e.kind === 'primitive.error' ? 'rejected'
                : primitive.includes('apply') ? 'accepted'
                    : primitive.includes('prep') ? 'proposed'
                        : 'na';
        trace.push({
            tsIso: e.ts,
            primitive,
            kind,
            reasoning: e.reasoning,
            outcome,
        });
    }
    return trace;
}

function renderMarkdown(input: {
    runId: string;
    state: Awaited<ReturnType<typeof readRunState>>;
    primitiveCount: number;
    errorCount: number;
    filesWritten: string[];
    adoWrites: number;
    verifierRejections: number;
    userCancels: number;
    healingIterations: number;
    costTotal: number;
    costBreakdown: Record<string, number>;
    decisionTrace: DecisionTraceEntry[];
    durationMs: number;
}): string {
    const lines: string[] = [];
    lines.push(`# Run report — ${input.runId}`);
    lines.push('');
    lines.push(`- **Workflow:** ${input.state.workflow}`);
    lines.push(`- **Source kind:** ${input.state.sourceKind}`);
    lines.push(`- **Project:** ${input.state.projectSlug}`);
    lines.push(`- **Phase (final):** ${input.state.phase}`);
    lines.push(`- **Started:** ${input.state.createdIso}`);
    lines.push(`- **Ended:** ${input.state.updatedIso}`);
    lines.push(`- **Duration:** ${(input.durationMs / 1000).toFixed(1)}s`);
    lines.push('');
    lines.push('## Summary');
    lines.push('');
    lines.push(`- Primitive invocations: ${input.primitiveCount}`);
    lines.push(`- Errors: ${input.errorCount}`);
    lines.push(`- Verifier rejections: ${input.verifierRejections}`);
    lines.push(`- Healing iterations: ${input.healingIterations}`);
    lines.push(`- Files written: ${input.filesWritten.length}`);
    lines.push(`- ADO writes: ${input.adoWrites}`);
    lines.push(`- User cancels: ${input.userCancels}`);
    lines.push(`- **Estimated credits used:** ${input.costTotal.toFixed(2)}`);
    lines.push('');
    if (Object.keys(input.costBreakdown).length > 0) {
        lines.push('### Cost by primitive');
        lines.push('');
        const rows = Object.entries(input.costBreakdown).sort((a, b) => b[1] - a[1]);
        for (const [p, c] of rows) lines.push(`- \`${p}\`: ${c.toFixed(2)}`);
        lines.push('');
    }
    if (input.filesWritten.length > 0) {
        lines.push('## Files written');
        lines.push('');
        for (const f of input.filesWritten) lines.push(`- \`${f}\``);
        lines.push('');
    }
    if (input.decisionTrace.length > 0) {
        lines.push('## Decision trace');
        lines.push('');
        lines.push('| Timestamp | Primitive | Kind | Outcome | Reasoning |');
        lines.push('|---|---|---|---|---|');
        for (const d of input.decisionTrace) {
            lines.push(`| ${d.tsIso} | \`${d.primitive}\` | ${d.kind} | ${d.outcome} | ${d.reasoning ? d.reasoning.slice(0, 200).replace(/\|/g, '\\|') : '(none)'} |`);
        }
        lines.push('');
    }
    return lines.join('\n');
}
