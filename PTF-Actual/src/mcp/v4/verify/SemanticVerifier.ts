import type { FrameworkRuleset } from '../runtime/interfaces';
import { parseTs } from './ast-utils';
import { verifyStepDefRules, verifyImportRules, verifyPageObjectRules, type Rejection } from './rules';

export interface FileUnderVerification {
    path: string;
    content: string;
}

export interface VerificationResult {
    accepted: boolean;
    rejections: Rejection[];
    filesChecked: number;
    parseErrors: Array<{ file: string; errors: string[] }>;
}

export async function verifyFiles(
    files: FileUnderVerification[],
    rules: FrameworkRuleset,
): Promise<VerificationResult> {
    const rejections: Rejection[] = [];
    const parseErrors: Array<{ file: string; errors: string[] }> = [];

    for (const f of files) {
        const parsed = parseTs(f.path, f.content);
        if (parsed.parseErrors.length > 0) parseErrors.push({ file: f.path, errors: parsed.parseErrors });

        rejections.push(...verifyImportRules(f.path, f.content, rules));
        rejections.push(...verifyStepDefRules(f.path, parsed.stepDefs, rules));
        rejections.push(...verifyPageObjectRules(f.path, parsed.pageObjectFields));
    }

    return {
        accepted: rejections.length === 0,
        rejections,
        filesChecked: files.length,
        parseErrors,
    };
}
