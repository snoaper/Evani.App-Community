// What the chat and Threads say while a pause holds messages (src/main/queue.ts). Your own
// messages are your choice, so they still go (yoursGo); only Evani.App's automatic ones
// (worker reports, handoffs, nudges) wait. Two short moments hold yours too, and they go by
// themselves straight after: the restart itself, and a pause still stopping work safely.
// Plain words, no jargon. Tests: tests/heldLabels.test.mjs.

export type HeldFor = 'update' | 'usage' | 'paused'
export interface HeldState {
  heldFor?: HeldFor
  yoursGo?: boolean
}

// When the automatic messages go.
const after = (f: HeldFor | undefined): string =>
  f === 'usage' ? 'the usage limit resets' : f === 'paused' ? 'you press Resume' : 'Evani.App is back'

// The message box's placeholder.
export function heldPlaceholder(s: HeldState): string {
  if (s.yoursGo) {
    const what = s.heldFor === 'usage' ? 'Paused near the usage limit' : s.heldFor === 'paused' ? 'Paused' : 'Evani.App is pausing to update'
    return `${what}. Your messages still send now; only automatic ones wait until ${after(s.heldFor)}…`
  }
  if (s.heldFor === 'usage' || s.heldFor === 'paused') return 'Pausing: what you send goes as soon as the work has stopped safely…'
  return 'Evani.App is restarting: what you send goes the moment it’s back…'
}

// The held list's heading.
export function heldListLabel(s: HeldState): string {
  if (s.yoursGo) return `Automatic messages wait until ${after(s.heldFor)} · yours send now`
  if (s.heldFor === 'usage' || s.heldFor === 'paused') return 'Held while the work stops safely · sent in a moment'
  return 'Held while Evani.App restarts · sent once it’s back'
}

// A thread message's short pill, and its tooltip, while held.
export function heldPill(s: HeldState): string {
  if (!s.yoursGo && (s.heldFor === 'usage' || s.heldFor === 'paused')) return 'Held a moment'
  return s.heldFor === 'usage' ? 'Held for the limit' : s.heldFor === 'paused' ? 'Held while paused' : s.yoursGo ? 'Held for update' : 'Held for restart'
}

// A helper the orchestrator tried to start while Evani.App waits to update (src/main/toolGate.ts
// held starts): it starts after the restart, or now with Send now.
export const heldStartLabel = (task: string): string => `Helper waiting for the update: ${task}`
export const HELD_START_TITLE = 'Start this helper now instead of after the restart. The update waits for it, up to its usual time limit.'
// What the chat shows when you chose Send now on one.
export const startNowShown = (task: string): string => `Start this helper now: ${task}`

export function heldPillTitle(s: HeldState): string {
  if (s.yoursGo) return `Automatic message: it waits until ${after(s.heldFor)}. Yours send now.`
  if (s.heldFor === 'usage' || s.heldFor === 'paused') return 'Held while the work stops safely; sent in a moment'
  return 'Held while Evani.App restarts; sent once it’s back'
}
