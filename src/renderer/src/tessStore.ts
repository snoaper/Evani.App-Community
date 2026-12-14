// Global EVANI AI in the window: whether her view is showing (her entry at the top
// of the sidebar is selected), and her conversation, kept in the main process
// (src/main/tessHome.ts) so it lasts across restarts. Her view: TessView (the
// chat in the centre) and TessThreads (every project's threads on the right).
// Anything can show her: her sidebar entry, the start screen, Ctrl+J. Selecting
// a project or web chat leaves her view.

import { useSyncExternalStore } from 'react'
import type { ChatItem } from '../../shared/types'
import type { TessAction, TessClarify, TessHomeEvent, TessHomeStatus } from '../../shared/tessTools'
import { api } from './util'
import { recall, remember } from './reloadMemory'

interface TessUi {
  open: boolean // her view is showing
  opened: number // a new number each time it opens (the message box takes the keyboard)
  items: ChatItem[]
  status: TessHomeStatus
  clarify: TessClarify | null // her question back, with its answers as buttons
  thinking: boolean // this window is waiting for her answer
  note: string // "Running git status in Gauntlet…"
}

let ui: TessUi = { open: recall<boolean>('tess-open') === true, opened: 0, items: [], status: { busy: false, live: false }, clarify: null, thinking: false, note: '' }
remember('tess-open', () => ui.open || undefined)
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => {
  listeners.add(l)
  start()
  return () => listeners.delete(l)
}
const set = (change: Partial<TessUi>) => {
  ui = { ...ui, ...change }
  emit()
}

// Her conversation from the main process, then its changes as they happen.
let started = false
function start(): void {
  if (started) return
  started = true
  api.onTessHome((e: TessHomeEvent) => {
    if (e.kind === 'reset') set({ items: e.state.items, status: e.state, clarify: null })
    else if (e.kind === 'remove') set({ items: ui.items.filter((x) => x.id !== e.id) })
    else if (e.kind === 'status') set({ status: e.status })
    else {
      const i = ui.items.findIndex((x) => x.id === e.item.id)
      set({ items: i >= 0 ? ui.items.map((x, j) => (j === i ? e.item : x)) : [...ui.items, e.item] })
    }
  })
  api
    .tessHome()
    .then((s) => set({ items: s.items, status: { busy: s.busy, live: s.live, ...(s.busySince ? { busySince: s.busySince } : {}) } }))
    .catch(() => {})
}

export function openTess(): void {
  set({ open: true, opened: Date.now() })
}

export function closeTess(): void {
  if (ui.open) set({ open: false })
}

export function toggleTess(): void {
  if (ui.open) closeTess()
  else openTess()
}

export const isTessOpen = () => ui.open

// An action showed a project (src/renderer/src/voice/tessActions.ts).
window.addEventListener('vibedeck:leave-tess', () => closeTess())

export function setTessThinking(thinking: boolean, note = ''): void {
  set({ thinking, note })
}

export function setTessClarify(clarify: TessClarify | null): void {
  set({ clarify })
}

// Actions waiting for "Do it?" in her chat, by card id (only while this window lives).
export const waitingActions = new Map<string, TessAction>()

export const useTess = (): TessUi => useSyncExternalStore(subscribe, () => ui)

// Needs you: a "Do it?" card or her question back, still unanswered.
export const tessNeedsYou = (t: TessUi): number =>
  t.items.filter((i) => i.kind === 'permission' && !i.decided && waitingActions.has(i.id)).length + (t.clarify ? 1 : 0)
