// The computer queue as the window sees it (src/main/computerQueue.ts sends every change as computerQueue:update):
// the Threads list's button and panel, each helper's row line and Settings › Computer & browser › Heavy jobs all read
// this one store, so the panel and Settings always agree. The phone has no queue calls: there it stays empty.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { emptyQueueView, type QueueEntryView, type QueueMode, type QueuePriority, type QueueView } from '../../shared/computerQueue'
import { USAGE_RENEW_MS, type QueueUsageView } from '../../shared/queueUsage'
import type { NamedUse } from '../../shared/namedUse'

type Api = {
  computerQueueGet?: () => Promise<QueueView>
  computerQueueSetLimit?: (n: number) => Promise<QueueView>
  computerQueueResetLimit?: () => Promise<QueueView>
  computerQueueSetPaused?: (on: boolean) => Promise<QueueView>
  computerQueueSetHolding?: (on: boolean) => Promise<QueueView>
  computerQueueSetMode?: (mode: QueueMode) => Promise<QueueView>
  computerQueueSetBoost?: (projectId: string, row: string, on: boolean, noCard?: boolean) => Promise<QueueView>
  computerQueueRemoveProject?: (projectId: string) => Promise<QueueView>
  computerQueueMoveProject?: (projectId: string, dir: -1 | 1) => Promise<QueueView>
  computerQueueMove?: (id: string, dir: -1 | 1) => Promise<QueueView>
  computerQueueMoveTo?: (id: string, beforeId: string | null) => Promise<QueueView>
  computerQueueSetPriority?: (id: string, p: QueuePriority) => Promise<QueueView>
  computerQueueStop?: (id: string) => Promise<QueueView>
  computerQueueStartNow?: (id: string) => Promise<QueueView>
  onComputerQueue?: (cb: (v: QueueView) => void) => () => void
  computerQueueWatchUsage?: (on: boolean) => Promise<QueueUsageView | null>
  onComputerQueueUsage?: (cb: (v: QueueUsageView) => void) => () => void
  computerQueueNamedUse?: () => Promise<NamedUse | null>
}
const bridge = (): Api => ((globalThis as { window?: { api?: Api } }).window?.api ?? {}) as Api

let view: QueueView = emptyQueueView()
let started = false
let open = false
let available = false // the PC answered (never on the phone: its window.api has no queue calls)
const subs = new Set<() => void>()
const emit = () => { for (const s of subs) s() }
const set = (v: QueueView | undefined | null) => {
  if (!v || typeof v !== 'object' || !Array.isArray(v.running)) return
  view = v
  available = true
  emit()
}

function start(): void {
  if (started) return
  started = true
  const a = bridge()
  a.onComputerQueue?.((v) => set(v))
  void a.computerQueueGet?.().then(set, () => {})
}

function subscribe(fn: () => void): () => void {
  start()
  subs.add(fn)
  return () => void subs.delete(fn)
}

/** The queue now (re-renders on every change). */
export const useComputerQueue = (): QueueView => useSyncExternalStore(subscribe, () => view, () => view)
/** Whether there is a queue to show here (false on the phone and until the PC first answers). */
export const useQueueAvailable = (): boolean => useSyncExternalStore(subscribe, () => available, () => available)
/** One helper's heavy job in the queue, running or waiting (undefined: none). */
export const queueEntryOf = (v: QueueView, projectId: string, runId: string): QueueEntryView | undefined =>
  v.waiting.find((e) => e.projectId === projectId && e.runId === runId) ?? v.running.find((e) => e.projectId === projectId && e.runId === runId)

/**
 * Whether a request row has the lightning on (src/shared/requestBoost.ts). Read through its own snapshot (a boolean), so a row
 * only draws again when its own switch changes, never on the queue's every update.
 */
export const useRequestBoosted = (projectId: string, row: string): boolean =>
  useSyncExternalStore(subscribe, () => !!view.boosts?.some((b) => b.projectId === projectId && b.row === row), () => false)

/** Whether some other request (in any project) has the lightning on: switching this one on would take it over. */
export const useOtherRequestBoosted = (projectId: string, row: string): boolean =>
  useSyncExternalStore(subscribe, () => !!view.boosts?.some((b) => b.projectId !== projectId || b.row !== row), () => false)

/** Whether the card before the lightning goes on is switched off ("Don't show this again"). */
export const useBoostNoCard = (): boolean => useSyncExternalStore(subscribe, () => !!view.boostNoCard, () => false)

/** Whether the panel is open (the Threads button and Settings' "Open the queue" share it). */
export const useQueuePanelOpen = (): boolean => useSyncExternalStore(subscribe, () => open, () => open)
export function setQueuePanelOpen(on: boolean): void {
  open = on
  emit()
}

/** A clock for the waiting times, ticking once a minute while anything is in the queue. */
export function useQueueClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [active])
  return now
}

const act = (p: Promise<QueueView> | undefined) => { void p?.then(set, () => {}) }
export const queueActions = {
  setLimit: (n: number) => act(bridge().computerQueueSetLimit?.(n)),
  resetLimit: () => act(bridge().computerQueueResetLimit?.()),
  setPaused: (on: boolean) => act(bridge().computerQueueSetPaused?.(on)),
  setHolding: (on: boolean) => act(bridge().computerQueueSetHolding?.(on)),
  setMode: (mode: QueueMode) => act(bridge().computerQueueSetMode?.(mode)),
  /** The lightning on a request row: its jobs go first in the queue. */
  setBoost: (projectId: string, row: string, on: boolean, noCard?: boolean) => act(bridge().computerQueueSetBoost?.(projectId, row, on, noCard)),
  removeProject: (projectId: string) => act(bridge().computerQueueRemoveProject?.(projectId)),
  moveProject: (projectId: string, dir: -1 | 1) => act(bridge().computerQueueMoveProject?.(projectId, dir)),
  move: (id: string, dir: -1 | 1) => act(bridge().computerQueueMove?.(id, dir)),
  /** Drag and drop: right before another waiting job (by id), or last (null). */
  moveTo: (id: string, beforeId: string | null) => act(bridge().computerQueueMoveTo?.(id, beforeId)),
  setPriority: (id: string, p: QueuePriority) => act(bridge().computerQueueSetPriority?.(id, p)),
  stop: (id: string) => act(bridge().computerQueueStop?.(id)),
  // A waiting Motion export: start it at once.
  startNow: (id: string) => act(bridge().computerQueueStartNow?.(id))
}

// ---- Live numbers (src/main/queueUsage.ts): measured only while the panel is open ----

let usage: QueueUsageView | null = null
const usageSubs = new Set<() => void>()
const setUsage = (v: QueueUsageView | null | undefined) => {
  if (v !== null && (!v || typeof v !== 'object' || !v.machine)) return
  usage = v
  for (const s of usageSubs) s()
}
let usageListening = false
function subscribeUsage(fn: () => void): () => void {
  if (!usageListening) {
    usageListening = true
    bridge().onComputerQueueUsage?.((v) => setUsage(v))
  }
  usageSubs.add(fn)
  return () => void usageSubs.delete(fn)
}

/**
 * The live CPU, RAM and GPU numbers while `watch` is true (the panel is open): asks the PC to measure, renews that every
 * 10 seconds, and tells it to stop when the panel closes. null until the first numbers come.
 */
export function useQueueUsage(watch: boolean): QueueUsageView | null {
  const v = useSyncExternalStore(subscribeUsage, () => usage, () => usage)
  useEffect(() => {
    const a = bridge()
    if (!watch || !a.computerQueueWatchUsage) return
    const ask = () => void a.computerQueueWatchUsage?.(true).then((first) => { if (first) setUsage(first) }, () => {})
    ask()
    const t = setInterval(ask, USAGE_RENEW_MS)
    return () => {
      clearInterval(t)
      void a.computerQueueWatchUsage?.(false).catch(() => {})
      setUsage(null)
    }
  }, [watch])
  return watch ? v : null
}

/** How often the panel asks again who uses the PC while it stays open (the answer comes from looks already taken). */
export const NAMED_USE_EVERY_MS = 60_000

/** Who uses this PC, by plain name (SAFE-32), while `watch` is true: asked when the panel opens, then once a minute. */
export function useNamedUse(watch: boolean): NamedUse | null {
  const [v, setV] = useState<NamedUse | null>(null)
  useEffect(() => {
    const a = bridge()
    if (!watch || !a.computerQueueNamedUse) return
    let live = true
    const ask = () => void a.computerQueueNamedUse?.().then((n) => { if (live && n) setV(n) }, () => {})
    ask()
    const t = setInterval(ask, NAMED_USE_EVERY_MS)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [watch])
  return watch ? v : null
}
