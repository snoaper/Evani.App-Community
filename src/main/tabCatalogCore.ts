// The optional tabs catalog in the running app, without Electron (src/main/tabCatalog.ts wires it):
//   askServer      Install asks the Evani server which of the app's own optional tabs are offered
//                  (GET /v1/public/tab-catalog; platform/protocol/tabCatalog.ts). Only ids are read.
//                  No answer, an error or an older server without the route: the app's own copy.
//   installDecision  install from the server's answer, or from the app's copy when offline; refused
//                  only when the server answered and doesn't offer the tab.
//   readXUsage, readLiveUsage   the one-time upgrade check's signs that the X account / Live Stream tab was used.
// The tab's code always ships in the app, so nothing downloaded ever runs. tests/tabCatalog.test.mjs.

import fs from 'node:fs'
import path from 'node:path'
import { TAB_CATALOG_PATH, offeredTabIds, type LiveUsageFacts, type XUsageFacts } from '../shared/tabCatalog'

export type FetchLike = (url: string, init?: { method?: string; redirect?: 'manual'; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ status: number; text(): Promise<string> }>

export type ServerAnswer = { offered: string[] } | { offline: string }

export const CATALOG_TIMEOUT_MS = 5000

// Ask the server once. Never throws: any trouble is "offline" with a plain reason.
export async function askServer(o: { base: string | null; fetch: FetchLike; timeoutMs?: number; signal?: AbortSignal }): Promise<ServerAnswer> {
  if (!o.base) return { offline: 'no Evani server is set up' }
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? CATALOG_TIMEOUT_MS)
  const stop = () => ctl.abort()
  o.signal?.addEventListener('abort', stop, { once: true })
  try {
    const res = await o.fetch(`${o.base.replace(/\/+$/, '')}${TAB_CATALOG_PATH}`, { method: 'GET', redirect: 'manual', signal: ctl.signal, headers: { accept: 'application/json' } })
    if (res.status !== 200) return { offline: `the server answered ${res.status}` }
    const body = await res.text()
    if (body.length > 64 * 1024) return { offline: 'the server’s answer was too long' }
    let raw: unknown
    try {
      raw = JSON.parse(body)
    } catch {
      return { offline: 'the server’s answer couldn’t be read' }
    }
    const offered = offeredTabIds(raw)
    return offered ? { offered } : { offline: 'the server’s answer wasn’t a catalog' }
  } catch (e) {
    return { offline: ctl.signal.aborted ? 'the server didn’t answer in time' : String((e as Error)?.message ?? e).slice(0, 200) }
  } finally {
    clearTimeout(timer)
    o.signal?.removeEventListener('abort', stop)
  }
}

export type InstallDecision = { ok: true; source: 'server' | 'built-in' } | { ok: false; why: string }

export function installDecision(tab: string, answer: ServerAnswer): InstallDecision {
  if ('offline' in answer) return { ok: true, source: 'built-in' }
  if (answer.offered.includes(tab)) return { ok: true, source: 'server' }
  return { ok: false, why: 'Evani isn’t offering this tab right now. Nothing was installed.' }
}

const nonEmptyDir = (dir: string): boolean => {
  try {
    return fs.readdirSync(dir).some((n) => !n.startsWith('.'))
  } catch {
    return false
  }
}
const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// What's on disk (the app's data folder), in the key vault (by name only; nothing is read out) and in
// the projects that says the Live Stream tab was used. Reads only; never writes or deletes.
export function readLiveUsage(o: {
  userData: string
  projects: readonly { id: string; shownTabs?: readonly string[] }[]
  vaultNames: readonly string[] // names of the key vault's entries (not their values)
  signInNames: readonly { name: string; words: string }[] // Live Stream's own entries in the vault, and what to call each
  toursSeen?: unknown
}): LiveUsageFacts {
  const dir = path.join(o.userData, 'live-studio')
  let saved = 0
  let channel = false
  try {
    for (const n of fs.readdirSync(dir)) {
      if (n === 'youtube.json') channel = !!(readJson(path.join(dir, n)) as { channel?: unknown } | null)?.channel
      else if (/^[\w-]{1,100}\.json$/.test(n) && readJson(path.join(dir, n))) saved++
    }
  } catch {
    // No studio folder: the tab never saved anything.
  }
  // Live Stream keeps its sign-ins in the key vault, or (after it first runs once updated) in its own
  // encrypted file live-studio/secrets.bin: either way the sign-in is "kept". Only whether it exists is read.
  const keptSignIns = o.signInNames.filter((s) => o.vaultNames.includes(s.name)).map((s) => s.words)
  try {
    if (fs.statSync(path.join(dir, 'secrets.bin')).size > 0) keptSignIns.push('YouTube sign-in')
  } catch {
    // No such file.
  }
  const seen = o.toursSeen && typeof o.toursSeen === 'object' ? (o.toursSeen as Record<string, unknown>)['tabcard:live'] : null
  return {
    savedStudios: saved,
    youtubeChannel: channel,
    keptSignIns: [...new Set(keptSignIns)],
    projectsShowingLive: o.projects.filter((p) => Array.isArray(p.shownTabs) && p.shownTabs.includes('live')).map((p) => p.id),
    tabCardClosed: !!seen && typeof seen === 'object'
  }
}

// What's on disk (the app's data folder) and in the projects that says the X tab was used.
export function readXUsage(o: { userData: string; projects: readonly { id: string; shownTabs?: readonly string[] }[] }): XUsageFacts {
  const xWeb = path.join(o.userData, 'x-web')
  const xShare = path.join(o.userData, 'x-share')
  const config = readJson(path.join(xShare, 'config.json')) as { accounts?: unknown } | null
  const accounts = config && typeof config === 'object' && config.accounts && typeof config.accounts === 'object' ? Object.keys(config.accounts as object) : []
  let drafts = 0
  try {
    drafts = fs.readdirSync(path.join(xShare, 'drafts')).filter((n) => n.endsWith('.json')).length
  } catch {
    drafts = 0
  }
  const history = readJson(path.join(xShare, 'history.json'))
  return {
    projectsShowingX: o.projects.filter((p) => Array.isArray(p.shownTabs) && p.shownTabs.includes('x')).map((p) => p.id),
    xWebProjects: o.projects.filter((p) => /^[\w-]{1,100}$/.test(p.id) && nonEmptyDir(path.join(xWeb, p.id))).map((p) => p.id),
    xShareSignedIn: accounts.length > 0,
    xShareDrafts: drafts,
    xShareHistory: Array.isArray(history) ? history.length > 0 : !!history && typeof history === 'object' && Object.keys(history as object).length > 0
  }
}
