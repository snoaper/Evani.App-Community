// Evani's block list for custom tabs (platform/protocol/tabGallery.ts: readBlocklist, blockedBy).
// Fetched from the configured Evani server's public route (GET /v1/public/tabs-blocklist, no sign-in)
// at launch and every BLOCKLIST_REFRESH_MS, kept in the app data folder (custom-tabs-blocklist.json,
// a private item: dataGuardCore.ts), and applied by the loader (customTabsCore.ts blockedBy): an
// installed tab it names is switched off with Evani's reason, and the user is told once (the custom
// tabs notice). Offline, or an answer that can't be read, keeps the last list. No redirects are
// followed and the answer is read only up to a size cap. Electron-free, so tests can run it.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'
import { readCapped } from './tabInstallGateCore'
import { BLOCKLIST_REFRESH_MS, blockedBy, readBlocklist, type BlockEntry, type BlockMatch, type TabBlocklist } from '../shared/tabGallery'

export const BLOCKLIST_FILE = 'custom-tabs-blocklist.json'
export const BLOCKLIST_PATH = '/v1/public/tabs-blocklist'
const MAX_BLOCKLIST_BYTES = 2 * 1024 * 1024
const FETCH_TIMEOUT_MS = 30_000

export type BlocklistFetch = (url: string, init: { method: 'GET'; redirect: 'manual'; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<Response>

export interface BlocklistDeps {
  dataDir: string
  origin(): string | null // the configured Evani server (evaniPlatform.ts evaniServerOrigin)
  fetch: BlocklistFetch
  changed?(): void // the list changed: the loader scans again and the window is told
  timeoutMs?: number
}

export interface BlocklistRefresh {
  ok: boolean // false: offline or an unreadable answer; the last list is kept
  changed: boolean
  why?: string
}

export function createTabBlocklist(d: BlocklistDeps) {
  const file = path.join(d.dataDir, BLOCKLIST_FILE)
  const keyOf = (l: TabBlocklist | null) => JSON.stringify(l?.entries ?? [])

  function load(): TabBlocklist | null {
    try {
      const st = fs.lstatSync(file)
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_BLOCKLIST_BYTES) return null
      return readBlocklist(JSON.parse(fs.readFileSync(file, 'utf8')))
    } catch {
      return null // none yet, or damaged: the next refresh replaces it
    }
  }

  function save(l: TabBlocklist): void {
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(l), { flag: 'wx' })
      atomicRenameSync(tmp, file)
    } catch {
      // read-only data folder: the list still applies until the app closes
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
      } catch {
        /* left for the next start */
      }
    }
  }

  let list: TabBlocklist | null = load()
  let inflight: Promise<BlocklistRefresh> | null = null
  let timer: ReturnType<typeof setInterval> | null = null

  async function fetchOnce(signal?: AbortSignal): Promise<BlocklistRefresh> {
    const origin = d.origin()
    if (!origin) return { ok: false, changed: false, why: 'No Evani server is set.' }
    const time = AbortSignal.timeout(d.timeoutMs ?? FETCH_TIMEOUT_MS)
    let next: TabBlocklist | null
    try {
      const res = await d.fetch(`${origin.replace(/\/+$/, '')}${BLOCKLIST_PATH}`, {
        method: 'GET',
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, time]) : time,
        headers: { accept: 'application/json' }
      })
      if (res.status !== 200) return { ok: false, changed: false, why: `The Evani server answered ${res.status}.` }
      next = readBlocklist(JSON.parse((await readCapped(res, MAX_BLOCKLIST_BYTES, 'The block list is too big.')).toString('utf8')))
    } catch (e) {
      return { ok: false, changed: false, why: `Offline or unreadable: ${String((e as Error)?.message ?? e).slice(0, 200)}` }
    }
    if (!next) return { ok: false, changed: false, why: 'The block list couldn’t be read.' }
    const changed = keyOf(next) !== keyOf(list)
    list = next
    save(next)
    if (changed) {
      try {
        d.changed?.()
      } catch {
        /* the window reads it next time */
      }
    }
    return { ok: true, changed }
  }

  // One refresh at a time; a second call while one runs gets the same answer.
  function refresh(signal?: AbortSignal): Promise<BlocklistRefresh> {
    inflight ??= fetchOnce(signal).finally(() => {
      inflight = null
    })
    return inflight
  }

  return {
    file,
    refresh,
    // At launch, then every BLOCKLIST_REFRESH_MS (the timer never keeps the app open).
    start(): void {
      if (timer) return
      void refresh()
      timer = setInterval(() => void refresh(), BLOCKLIST_REFRESH_MS)
      ;(timer as { unref?: () => void }).unref?.()
    },
    stop(): void {
      if (timer) clearInterval(timer)
      timer = null
    },
    current: (): TabBlocklist | null => list,
    // Why an installed tab is withdrawn (the loader's blockedBy dep), else null.
    match: (tab: BlockMatch): BlockEntry | null => blockedBy(list, tab)
  }
}
export type TabBlocklistStore = ReturnType<typeof createTabBlocklist>
