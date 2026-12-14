// Evani.commons: Evani.app as the new flow's modules see it (the clean rebuild's steps A-7 to A-10). One small
// interface, so the hand-in and sync can be tested against the website's real handlers on a store in memory, and the
// bridge can wire the signed-in account's client (src/main/evaniPlatformCore.ts) behind it.
//
// A reply is the status and the JSON the website answered. Status 0: it could not be reached (no network, a time-out).
// Nothing here throws for a refusal: the caller reads the status and maps it to a wait or a refusal of its own.

import type { WaitReason } from '../../shared/commonsRecords.ts'

export interface SiteReply {
  status: number
  // The answer's JSON, or null when there was none.
  data: Record<string, any> | null
  etag?: string
}
export interface SiteUpload {
  url: string
  headers: Record<string, string>
}
export interface CommonsSite {
  // A request to the website: "/v1/harness/commons/…" is signed as the signed-in account, "/v1/public/…" is a plain
  // read. `headers`: for a conditional read (if-none-match).
  request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, query?: Record<string, string>, headers?: Record<string, string>): Promise<SiteReply>
  // Puts a file where a started upload said to. True: it went through.
  put(upload: SiteUpload, bytes: Buffer): Promise<boolean>
  // Reads a file the website serves (a package, a reference picture), or null when it is not there.
  download(url: string, maxBytes: number): Promise<Buffer | null>
}

export const OFFLINE_WAIT_MS = 120_000
export const SERVER_WAIT_MS = 300_000
export const LIMIT_WAIT_MS = 3_600_000

export interface SiteWait {
  wait: WaitReason
  until: string
  words: string
}
// A reply that means "not now" as a wait, or null: the website could not be reached (offline), it is busy or broken
// (server), or the account's limit for the day is used up (server, an hour).
export function siteWait(r: SiteReply, now: number, what: string): SiteWait | null {
  const until = (ms: number): string => new Date(now + ms).toISOString()
  const said = typeof r.data?.message === 'string' ? r.data.message.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
  if (r.status === 0) return { wait: 'offline', until: until(OFFLINE_WAIT_MS), words: `Evani.app could not be reached, so ${what} waits` }
  if (r.status === 429) return { wait: 'server', until: until(LIMIT_WAIT_MS), words: `Evani.app says not now, so ${what} waits${said ? `: ${said}` : ''}` }
  // The server resting after unusual traffic (src/shared/serverResting.ts): nothing is lost, it is sent again by itself.
  if (r.status === 503 && r.data?.error === 'resting') return { wait: 'server', until: until(SERVER_WAIT_MS), words: `Evani.app is resting after unusual traffic, so ${what} waits and is sent again by itself` }
  if (r.status >= 500 || r.status === 408 || (r.status === 409 && r.data?.error === 'busy')) return { wait: 'server', until: until(SERVER_WAIT_MS), words: `Evani.app is busy (${r.status}), so ${what} waits` }
  return null
}
// The website's own words for a refusal, as one plain line: its message, or else the reason on the hand-in it answered
// with (a refused finish carries only that, 2026-12-04, Evani.Dev column 196: shown as a bare "(400)").
export const siteWords = (r: SiteReply, fallback: string): string => {
  const plain = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : '')
  return plain(r.data?.message) || plain(r.data?.submission?.reason) || fallback
}
