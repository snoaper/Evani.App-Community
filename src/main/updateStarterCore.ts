// Who started a Restart & update, for its log (update.log). 8 Dec 2026: six restarts in a day, and the log could not say
// which button started each one (the window, the orchestrator's card, "Update anyway", the phone, the other PC), so the
// diagnosis had to rule each one out by other means. Every caller of pauseControl.ts beginUpdate now says who it is, and
// the run's first line names it. Electron-free: tests/mergeCheckSurvives.test.mjs.

export type UpdateStarter =
  | 'window' // the Restart & update window's own button
  | 'card' // the orchestrator's restart_and_update, answered on its card in the chat
  | 'update-anyway' // "Update anyway" on the card of an update held for unfinished work (skips the pre-flight check)
  | 'held-retry' // the orchestrator's restart_and_update again while the update is on hold
  | 'phone' // Evani Remote's phone pressed Restart & update
  | 'other-pc' // following the other PC (Same version on both PCs)
  | 'app-updater' // Settings' app update (Install)
  | 'startup-notice' // the notice at start that an update is waiting
  | 'voice' // asked by voice (Tess)

const WORDS: Record<UpdateStarter, string> = {
  window: "the Restart & update window's button",
  card: "the orchestrator's restart_and_update, answered on its card",
  'update-anyway': '"Update anyway" on the held update\'s card (the pre-flight check skipped)',
  'held-retry': "the orchestrator's restart_and_update, retrying the update on hold",
  phone: "the phone's Restart & update",
  'other-pc': 'following the other PC (Same version on both PCs)',
  'app-updater': "Settings' app update",
  'startup-notice': 'the update notice shown at start',
  voice: 'a voice request (Tess)'
}

export const isUpdateStarter = (s: unknown): s is UpdateStarter => typeof s === 'string' && Object.prototype.hasOwnProperty.call(WORDS, s)

/**
 * The log line naming who started this run. `phone`: the request came through the phone (its own button, or a card
 * answered there); `orchestratorAsked`: the window was opened for the orchestrator's pending request.
 */
export function updateStarterLine(starter: UpdateStarter | undefined, o: { phone?: boolean; orchestratorAsked?: boolean } = {}): string {
  const who = starter ? WORDS[starter] : 'an unnamed caller'
  const extra = [starter === 'window' && o.orchestratorAsked ? "the orchestrator's request was open" : null, o.phone && starter !== 'phone' ? 'answered on the phone' : null].filter(Boolean)
  return `[update] Restart & update started by ${who}${extra.length ? ` (${extra.join('; ')})` : ''}.`
}
