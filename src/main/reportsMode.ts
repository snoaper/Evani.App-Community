// Stage 6 T10's switch, tools.reports (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or on,
// never more than the stage's own switch tools.sharedSet allows. Its own small file so the tool list (orchestrator.ts
// through submitReportTool.ts), the report desk (reportDesk.ts), S5's ending desk (jobEndings.ts), the restate paths
// (cardRestate.ts, acceptanceRestate.ts) and the helpers' briefs read it without importing each other.
//   off     today's path only: reports are prose, read by today's readers; nothing is noted.
//   shadow  today's path decides and no tool is offered; each report today's path reads or sends back to be restated is
//           noted with what the one form would have carried (parts counted, labels only) in logs/tools-shadow.jsonl.
//   on      submit_report is offered to every helper on every engine: the form is saved on its task at once, renders in
//           today's report format for every reader, decides the ending from its fields, and is never sent back for its
//           shape; a report written as text is read as today.

import { switchMode } from './featureFlags'
import { chainMode } from './gateChainCore'
import type { FlagMode } from '../shared/featureFlags'

let forced: FlagMode | null = null
// Tests only: the switch's mode without its files (null: read the switches).
export function setReportsModeForTests(mode: FlagMode | null): void {
  forced = mode
}
export function reportsMode(): FlagMode {
  if (forced) return forced
  try {
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.reports'))
  } catch {
    return 'off'
  }
}
export const reportsOn = (): boolean => reportsMode() === 'on'
export const reportsShadow = (): boolean => reportsMode() === 'shadow'
