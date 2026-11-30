import { v4Error } from '../runtime/typed-errors';
import type { AdoWritePreview } from '../runtime/interfaces';
import type { ElicitFn } from '../runtime/PrimitiveContext';

/**
 * Governance gate for ADO writes. Every write MUST be user-confirmed before
 * dispatch. Uses MCP elicitation to render the preview; if user declines or
 * dismisses, throws.
 */
export async function requireAdoWriteConfirmation(
    preview: AdoWritePreview,
    elicit: ElicitFn,
): Promise<void> {
    const shortBody = summarize(preview.body);
    let response: { confirm: boolean } | undefined;
    try {
        response = await elicit<{ confirm: boolean }>({
            id: `ado-write-${Date.now()}-${Math.floor(Math.random() * 1e9).toString(36)}`,
            message: [
                `Confirm ADO ${preview.method} to ${preview.endpoint}`,
                '',
                preview.humanSummary,
                '',
                'Payload:',
                shortBody,
            ].join('\n'),
            schema: {
                type: 'object',
                properties: {
                    confirm: {
                        type: 'boolean',
                        description: 'Set true to allow the ADO write, false to cancel.',
                    },
                },
                required: ['confirm'],
            },
            defaultValue: { confirm: false },
            dismissBehavior: 'reject-tool',
        });
    } catch (e) {
        throw v4Error(
            'ado-write-not-confirmed',
            `ADO write to ${preview.endpoint} not confirmed: ${(e as Error).message}`,
            'confirm',
            { preview },
        );
    }
    if (!response?.confirm) {
        throw v4Error(
            'ado-write-not-confirmed',
            `ADO write to ${preview.endpoint} declined by user`,
            'confirm',
            { preview },
        );
    }
}

function summarize(body: unknown): string {
    if (body == null) return '(no body)';
    const s = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
    if (s.length <= 1000) return s;
    return s.slice(0, 800) + '\n… (truncated; full payload in preview.body)';
}
