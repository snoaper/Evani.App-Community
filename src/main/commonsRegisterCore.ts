// The project's Evani.commons register on disk (Bible TOOL-43; the format and its comparing: src/shared/commonsLock.ts;
// docs/evani-commons.md "The project's register"). No Electron here (wired in commonsRegister.ts).
//
//   recordUse(projectDir, entry)    a route the app controls brought an item in (evani_download/evani_fork, an own item's
//                                   reference copied in): its entry is written or updated at once.
//   reconcile(projectDir, live)     the cheap check (the register view opening, a helper's end): what the project holds
//                                   from Evani.commons that the register misses, or holds at another revision, is added or
//                                   corrected and marked auto. Its sources, all files already in the project:
//                                     - the engine's own record of folded and imported blocks (catalog/procedural/commons.json
//                                       `local`, written by `commons fold` / `commons import`);
//                                     - Evani.commons downloads (evani/commons/<asset>/<style>/<hash12>, the tab's Download);
//                                     - own items' reference copies (.evani/commons/mine/<id>/<style>/reference-<sha12>.*);
//                                     - an agent's stray recipe.lock (the same format, at the root or one folder down).
//   liveVersions(lock, sources)     what Evani.commons has now, from the app's own records only (the live library copy kept
//                                   by commonsLiveCore.ts, My items): no website call, no key, no login.
//
// Writes are read-merge-write (the file as it is on disk just before the write is merged in, so two writers never lose an
// entry), atomic (a temp file renamed over), and only when something changed. A project with nothing from Evani.commons
// gets no file. The register is a record only: nothing here downloads, updates, uploads or changes an item.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'
import { publishedFromCatalogue } from './commonsAssetStateCore'
import {
  bringInRequest,
  COMMONS_LOCK_FILE,
  formatCommonsLock,
  mergeCommonsLocks,
  parseCommonsLock,
  refOf,
  registerRows,
  updateNotice,
  updatesCount,
  upsertLockEntry,
  type CommonsLock,
  type LiveVersion,
  type LockEntry
} from '../shared/commonsLock'

export const ENGINE_LOCAL_FILE = ['catalog', 'procedural', 'commons.json'] as const
export const OWN_COPIES_DIR = ['.evani', 'commons', 'mine'] as const
export const DOWNLOADS_DIR = ['evani', 'commons'] as const
export const STRAY_LOCK = 'recipe.lock'

const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x)

export const registerFileOf = (projectDir: string): string => path.join(projectDir, COMMONS_LOCK_FILE)

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

export function readRegister(projectDir: string): CommonsLock {
  return parseCommonsLock(readText(registerFileOf(projectDir)))
}

// Writes the register, merged with what is on disk now (another writer's entries are kept).
function save(projectDir: string, next: CommonsLock, base: string | null): boolean {
  const file = registerFileOf(projectDir)
  const now = readText(file)
  const merged = now !== base && now !== null ? mergeCommonsLocks(next, parseCommonsLock(now)) : next
  const text = formatCommonsLock(merged)
  if (text === now) return false
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, text)
  atomicRenameSync(tmp, file)
  return true
}

// One item brought in: its entry written or updated now. Never throws (a register that can't be written is logged, the
// bring-in itself stands).
export function recordUse(projectDir: string, input: Partial<LockEntry> & { id: string }, now = new Date().toISOString(), log?: (l: string) => void): LockEntry | null {
  try {
    const base = readText(registerFileOf(projectDir))
    const r = upsertLockEntry(parseCommonsLock(base), input, now)
    if (r.changed) save(projectDir, r.lock, base)
    return r.entry
  } catch (e) {
    log?.(`[commons-register] couldn't record ${input.id}: ${(e as Error)?.message ?? e}`)
    return null
  }
}

// ---- What the project holds from Evani.commons, found in its own files ----

export function foundInProject(projectDir: string, published?: Map<string, { published: { version_id: string } }>): (Partial<LockEntry> & { id: string })[] {
  const out: (Partial<LockEntry> & { id: string })[] = []
  // The engine's record of folded and imported blocks.
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(projectDir, ...ENGINE_LOCAL_FILE), 'utf8'))
    const local = isObj(raw) && isObj(raw.local) ? raw.local : {}
    for (const [block, v] of Object.entries(local).slice(0, 2000)) {
      if (!isObj(v) || typeof v.version !== 'string') continue
      const live = published?.get(block)?.published.version_id
      out.push({
        id: block,
        ref: refOf(block, v.version),
        source: 'official',
        approved: live ? live === v.version : null,
        via: v.source === 'import' ? 'download' : 'fold',
        kind: typeof v.kind === 'string' ? v.kind : undefined,
        ...(typeof v.at === 'string' ? { since: v.at } : {}),
        used_in: [ENGINE_LOCAL_FILE.join('/')]
      })
    }
  } catch {
    /* no engine record in this project */
  }
  // Evani.commons downloads: the newest folder of each block (by its time on disk) is the revision in use.
  const dl = path.join(projectDir, ...DOWNLOADS_DIR)
  for (const asset of safeList(dl)) {
    for (const style of safeList(path.join(dl, asset))) {
      const id = `${asset}@${style}`
      const versions = safeList(path.join(dl, asset, style))
        .filter((v) => /^[0-9a-f]{12}$/.test(v))
        .map((v) => ({ v, at: mtimeOf(path.join(dl, asset, style, v)) }))
        .sort((a, b) => b.at - a.at)
      if (!versions.length) continue
      const v = versions[0].v
      const live = published?.get(id)?.published.version_id
      out.push({ id, ref: refOf(id, v), source: 'official', approved: live === v ? true : null, via: 'download', used_in: [[...DOWNLOADS_DIR, asset, style, v].join('/')] })
    }
  }
  // Own items' reference copies.
  const mine = path.join(projectDir, ...OWN_COPIES_DIR)
  for (const id of safeList(mine)) {
    for (const style of safeList(path.join(mine, id))) {
      const refs = safeList(path.join(mine, id, style))
        .map((f) => /^reference-([0-9a-f]{12})\.(png|jpe?g|webp)$/.exec(f))
        .filter((m): m is RegExpExecArray => !!m)
      for (const m of refs) out.push({ id: `mine:${id}@${style}`, ref: refOf(`mine:${id}@${style}`, m[1]), source: 'own', approved: null, via: 'download', used_in: [[...OWN_COPIES_DIR, id, style, m[0]].join('/')] })
    }
  }
  // A stray recipe.lock an agent wrote (the same format): its entries are folded into the one register.
  for (const rel of [STRAY_LOCK, ...safeList(projectDir).filter((d) => !d.startsWith('.') && d !== 'node_modules').slice(0, 60).map((d) => `${d}/${STRAY_LOCK}`)]) {
    const text = readText(path.join(projectDir, ...rel.split('/')))
    if (text === null) continue
    for (const e of parseCommonsLock(text).items) out.push({ ...e, used_in: [...(e.used_in ?? []), rel] })
  }
  return out
}

function mtimeOf(p: string): number {
  try {
    return fs.statSync(p).mtimeMs
  } catch {
    return 0
  }
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir).slice(0, 500)
  } catch {
    return []
  }
}

// The reconcile step: adds what is missing, corrects a revision, marks what it did with auto. Writes only on a change.
export function reconcile(projectDir: string, catalogueBody?: unknown, now = new Date().toISOString(), log?: (l: string) => void): { added: string[]; corrected: string[] } {
  const added: string[] = []
  const corrected: string[] = []
  try {
    const base = readText(registerFileOf(projectDir))
    let lock = parseCommonsLock(base)
    const published = catalogueBody ? publishedFromCatalogue(catalogueBody) : undefined
    for (const f of foundInProject(projectDir, published)) {
      const had = lock.items.find((e) => e.id === f.id)
      const r = upsertLockEntry(lock, { ...f, via: 'reconcile', ...(had ? {} : { auto: true, via: f.via }) }, now)
      if (!r.changed) continue
      lock = r.lock
      if (!had) {
        const i = lock.items.findIndex((e) => e.id === f.id)
        if (i >= 0) lock.items[i] = { ...lock.items[i], auto: true }
        added.push(f.id)
      } else if (had.ref !== r.entry.ref) corrected.push(f.id)
    }
    if (added.length || corrected.length) save(projectDir, lock, base)
  } catch (e) {
    log?.(`[commons-register] reconcile failed: ${(e as Error)?.message ?? e}`)
  }
  return { added, corrected }
}

// ---- What Evani.commons has now, from the app's own records ----

export interface OwnItemRecord {
  id: string
  name: string
  refs: Record<string, { sha256: string; at: number }>
}

export function liveVersions(lock: Pick<CommonsLock, 'items'>, sources: { catalogueBody?: unknown; myItems?: OwnItemRecord[] }): Record<string, LiveVersion> | null {
  if (!sources.catalogueBody && !sources.myItems) return null
  const published = sources.catalogueBody ? publishedFromCatalogue(sources.catalogueBody) : null
  const mine = new Map((sources.myItems ?? []).map((it) => [it.id, it]))
  const out: Record<string, LiveVersion> = {}
  for (const e of lock.items) {
    if (e.id.startsWith('lib:')) out[e.id] = { ref: null, unknown: true }
    else if (e.source === 'own') {
      const m = /^mine:([a-z0-9][a-z0-9_-]*)(?:@([a-z0-9-]+))?$/.exec(e.id)
      const it = m ? mine.get(m[1]) : undefined
      const r = it ? (m![2] ? it.refs[m![2]] : Object.values(it.refs)[0]) : undefined
      if (!sources.myItems) out[e.id] = { ref: null, unknown: true }
      else if (r) out[e.id] = { ref: refOf(e.id, r.sha256.slice(0, 12)), at: r.at ? new Date(r.at).toISOString() : null }
    } else if (e.source === 'community') out[e.id] = { ref: null, unknown: true } // the app keeps no record of community versions
    else if (!published) out[e.id] = { ref: null, unknown: true }
    else {
      const p = published.get(e.id)
      if (p) out[e.id] = { ref: refOf(e.id, p.published.version_id), score: p.published.server_score, at: p.published.published_at || null }
    }
  }
  return out
}

// ---- The register view for the Evani.commons tab, and the owner's Not now ----

export interface RegisterDeskDeps {
  projectDir(projectId: string): string
  catalogueBody(): unknown // the live library copy on this PC (read only), undefined when there is none
  catalogueAt?(): number | null
  myItems(): OwnItemRecord[] | undefined
  stateFile: string // <userData>/commons-global/register-state.json: { notNow: { [projectId]: { [id]: ref } }, told: { [projectId]: key } }
  now(): number
  log?(line: string): void
}

interface RegisterState {
  notNow: Record<string, Record<string, string>>
  told: Record<string, string>
}

export function createRegisterDesk(d: RegisterDeskDeps) {
  function load(): RegisterState {
    try {
      const o = JSON.parse(fs.readFileSync(d.stateFile, 'utf8'))
      return { notNow: isObj(o?.notNow) ? o.notNow : {}, told: isObj(o?.told) ? o.told : {} }
    } catch {
      return { notNow: {}, told: {} }
    }
  }
  function store(s: RegisterState): void {
    fs.mkdirSync(path.dirname(d.stateFile), { recursive: true })
    const tmp = `${d.stateFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(s))
    atomicRenameSync(tmp, d.stateFile)
  }
  const iso = () => new Date(d.now()).toISOString()

  // The cheap check, then the register with each item's state. `told`: the tab passed on the notice with this key.
  function view(projectId: string, told?: unknown) {
    const dir = d.projectDir(projectId)
    const body = d.catalogueBody()
    const fixed = reconcile(dir, body, iso(), d.log)
    const lock = readRegister(dir)
    const st = load()
    if (typeof told === 'string' && told.length <= 4000 && st.told[projectId] !== told) {
      st.told[projectId] = told
      store(st)
    }
    const rows = registerRows(lock, liveVersions(lock, { catalogueBody: body, myItems: d.myItems() }), st.notNow[projectId] ?? {})
    const notice = updateNotice(rows, st.told[projectId] ?? null)
    return {
      file: COMMONS_LOCK_FILE,
      exists: fs.existsSync(registerFileOf(dir)),
      rows,
      count: updatesCount(rows),
      own: rows.filter((r) => r.source === 'own').length,
      problems: lock.problems,
      reconciled: fixed,
      libraryAt: d.catalogueAt?.() ?? null,
      notice,
      requests: Object.fromEntries(rows.filter((r) => r.state === 'update').map((r) => [r.id, bringInRequest(r)]))
    }
  }

  // The owner's Not now on one update: remembered for that very live revision, so a still newer one shows again.
  function notNow(projectId: string, id: unknown, ref: unknown) {
    if (typeof id !== 'string' || typeof ref !== 'string' || id.length > 200 || ref.length > 300) return { problem: 'Give the item and the update you said Not now to.' }
    const lock = readRegister(d.projectDir(projectId))
    if (!lock.items.some((e) => e.id === id)) return { problem: 'That item isn’t in this project’s register.' }
    const st = load()
    st.notNow[projectId] = { ...(st.notNow[projectId] ?? {}), [id]: ref }
    store(st)
    return { id, ref, quiet: true }
  }

  return { view, notNow, reconcile: (projectId: string) => reconcile(d.projectDir(projectId), d.catalogueBody(), iso(), d.log) }
}
export type RegisterDesk = ReturnType<typeof createRegisterDesk>
