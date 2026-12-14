// Stage 6 T8's switch, tools.oneStart (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or on,
// never more than the stage's own switch tools.sharedSet allows, and never without its ids: a start is filed by Stage 5 S3's
// ids, so with jobs.binding off (the owner's override) it is off too. Its own small file so the orchestrator's prompt and
// tools (orchestrator.ts), the starts (workerAccount.ts), the start binding (startBinding.ts), the OpenAI orchestrator's tools
// (codexOrchestratorTools.ts) and the chat's notices (chat.ts) read it without importing each other.
//   off     today's two start tools and their answers only; nothing here runs.
//   shadow  today's starts decide; at each start Evani.App works out where the one tool would start the helper beside where
//           today's tools did, and a difference goes to logs/tools-shadow.jsonl (kind: start; names only, never a word of
//           the work). No new tool is offered.
//   on      run_worker on every orchestrator engine, one input shape, from the one list (run_worker_on_account and the
//           Agent tool its aliases); Evani.App decides where each helper runs and starts it, never refusing it for the
//           account, the engine, the tool it was asked with or a copy of the task whose helper's turn has ended; the
//           start's ids decide; every notice names run_worker.

import { switchMode } from './featureFlags'
import { chainMode } from './gateChainCore'
import type { FlagMode } from '../shared/featureFlags'

let forced: FlagMode | null = null
// Tests only: the switch's mode without its files (null: read the switches).
export function setOneStartModeForTests(mode: FlagMode | null): void {
  forced = mode
}
export function oneStartMode(): FlagMode {
  if (forced) return forced
  try {
    if (switchMode('jobs.binding') === 'off') return 'off'
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.oneStart'))
  } catch {
    return 'off'
  }
}
export const oneStartOn = (): boolean => oneStartMode() === 'on'
export const oneStartShadow = (): boolean => oneStartMode() === 'shadow'
