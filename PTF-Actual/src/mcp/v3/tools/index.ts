/**
 * Tool registration entry point.
 *
 * Importing this module triggers registration of every v3 tool via their
 * module-load-time `registerTool()` calls.
 *
 * Add new tools by adding an import statement here.
 */

import './discovery/cs_qa_status';
import './discovery/cs_qa_find_tool';
import './discovery/cs_qa_get_resource';

// Cluster A — framework enforcement + analyzers
import './indexing/cs_qa_index_page_objects';
import './indexing/cs_qa_index_step_defs';
import './indexing/cs_qa_index_features';
import './indexing/cs_qa_find_similar_page';
import './indexing/cs_qa_extract_selectors_from_page';
import './validation/cs_qa_validate_generated_code';
import './validation/cs_qa_rewrite_playwright_to_wrappers';
import './validation/cs_qa_write_file';

// Cluster B — ADO surface (Work Items + Test Plans/Suites/Cases + Test Runs/Results + Iteration)
import './ado/work-items';
import './ado/cs_qa_ado_story_read';
import './ado/test-plans';
import './ado/test-runs';
import './ado/iteration';

// Cluster C — PR/Git/Repo + Defects + testing/heal/regression + DB (SELECT-only)
import './ado/pr-git';
import './ado/repo';
import './ado/defects';
import './testing/cs_qa_run_test';
import './testing/cs_qa_heal_loop';
import './testing/cs_qa_scope_regression';
import './db/cs_qa_db_select';

// Phase 4 — doc parsers (BRD/FSD/PDF/Word/Excel/CSV/txt)
import './parsers/cs_qa_parse_brd_txt';
import './parsers/cs_qa_parse_brd_csv';
import './parsers/cs_qa_parse_brd_xlsx';
import './parsers/cs_qa_parse_brd_pdf';
import './parsers/cs_qa_parse_brd_docx';

// Phase 5 — legacy migration transpilers
import './legacy/cs_qa_detect_legacy_source';
import './legacy/cs_qa_extract_legacy_locators';
import './legacy/cs_qa_transpile_legacy_page';
import './legacy/cs_qa_transpile_legacy_test';

// Phase 5 — exploration tools with D8 quality gates
import './exploration/cs_qa_explore';
import './exploration/cs_qa_capture_flow';

// Atomic generation capability — browser walk + selector extraction.
// v3 shape retained for reuse from v4 workflow nodes during rollout.
// See docs/architecture/agentic-qa-platform-v1.md.
import './generation/cs_qa_snapshot_screens';

// Phase 6 — observability + governance polish
import './reporting/cs_qa_cost_report';
import './reporting/cs_qa_coverage_gate';
import './reporting/cs_qa_compliance_report';
import './reporting/cs_qa_otel_export';

// Re-export the registry API so the server code can iterate registered tools.
export { listTools, getTool, findTools, registerTool } from './registry';
export type { FindMatch } from './registry';
