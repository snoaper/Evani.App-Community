// Stage 6 T7's switch, tools.startPacket (src/shared/featureFlags.ts), read live: off, shadow (the default until proven) or
// on, never more than the stage's own switch tools.sharedSet allows, and never without its ids: the packet is Stage 5 S3's
// packet widened, so with jobs.binding off (the owner's override) it is off too. Its own small file so the prompts
// (orchestrator.ts), the starts (workerAccount.ts, threadDirect.ts, conceptReview.ts), the start binding (startBinding.ts)
// and the OpenAI chat (chat.ts, codexChat.ts) read it without importing each other.
//   off     today's prompts and starts only; nothing here runs.
//   shadow  today's texts decide; each start's rules are rendered from the one rulebook beside them and compared rule by
//           rule, and a carry-on's original text is kept from its task's first start; a difference goes to
//           logs/tools-shadow.jsonl (rule ids and counts only, never a word of the work).
//   on      every helper start on every engine gets the packet: the rules from the one rulebook (the safety guide in full,
//           the folder rule and the keys line for OpenAI helpers too), the project's keys as environment variables, its own
//           criteria, and on a carry-on the task's original brief and the owner's request word for word; the start's ids
//           decide (a start is never refused for its request); every notice names the start each engine's orchestrator
//           really has.

import { switchMode } from './featureFlags'
import { chainMode } from './gateChainCore'
import type { FlagMode } from '../shared/featureFlags'
import { notePacketDifference } from '../shared/toolsShadow'

let forced: FlagMode | null = null
// Tests only: the switch's mode without its files (null: read the switches).
export function setStartPacketModeForTests(mode: FlagMode | null): void {
  forced = mode
}
export function startPacketMode(): FlagMode {
  if (forced) return forced
  try {
    if (switchMode('jobs.binding') === 'off') return 'off'
    return chainMode(switchMode('tools.sharedSet'), switchMode('tools.startPacket'))
  } catch {
    return 'off'
  }
}
export const packetOn = (): boolean => startPacketMode() === 'on'
export const packetShadow = (): boolean => startPacketMode() === 'shadow'

/** The shadow, rule by rule: the rulebook's rules today's text lacks, and how much of today's text no rule carries. */

/** The shadow for one start: what its packet would add (part names only). */
export function noteStartShadow(engine: string, parts: readonly string[]): void {
  if (!parts.length) return
  notePacketDifference({ at: new Date().toISOString(), kind: 'packet', engine, role: 'helper', what: 'start', today: 'no packet', packet: parts.join(', ') })
}
