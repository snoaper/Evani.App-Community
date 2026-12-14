// Finished cards and pins for each project's orchestrator chat (src/shared/finishedCards.ts, TOOL-29): the view the
// main process keeps (src/main/finishedCards.ts, or the PC through the phone's remote adapter), loaded when a chat
// opens and reloaded whenever it says that project changed. Pictures are fetched once each and kept while the window
// is open (they come back as data: URLs, so nothing outside the project is ever loaded).
//
//   useFinished(projectId)          the view, live ({ cards: [], pins: [], tabs: {} } until it loads)
//   usePicture(projectId, path)     one picture's data URL, or null (not there, too big, or still loading)
//   finishedAct(projectId, op)      the owner's click (pin, unpin, comment, re-open, open), then a reload

import { useEffect, useSyncExternalStore } from 'react'
import type { ChatPin, FinishedOp, FinishedOpResult, FinishedView } from '../../shared/finishedCards'
import type { RecipeOp } from '../../shared/recipe'
import { api } from './util'

const EMPTY: FinishedView = { cards: [], pins: [], tabs: {} }
const views = new Map<string, FinishedView>()
const loading = new Set<string>()
const again = new Set<string>()
const listeners = new Set<() => void>()
const notify = (): void => {
  for (const l of listeners) l()
}
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

type FinishedApi = {
  finishedView?: (id: string) => Promise<FinishedView>
  finishedPicture?: (id: string, rel: string) => Promise<string | null>
  finishedAct?: (id: string, op: FinishedOp | RecipeOp) => Promise<FinishedOpResult>
  onFinishedChanged?: (cb: (projectId: string) => void) => () => void
}
// An older PC behind the phone (or a test window) may not have these calls: then there are simply no cards.
const fin = (): FinishedApi => (api ?? {}) as unknown as FinishedApi

function load(projectId: string): void {
  if (loading.has(projectId)) {
    again.add(projectId) // changed while loading: once more when this load ends
    return
  }
  const view = fin().finishedView
  if (!view) return
  loading.add(projectId)
  view(projectId)
    .then((v) => {
      if (v && Array.isArray(v.cards) && Array.isArray(v.pins)) views.set(projectId, { cards: v.cards, pins: v.pins, tabs: v.tabs ?? {}, ...(v.recipe && Array.isArray(v.recipe.blocks) ? { recipe: v.recipe } : {}) })
    })
    .catch(() => {})
    .finally(() => {
      loading.delete(projectId)
      notify()
      if (again.delete(projectId)) load(projectId)
    })
}

let listening = false
function listen(): void {
  if (listening) return
  listening = true
  fin().onFinishedChanged?.((projectId) => {
    if (typeof projectId === 'string' && views.has(projectId)) load(projectId)
  })
}

export function useFinished(projectId: string | undefined): FinishedView {
  const get = (): FinishedView => (projectId ? (views.get(projectId) ?? EMPTY) : EMPTY)
  const view = useSyncExternalStore(subscribe, get, get)
  useEffect(() => {
    if (!projectId) return
    listen()
    if (!views.has(projectId)) {
      views.set(projectId, EMPTY) // so a change event reloads it from now on
      load(projectId)
    }
  }, [projectId])
  return view
}

// The columns pinned in this project right now (read when a message is sent; the pins' fields are data from tabs).
// The game recipe of this project right now (read when a message is sent; null until it loads, or from an older PC).
export const recipeNow = (projectId: string) => views.get(projectId)?.recipe ?? null
export const pinnedColumnsNow = (projectId: string): ChatPin[] => (views.get(projectId)?.pins ?? []).map(({ card: _card, tabName: _tabName, ...pin }) => pin)

// ---- Pictures ----

const pictures = new Map<string, string | null>()
const fetching = new Set<string>()
const MAX_PICTURES = 120 // data URLs are big: the oldest go once there are more

export function usePicture(projectId: string, rel: string | undefined): string | null {
  const key = rel ? `${projectId}\n${rel}` : ''
  const get = (): string | null => (key ? (pictures.get(key) ?? null) : null)
  const src = useSyncExternalStore(subscribe, get, get)
  useEffect(() => {
    if (!rel || pictures.has(key) || fetching.has(key)) return
    const get = fin().finishedPicture
    if (!get) return
    fetching.add(key)
    get(projectId, rel)
      .then((s) => (typeof s === 'string' && s.startsWith('data:image/') ? s : null), () => null)
      .then((s) => {
        fetching.delete(key)
        pictures.set(key, s)
        while (pictures.size > MAX_PICTURES) pictures.delete(pictures.keys().next().value as string)
        notify()
      })
  }, [projectId, rel, key])
  return src
}

// ---- The owner's clicks ----

export async function finishedAct(projectId: string, op: FinishedOp | RecipeOp): Promise<FinishedOpResult> {
  const act = fin().finishedAct
  if (!act) return { ok: false, reason: 'This Evani.App can’t do that yet.' }
  // An unpinned column stops going with messages at once, before the answer: the reload below puts it back if it failed.
  const before = views.get(projectId)
  if (op.kind === 'unpin' && before) {
    views.set(projectId, { ...before, pins: before.pins.filter((p) => !(p.tab === op.tab && p.column === op.column)) })
    notify()
  }
  // A removed or cleared block leaves the tray (and the next message) at once too.
  if ((op.kind === 'recipe-unpin' || op.kind === 'recipe-clear') && before?.recipe) {
    const blocks = op.kind === 'recipe-clear' ? [] : before.recipe.blocks.filter((b) => b.block !== op.block)
    views.set(projectId, { ...before, recipe: { ...before.recipe, blocks, ...(blocks.length ? {} : { name: null }) } })
    notify()
  }
  try {
    const r = await act(projectId, op)
    return r && typeof r === 'object' ? r : { ok: false, reason: 'No answer came back.' }
  } catch (e) {
    return { ok: false, reason: e instanceof Error && e.message ? e.message.slice(0, 200) : 'That didn’t work.' }
  } finally {
    load(projectId)
  }
}

// Tests only: forget everything, or put a view in as if it had loaded.
export function setFinishedView(projectId: string, view: FinishedView): void {
  views.set(projectId, view)
  notify()
}
export function resetFinishedStore(): void {
  views.clear()
  pictures.clear()
  notify()
}
