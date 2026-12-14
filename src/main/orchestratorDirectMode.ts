// Stage 6 T5's switch, tools.orchestratorDirect (src/shared/featureFlags.ts), read live on every step: off, shadow (the
// default until proven) or on, never more than the stage's own switch tools.sharedSet allows. Its own small file so the
// role step (gateChain.ts), the tool lists (orchestrator.ts, deviceMcpHttpCore.ts), the folder lock and the thread tools
// read it without importing each other.
//   off     today's paths only: the name list and the stuck-work exception decide; nothing is compared.
//   shadow  today's paths decide; the role policy by class and the thread tools' job-record answers are worked out
//           beside them, and a difference goes to logs/tools-shadow.jsonl (names only).
//   on      the role policy by class decides on every engine; project_read, project_search and quick_check are offered;
//           the OpenAI orchestrator gets Restart & update and Pause all and quit; a local orchestrator that passes the bar
//           gets the orchestrator set; the thread tools read the job record (S4/S5) for what is truly working.

import { switchMode } from './featureFlags'
import { chainMode } from './gateChainCore'
import type { FlagMode } from '../shared/featureFlags'

let forced: FlagMode | null = null
// Tests only: the switch's mode without its files (null: read the switches).
export function setDirectModeForTests(mode: FlagMode | null): void {
  forced = mode
}
export function directMode(): FlagMode {
  if (forced) return forced
  try {
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.orchestratorDirect'))
  } catch {
    return 'off'
  }
}
export const directOn = (): boolean => directMode() === 'on'
export const directShadows = (): boolean => directMode() === 'shadow'
