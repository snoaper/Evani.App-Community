// The standing "reuse from the Evani library, and offer your improvements back" rules for the
// orchestrator and every worker (orchestrator.ts adds them to the shared prompts). Kept apart from the
// longer library note (EVANI_PROMPT_NOTE, src/main/evaniToolsCore.ts) so each stays short. Plain text only.
//
// The tools they name reach every worker: workers have no tool list of their own, so they inherit the
// orchestrator's `vibedeck` server (evaniTool.ts). Only the user's own click on a card ever uploads;
// "Not now" changes nothing.

// A worker's rule: search first, then suggest an upload at the end of the report.
import { EVANI_REUSE_WORKER_RULE, EVANI_REUSE_ORCHESTRATOR_RULE } from './bible/tools' // words: the Evani Bible
export { EVANI_REUSE_WORKER_RULE, EVANI_REUSE_ORCHESTRATOR_RULE }

// The orchestrator's side: ask the user in plain words, then raise the card only after a yes.
