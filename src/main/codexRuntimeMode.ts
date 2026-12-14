// Stage 6 T9's switch, tools.codexRuntime (src/shared/featureFlags.ts), read live: off, shadow (the default until proven)
// or on, never more than the stage's own switch tools.sharedSet allows. Its own small file so the helper start
// (workerAccount.ts), the guard (codexGuard.ts), the shared desk (codexSharedTools.ts), the tools endpoint's list
// (deviceMcpHttp.ts), the job pause (jobPause.ts) and the message hub (agentHub.ts) read it without importing each other.
//   off     today's path only: every OpenAI helper runs on `codex exec` to its end; a pause tells it to end with a report.
//   shadow  today's path decides; where the long-lived runtime would differ (a pause's words, a message steered mid-run,
//           a resume in the same conversation, the two update tools) a names-only line goes to logs/tools-shadow.jsonl.
//   on      OpenAI helpers start on `codex app-server` (the OpenAI chat's runtime, codexChatRuntimeCore.ts): messages are
//           steered into the running turn, a pause refuses the next step with the same words a Claude helper gets and
//           interrupts at a safe step, and the job carries on in the same conversation (thread/resume); pause_and_quit and
//           restart_and_update are given. `codex exec` stays the fallback: a protocol hold trips the switch off, and that
//           start (and every later one) uses exec.

import { switchMode, tripSwitch } from './featureFlags'
import { chainMode } from './gateChainCore'
import type { FlagMode } from '../shared/featureFlags'

let forced: FlagMode | null = null
// Tests only: the switch's mode without its files (null: read the switches).
export function setCodexRuntimeModeForTests(mode: FlagMode | null): void {
  forced = mode
}
export function codexRuntimeMode(): FlagMode {
  if (forced) return forced
  try {
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.codexRuntime'))
  } catch {
    return 'off'
  }
}
export const codexRuntimeOn = (): boolean => codexRuntimeMode() === 'on'
export const codexRuntimeShadow = (): boolean => codexRuntimeMode() === 'shadow'

// A protocol hold (an unknown message from this Codex version, MODELS-105): the switch trips off, so the next start uses
// `codex exec` (design 4.3). Tests that force the mode see it go to off too.
export function tripCodexRuntime(why: string): void {
  if (forced) forced = 'off'
  try {
    tripSwitch('tools.codexRuntime', why)
  } catch {
    // The switch file couldn't be written: the forced mode above (or the next read) still decides.
  }
}
