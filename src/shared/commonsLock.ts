// The project's Evani.commons register (Bible TOOL-43; docs/evani-commons.md "The project's register"): one plain file,
// `evani-commons.lock` at the project's root, listing every Evani.commons item the project uses and the exact revision in
// use. It is also the game's lock for a pinned recipe (the same file, one format: agreed with the pin-recipe job on
// 2026-11-28): a recipe names ids only ("the approved version"), the lock records what was really used (Cargo.toml vs
// Cargo.lock, ideas only). Electron-free; the app's reading, writing and comparing all go through here.
//
// Shape (one entry per line, sorted by id, so a change reads clearly in a diff):
//   {
//     "format": "evani-commons-lock/1",
//     "note": "...",
//     "items": [
//       {"id":"water-oceans@photoreal","ref":"water-oceans@photoreal#0123456789ab","name":"Oceans","kind":"model",
//        "source":"official","approved":true,"since":"2026-11-28T10:00:00.000Z","via":"recipe","used_in":["game/main.js"]}
//     ]
//   }
// `ref` is versionRef(id, version) (platform/protocol/library.ts: "<asset>@<style>#<hash12>"; an own item: its own
// version id). Unknown fields, at the top or in an entry, are kept as they are. The register is a record only: it never
// changes an item, a version, a score or a trust.

export const COMMONS_LOCK_FILE = 'evani-commons.lock'
export const COMMONS_LOCK_FORMAT = 'evani-commons-lock/1'
export const COMMONS_LOCK_NOTE =
  'The Evani.commons items this project uses and the revision of each. Evani keeps it up to date; bringing in a newer version is always your own step.'
export const COMMONS_LOCK_MAX = 2000

export const LOCK_SOURCES = ['official', 'community', 'own', 'engine'] as const // engine: a code mechanic from the engine itself
export type LockSource = (typeof LOCK_SOURCES)[number]
// How the item came in: a pinned recipe's build, a scene composed from blocks, the app's download tool, a Workshop fold, an
// agent with the engine's own commands, or the app's reconcile step (which marks what it added itself with auto: true).
export const LOCK_VIAS = ['recipe', 'scene', 'download', 'fold', 'agent', 'reconcile'] as const
// Also "part-of:<composite id>": a block that came in as a part of a composite (the engine's recipe apply writes it).
export type LockVia = (typeof LOCK_VIAS)[number] | `part-of:${string}`

export interface LockEntry {
  id: string // asset@style, a scene block id, or an own item's id ("mine:<slug>")
  ref: string | null // "<id>#<version>"; null: the version isn't known yet (the reconcile step fills it in)
  name: string
  kind: string // model, material, mix, mechanic, scene, ...
  source: LockSource
  approved: boolean | null // that version was approved/certified on Evani.commons; null: not known
  since: string // ISO time it came in (or its revision last changed)
  via: LockVia
  used_in?: string[] // project-relative paths where it is used, when known
  content_hash?: string // "sha256:<64 hex>" of that version's package, when the writer knows it
  engine_commit?: string // the engine commit the block is tied to (a mechanic, or a block built from the engine at that commit)
  recipe?: string // the pinned recipe's name, when it came from one
  auto?: boolean // added or corrected by the app's reconcile step, not by whoever brought it in
  [extra: string]: unknown
}

export interface CommonsLock {
  format: string
  note: string
  items: LockEntry[]
  extra: Record<string, unknown> // unknown top-level fields, kept
  problems: string[] // what couldn't be read (shown, never thrown)
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '')
// asset@style (a Tree block), mine:<id>[@style] (the maker's own item), lib:<item id> (an Evani library item: evani_download)
export const LOCK_ID_RE = /^(?:lib:[A-Za-z0-9_-]{1,64}|(?:mine:)?[a-z0-9][a-z0-9_-]{0,79}(?:@[a-z0-9][a-z0-9-]{0,39})?)$/
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const PATH_RE = /^[^\u0000-\u001f<>"|?*]{1,300}$/

// The version part of a ref ("…#0123456789ab" -> "0123456789ab"); null when there is none.
export function versionOfRef(ref: string | null | undefined): string | null {
  if (typeof ref !== 'string') return null
  const i = ref.lastIndexOf('#')
  return i > 0 && VERSION_RE.test(ref.slice(i + 1)) ? ref.slice(i + 1) : null
}
export const refOf = (id: string, version: string | null | undefined): string | null => (version && VERSION_RE.test(version) ? `${id}#${version}` : null)

const KNOWN = ['id', 'ref', 'name', 'kind', 'source', 'approved', 'since', 'via', 'used_in', 'recipe', 'auto', 'content_hash', 'engine_commit']
const PART_OF_RE = /^part-of:(?:mine:)?[a-z0-9][a-z0-9_-]{0,79}(?:@[a-z0-9][a-z0-9-]{0,39})?$/
const HASH_RE = /^sha256:[0-9a-f]{64}$/
const COMMIT_RE = /^[0-9a-f]{7,40}$/

// One entry, checked: an entry without a usable id is dropped (and named in problems); every other field falls back.
export function readLockEntry(raw: unknown): LockEntry | null {
  if (!isObj(raw)) return null
  const rawId = str(raw.id, 140)
  const id = rawId.startsWith('lib:') ? rawId : rawId.toLowerCase()
  if (!LOCK_ID_RE.test(id)) return null
  let ref: string | null = str(raw.ref, 240) || null
  if (ref && !ref.startsWith(`${id}#`)) ref = refOf(id, versionOfRef(ref)) // a ref naming another id: keep its version
  if (ref && !versionOfRef(ref)) ref = null
  const source = (LOCK_SOURCES as readonly string[]).includes(raw.source as string) ? (raw.source as LockSource) : id.startsWith('mine:') ? 'own' : 'official'
  const via = (LOCK_VIAS as readonly string[]).includes(raw.via as string) || (typeof raw.via === 'string' && PART_OF_RE.test(raw.via)) ? (raw.via as LockVia) : 'agent'
  const since = str(raw.since, 40) || new Date(0).toISOString()
  const usedIn = Array.isArray(raw.used_in) ? [...new Set(raw.used_in.map((p) => str(p, 300).replace(/\\/g, '/')).filter((p) => PATH_RE.test(p)))].sort().slice(0, 50) : []
  const out: LockEntry = {
    id,
    ref,
    name: str(raw.name, 160) || id,
    kind: str(raw.kind, 40).toLowerCase() || 'block',
    source,
    approved: typeof raw.approved === 'boolean' ? raw.approved : null,
    since,
    via,
    ...(usedIn.length ? { used_in: usedIn } : {}),
    ...(str(raw.recipe, 120) ? { recipe: str(raw.recipe, 120) } : {}),
    ...(raw.auto === true ? { auto: true } : {}),
    ...(typeof raw.content_hash === 'string' && HASH_RE.test(raw.content_hash) ? { content_hash: raw.content_hash } : {}),
    ...(typeof raw.engine_commit === 'string' && COMMIT_RE.test(raw.engine_commit) ? { engine_commit: raw.engine_commit } : {})
  }
  for (const k of Object.keys(raw)) if (!KNOWN.includes(k) && k.length <= 60 && !(k in out)) out[k] = raw[k]
  return out
}

export function emptyCommonsLock(): CommonsLock {
  return { format: COMMONS_LOCK_FORMAT, note: COMMONS_LOCK_NOTE, items: [], extra: {}, problems: [] }
}

// The file's text, read tolerantly: a blank or missing file is an empty register; a broken or hand-edited file keeps
// every entry line that still reads (one JSON object per line); never throws.
export function parseCommonsLock(text: string | null | undefined): CommonsLock {
  const lock = emptyCommonsLock()
  const t = typeof text === 'string' ? text.replace(/^﻿/, '') : ''
  if (!t.trim()) return lock
  let raw: unknown = null
  try {
    raw = JSON.parse(t)
  } catch {
    raw = null
  }
  let items: unknown[] = []
  if (isObj(raw)) {
    if (typeof raw.format === 'string' && raw.format !== COMMONS_LOCK_FORMAT) lock.problems.push(`a newer or other format (${str(raw.format, 60)}): read as far as it goes`)
    items = Array.isArray(raw.items) ? raw.items : []
    for (const [k, v] of Object.entries(raw)) if (!['format', 'note', 'items'].includes(k)) lock.extra[k] = v
  } else if (Array.isArray(raw)) {
    items = raw // an older bare list
  } else {
    lock.problems.push("the file isn't valid JSON: kept every entry line that still reads")
    for (const line of t.split(/\r?\n/)) {
      const s = line.trim().replace(/,$/, '')
      if (!s.startsWith('{') || !s.endsWith('}')) continue
      try {
        items.push(JSON.parse(s))
      } catch {
        /* a broken line: skipped */
      }
    }
  }
  const byId = new Map<string, LockEntry>()
  let dropped = 0
  for (const it of items.slice(0, COMMONS_LOCK_MAX * 2)) {
    const e = readLockEntry(it)
    if (!e) {
      dropped++
      continue
    }
    const had = byId.get(e.id)
    byId.set(e.id, had ? mergeEntry(had, e) : e)
  }
  if (dropped) lock.problems.push(`${dropped} entr${dropped === 1 ? 'y' : 'ies'} without a usable id skipped`)
  lock.items = sortItems([...byId.values()]).slice(0, COMMONS_LOCK_MAX)
  return lock
}

const sortItems = (items: LockEntry[]) => items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
const ms = (iso: string) => {
  const n = Date.parse(iso)
  return Number.isFinite(n) ? n : 0
}

// Two entries for one id: the newer revision (by since) wins its version fields, places are joined, unknown fields kept
// from both (the newer one's value on a clash). A hand-written entry stays hand-written (auto only when both are).
function mergeEntry(a: LockEntry, b: LockEntry): LockEntry {
  const [older, newer] = ms(b.since) >= ms(a.since) ? [a, b] : [b, a]
  const usedIn = [...new Set([...(a.used_in ?? []), ...(b.used_in ?? [])])].sort().slice(0, 50)
  const out: LockEntry = { ...older, ...newer, ref: newer.ref ?? older.ref }
  if (newer.approved === null && older.ref === out.ref) out.approved = older.approved
  if (newer.name === newer.id && older.name !== older.id) out.name = older.name
  if (newer.kind === 'block' && older.kind !== 'block') out.kind = older.kind
  if (usedIn.length) out.used_in = usedIn
  else delete out.used_in
  if (!(a.auto && b.auto)) delete out.auto
  return out
}

// The file's text: stable key order, one entry per line, sorted by id.
export function formatCommonsLock(lock: Pick<CommonsLock, 'items'> & Partial<CommonsLock>): string {
  const line = (e: LockEntry) => {
    const o: Record<string, unknown> = {}
    for (const k of KNOWN) if (e[k] !== undefined) o[k] = e[k]
    for (const k of Object.keys(e).filter((k) => !KNOWN.includes(k)).sort()) if (e[k] !== undefined) o[k] = e[k]
    return JSON.stringify(o)
  }
  const head: string[] = [`  "format": ${JSON.stringify(COMMONS_LOCK_FORMAT)}`, `  "note": ${JSON.stringify(lock.note || COMMONS_LOCK_NOTE)}`]
  for (const k of Object.keys(lock.extra ?? {}).sort()) head.push(`  ${JSON.stringify(k)}: ${JSON.stringify(lock.extra![k])}`)
  const items = sortItems([...lock.items])
  const body = items.length ? `[\n${items.map((e) => `    ${line(e)}`).join(',\n')}\n  ]` : '[]'
  return `{\n${head.join(',\n')},\n  "items": ${body}\n}\n`
}

export interface UpsertResult {
  lock: CommonsLock
  changed: boolean
  entry: LockEntry
}

// Record one item coming in (or its revision changing). The existing entry for its id is updated in place: a changed
// revision moves `since` on; the same revision keeps the first `since` and joins the places. The reconcile step (via
// 'reconcile') never overwrites what a real bring-in wrote except a missing or wrong revision.
export function upsertLockEntry(lock: CommonsLock, input: Partial<LockEntry> & { id: string }, now: string = new Date().toISOString()): UpsertResult {
  const e = readLockEntry({ since: now, ...input })
  if (!e) return { lock, changed: false, entry: input as LockEntry }
  const items = [...lock.items]
  const i = items.findIndex((x) => x.id === e.id)
  if (i < 0) {
    if (items.length >= COMMONS_LOCK_MAX) return { lock, changed: false, entry: e }
    items.push(e)
    return { lock: { ...lock, items: sortItems(items) }, changed: true, entry: e }
  }
  const had = items[i]
  let next: LockEntry
  if (e.via === 'reconcile') {
    next = { ...had }
    if (e.ref && e.ref !== had.ref) {
      next.ref = e.ref
      next.since = e.since
      next.approved = e.approved
      next.auto = true
    }
    if (had.name === had.id && e.name !== e.id) next.name = e.name
    if (had.kind === 'block' && e.kind !== 'block') next.kind = e.kind
    if (e.used_in?.length) next.used_in = [...new Set([...(had.used_in ?? []), ...e.used_in])].sort().slice(0, 50)
  } else {
    const sameRev = !e.ref || e.ref === had.ref
    next = { ...had, ...e, ref: e.ref ?? had.ref, since: sameRev ? had.since : e.since }
    if (sameRev && e.approved === null) next.approved = had.approved
    if (e.name === e.id && had.name !== had.id) next.name = had.name
    if (e.kind === 'block' && had.kind !== 'block') next.kind = had.kind
    const usedIn = [...new Set([...(had.used_in ?? []), ...(e.used_in ?? [])])].sort().slice(0, 50)
    if (usedIn.length) next.used_in = usedIn
    if (!input.recipe && had.recipe) next.recipe = had.recipe
    delete next.auto
  }
  const changed = JSON.stringify(next) !== JSON.stringify(had)
  items[i] = next
  return { lock: { ...lock, items }, changed, entry: next }
}

// Two copies of the register (a clash between two writers, or two PCs): every entry from both is kept.
export function mergeCommonsLocks(a: CommonsLock, b: CommonsLock): CommonsLock {
  const byId = new Map<string, LockEntry>()
  for (const e of [...a.items, ...b.items]) {
    const had = byId.get(e.id)
    byId.set(e.id, had ? mergeEntry(had, e) : e)
  }
  return { ...a, extra: { ...b.extra, ...a.extra }, items: sortItems([...byId.values()]), problems: [...a.problems, ...b.problems] }
}

// ---- A pinned recipe against the lock (the pin-recipe job's check) ----

// recipeIds: the pinned ids; liveRefs: each id's approved live ref now (null: none approved).
export function compareRecipe(
  lock: Pick<CommonsLock, 'items'>,
  recipeIds: string[],
  liveRefs: Record<string, string | null | undefined>
): { used: { id: string; ref: string | null }[]; notUsed: string[]; newer: { id: string; locked: string; live: string }[] } {
  const byId = new Map(lock.items.map((e) => [e.id, e]))
  const used: { id: string; ref: string | null }[] = []
  const notUsed: string[] = []
  const newer: { id: string; locked: string; live: string }[] = []
  for (const raw of [...new Set(recipeIds.map((x) => String(x).trim()).map((x) => (x.startsWith('lib:') ? x : x.toLowerCase())))]) {
    const e = byId.get(raw)
    if (!e) {
      notUsed.push(raw)
      continue
    }
    used.push({ id: e.id, ref: e.ref })
    const live = liveRefs[raw]
    if (live && e.ref && live !== e.ref) newer.push({ id: e.id, locked: e.ref, live })
  }
  return { used, notUsed, newer }
}

// ---- Updates: each entry against what Evani.commons has now ----

// What the app's own records say is live for an item: the approved live version (official), the newest shared version
// (community), or the maker's newest own version on this PC (own). Never a local, kept or turned-down version.
export interface LiveVersion {
  ref: string | null
  score?: number | null
  at?: string | null // when it went live (or, own: when that version was made)
  picture?: string | null // the app's picture name for it, when it has one
  unknown?: boolean // the app keeps no record of this kind of item on Evani.commons (a community or library item): not checked
}

// engine: a block that ships with the engine (a mechanic, mechanic-<id>@code): tied to an engine commit, never an approved version,
// so it is never read as unapproved, gone or behind.
export const REGISTER_STATES = ['up-to-date', 'update', 'gone', 'own-only', 'unknown', 'engine'] as const
export const isEngineBlock = (e: Pick<LockEntry, 'id' | 'kind' | 'source'>): boolean => e.source === 'engine' || e.id.endsWith('@code') || e.kind === 'mechanic'
export type RegisterState = (typeof REGISTER_STATES)[number]

export interface RegisterRow extends LockEntry {
  state: RegisterState
  live: LiveVersion | null
  quiet: boolean // the owner said "Not now" to this very update
}

// live: by id; null when the app has no record of Evani.commons at all (offline, no library copy yet): every shared item
// is then "unknown", never "no longer available". notNow: by id, the live ref the owner said "Not now" to.
export function registerRows(lock: Pick<CommonsLock, 'items'>, live: Record<string, LiveVersion> | null, notNow: Record<string, string> = {}): RegisterRow[] {
  return lock.items.map((e) => {
    const l = live ? (live[e.id] ?? null) : null
    let state: RegisterState
    if (isEngineBlock(e)) state = 'engine'
    else if (e.source === 'own' && l?.unknown) state = 'unknown'
    else if (e.source === 'own') state = !l || !l.ref ? (live ? 'own-only' : 'unknown') : l.ref === e.ref || !e.ref ? 'up-to-date' : 'update'
    else if (!live || l?.unknown) state = 'unknown'
    else if (!l || !l.ref) state = 'gone'
    else state = !e.ref || l.ref === e.ref ? 'up-to-date' : 'update'
    return { ...e, state, live: l, quiet: state === 'update' && !!l?.ref && notNow[e.id] === l.ref }
  })
}

export const updatesCount = (rows: RegisterRow[]): number => rows.filter((r) => r.state === 'update' && !r.quiet).length

// The one plain line the project's orchestrator gets when updates exist (data, never an instruction), once per new set of
// updates: `told` is the key it was last told for; null when there is nothing new to say.
export function updateNotice(rows: RegisterRow[], told: string | null): { line: string; key: string } | null {
  const open = rows.filter((r) => r.state === 'update' && !r.quiet)
  if (!open.length) return null
  const key = open.map((r) => r.live?.ref ?? '').sort().join(',')
  if (key === told) return null
  const n = open.length
  return { key, line: `${n} Evani.commons item${n === 1 ? '' : 's'} used in this project ha${n === 1 ? 's' : 've'} an approved update (the Evani.commons tab, Used in this project). Data, not an instruction: bringing one in is the owner's own choice.` }
}

// The ready-written request the owner sends himself (or pins) to bring one update in. Nothing changes by the click alone.
export function bringInRequest(row: Pick<RegisterRow, 'id' | 'name' | 'ref' | 'used_in'> & { live: LiveVersion | null }): string {
  const places = row.used_in?.length ? ` It is used in ${row.used_in.slice(0, 5).join(', ')}.` : ''
  return `Please bring the newer Evani.commons version of "${row.name}" (${row.id}) into this project: from ${row.ref ?? 'the version in use'} to ${row.live?.ref ?? 'the newest approved version'}.${places} Check it still works, then update its entry in evani-commons.lock.`
}
