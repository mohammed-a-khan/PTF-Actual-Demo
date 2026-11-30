/**
 * v4 primitive registration entry point.
 *
 * Importing this module registers every v4 primitive via their module-load-time
 * registerPrimitive() calls.
 *
 * Total surface must stay ≤15 primitives per the architecture constraint.
 */

// Run lifecycle (Phase B1)
import './cs_qa_start_run';
import './cs_qa_get_run_status';
import './cs_qa_cancel_run';
import './cs_qa_finalize_run';

// Design pair (Phase B2)
import './cs_qa_prep_design';
import './cs_qa_apply_design';

// Exploration (Phase B3)
import './cs_qa_snapshot_screen';

// Generation (Phase B4)
import './cs_qa_generate_files';

// Execution (Phase B5)
import './cs_qa_run_tests';
import './cs_qa_get_task';

// Healing (Phase B6)
import './cs_qa_prep_heal';
import './cs_qa_apply_heal';

// ADO test-case writeback (Phase B7)
import './cs_qa_write_ado_tcs';

// Re-export primitive registry API
export { registerPrimitive, getPrimitive, listPrimitives } from '../runtime/Primitive';
