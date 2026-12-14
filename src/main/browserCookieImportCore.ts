// The web tabs' sign-ins carried over from the Electron app, with no Electron
// in it (tests/browserCookieImport.test.mjs; the app side is browserCookieImport.ts).
//
// At the switch-over to the Rust app, rust-shell/scripts/browserCookies.mjs
// reads the Electron app's cookie files (the Browser tab's, the X tab's, the
// Evani tab's, the usage-reset windows', App Studio's) and leaves ONE file,
// <data>/import/browser-cookies.v10, encrypted with the app's safeStorage key:
//   { version: 1, made, partitions: { "persist:<name>": [cookies.set details...] } }
// On the Rust app's next start this sets each cookie in its partition's own
// store, then keeps the file a week as browser-cookies.done-<ms>.v10 (renamed
// BEFORE the import starts, so it never runs twice, even after a crash).
//
// Why keep it a week rather than delete it at once: an import that went wrong
// (a WebView2 that refused cookies) can be run again by renaming it back, and
// the file is no easier to read than the app's other secrets: the same key
// (Local State's, locked to this Windows account) opens both, and the same
// account can read the cookie stores themselves. Counts are logged, never values.

import fs from 'node:fs'
import path from 'node:path'

export const IMPORT_FILE = 'browser-cookies.v10'
export const KEEP_DONE_MS = 7 * 24 * 60 * 60 * 1000
const DONE_RE = /^browser-cookies\.done-(\d{10,16})\.v10$/

export const doneName = (now: number): string => `browser-cookies.done-${Math.trunc(now)}.v10`

// Kept files from imports more than a week old (by the time in their names).
export function oldDoneFiles(names: string[], now: number): string[] {
  return names.filter((n) => {
    const m = DONE_RE.exec(n)
    return !!m && now - Number(m[1]) > KEEP_DONE_MS
  })
}

// ---- The file's contents ----

export type SameSite = 'no_restriction' | 'lax' | 'strict' | 'unspecified'

// Electron's cookies.set details (the Rust shim takes the same).
export interface CookieDetails {
  url: string
  name: string
  value: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  expirationDate?: number
  sameSite?: SameSite
}

const SAME_SITE: SameSite[] = ['no_restriction', 'lax', 'strict', 'unspecified']
const PARTITION_RE = /^persist:[A-Za-z0-9._~-]{1,160}$/
const MAX_COOKIES = 50_000

function cleanDetails(raw: unknown): CookieDetails | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Record<string, unknown>
  const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
  if (!str(d.url, 4096) || !/^https?:\/\/[^/\s]+\//.test(d.url)) return null
  if (!str(d.name, 4096) || !str(d.value, 8192)) return null
  const out: CookieDetails = { url: d.url, name: d.name, value: d.value }
  if (d.domain !== undefined) {
    if (!str(d.domain, 1024) || !d.domain) return null
    out.domain = d.domain
  }
  if (d.path !== undefined) {
    if (!str(d.path, 4096) || !d.path.startsWith('/')) return null
    out.path = d.path
  }
  if (d.secure !== undefined) out.secure = d.secure === true
  if (d.httpOnly !== undefined) out.httpOnly = d.httpOnly === true
  if (d.expirationDate !== undefined) {
    if (typeof d.expirationDate !== 'number' || !Number.isFinite(d.expirationDate) || d.expirationDate <= 0) return null
    out.expirationDate = d.expirationDate
  }
  if (d.sameSite !== undefined) {
    if (!SAME_SITE.includes(d.sameSite as SameSite)) return null
    out.sameSite = d.sameSite as SameSite
  }
  return out
}

export interface ParsedImport {
  partitions: Array<[string, CookieDetails[]]>
  bad: number // cookies (or partitions' worth) left out as malformed
}

// The decrypted JSON -> the partitions and their cookies. Throws when it isn't
// the import file at all; leaves out single bad entries and counts them.
export function parseImport(text: string, nowSec = Date.now() / 1000): ParsedImport {
  const j = JSON.parse(text) as { version?: unknown; partitions?: unknown }
  if (!j || typeof j !== 'object' || j.version !== 1 || !j.partitions || typeof j.partitions !== 'object' || Array.isArray(j.partitions)) {
    throw new Error('not a version 1 cookie import')
  }
  const partitions: Array<[string, CookieDetails[]]> = []
  let bad = 0
  let total = 0
  for (const [name, list] of Object.entries(j.partitions as Record<string, unknown>)) {
    if (!PARTITION_RE.test(name) || !Array.isArray(list)) {
      bad += Array.isArray(list) ? list.length : 1
      continue
    }
    const good: CookieDetails[] = []
    for (const raw of list) {
      const d = total < MAX_COOKIES ? cleanDetails(raw) : null
      // Expired since the export (the file waited for the next start): left out too.
      if (!d || (d.expirationDate !== undefined && d.expirationDate <= nowSec)) {
        bad++
        continue
      }
      good.push(d)
      total++
    }
    if (good.length) partitions.push([name, good])
  }
  return { partitions, bad }
}

// ---- Setting them ----

export interface ImportCounts {
  set: number
  failed: number
  byPartition: Record<string, { set: number; failed: number }>
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined
  return Promise.race([p, new Promise<T>((_, reject) => (t = setTimeout(() => reject(new Error('timed out')), ms)))]).finally(() => clearTimeout(t))
}

// Opens a hidden page in a partition for the time its cookies are set; gives
// back what closes it. The Rust shell sets cookies through a page of that
// partition's profile, and when none is open it makes and closes one of its
// own for every call, which crashed the shell (seen 2026-10-13, guests.rs
// on_profile); with this page open it uses that one.
export type Hold = (partition: string) => Promise<() => void>

// One partition's cookies one after another, a few partitions at a time. A
// cookie that fails is tried once more, then counted; the rest carry on. A
// partition whose page can't be opened is counted as failed, not set.
export async function setAll(
  partitions: Array<[string, CookieDetails[]]>,
  set: (partition: string, details: CookieDetails) => Promise<unknown>,
  { parallel = 2, timeoutMs = 20_000, retryMs = 1500, hold }: { parallel?: number; timeoutMs?: number; retryMs?: number; hold?: Hold } = {}
): Promise<ImportCounts> {
  const counts: ImportCounts = { set: 0, failed: 0, byPartition: {} }
  const queue = [...partitions]
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [partition, list] = next
      const mine = (counts.byPartition[partition] = { set: 0, failed: 0 })
      let release: (() => void) | null = null
      if (hold) {
        release = await withTimeout(hold(partition), timeoutMs).catch(() => null)
        if (!release) {
          mine.failed = list.length
          counts.failed += list.length
          continue
        }
      }
      try {
        await setList(partition, list, mine)
      } finally {
        try {
          release?.()
        } catch {}
      }
      counts.set += mine.set
      counts.failed += mine.failed
    }
  }
  const setList = async (partition: string, list: CookieDetails[], mine: { set: number; failed: number }): Promise<void> => {
    for (const d of list) {
      let ok = false
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        if (attempt) await sleep(retryMs)
        ok = await withTimeout(set(partition, d), timeoutMs).then(
          () => true,
          () => false
        )
      }
      if (ok) mine.set++
      else mine.failed++
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(parallel, queue.length)) }, worker))
  return counts
}

// ---- The whole import ----

export interface ImportDeps {
  dir: string // <userData>/import
  decrypt: (blob: Buffer) => string // safeStorage.decryptString
  set: (partition: string, details: CookieDetails) => Promise<unknown>
  log: (line: string) => void
  hold?: Hold // the Rust app: a hidden page per partition while its cookies are set
  now?: number
  parallel?: number
  timeoutMs?: number
  retryMs?: number
}

export type ImportOutcome =
  | { state: 'none' }
  | { state: 'unclaimed'; error: string }
  | { state: 'unreadable'; kept: string }
  | { state: 'done'; kept: string; partitions: number; bad: number; counts: ImportCounts }

export async function runCookieImport(deps: ImportDeps): Promise<ImportOutcome> {
  const now = deps.now ?? Date.now()
  // A week's old kept files go first.
  let names: string[] = []
  try {
    names = fs.readdirSync(deps.dir)
  } catch {
    return { state: 'none' }
  }
  for (const old of oldDoneFiles(names, now)) {
    try {
      fs.rmSync(path.join(deps.dir, old), { force: true })
    } catch {}
  }
  if (!names.includes(IMPORT_FILE)) return { state: 'none' }
  // Claimed by its new name first: this file is never imported twice.
  const kept = doneName(now)
  try {
    fs.renameSync(path.join(deps.dir, IMPORT_FILE), path.join(deps.dir, kept))
  } catch (e) {
    deps.log(`[cookie import] couldn't claim the file, so nothing was imported: ${(e as Error).message}`)
    return { state: 'unclaimed', error: (e as Error).message }
  }
  let parsed: ParsedImport
  try {
    parsed = parseImport(deps.decrypt(fs.readFileSync(path.join(deps.dir, kept))), now / 1000)
  } catch {
    deps.log(`[cookie import] the file couldn't be opened (another key, or damaged); kept as ${kept}, nothing imported`)
    return { state: 'unreadable', kept }
  }
  const counts = await setAll(parsed.partitions, deps.set, { parallel: deps.parallel, timeoutMs: deps.timeoutMs, retryMs: deps.retryMs, hold: deps.hold })
  const each = Object.entries(counts.byPartition)
    .map(([p, c]) => `${p} ${c.set}${c.failed ? ` (${c.failed} failed)` : ''}`)
    .join(', ')
  deps.log(
    `[cookie import] ${counts.set} cookies set in ${parsed.partitions.length} partitions, ${counts.failed} failed, ${parsed.bad} left out` +
      (each ? `: ${each}` : '') +
      `; the file is kept a week as ${kept}`
  )
  return { state: 'done', kept, partitions: parsed.partitions.length, bad: parsed.bad, counts }
}
