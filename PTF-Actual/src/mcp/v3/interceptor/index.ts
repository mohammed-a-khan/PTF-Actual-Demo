/**
 * Interceptor orchestrator.
 *
 * Every registered tool routes its invocation through `Interceptor.invoke`:
 *
 *   1. Journal the invocation start (skeleton entry).
 *   2. Validate input against Zod schema → typed error on fail.
 *   3. Redact secrets from a copy used for journals/logs.
 *   4. Invoke the handler with a ToolContext.
 *   5. Validate output against Zod schema → typed error on shape mismatch.
 *   6. Enforce payload cap → truncate-with-URI or refuse.
 *   7. Estimate tokens.
 *   8. Finalize journal entry.
 *   9. Return the (possibly capped) value to the model.
 *
 * v2's mistake was to enforce none of this. Here every rule fires on every call.
 */

import * as crypto from 'crypto';
import type { ToolRegistration, ToolContext, JournalEntry } from './types';
import { validateInput } from './input-validator';
import { validateOutput } from './output-validator';
import { enforce as enforceCap } from './payload-cap';
import { redact } from './redactor';
import { tagProvenance } from './provenance-tagger';
import { estimateTokens } from './token-estimator';
import { JournalWriter } from './journal-writer';
import { assertNoCriticalSecrets } from './secret-scanner';
import { CSMcpV3Error, typedError } from '../types/typed-errors';

export interface InterceptorOptions {
    journalDir: string;
    actor?: string;
    /** Fixed session id — used for deterministic testing. Otherwise derived from input hash. */
    sessionId?: string;
}

export class Interceptor {
    private readonly journal: JournalWriter;
    private readonly actor: string;

    constructor(private readonly opts: InterceptorOptions) {
        this.journal = new JournalWriter(opts.journalDir);
        this.actor = opts.actor || process.env.USER || 'anonymous';
    }

    async invoke<TIn, TOut>(reg: ToolRegistration<TIn, TOut>, rawInput: unknown): Promise<unknown> {
        const started = Date.now();
        const sessionId = this.opts.sessionId || this.hashInput(reg.name, rawInput);
        const inputHash = this.hashInput(reg.name, rawInput);

        let result: 'ok' | 'error' | 'refused' | 'truncated' = 'ok';
        let errorCode: string | undefined;
        let tokensEst = 0;
        let payloadBytes = 0;
        let returnValue: unknown;

        try {
            // 0. Secret-scan the raw input BEFORE anything else touches it.
            // Blocks critical-severity secrets (AWS keys, GitHub tokens, PATs,
            // etc) before they reach ADO / Playwright / the DB or hit the journal.
            // High-severity matches surface as warnings via the security journal
            // but don't block — noise/false-positive risk is higher.
            const scan = assertNoCriticalSecrets(rawInput, reg.name);
            if (scan.matches.length > 0) {
                this.journal.write('security', {
                    ts: new Date().toISOString(),
                    tool: reg.name,
                    actor: this.actor,
                    sessionId,
                    kind: 'secret-scan-warning',
                    matches: scan.matches,
                });
            }

            // 1. Input validation
            const validatedInput = validateInput(reg.inputSchema, rawInput, reg.name);

            // 2. Handler execution
            const ctx: ToolContext = {
                sessionId,
                actor: this.actor,
                writeJournal: (fileKey, entry) => this.journal.write(fileKey, {
                    ts: new Date().toISOString(),
                    tool: reg.name,
                    sessionId,
                    ...entry,
                }),
                tagProvenance,
            };

            const rawOutput = await reg.handler(validatedInput, ctx);

            // 3. Output shape validation (defense against poisoning)
            const validatedOutput = validateOutput(reg.outputSchema, rawOutput, reg.name);

            // 4. Payload cap enforcement
            const capResult = enforceCap(validatedOutput, reg.payloadCategory, this.opts.journalDir, reg.payloadCapOverride);
            returnValue = capResult.value;
            payloadBytes = capResult.bytes;
            if (capResult.truncated) result = 'truncated';

            // 5. Token estimate (input + output; tool name proxies for schema tokens per call)
            tokensEst = estimateTokens(reg.name, rawInput, capResult.value);
        } catch (err) {
            result = 'error';
            if (err instanceof CSMcpV3Error) {
                errorCode = err.typed.code;
                if (errorCode === 'output-cap-exceeded') result = 'refused';
                // Re-surface the typed error to the model so it can act on the code.
                returnValue = {
                    isError: true,
                    error: err.typed,
                };
            } else {
                errorCode = 'unknown';
                const message = err instanceof Error ? err.message : String(err);
                returnValue = {
                    isError: true,
                    error: typedError('unknown', message).typed,
                };
            }
            payloadBytes = Buffer.byteLength(JSON.stringify(returnValue), 'utf-8');
            tokensEst = estimateTokens(reg.name, rawInput, returnValue);
        } finally {
            const entry: JournalEntry = {
                ts: new Date().toISOString(),
                tool: reg.name,
                actor: this.actor,
                sessionId,
                inputHash,
                result,
                tokensEst,
                payloadBytes,
                errorCode,
                durationMs: Date.now() - started,
            };
            // Full audit entry (secret-redacted input hash only, not raw params)
            this.journal.write('audit', entry as unknown as Record<string, unknown>);
            // Per-call cost line for cost.jsonl
            this.journal.write('cost', { ts: entry.ts, tool: reg.name, tokensEst, payloadBytes, result });
        }

        return returnValue;
    }

    /** Deterministic hash used for both session id + input hash. */
    private hashInput(toolName: string, rawInput: unknown): string {
        const redactedForHash = redact(rawInput);
        const canonical = JSON.stringify({ tool: toolName, input: redactedForHash });
        return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 16);
    }
}

export type { ToolRegistration, ToolContext, ToolAnnotations, JournalEntry } from './types';
