// "Fix, don't ask": the standing rule every orchestrator, worker and reviewer is given, in every
// project (src/main/orchestrator.ts), so everyone gets the same behaviour. It does not touch
// Evani.App's permission, approval, folder-access or key cards: those stay as they are.
// Pure: tests/fixDontAsk.test.mjs loads it in Node.

import { FIX_DONT_ASK_PROMPT_NOTE, LAYOUT_WIDTHS_NOTE } from './bible/owner' // words: the Evani Bible
export { FIX_DONT_ASK_PROMPT_NOTE, LAYOUT_WIDTHS_NOTE }

// Screens are built for both small laptops and wide screens (the owner's rule, 2026-10-24, after the
// chat header's search box shrank to a sliver in a half-snapped window). Given with the rule above.

// The orchestrator's own tool failures (ORCH-23): repaired and retried before the user hears of them. Only a real
// user-only blocker reaches the user, on one plain card. Spending, installing, publishing,
// deleting and anything outward keep their decision cards exactly as before.
import { ORCHESTRATOR_TOOL_RECOVERY_NOTE, DELIVERY_BLOCK_ORCHESTRATOR_RULE } from './bible/orchestration' // words: the Evani Bible
export { ORCHESTRATOR_TOOL_RECOVERY_NOTE, DELIVERY_BLOCK_ORCHESTRATOR_RULE }

// A blocked step or a blocked delivery stage is the orchestrator's to check first (src/main/threadRecoveryCore.ts):
// the user sees "blocked" only after it says it can't fix it (thread_edit cant_fix) or its two tries run out.
