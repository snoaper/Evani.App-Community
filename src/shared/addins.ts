// The add-ins that cut usage and raise quality (docs/addins-proposal.md, 1 to 5),
// each with an on/off switch in Settings > Chat & agents. All on unless turned
// off; off restores how Evani.App worked before, exactly.
//
//   doneGate        "Don't call work done until it's checked" (doneGateCore.ts)
//   askBeforeStart  "Don’t stop to ask about small choices" (the prompt engineer's choices list, a worker habit)
//   keepLean        "Keep workers lean" (leanCore.ts: big-file reads, memory handover)
//   freshFollowups  "Give follow-ups to a fresh worker" (freshHandsCore.ts)
//   rightSize       "Start with the cheapest worker that fits" (rightSize.ts)
//
// No imports: the main process, the window and the tests load it directly.

export interface AddinSettings {
  doneGate: boolean
  askBeforeStart: boolean
  keepLean: boolean
  freshFollowups: boolean
  rightSize: boolean
}

export type AddinId = keyof AddinSettings

// The Settings fields that hold them (types.ts Settings): unset means on.
export const ADDIN_FIELDS: Record<AddinId, 'addinDoneGate' | 'addinAskFirst' | 'addinLean' | 'addinFreshHands' | 'addinRightSize'> = {
  doneGate: 'addinDoneGate',
  askBeforeStart: 'addinAskFirst',
  keepLean: 'addinLean',
  freshFollowups: 'addinFreshHands',
  rightSize: 'addinRightSize'
}

export const ADDIN_IDS = Object.keys(ADDIN_FIELDS) as AddinId[]

type Fields = Partial<Record<(typeof ADDIN_FIELDS)[AddinId], unknown>>

// Which add-ins are on (anything but an explicit false is on).
export function addinsOf(settings: Fields | null | undefined): AddinSettings {
  const on = (id: AddinId) => settings?.[ADDIN_FIELDS[id]] !== false
  return { doneGate: on('doneGate'), askBeforeStart: on('askBeforeStart'), keepLean: on('keepLean'), freshFollowups: on('freshFollowups'), rightSize: on('rightSize') }
}

// ---- What workers are told (their shared prompt, orchestrator.ts), only while each is on ----

// "Ask before you start": small reversible choices don't stop the work. The limits are
// "I'm away"'s (src/shared/away.ts): never anything that can't be undone or goes outward.
import { ASK_FIRST_HABIT, LEAN_HABIT, DOWNSHIFT_HABIT } from './bible/work' // words: the Evani Bible
export { ASK_FIRST_HABIT, LEAN_HABIT, DOWNSHIFT_HABIT }

// "Keep workers lean": read the part of a big file you need (each read stays in your memory and is re-sent with every later step).

// "Start with the cheapest worker that fits": the worker's side of the downshift rule (rightSize.ts RIGHT_SIZE_DOWNSHIFT).

export function addinWorkerNotes(on: AddinSettings): string {
  return [on.askBeforeStart ? ASK_FIRST_HABIT : '', on.keepLean ? LEAN_HABIT : '', on.rightSize ? DOWNSHIFT_HABIT : ''].filter(Boolean).join(' ')
}

// Settings' wording for each (the row's label and its plain-language line), from the proposal.
export const ADDIN_TEXT: Record<AddinId, { label: string; description: string }> = {
  doneGate: {
    label: 'Don’t call work done until it’s checked',
    description: 'A worker that changed files must run a check before it reports, or tell you why it couldn’t.'
  },
  askBeforeStart: {
    label: 'Don’t stop to ask about small choices',
    description: 'Workers pick the sensible option for small, undoable things and tell you; big ones still ask.'
  },
  keepLean: {
    label: 'Keep workers lean',
    description:
      'Workers read only the parts of big files they need, and a worker whose memory gets very long hands over to a fresh one with a short note. Saves usage on long jobs.'
  },
  freshFollowups: {
    label: 'Give follow-ups to a fresh worker',
    description: 'When a finished worker’s memory is long and has gone cold, a fresh one carries on from its notes. Saves usage.'
  },
  rightSize: {
    label: 'Start with the cheapest worker that fits',
    description: 'Moves up to a stronger worker only when checks fail twice or you send work back.'
  }
}
