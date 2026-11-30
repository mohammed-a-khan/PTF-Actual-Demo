import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { registerPrimitive } from '../runtime/Primitive';
import { assertPhaseAllows, mutateRunState, readRunState } from '../runtime/RunState';
import { runDir } from '../runtime/cs-qa-paths';
import type { PrimitiveContext } from '../runtime/PrimitiveContext';
import type { RequirementsDoc } from '../ingestors/types';

const InputSchema = z.object({
    runId: z.string().min(4),
});
type Input = z.infer<typeof InputSchema>;

const RequirementsSummarySchema = z.object({
    docId: z.string(),
    title: z.string(),
    description: z.string(),
    acceptanceCriteria: z.array(z.object({
        number: z.number(),
        text: z.string(),
    })),
    commentCount: z.number(),
    relationCount: z.number(),
});

const OutputSchema = z.object({
    runId: z.string(),
    phase: z.string(),
    context: z.object({
        requirements: RequirementsSummarySchema,
        existingPageObjectNames: z.array(z.string()),
        knownAppUrls: z.array(z.string()),
        recentLearnedHealCount: z.number(),
        frameworkRulesSummary: z.string(),
    }),
    designSchemaRef: z.string(),
    designShapeExample: z.string(),
    hint: z.string(),
    next: z.string(),
});
type Output = z.infer<typeof OutputSchema>;

const DESIGN_SHAPE_EXAMPLE = `{
  "sourceId": "425",
  "scenarios": [
    {
      "id": "TS_425_01",
      "acNumbers": [1],
      "title": "Verify the Add Employee form displays required fields",
      "category": "@happy-path",
      "steps": [
        { "kind": "given", "text": "I am on the Add Employee page" },
        { "kind": "when",  "text": "I inspect the required fields" },
        { "kind": "then",  "text": "I see First Name, Last Name and Employee ID fields" }
      ],
      "assertions": [
        {
          "element": "textBoxFirstName", "mode": "visible",
          "reasoning": "AC 1 requires the first name input to be present on the initial form."
        }
      ],
      "pagesInvolved": ["AddEmployeePage"],
      "reasoning": "AC 1 is a display check — a happy-path scenario that only verifies form presence."
    }
  ],
  "pages": [
    {
      "name": "AddEmployeePage",
      "slug": "orangehrm-add-employee",
      "screens": [
        { "label": "AddEmployee", "url": "https://opensource-demo.orangehrmlive.com/web/index.php/pim/addEmployee", "needsPreSteps": false }
      ]
    }
  ],
  "designReasoning": "Split the story into <N> scenarios so each AC gets its own runnable test. Post-save tabs are separated into their own screens because they only appear after Save."
}`;

registerPrimitive<Input, Output>({
    name: 'cs_qa_prep_design',
    description: 'Assemble design context (requirements + existing code + memory + framework rules) and return the design schema shape the model must produce. After reading this, produce a schema-conformant Design object and call cs_qa_apply_design.',
    inputSchema: InputSchema,
    outputSchema: OutputSchema,
    decisionType: 'model-agentic-prep',
    requiresPhase: ['ingested', 'designed'],
    maxOutputBytes: 5120,
    run: async (ctx: PrimitiveContext, input: Input): Promise<Output> => {
        const state = await readRunState(input.runId, ctx.csQaPaths);
        assertPhaseAllows(state, ['ingested', 'designed'], 'cs_qa_prep_design');

        // Load requirements from artifact
        const reqArtifact = state.artifacts.find((a) => a.tags.includes('requirements'));
        if (!reqArtifact) {
            throw new Error('No requirements artifact found on this run — start_run must have failed to persist.');
        }
        const reqAbs = path.join(runDir(input.runId, ctx.csQaPaths), reqArtifact.relPath);
        const docs = JSON.parse(fs.readFileSync(reqAbs, 'utf-8')) as RequirementsDoc[];
        const primary = docs[0];

        const projectMem = await ctx.memory.readProject(state.projectSlug);
        const learnedHeals = await ctx.memory.readLearnedHeals();
        const rules = await ctx.governance.frameworkRules(state.projectSlug);

        const knownAppUrls = (projectMem?.apps ?? []).map((a) => a.baseUrl);
        const existingPageObjectNames = extractPageObjectNames(projectMem?.frameworkConventions);

        await mutateRunState(input.runId, (s) => {
            s.phase = 'designing';
            s.resumeHint = 'Model is designing scenarios; call cs_qa_apply_design with the design when ready.';
        }, ctx.csQaPaths);

        const truncatedDesc = primary.description.length > 800
            ? primary.description.slice(0, 800) + '…'
            : primary.description;

        return {
            runId: input.runId,
            phase: 'designing',
            context: {
                requirements: {
                    docId: primary.id,
                    title: primary.title,
                    description: truncatedDesc,
                    acceptanceCriteria: primary.acceptanceCriteria,
                    commentCount: primary.comments.length,
                    relationCount: primary.relations.length,
                },
                existingPageObjectNames,
                knownAppUrls,
                recentLearnedHealCount: learnedHeals.length,
                frameworkRulesSummary: summarizeRules(rules),
            },
            designSchemaRef: 'cs_qa_apply_design.Design',
            designShapeExample: DESIGN_SHAPE_EXAMPLE,
            hint: [
                'Produce a Design object matching the shape shown in designShapeExample.',
                `Every acceptance criterion (${primary.acceptanceCriteria.length} total) MUST be covered by at least one scenario — no bucketing, no coverage-washing.`,
                'Each scenario\'s assertions.element MUST reference a field name that a page-object in design.pages will actually expose. Screens that only appear post-save must be declared as separate screens with needsPreSteps=true.',
                'Category tags: use @happy-path, @negative, @role-gate, @crud, @db, @navigation, @on-change, @sort, @edge-case as fits.',
                'Do NOT invent selectors — the design just names elements and pages; selectors come from cs_qa_snapshot_screen later.',
            ].join(' '),
            next: 'Call cs_qa_apply_design({runId, design}) with a Design object matching the schema.',
        };
    },
});

function extractPageObjectNames(conv: Record<string, unknown> | undefined): string[] {
    if (!conv || typeof conv !== 'object') return [];
    const names = (conv as { pageObjectNames?: unknown }).pageObjectNames;
    if (!Array.isArray(names)) return [];
    return names.filter((n): n is string => typeof n === 'string').slice(0, 30);
}

function summarizeRules(rules: { forbiddenImports: string[]; requiredDecorators: string[]; stepDefNameRules: unknown[] }): string {
    return `Forbidden imports: [${rules.forbiddenImports.join(', ')}]. Required decorators: [${rules.requiredDecorators.join(', ')}]. Name-body rules count: ${rules.stepDefNameRules.length}.`;
}
