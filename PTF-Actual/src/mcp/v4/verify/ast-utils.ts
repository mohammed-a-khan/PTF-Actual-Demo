import * as ts from 'typescript';

export interface StepDefMethod {
    className: string;
    methodName: string;
    /** Text captured from the @CSBDDStepDef decorator argument (first arg literal). */
    stepText: string;
    /** Raw body source text. */
    body: string;
    /** Line number (1-indexed) of the method declaration. */
    line: number;
}

export interface PageObjectField {
    className: string;
    fieldName: string;
    xpath?: string;
    description?: string;
    line: number;
}

export interface ParsedTsFile {
    filePath: string;
    stepDefs: StepDefMethod[];
    pageObjectFields: PageObjectField[];
    parseErrors: string[];
}

const STEP_DEF_DECORATOR = 'CSBDDStepDef';
const GET_ELEMENT_DECORATORS = new Set(['CSGetElement', 'CSGetElementByCss', 'CSGetElementByXPath']);

export function parseTs(filePath: string, source: string): ParsedTsFile {
    const sourceFile = ts.createSourceFile(
        filePath,
        source,
        ts.ScriptTarget.ES2022,
        /* setParentNodes */ true,
        ts.ScriptKind.TS,
    );

    const stepDefs: StepDefMethod[] = [];
    const pageObjectFields: PageObjectField[] = [];
    const parseErrors: string[] = [];

    function visit(node: ts.Node): void {
        if (ts.isClassDeclaration(node) && node.name) {
            const className = node.name.text;
            for (const member of node.members) {
                if (ts.isMethodDeclaration(member) && member.name) {
                    const methodName = memberNameText(member.name);
                    const stepText = extractStepDefText(member, sourceFile);
                    if (stepText !== undefined) {
                        const body = member.body ? source.slice(member.body.getStart(sourceFile), member.body.getEnd()) : '';
                        const line = sourceFile.getLineAndCharacterOfPosition(member.getStart(sourceFile)).line + 1;
                        stepDefs.push({ className, methodName, stepText, body, line });
                    }
                }
                if (ts.isPropertyDeclaration(member) && member.name) {
                    const fieldName = memberNameText(member.name);
                    const decoInfo = extractGetElementDecoratorInfo(member, sourceFile);
                    if (decoInfo) {
                        const line = sourceFile.getLineAndCharacterOfPosition(member.getStart(sourceFile)).line + 1;
                        pageObjectFields.push({ className, fieldName, ...decoInfo, line });
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    }

    try {
        visit(sourceFile);
    } catch (e) {
        parseErrors.push(`AST visit failed: ${(e as Error).message}`);
    }

    return { filePath, stepDefs, pageObjectFields, parseErrors };
}

function memberNameText(name: ts.PropertyName): string {
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
    if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
    return '<computed>';
}

function extractStepDefText(node: ts.HasDecorators, sf: ts.SourceFile): string | undefined {
    const decorators = ts.getDecorators(node) ?? [];
    for (const d of decorators) {
        if (!ts.isCallExpression(d.expression)) continue;
        const name = calleeName(d.expression.expression);
        if (name !== STEP_DEF_DECORATOR) continue;
        const firstArg = d.expression.arguments[0];
        if (!firstArg) return '';
        if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
            return firstArg.text;
        }
        return firstArg.getText(sf);
    }
    return undefined;
}

function extractGetElementDecoratorInfo(node: ts.HasDecorators, sf: ts.SourceFile): { xpath?: string; description?: string } | undefined {
    const decorators = ts.getDecorators(node) ?? [];
    for (const d of decorators) {
        if (!ts.isCallExpression(d.expression)) continue;
        const name = calleeName(d.expression.expression);
        if (!GET_ELEMENT_DECORATORS.has(name)) continue;
        const firstArg = d.expression.arguments[0];
        if (!firstArg || !ts.isObjectLiteralExpression(firstArg)) return {};
        const info: { xpath?: string; description?: string } = {};
        for (const prop of firstArg.properties) {
            if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
            const val = prop.initializer;
            const isLiteral = ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val);
            const text = isLiteral ? val.text : val.getText(sf);
            if (prop.name.text === 'xpath') info.xpath = text;
            if (prop.name.text === 'description') info.description = text;
        }
        return info;
    }
    return undefined;
}

function calleeName(expr: ts.Expression): string {
    if (ts.isIdentifier(expr)) return expr.text;
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
    return '';
}
