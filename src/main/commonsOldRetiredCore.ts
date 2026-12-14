// Evani.commons: the old board is retired while the new flow runs (commons.flow "new"; docs/evani-commons.md 5.30).
//
// On 25 Nov 2026, after the tab updated to 1.5.146 at 14:28 UTC, its pages reloaded and Evani.App's answer to "which
// flow?" came about a minute late; the page's loader (view/boot.js) took no answer within 4 s as "old", so the old board
// started in Evani.Dev's project with the new flow switched on: the owner's clicks on its cards packed and queued an old
// round (column 71, Pebbles round 3), woke and started old-flow authors (columns 88 and 90) and made one old automatic
// send call. The page's own checks are not enough, so Evani.App itself refuses here, whatever the page does:
// - the old flow's agent actions (submit_round, submit_review, commons_packaged, …): only the new flow's own actions
//   (flowbridge.js: cmd, round_built, round_reviewed, scene_reply, scene_cmd) and hold_all still run; reads stay open;
// - the page's helper starts and wakes (agents.start, agents.send), its Go (run.start) and its pictures (images.generate);
//   the new flow and Build your own scene start theirs inside Evani.App (commonsFlow.ts, commonsSceneWiring.ts), never
//   through the page, so they are not touched;
// - the old sends and claims: share (the Share card), auto-share, block-claim, block-renew, block-adopt; the new flow
//   sends through its own site adapter (commons/adapters.ts siteOver);
// - writes to the old board's store (storage.set), except Hold all's own key: the old stores stay as they are, read only.
// Nothing already sent is recalled or changed, and nothing is deleted. With the flow "old" nothing here applies.
// Electron-free; tests: tests/commonsOldRetired.test.mjs.

import { COMMONS_METHODS } from '../shared/commons'
import { AGENT_METHODS, IMAGE_METHODS, RUN_METHODS } from '../shared/tabAbilities'
import { COMMONS_HOLD_RPC, HOLD_KEY } from './commonsHoldCore'

export const OLD_RETIRED_WORDS = 'The old board is retired: use the Workshop. Nothing was started, sent or saved.'
// The tab's own "held" code (hold.js HOLD_CODE): the old page keeps a refused step as pending and never counts it as a
// failed try, so a retired board does not loop on its refusals.
export const OLD_RETIRED_RPC = COMMONS_HOLD_RPC
export const OLD_RETIRED_REASON = 'old-board-retired'

// The new flow's actions (flowbridge.js hands each on unchanged) and Hold all (a switch that only ever holds more).
export const NEW_FLOW_ACTIONS: readonly string[] = ['cmd', 'round_built', 'round_reviewed', 'scene_reply', 'scene_cmd']
const STILL_OPEN_ACTIONS: readonly string[] = [...NEW_FLOW_ACTIONS, 'hold_all']

// What the page may no longer ask Evani.App while the new flow runs.
export const RETIRED_PAGE_METHODS: readonly string[] = [
  AGENT_METHODS.start,
  AGENT_METHODS.send,
  RUN_METHODS.start,
  IMAGE_METHODS.generate,
  COMMONS_METHODS.share,
  COMMONS_METHODS.autoShare,
  COMMONS_METHODS.blockClaim,
  COMMONS_METHODS.blockRenew,
  COMMONS_METHODS.blockAdopt
]
const STORAGE_SET = 'evani/storage/set'

type Flow = 'old' | 'new' | string | null | undefined

// The old MCP send tool (evani_commons_submit), switched off for good, whatever the flow (the owner's own card answer, 29 Nov
// 2026: "Switch it off": "Helpers send only through the Workshop's checks"; Bible TOOL-05, docs/evani-commons.md 5.30). It
// checked the trust record but not the Workshop's run check, hand-in binding, scored-against identity, beats-the-website or
// one send per round, so it is never a route again. The tool stays listed so a helper that calls it is told where to go
// instead of finding no tool; this answer is all it gives: nothing is read, packed, uploaded or recorded.
export const OLD_SUBMIT_TOOL = 'evani_commons_submit'
export const OLD_SUBMIT_WORDS =
  'The old board is retired: evani_commons_submit is switched off. Hand a block in through the Workshop in the Evani.commons tab: its hand-in runs every check and sends it to the owner’s approval queue. Nothing was packed, sent or recorded.'
export type RetiredSubmitAnswer = { ok: false; code: typeof OLD_RETIRED_RPC; reason: typeof OLD_RETIRED_REASON; why: string }
export function retiredSubmitAnswer(): RetiredSubmitAnswer {
  return { ok: false, code: OLD_RETIRED_RPC, reason: OLD_RETIRED_REASON, why: OLD_SUBMIT_WORDS }
}

// An agent's (or the owner's card's) action on the Evani.commons tab: the refusal's words, or null when it may run.
export function retiredAction(flow: Flow, type: 'read' | 'action', name: string): string | null {
  if (flow !== 'new' || type !== 'action') return null
  return STILL_OPEN_ACTIONS.includes(name) ? null : OLD_RETIRED_WORDS
}

// A call from the Evani.commons tab's page (visible, hidden or an action's copy): the refusal's words, or null.
export function retiredPageCall(flow: Flow, method: string, params: Record<string, unknown> | null | undefined): string | null {
  if (flow !== 'new') return null
  if (RETIRED_PAGE_METHODS.includes(method)) return OLD_RETIRED_WORDS
  if (method === STORAGE_SET && params?.key !== HOLD_KEY) return OLD_RETIRED_WORDS
  return null
}
