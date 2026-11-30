import type {
    IGovernanceEnforcer,
    IMemoryStore,
    AdoWritePreview,
    FrameworkRuleset,
} from '../runtime/interfaces';
import type { ElicitFn } from '../runtime/PrimitiveContext';
import { checkSelectOnly } from './DbGuard';
import { redactSecrets } from './SecretRedactor';
import { resolveFrameworkRules } from './FrameworkRules';
import { requireAdoWriteConfirmation } from './AdoWriteGuard';

export interface GovernanceEnforcerOptions {
    memory: IMemoryStore;
    elicit: ElicitFn;
    extraSecretKeys?: string[];
}

export class GovernanceEnforcer implements IGovernanceEnforcer {
    constructor(private readonly opts: GovernanceEnforcerOptions) {}

    checkSql(sql: string): void {
        checkSelectOnly(sql);
    }

    async checkAdoWrite(preview: AdoWritePreview): Promise<void> {
        await requireAdoWriteConfirmation(preview, this.opts.elicit);
    }

    redact(payload: unknown): unknown {
        return redactSecrets(payload, { extraKeyNames: this.opts.extraSecretKeys });
    }

    async frameworkRules(projectSlug: string): Promise<FrameworkRuleset> {
        return resolveFrameworkRules(projectSlug, this.opts.memory);
    }
}
