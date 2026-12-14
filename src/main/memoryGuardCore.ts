// Near the main process's JavaScript memory limit: who holds the memory, what can be let go, and whether a large read may
// start. Why (7 Dec 2026, three crashes of the main process out of JavaScript memory, 4 GB): heapWatchCore.ts noted the
// 70/80/90 percent bands in the crash trail, but nothing said who held the memory, nothing was let go, and a large read
// could still start at 90 percent. Now:
// - Parts that keep large things they can make again (caches) register here (`holdMemory`): a name, what they hold now
//   and how to let it go.
// - Each time the memory climbs into a higher band (freezeWatch.ts watchHeap) one line says what holds it: V8's own spaces
//   and the registered holders, biggest first (`memorySummary`), in the health log and the crash trail, so the next crash
//   report names them. From 80 percent the holders let go of what they hold (`shedHolders`).
// - A part about to read something large asks first (`heavyReadRoom`): from 80 percent (or when the read would take it
//   there) the read is put off with a plain reason; that one feature fails, the app runs on.
// A timer can't run while the main thread is stuck in one huge step, so this is the second line: the first is never
// reading or posting a whole store at once (commons/ledger.ts MAX_KEPT_BYTES). Electron-free (tests/memoryGuard.test.mjs).
import v8 from 'node:v8'
import { heapLine, heapNear, heapReading, HEAP_NEAR, type HeapReading } from './heapWatchCore'

export interface HolderSize {
  items: number // how many things it keeps (lists, reads, records)
  mb?: number // about how much memory, when it knows
}
export interface Holder {
  name: string // a few plain words: "Evani.commons whole-log reads"
  size(): HolderSize
  shed?(): void // let it all go (made again when next asked); left out: only named
}
export interface Held extends HolderSize {
  name: string
}

const holders = new Map<string, Holder>()

/** Register a part that keeps memory it can let go of; the returned function takes it off again. */
export function holdMemory(holder: Holder): () => void {
  holders.set(holder.name, holder)
  return () => {
    if (holders.get(holder.name) === holder) holders.delete(holder.name)
  }
}

/** What each registered part holds now, biggest first (by MB, then by count). A part whose count fails is left out. */
export function heldNow(): Held[] {
  const out: Held[] = []
  for (const h of holders.values()) {
    try {
      const s = h.size()
      out.push({ name: h.name, items: Math.max(0, Math.round(s.items) || 0), ...(typeof s.mb === 'number' && Number.isFinite(s.mb) ? { mb: Math.max(0, s.mb) } : {}) })
    } catch {
      // a count that fails never stops the others
    }
  }
  return out.sort((a, b) => (b.mb ?? 0) - (a.mb ?? 0) || b.items - a.items)
}

/** Every holder that holds something lets it go; the names of those that did. */
export function shedHolders(): string[] {
  const shed: string[] = []
  for (const h of holders.values()) {
    if (!h.shed) continue
    try {
      if (h.size().items <= 0) continue
      h.shed()
      shed.push(h.name)
    } catch {
      // one that fails never stops the others
    }
  }
  return shed
}

const SPACE_WORDS: Record<string, string> = {
  old_space: 'old', new_space: 'new', code_space: 'code', large_object_space: 'large objects', new_large_object_space: 'new large objects',
  code_large_object_space: 'large code', map_space: 'maps', read_only_space: 'read-only', shared_space: 'shared', trusted_space: 'trusted', trusted_large_object_space: 'large trusted'
}
type Space = { space_name: string; space_used_size: number }
/** V8's own spaces with what is used in each, in MB, biggest first (only those of 1 MB or more). */
export function heapSpacesMb(spaces: readonly Space[] = v8.getHeapSpaceStatistics()): { name: string; mb: number }[] {
  return spaces
    .map((s) => ({ name: SPACE_WORDS[s.space_name] ?? s.space_name.replace(/_space$/, '').replace(/_/g, ' '), mb: Math.round(s.space_used_size / 1048576) }))
    .filter((s) => s.mb >= 1)
    .sort((a, b) => b.mb - a.mb)
}

const n = (v: number): string => Math.round(v).toLocaleString('en-GB')
const heldWords = (h: Held): string => `${h.name} ${h.mb !== undefined ? `${n(h.mb)} MB, ` : ''}${n(h.items)} kept`
/** One line: the reading, V8's spaces and the holders (biggest first), and what was let go. */
export function memorySummary(r: HeapReading, spaces: { name: string; mb: number }[], held: Held[], shed: string[]): string {
  const parts = [`${heapLine(r)}.`]
  if (spaces.length) parts.push(`By kind: ${spaces.slice(0, 5).map((s) => `${s.name} ${n(s.mb)} MB`).join(', ')}.`)
  const holding = held.filter((h) => h.items > 0)
  parts.push(holding.length ? `Held: ${holding.slice(0, 8).map(heldWords).join('; ')}.` : 'Held: nothing the registered parts keep.')
  if (shed.length) parts.push(`Let go: ${shed.join(', ')}.`)
  return parts.join(' ').slice(0, 900)
}

/** At a band rise (freezeWatch.ts): what holds the memory, and from 80 percent let the holders go. One line. */
export function memoryPressure(r: HeapReading, spaces?: readonly Space[]): string {
  const held = heldNow()
  const shed = heapNear(r) ? shedHolders() : []
  return memorySummary(r, heapSpacesMb(spaces), held, shed)
}

// A large read starts only below this share of the limit, counting what it is expected to take.
export const HEAVY_READ_STOP = HEAP_NEAR
/** null: room for it. Otherwise the plain reason `what` is put off. `estimateMb`: what the read is expected to take. */
export function heavyReadRoom(what: string, estimateMb = 0, stats: { used_heap_size?: number; heap_size_limit?: number } = v8.getHeapStatistics()): string | null {
  const r = heapReading(stats)
  if (!r) return null
  if ((r.usedMB + Math.max(0, estimateMb)) / r.limitMB < HEAVY_READ_STOP) return null
  return `${what} is put off for now: ${heapLine(r)}, too near its limit to start a large read`
}
