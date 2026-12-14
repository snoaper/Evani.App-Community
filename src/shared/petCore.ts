// Project mascots: the small comic robot on each project's row in the sidebar
// (src/renderer/src/pet/ moves it, src/renderer/src/robot/ draws it; which robot
// and colour: src/shared/robotCore.ts). This file is the pure part of how it
// behaves, with no DOM or Electron, so tests can load it (tests/pets.test.mjs):
//
//   - state: error > needs you > working > asleep, from signals the window
//     already has; "done" is a short happy moment when work finishes
//   - a stable hash of a project's id (each robot's own moment to blink, and
//     the automatic robot's tie-break)
//
// The animal pets that came before the robots were saved as { species, hue,
// pick, pickHue }: robotCore.ts reads those (LEGACY_TO_ROBOT) and keeps them.

// ---- Seeds ----

// FNV-1a over UTF-16 code units, then a murmur3 finaliser so near ids spread out.
export function hashString(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

// ---- State ----

export type PetState = 'working' | 'attention' | 'asleep' | 'done' | 'error'

// What the window already knows about a project (Sidebar.tsx gathers it).
export interface PetSignals {
  readinessError?: boolean // its Claude couldn't start or isn't signed in
  turnFailed?: boolean // its last turn ended in an error
  waiting?: number // things waiting on you (questions, permission prompts...)
  busy?: boolean // the orchestrator is mid-turn
  agentsWorking?: number // worker agents running (not paused)
}

// error > needs you > working > asleep. ("done" comes from the change over time: nextShown.)
export function petStateOf(s: PetSignals): Exclude<PetState, 'done'> {
  if (s.readinessError || s.turnFailed) return 'error'
  if ((s.waiting ?? 0) > 0) return 'attention'
  if (s.busy || (s.agentsWorking ?? 0) > 0) return 'working'
  return 'asleep'
}

// Needs you AND work is running (the orchestrator mid-turn, or a worker): the pet
// stays "Needs you" (word, amber dot) but also hops like a working one. A project
// with cards waiting on you is usually busy at the same time, and a pet that only
// leaned now and then looked idle next to one that was just working.
export function petAlsoWorking(s: PetSignals): boolean {
  return petStateOf(s) === 'attention' && !!(s.busy || (s.agentsWorking ?? 0) > 0)
}

// How long the happy "done" moment lasts before it settles down to sleep.
export const DONE_MS = 8000

export interface Shown {
  state: PetState
  since: number // ms
}

// What to show now: working that ends quietly (nothing failed, nothing waiting)
// is "done" for DONE_MS, then asleep; everything else as it is.
export function nextShown(prev: Shown | null, raw: Exclude<PetState, 'done'>, now: number): Shown {
  if (raw === 'asleep' && prev) {
    if (prev.state === 'working') return { state: 'done', since: now }
    if (prev.state === 'done' && now - prev.since < DONE_MS) return prev
  }
  if (prev && prev.state === raw) return prev
  return { state: raw, since: now }
}

export const PET_WORDS: Record<PetState, string> = {
  working: 'Working',
  attention: 'Needs you',
  asleep: 'Asleep: nothing running',
  done: 'Done',
  error: 'Something went wrong'
}

// Did the chat's latest turn fail? Looking back from the newest item: an error
// notice first means yes; your message or a finished reply first means no
// (a reply after an error means it recovered).
export function lastTurnFailed(items: readonly { kind: string; tone?: string; streaming?: boolean }[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (it.kind === 'notice' && it.tone === 'error') return true
    if (it.kind === 'user') return false
    if (it.kind === 'assistant' && !it.streaming) return false
  }
  return false
}
