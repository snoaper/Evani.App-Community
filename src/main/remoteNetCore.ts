// Evani Remote's address rules (docs/remote.md): pure, no Electron and no network, so they can be
// tested on their own. Shared by the home-network listener (remoteLanCore.ts), the hub (remoteHubCore.ts)
// and the hidden test copy's own server on this PC (remoteServer.ts).
// - Plain addresses: "::ffff:127.0.0.1" is 127.0.0.1, "[::1]" is ::1.
// - Where that server may listen, and whom it answers: this PC itself (loopback) only.
// - The answer to one request or socket, and a small rate limiter.
// Phones reach a real PC only through Evani's relay (remoteRelayCore.ts) or the home network.

// ---- Addresses ----

function v4Parts(address: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null
}

// "::ffff:127.0.0.1" (an IPv4 peer on an IPv6 socket) is 127.0.0.1; "[::1]" is ::1.
export function plainAddress(address: unknown): string {
  if (typeof address !== 'string') return ''
  let a = address.trim().toLowerCase()
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1)
  const zone = a.indexOf('%')
  if (zone >= 0) a = a.slice(0, zone)
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a)
  return mapped ? mapped[1] : a
}

// Expands an IPv6 address to its 8 groups, or null when it isn't one.
function v6Groups(address: string): number[] | null {
  const a = plainAddress(address)
  if (!a.includes(':') || !/^[0-9a-f:]+$/.test(a)) return null
  const halves = a.split('::')
  if (halves.length > 2) return null
  const parse = (s: string) => (s ? s.split(':') : [])
  const head = parse(halves[0])
  const tail = halves.length === 2 ? parse(halves[1]) : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  if (groups.length !== 8 || groups.some((g) => g.length < 1 || g.length > 4)) return null
  return groups.map((g) => parseInt(g, 16))
}

export function isLoopbackIp(address: unknown): boolean {
  const a = plainAddress(address)
  const v4 = v4Parts(a)
  if (v4) return v4[0] === 127
  const v6 = v6Groups(a)
  return !!v6 && v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1
}

// Where the test copy's server may listen: exactly 127.0.0.1 or ::1. Never 0.0.0.0, ::, a home-network
// address or a public one.
export function listenHostAllowed(host: unknown): boolean {
  if (typeof host !== 'string') return false
  const a = plainAddress(host)
  if (a !== host.toLowerCase()) return false // no mapped, bracketed or zoned forms
  return a === '127.0.0.1' || a === '::1'
}

// Who may connect to it: this PC itself.
export const peerAllowed = (address: unknown): boolean => isLoopbackIp(address)

// "127.0.0.1:4000", "[::1]:4000", "localhost:4000"
export function authority(host: string, port: number): string {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
}

// ---- One request ----

export interface RequestFacts {
  peer: unknown // req.socket.remoteAddress
  host: unknown // the Host header
  method: unknown
  secFetchSite?: unknown
  secFetchMode?: unknown
}

export type RequestVerdict = { ok: true } | { ok: false; status: 403 | 405 | 421; why: string }

// The listener's allowed Host values (addresses and names with its port).
export function allowedAuthorities(hosts: string[], names: string[], port: number): Set<string> {
  return new Set([...hosts, ...names].map((h) => authority(plainAddress(h), port)))
}

export function checkRequest(f: RequestFacts, allowed: Set<string>): RequestVerdict {
  if (!peerAllowed(f.peer)) return { ok: false, status: 403, why: 'not this PC' }
  if (typeof f.host !== 'string' || !allowed.has(f.host.toLowerCase())) return { ok: false, status: 421, why: 'wrong address' }
  if (f.method !== 'GET' && f.method !== 'HEAD') return { ok: false, status: 405, why: 'not allowed' }
  // Another site may link here (a navigation), but not load the page's files into itself.
  if (f.secFetchSite === 'cross-site' && f.secFetchMode !== 'navigate') return { ok: false, status: 403, why: 'another site' }
  return { ok: true }
}

export interface UpgradeFacts {
  peer: unknown
  host: unknown
  origin: unknown
  url: unknown
  scheme: 'http' | 'https'
}

// The socket: from an allowed peer, to /ws, at an allowed Host, from a page of exactly that address.
export function checkUpgrade(f: UpgradeFacts, allowed: Set<string>): boolean {
  if (!peerAllowed(f.peer) || f.url !== '/ws') return false
  if (typeof f.host !== 'string' || !allowed.has(f.host.toLowerCase())) return false
  return typeof f.origin === 'string' && f.origin.toLowerCase() === `${f.scheme}://${f.host.toLowerCase()}`
}

// ---- Rate limits ----

export interface RateLimiter {
  allow(key: string): boolean
}

// At most `limit` in any `windowMs` per key (a sliding log, small and exact). Keeps
// at most `maxKeys` keys; the oldest go first.
export function createRateLimiter(opts: { limit: number; windowMs: number; now?: () => number; maxKeys?: number }): RateLimiter {
  const now = opts.now ?? Date.now
  const maxKeys = opts.maxKeys ?? 256
  const log = new Map<string, number[]>()
  return {
    allow(key: string): boolean {
      const t = now()
      const since = t - opts.windowMs
      const times = (log.get(key) ?? []).filter((x) => x > since)
      log.delete(key)
      if (times.length >= opts.limit) {
        log.set(key, times)
        return false
      }
      times.push(t)
      log.set(key, times)
      while (log.size > maxKeys) log.delete(log.keys().next().value as string)
      return true
    }
  }
}
