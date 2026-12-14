// Bringing the installed Asset Studio custom tab's board into the built-in Evani.commons tab (the owner: "all the work
// that happened in Asset Studio tab, how do I move it to Evani.commons"). Host-side, nothing for the owner to do:
//
//   - It only READS Asset Studio's saved storage (custom-tabs/asset-studio/data/storage.json) and WRITES a copy into
//     Evani.commons' own storage (custom-tabs-data/evani-commons/storage.json). Asset Studio's data, pictures,
//     running columns, helpers and reviewers are never touched.
//   - The tab's storage layout (the bundle's as1.js): "state" is the board, or a pointer { v:1, parts, ver, wv, bytes }
//     to the board cut into "state.p.<ver>.<i>" text parts; round pictures are "pic.c<col>.r<round>"; reference
//     pictures are project files, their records (path, SHA-256, backups) are "refs.<look>"; "journal" replays posts.
//   - What is NOT copied: "loop" (the run: helper ids, the armed unattended run, retries, activity log) and
//     "autoResume": the copy starts idle, with no run started and no Go pressed. A column that was running or
//     queued comes over as stopped (its rounds, scores and reviews intact); Go in Evani.commons carries on from the
//     last finished round.
//   - Once: a marker file records it was done. A fresh Evani.commons (a board with no rounds, no pictures, no
//     references) takes the board over whole; one that already has its own work gets Asset Studio's columns merged in
//     by asset and look (never overwritten: a column Evani.commons has taken further stays as it is).
//   - Later, "bring in newer Asset Studio work" (status() says when there is some) merges the same way. A merge is
//     idempotent: the same source twice changes nothing, so an interrupted import is safe to run again.
// The Electron-free part; customTabsCore.ts calls it. Tests: tests/commonsImport.test.mjs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_STORAGE_VALUE_BYTES } from '../shared/customTabs'
import { BUILTIN_STORAGE_KEYS, BUILTIN_STORAGE_BYTES } from '../shared/commons'
import { atomicRenameSync } from './atomicRenameCore'

export const ASSET_STUDIO_TAB_ID = 'asset-studio'
export const IMPORT_MARKER_FILE = 'asset-studio-import.json'
// The tab reads a board saved in parts behind a pointer from its version 1.5.2 on (the bundle's as1.js); an older one would take the
// pointer for a board. The import waits for a bundle that does.
export const MIN_TAB_VERSION = '1.5.2'
export function tabReadsSplitBoard(version: string | undefined): boolean {
  const num = (v: string) => String(v).split('-')[0].split('.').map((n) => parseInt(n, 10) || 0)
  const a = num(version ?? '0')
  const b = num(MIN_TAB_VERSION)
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i]
  return true
}
const PART_CHARS = 60000
const STATE_ONE_BYTES = 200000

type Store = Record<string, unknown>
type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))
const partKey = (ver: string, i: number) => `state.p.${ver}.${i}`
const picKeyOf = (col: number, n: number) => `pic.c${col}.r${n}`

export interface ImportMarker {
  v: 1
  at: number
  mode: 'took-over' | 'merged' | 'nothing'
  columns: number
  rounds: number
  pictures: number
  references: number
}

export interface ImportSummary {
  columns: number // columns added
  rounds: number // rounds added to columns that were behind
  pictures: number // round pictures copied
  references: number // reference records and backups added
  kept: number // columns Evani.commons had taken further: left as they are
}
const none = (): ImportSummary => ({ columns: 0, rounds: 0, pictures: 0, references: 0, kept: 0 })
const changed = (s: ImportSummary) => s.columns + s.rounds + s.pictures + s.references > 0

// ---- reading and writing the tab's board (as1.js readBoardRaw / saveBoard) ----

// The board, whole: null when none is stored or it can't be put together (a part missing: not read, never guessed).
export function readBoard(store: Store): Obj | null {
  const p = store.state
  if (!isObj(p) || p.v !== 1) return null
  if (!(p.parts > 0)) return Array.isArray(p.cols) ? clone(p) : null
  let txt = ''
  for (let i = 0; i < p.parts; i++) {
    const x = store[partKey(String(p.ver), i)]
    if (typeof x !== 'string') return null
    txt += x
  }
  try {
    const b = JSON.parse(txt)
    if (!isObj(b) || !Array.isArray(b.cols)) return null
    b.wv = p.wv || b.wv
    return b
  } catch {
    return null
  }
}

// Puts the board into the store the way the tab does: one value when small, else parts and a pointer. The parts of the
// board it replaces are dropped from this store (only this copy's own).
function writeBoard(store: Store, board: Obj, wv: string): void {
  const old = store.state
  const snap = { ...board, wv }
  const text = JSON.stringify(snap)
  const bytes = Buffer.byteLength(text)
  if (isObj(old) && old.parts > 0 && old.ver) for (let i = 0; i < old.parts; i++) delete store[partKey(String(old.ver), i)]
  if (bytes <= STATE_ONE_BYTES) {
    store.state = snap
    return
  }
  const parts: string[] = []
  for (let i = 0; i < text.length; i += PART_CHARS) parts.push(text.slice(i, i + PART_CHARS))
  parts.forEach((t, i) => (store[partKey(wv, i)] = t))
  store.state = { v: 1, parts: parts.length, ver: wv, wv, bytes }
}

const newWv = (now: number) => now.toString(36) + crypto.randomBytes(3).toString('hex').slice(0, 5)

// ---- the copy ----

// Idle: nothing runs in the copy until the owner presses Go there. Finished, stopped and waiting columns stay as they are.
function idle(col: Obj): Obj {
  if (col.st === 'running' || col.st === 'queued') {
    col.st = 'stopped'
    col.final = 'stopped'
    col.phase = ''
  }
  return col
}

const colIdent = (c: Obj) => `${c.t}|${c.c}|${String(c.n).toLowerCase()}|${c.style}`

// Is `mine` (Evani.commons' rounds of a column) what Asset Studio's rounds were at some earlier point? Then Asset
// Studio's longer list is just newer work. A scored round must still carry the same score.
function behind(mine: Obj[], theirs: Obj[]): boolean {
  if (mine.length > theirs.length) return false
  return mine.every((r, i) => r && theirs[i] && r.n === theirs[i].n && (r.score == null || r.score === theirs[i].score))
}

// Asset Studio's list has something Evani.commons' doesn't: more rounds, or a review of a round that was waiting for one.
const newerThan = (mine: Obj[], theirs: Obj[]): boolean => theirs.length > mine.length || mine.some((r, i) => r && r.score == null && theirs[i] && theirs[i].score != null)

const pristine = (store: Store, board: Obj | null): boolean => {
  if (Object.keys(store).some((k) => k.startsWith('pic.') || k.startsWith('refs.'))) return false
  return !board || board.cols.every((c: Obj) => !c.rounds || c.rounds.length === 0)
}

// Looks of the reference store: records keyed by asset, backups keyed by asset (newest first).
function mergeRefs(dst: Store, src: Store, sum: ImportSummary): void {
  for (const key of Object.keys(src)) {
    if (!key.startsWith('refs.')) continue
    const s = src[key]
    if (!isObj(s) || s.v !== 1 || !isObj(s.items)) continue
    if (!isObj(dst[key]) || (dst[key] as Obj).v !== 1) {
      dst[key] = clone(s) // none here yet: the whole record, as it is
      sum.references += Object.keys(s.items).length + Object.values(isObj(s.backups) ? s.backups : {}).reduce((n: number, l) => n + (Array.isArray(l) ? l.length : 0), 0)
      continue
    }
    const mine: Obj = clone(dst[key] as Obj)
    mine.items = isObj(mine.items) ? mine.items : {}
    mine.backups = isObj(mine.backups) ? mine.backups : {}
    let touched = false
    const known = (ak: string) => new Set<string>([mine.items[ak]?.path, ...(mine.backups[ak] ?? []).map((b: Obj) => b?.path)].filter(Boolean))
    for (const ak of Object.keys(s.items)) {
      const e = s.items[ak]
      if (!mine.items[ak]) {
        mine.items[ak] = clone(e)
        sum.references++
        touched = true
      } else if (e && e.path && !known(ak).has(e.path)) {
        ;(mine.backups[ak] = mine.backups[ak] ?? []).push(clone(e)) // a different picture: kept as a backup, never replacing the stored one
        sum.references++
        touched = true
      }
    }
    for (const ak of Object.keys(s.backups ?? {})) {
      for (const b of s.backups[ak] ?? []) {
        if (b && b.path && !known(ak).has(b.path)) {
          ;(mine.backups[ak] = mine.backups[ak] ?? []).push(clone(b))
          sum.references++
          touched = true
        }
      }
    }
    if (touched) dst[key] = mine
  }
}

// What Asset Studio's work adds to `dst` (a copy of Evani.commons' storage). Pure: reads `src`, changes only `dst`.
export function mergeAssetStudio(dst: Store, src: Store, now: number): { summary: ImportSummary; mode: 'took-over' | 'merged' | 'nothing' } {
  const sum = none()
  const sb = readBoard(src)
  if (!sb) {
    mergeRefs(dst, src, sum)
    return { summary: sum, mode: changed(sum) ? 'merged' : 'nothing' }
  }
  const db = readBoard(dst)
  const fresh = pristine(dst, db)
  const board: Obj = fresh ? { ...clone(sb), cols: [], queue: [] } : db!
  const idMap = new Map<number, number>()
  let nextId = Math.max(+board.nextId || 1, +sb.nextId || 1, ...board.cols.map((c: Obj) => (+c.id || 0) + 1), ...sb.cols.map((c: Obj) => (+c.id || 0) + 1))
  // The round pictures of a source column, under the id the column has here (and named so in its rounds). With overwrite the rounds
  // came from Asset Studio, so its pictures are the right ones; otherwise only a picture this copy lacks is added.
  const takePics = (from: Obj, to: Obj, overwrite: boolean) => {
    for (const fr of from.rounds ?? []) {
      if (!fr || typeof fr.picKey !== 'string') continue
      const tr = (to.rounds ?? []).find((r: Obj) => r && r.n === fr.n)
      if (!tr) continue
      const v = src[fr.picKey]
      const dstKey = picKeyOf(to.id, fr.n)
      if (typeof v !== 'string') continue
      tr.picKey = dstKey
      if (dst[dstKey] === undefined || (overwrite && dst[dstKey] !== v)) {
        dst[dstKey] = v
        sum.pictures++
      }
    }
  }
  for (const sc of sb.cols as Obj[]) {
    const mine = board.cols.find((c: Obj) => colIdent(c) === colIdent(sc))
    if (!mine) {
      const copy = idle(clone(sc))
      if (board.cols.some((c: Obj) => c.id === copy.id)) copy.id = nextId++
      idMap.set(sc.id, copy.id)
      board.cols.push(copy)
      takePics(sc, copy, true)
      sum.columns++
      sum.rounds += (copy.rounds ?? []).length
      continue
    }
    idMap.set(sc.id, mine.id)
    const have = mine.rounds ?? []
    const theirs = sc.rounds ?? []
    if (behind(have, theirs) && newerThan(have, theirs)) {
      const upd = idle(clone(sc))
      mine.rounds = upd.rounds
      for (const f of ['lastScore', 'madeRef', 'refNote', 'steps', 'stepNote', 'st', 'final', 'phase', 'refHold']) {
        if (upd[f] === undefined) delete mine[f]
        else mine[f] = upd[f]
      }
      takePics(sc, mine, true)
      sum.rounds += Math.max(1, theirs.length - have.length)
    } else if (!behind(have, theirs)) {
      sum.kept++ // taken further here: left alone
    } else {
      takePics(sc, mine, false) // the same rounds: only pictures this copy lacks
    }
  }
  // the review queue: waiting rounds of the columns that came over (their columns are stopped: nothing consumes them until Go)
  const q: Obj[] = Array.isArray(board.queue) ? board.queue : []
  for (const e of (Array.isArray(sb.queue) ? sb.queue : []) as Obj[]) {
    const id = idMap.get(e?.col)
    if (id != null && !q.some((x) => x.col === id && x.round === e.round)) q.push({ ...clone(e), col: id })
  }
  board.queue = q
  board.nextId = Math.max(nextId, +board.nextId || 1)
  if (fresh) {
    // the board's own bits: its settings, the pinned-agent flag, the references index and the activity feed
    board.feed = Array.isArray(sb.feed) ? clone(sb.feed).map((f: Obj) => (f && idMap.has(f.col) ? { ...f, col: idMap.get(f.col) } : f)) : []
    board.settings = clone(sb.settings ?? board.settings ?? {})
    board.agentPinned = sb.agentPinned ?? board.agentPinned
    board.refs = clone(sb.refs ?? {})
  } else {
    for (const k of Object.keys(sb.refs ?? {})) if (!isObj(board.refs) || board.refs[k] === undefined) (board.refs = board.refs ?? {})[k] = clone(sb.refs[k])
  }
  mergeRefs(dst, src, sum)
  if (fresh && isObj(src.journal) && !isObj(dst.journal)) {
    // the journal replays posts the board lacks (a fresh board keeps Asset Studio's column ids)
    dst.journal = clone(src.journal)
  }
  const anything = changed(sum) || fresh
  if (anything) writeBoard(dst, board, newWv(now))
  return { summary: sum, mode: fresh ? 'took-over' : anything ? 'merged' : 'nothing' }
}

// ---- the files ----

export interface AssetStudioImportDeps {
  sourceFile: string // custom-tabs/asset-studio/data/storage.json (read only)
  targetFile: string // custom-tabs-data/evani-commons/storage.json
  markerFile: string // custom-tabs-data/evani-commons/asset-studio-import.json
  now(): number
  log?(line: string): void
}

export interface AssetStudioImportStatus {
  available: boolean // Asset Studio has a saved board
  imported: boolean
  at?: number
  newer: boolean // Asset Studio's board has work Evani.commons doesn't
  newerWords?: string
}

// A file's size and change time ("-" when it isn't there): it changed when this did.
function fileStamp(file: string): string {
  try {
    const s = fs.statSync(file)
    return `${s.size}:${s.mtimeMs}`
  } catch {
    return '-'
  }
}

function readJson(file: string): Store | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    return isObj(v) ? v : null
  } catch {
    return null
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value))
  atomicRenameSync(tmp, file)
}

function withinLimits(store: Store): string | null {
  const keys = Object.keys(store)
  if (keys.length > BUILTIN_STORAGE_KEYS) return `it would hold ${keys.length} entries`
  if (Buffer.byteLength(JSON.stringify(store)) > BUILTIN_STORAGE_BYTES) return 'it would be too large'
  for (const k of keys) if (Buffer.byteLength(JSON.stringify(store[k]) ?? '') > MAX_STORAGE_VALUE_BYTES) return `"${k}" is over ${MAX_STORAGE_VALUE_BYTES / 1024} KB`
  return null
}

export function createAssetStudioImport(d: AssetStudioImportDeps) {
  let settled = false // this run of the app already did it: no file reads on later calls
  let lastLook = 0 // without Asset Studio's data, look again at most every 10 seconds
  const marker = (): ImportMarker | null => {
    const m = readJson(d.markerFile)
    return m && m.v === 1 ? (m as unknown as ImportMarker) : null
  }

  // The merge without writing: what Evani.commons would gain.
  function preview(): { summary: ImportSummary; mode: string; dst: Store } | null {
    const src = readJson(d.sourceFile)
    if (!src) return null
    const dst = readJson(d.targetFile) ?? {}
    const r = mergeAssetStudio(dst, src, d.now())
    return { ...r, dst }
  }

  function run(): ImportMarker | null {
    const p = preview()
    if (!p) return null
    const tooBig = withinLimits(p.dst)
    if (tooBig) {
      d.log?.(`[commons] Asset Studio's work was not brought in: ${tooBig}`)
      return null
    }
    if (changed(p.summary) || p.mode === 'took-over') writeJsonAtomic(d.targetFile, p.dst)
    const prev = marker()
    const m: ImportMarker = {
      v: 1,
      at: d.now(),
      mode: p.mode as ImportMarker['mode'],
      columns: (prev?.columns ?? 0) + p.summary.columns,
      rounds: (prev?.rounds ?? 0) + p.summary.rounds,
      pictures: (prev?.pictures ?? 0) + p.summary.pictures,
      references: (prev?.references ?? 0) + p.summary.references
    }
    writeJsonAtomic(d.markerFile, m)
    d.log?.(`[commons] Asset Studio's work brought in (${p.mode}): ${p.summary.columns} columns, ${p.summary.rounds} rounds, ${p.summary.pictures} pictures, ${p.summary.references} references`)
    return m
  }

  function statusNow(): AssetStudioImportStatus {
    const available = fs.existsSync(d.sourceFile)
    const m = marker()
    if (!available || !m) return { available, imported: !!m, ...(m ? { at: m.at } : {}), newer: false }
    let p: ReturnType<typeof preview> = null
    try {
      p = preview()
    } catch {
      p = null
    }
    const newer = !!p && changed(p.summary)
    return {
      available,
      imported: true,
      at: m.at,
      newer,
      ...(newer && p ? { newerWords: describe(p.summary) } : {})
    }
  }
  let lastStatus: { key: string; answer: AssetStudioImportStatus } | null = null

  return {
    // Before Evani.commons' first storage call: brings Asset Studio's board in once. Never throws.
    ensure(): void {
      if (settled) return
      const t = d.now()
      if (t - lastLook < 10_000 && lastLook) return
      lastLook = t
      try {
        if (marker()) {
          settled = true
          return
        }
        if (!fs.existsSync(d.sourceFile)) return // no Asset Studio here (yet): ask again next time
        if (run()) settled = true
      } catch (e) {
        d.log?.(`[commons] bringing in Asset Studio's work failed, will try again: ${(e as Error)?.message ?? e}`)
      }
    },
    // Asked by the tab when it opens and every minute: while neither board (nor the marker) changed, the last answer stands
    // (the merge preview reads and compares both boards, ~1.5 MB each: ~20 ms on Evani.App's one thread each time).
    status(): AssetStudioImportStatus {
      const key = [d.sourceFile, d.targetFile, d.markerFile].map(fileStamp).join('|')
      if (lastStatus && lastStatus.key === key) return lastStatus.answer
      const answer = statusNow()
      lastStatus = { key, answer }
      return answer
    },
    // The quiet "bring in newer Asset Studio work": the same merge, on the owner's say-so.
    bringInNewer(): { ok: boolean; summary?: ImportSummary; reason?: string } {
      try {
        const p = preview()
        if (!p) return { ok: false, reason: 'The older tab has no saved work to bring in.' }
        const tooBig = withinLimits(p.dst)
        if (tooBig) return { ok: false, reason: `Evani.commons has no room for it: ${tooBig}.` }
        if (changed(p.summary)) writeJsonAtomic(d.targetFile, p.dst)
        const prev = marker()
        writeJsonAtomic(d.markerFile, {
          v: 1,
          at: d.now(),
          mode: prev?.mode ?? p.mode,
          columns: (prev?.columns ?? 0) + p.summary.columns,
          rounds: (prev?.rounds ?? 0) + p.summary.rounds,
          pictures: (prev?.pictures ?? 0) + p.summary.pictures,
          references: (prev?.references ?? 0) + p.summary.references
        })
        settled = true
        return { ok: true, summary: p.summary }
      } catch (e) {
        return { ok: false, reason: (e as Error)?.message ?? String(e) }
      }
    }
  }
}

function describe(s: ImportSummary): string {
  const bits: string[] = []
  if (s.columns) bits.push(`${s.columns} new column${s.columns === 1 ? '' : 's'}`)
  if (s.rounds) bits.push(`${s.rounds} more round${s.rounds === 1 ? '' : 's'}`)
  if (s.references) bits.push(`${s.references} reference${s.references === 1 ? '' : 's'}`)
  if (s.pictures && !s.rounds) bits.push(`${s.pictures} picture${s.pictures === 1 ? '' : 's'}`)
  return `The older tab has ${bits.join(', ')} that Evani.commons doesn't.`
}
