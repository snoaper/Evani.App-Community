// Evani.commons: "Send all fly-around pages" (tab 1.5.215; docs/commons-fly-from-round.md "Send all fly-around pages"). The
// owner, 2026-12-11: "yes send all 27", "but send all online I will approve in Evani.app": each item's page comes back only on
// his "Send its fly-around page", and clicking 27 times is poor for a non-engineer owner, so one owner-only button sends them all.
//
// It is the per-item send, item after item, and nothing else:
//   - which items: exactly those whose column would offer "Send its fly-around page" (a scene whose live version the owner's own
//     Evani.App made, its package here: index.ts flyAllOffered, the same rule as flyPageViewOf), less any whose page this
//     Evani.App sent already for that very live version (the book below), and, just before its turn, less any that has a public
//     fly-around page on Evani.app now (its public item page says so);
//   - each is sent by the very function the column's button runs (index.ts flyPageOne → flyPage.ts sendFlyPage): the same
//     made-here rule, package checks, round build, start camera, loader, caps and trusted look. Nothing here checks less;
//   - one at a time (each builds an engine on this PC), a refusal or an error on one never stops the others, and Stop ends it
//     after the page being built now (nothing more starts);
//   - only the owner's own click in the visible tab starts or stops it (index.ts: by === 'owner', the same guard as fly.page;
//     never a helper, the orchestrator, MCP, a timer or the heartbeat). Nothing is ever published: every page waits for his
//     Approve on Evani.app beside its render picture (REPO-09).
// Electron-free (tests/commonsFlow/flyAll.test.mjs).

import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../atomicWriteCore.ts'
import { BLOCK_RE } from '../../shared/commonsRecords.ts'
import type { FlyPageAnswer } from './flyPage.ts'
import type { CommonsSite } from './site.ts'

// ---- The book of pages this Evani.App sent: <ledger>/fly-pages.json, { "<block>": { version, site12, at } } ----
// Written after each send Evani.app kept (the column's button and Send all alike), so Send all never builds a page again that
// already waits for his Approve. Only a record: a page is never sent because of it, and a lost file only means a rebuild.
export interface FlySent {
  version: string
  site12: string | null
  at: string
}
export type FlySentBook = Record<string, FlySent>
export const flySentFileOf = (dir: string): string => path.join(dir, 'fly-pages.json')
const HASH12 = /^[0-9a-f]{12}$/
export function readFlySent(file: string): FlySentBook {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
  const pages = typeof raw === 'object' && raw !== null && typeof (raw as Record<string, unknown>).pages === 'object' ? ((raw as Record<string, unknown>).pages as Record<string, unknown>) : null
  const out: FlySentBook = {}
  if (pages === null) return out
  for (const [block, v] of Object.entries(pages)) {
    if (!BLOCK_RE.test(block) || typeof v !== 'object' || v === null) continue
    const r = v as Record<string, unknown>
    if (typeof r.version !== 'string' || !HASH12.test(r.version)) continue
    out[block] = { version: r.version, site12: typeof r.site12 === 'string' && HASH12.test(r.site12) ? r.site12 : null, at: typeof r.at === 'string' ? r.at.slice(0, 40) : '' }
  }
  return out
}
// One writer at a time, so two sends finishing together never lose one another's line.
let writing: Promise<void> = Promise.resolve()
export function recordFlySent(file: string, block: string, sent: FlySent): Promise<void> {
  const next = writing.then(async () => {
    const book = readFlySent(file)
    book[block] = sent
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await writeFileAtomic(file, Buffer.from(`${JSON.stringify({ v: 1, pages: book }, null, 2)}\n`, 'utf8'))
  })
  writing = next.catch(() => undefined)
  return next
}

// ---- Which items ----
export interface FlyAllItem {
  block: string
  version: string
}
export interface FlyAllSkip {
  block: string
  words: string
}
// `lives`: every block with a live version on Evani.app (the ledger's); `offered`: would its column's button be offered (the
// per-item rule, index.ts); `sent`: the book. Sorted by block, so the order is the same each time.
export function flyAllPick(x: { lives: FlyAllItem[]; offered(block: string, version: string): boolean; sent: FlySentBook }): { send: FlyAllItem[]; skipped: FlyAllSkip[] } {
  const send: FlyAllItem[] = []
  const skipped: FlyAllSkip[] = []
  for (const it of [...x.lives].sort((a, b) => (a.block < b.block ? -1 : a.block > b.block ? 1 : 0))) {
    if (!BLOCK_RE.test(it.block) || !HASH12.test(it.version) || !x.offered(it.block, it.version)) continue
    const was = x.sent[it.block]
    if (was && was.version === it.version) {
      skipped.push({ block: it.block, words: `Its page for the live version ${it.version} was sent already${was.at ? ` (${was.at.slice(0, 10)})` : ''}: it waits for your Approve on Evani.app` })
      continue
    }
    send.push(it)
  }
  return { send, skipped }
}

// Does the item have a public fly-around page on Evani.app now (its public item page offers flying it)? null: can't tell now
// (the per-item send then reads the website itself and waits if it has to).
export async function hasPublicFly(site: Pick<CommonsSite, 'request'>, block: string): Promise<boolean | null> {
  const [asset, style] = block.split('@')
  try {
    const r = await site.request('GET', `/v1/public/commons/${encodeURIComponent(asset)}/${encodeURIComponent(style)}`)
    if (r.status !== 200 || typeof r.data !== 'object' || r.data === null) return null
    const item = (r.data as Record<string, unknown>).item
    if (typeof item !== 'object' || item === null) return null
    return typeof (item as Record<string, unknown>).fly === 'object' && (item as Record<string, unknown>).fly !== null
  } catch {
    return null
  }
}

// ---- The run ----
export type FlyAllOutcome = 'sent' | 'refused' | 'skipped'
export interface FlyAllResult {
  block: string
  outcome: FlyAllOutcome
  words: string
}
export interface FlyAllView {
  id: string
  running: boolean
  stopping: boolean
  total: number
  done: number
  current: string | null
  started_at: string
  finished_at: string | null
  // Evani.app said "not now" (offline, busy, resting or its day's limit): the rest were not tried; Send all again after this.
  paused_until: string | null
  counts: Record<FlyAllOutcome, number>
  results: FlyAllResult[]
  words: string
}
export interface FlyAllRun {
  readonly id: string
  view(): FlyAllView
  // Stop after the page being built now; true when it was running.
  cancel(): boolean
  readonly finished: Promise<void>
}
// The pause between two pages that were built and sent, so a run never bursts at Evani.app (its own cap is 60 pages a day per
// account, commonsFlyPublic.ts FLY_PAGES_PER_DAY; each page takes a build of minutes anyway).
export const FLY_ALL_GAP_MS = 20_000
export interface FlyAllRunDeps {
  id: string
  items: FlyAllItem[]
  // Items already counted as skipped when it started (their page was sent already).
  skipped: FlyAllSkip[]
  // The per-item send, the column's button's own (index.ts flyPageOne).
  send(block: string): Promise<FlyPageAnswer>
  // Just before an item's turn: does it have a public page now (hasPublicFly)? Left out: not asked.
  publicFly?(block: string): Promise<boolean | null>
  // The pause after a page that went to Evani.app, before the next (FLY_ALL_GAP_MS); `sleep` waits it (a test passes its own).
  gapMs?: number
  sleep?(ms: number): Promise<void>
  now(): number
  changed(): void
  log?(line: string): void
}
const clean = (v: unknown, fallback: string, max = 300): string => {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
  return s || fallback
}
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
// "14:05" on this PC's clock, for "press Send all again after 14:05" (a bad time: "a few minutes").
export const clockOf = (iso: string): string => {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return 'a few minutes'
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
export const FLY_ALL_WAITING = 'under “Scene pages waiting for you” on your evani.app approval page'
export function flyAllWords(v: Pick<FlyAllView, 'running' | 'stopping' | 'total' | 'done' | 'current' | 'counts' | 'paused_until'>): string {
  const c = v.counts
  if (v.running) {
    const n = Math.min(v.total, v.done + (v.current ? 1 : 0))
    return `Sending ${n} of ${v.total}…${v.stopping ? ' (stopping after this one)' : ''} So far: ${c.sent} sent, ${c.refused} not sent, ${c.skipped} skipped`
  }
  const waiting = c.sent > 0 ? ` ${c.sent === 1 ? 'It waits' : `All ${c.sent} wait`} for your Approve ${FLY_ALL_WAITING}; nothing is public before.` : ''
  const paused = v.paused_until ? ` Evani.app said not now, so the rest were not tried: press Send all again after ${clockOf(v.paused_until)} (pages sent already are skipped).` : ''
  return `Done: ${plural(c.sent, 'page')} sent, ${c.refused} not sent, ${c.skipped} skipped.${waiting}${paused}`
}

export function startFlyAll(d: FlyAllRunDeps): FlyAllRun {
  const results: FlyAllResult[] = d.skipped.map((s) => ({ block: s.block, outcome: 'skipped' as const, words: clean(s.words, 'Skipped') }))
  const total = d.items.length + d.skipped.length
  const started_at = new Date(d.now()).toISOString()
  const gap = Math.max(0, d.gapMs ?? FLY_ALL_GAP_MS)
  const sleep =
    d.sleep ??
    ((ms: number) =>
      new Promise<void>((r) => {
        const t = setTimeout(r, ms) as unknown as { unref?: () => void }
        t.unref?.()
      }))
  let finished_at: string | null = null
  let paused_until: string | null = null
  let running = true
  let stopping = false
  let current: string | null = null
  // Stop wakes the pause between two pages at once.
  let wake: (() => void) | null = null
  const pause = (ms: number): Promise<void> => Promise.race([sleep(ms), new Promise<void>((r) => (wake = r))]).finally(() => (wake = null))
  const add = (r: FlyAllResult): void => {
    results.push(r)
    d.log?.(`[commons] send all fly-around pages: ${r.block} ${r.outcome}: ${r.words}`)
  }
  const finished = (async () => {
    let reachedSite = false
    for (const it of d.items) {
      if (stopping) {
        add({ block: it.block, outcome: 'skipped', words: 'Stopped before its turn: nothing was built or sent for it' })
        continue
      }
      if (paused_until !== null) {
        add({ block: it.block, outcome: 'skipped', words: `Not tried: Evani.app said not now. Press Send all again after ${clockOf(paused_until)}` })
        continue
      }
      // The pause after the last page that reached Evani.app (spacing; Stop still ends it at once after the pause).
      if (reachedSite && gap > 0) {
        await pause(gap)
        if (stopping) {
          add({ block: it.block, outcome: 'skipped', words: 'Stopped before its turn: nothing was built or sent for it' })
          continue
        }
      }
      reachedSite = false
      current = it.block
      d.changed()
      try {
        const pub = d.publicFly ? await d.publicFly(it.block).catch(() => null) : null
        if (pub === true) {
          add({ block: it.block, outcome: 'skipped', words: 'It has a public fly-around page on Evani.app already (approved): nothing was built or sent' })
          continue
        }
        const a = await d.send(it.block)
        if (a.ok) {
          reachedSite = true
          add({ block: it.block, outcome: 'sent', words: clean(a.words, 'Sent: it waits for your Approve on Evani.app', 400) })
        } else if (a.code === 'wait' && a.site === true) {
          // Evani.app itself said not now (offline, busy, resting or its day's limit): this page waits, and the rest are not
          // tried, so a run never keeps knocking.
          paused_until = a.wait ?? new Date(d.now() + 600_000).toISOString()
          add({ block: it.block, outcome: 'refused', words: clean(`Not sent yet: ${a.words}. Press Send all again after ${clockOf(paused_until)}`, 'Not sent yet', 400) })
        } else {
          reachedSite = a.code === 'refused' || a.code === 'not-taken'
          add({ block: it.block, outcome: 'refused', words: clean(a.wait ? `${a.words} (it can be tried again after ${clockOf(a.wait)})` : a.words, 'Not sent, without a reason', 400) })
        }
      } catch (error) {
        add({ block: it.block, outcome: 'refused', words: `Not sent: ${clean((error as Error)?.message, 'it stopped without a reason', 240)}` })
      }
    }
    current = null
    running = false
    finished_at = new Date(d.now()).toISOString()
    d.changed()
  })()
  const view = (): FlyAllView => {
    const counts: Record<FlyAllOutcome, number> = { sent: 0, refused: 0, skipped: 0 }
    for (const r of results) counts[r.outcome]++
    const done = results.length
    const base = { running, stopping: running && stopping, total, done, current, counts, paused_until }
    return { id: d.id, ...base, started_at, finished_at, results: results.map((r) => ({ ...r })), words: flyAllWords(base) }
  }
  return {
    id: d.id,
    view,
    cancel() {
      if (!running || stopping) return false
      stopping = true
      wake?.()
      d.changed()
      return true
    },
    finished
  }
}
