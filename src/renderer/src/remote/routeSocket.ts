// Which way the phone reaches its PC (docs/remote.md "Home network"): straight over the home network when it
// can, Evani's relay otherwise. One socket for remoteClient.ts, whichever way it went. No DOM here (the
// sockets are passed in), so tests run it in Node against the real PC side (remoteLanCore.ts).
//
// - The PC's home-network addresses (the paired call link.direct) are tried together for LAN_WAIT_MS;
//   the first to open is used and the rest are closed. None in time: the relay.
// - The home network is plain WebSocket inside the hub's own sealed handshake and session. Its frames aren't
//   vouched for by anything else, so until the PC's sealed 'welcome' only that frame is let through, and after
//   it only sealed session frames ('s'): a stranger on the Wi-Fi can't make the phone forget its pairing with a
//   plain error frame; it can only make it go the relay way.
// - A home-network try that doesn't end in a welcome is reported (onRoute 'lan', false) so the page skips
//   the home network for a while and goes straight to the relay.

import type { SocketLike } from '../../../shared/remoteClient'

export const LAN_WAIT_MS = 1500
export const LAN_SKIP_MS = 2 * 60_000 // after a home-network try that failed: relay only for this long

export interface StoredLan {
  v: 1
  pk: string // the PC's public key: the addresses belong to that PC only
  port: number
  hosts: string[]
}

const PRIVATE_V4 = /^(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}$/

export function isLanHost(h: unknown): h is string {
  return typeof h === 'string' && PRIVATE_V4.test(h) && h.split('.').every((x) => Number(x) <= 255)
}

// The PC's answer to link.direct, checked (null: nothing usable).
export function lanRouteOf(v: unknown): { port: number; hosts: string[] } | null {
  const r = v as { port?: unknown; hosts?: unknown } | null
  if (!r || typeof r !== 'object' || !Number.isInteger(r.port) || (r.port as number) < 1 || (r.port as number) > 65535 || !Array.isArray(r.hosts)) return null
  const hosts = r.hosts.filter(isLanHost).slice(0, 4)
  return hosts.length ? { port: r.port as number, hosts } : null
}

export function readStoredLan(text: string | null, pcPk: string): StoredLan | null {
  if (!text) return null
  try {
    const d = JSON.parse(text) as Partial<StoredLan>
    if (d?.v !== 1 || d.pk !== pcPk) return null
    const r = lanRouteOf(d)
    return r ? { v: 1, pk: pcPk, ...r } : null
  } catch {
    return null
  }
}

// Which way a page opened from this host reaches its PC with the same-origin socket (no relay pairing): a
// home-network address, or anything else (this PC itself, a test, an old bookmark): null, the plain words.
export function pageRouteOf(hostname: string): 'lan' | null {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return isLanHost(h) ? 'lan' : null
}

export const lanUrls =(lan: StoredLan | null): string[] => (lan ? lan.hosts.map((h) => `ws://${h}:${lan.port}/lan`) : [])

export interface RouteOptions {
  lan: string[] // ws:// addresses to try first (none: the relay at once)
  relay: () => SocketLike
  open: (url: string) => SocketLike // may throw (a page that may not open ws:)
  waitMs?: number
  timer?: (fn: () => void, ms: number) => () => void
  onRoute?: (route: 'lan' | 'relay', ok: boolean) => void
}

export type RouteSocket = SocketLike & { route(): 'lan' | 'relay' | null }

export function createRouteSocket(opts: RouteOptions): RouteSocket {
  const timer =
    opts.timer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms)
      return () => clearTimeout(t)
    })
  let state: 'trying' | 'lan' | 'relay' | 'closed' = 'trying'
  let active: SocketLike | null = null
  let welcomed = false
  let closedTold = false
  const trying = new Set<SocketLike>()
  let cancelWait: (() => void) | null = null

  const sock: RouteSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(text: string) {
      if ((state !== 'lan' && state !== 'relay') || !active) throw new Error('not open')
      active.send(text)
    },
    close() {
      shut()
    },
    route: () => (state === 'lan' || state === 'relay' ? state : null)
  }

  const quiet = (s: SocketLike): void => {
    s.onopen = s.onmessage = s.onclose = null
    // Closing one still connecting reports an error (Node's ws throws when nothing listens): swallowed.
    s.onerror = () => {
      /* closed on purpose */
    }
    try {
      s.close()
    } catch {
      /* gone */
    }
  }

  function tellClosed(): void {
    if (closedTold) return
    closedTold = true
    if (state === 'lan' && !welcomed) opts.onRoute?.('lan', false)
    state = 'closed'
    sock.onclose?.()
  }

  function shut(): void {
    if (state === 'closed') return
    cancelWait?.()
    cancelWait = null
    for (const s of trying) quiet(s)
    trying.clear()
    if (active) quiet(active)
    active = null
    tellClosed()
  }

  function goRelay(): void {
    if (state !== 'trying') return
    cancelWait?.()
    cancelWait = null
    for (const s of trying) quiet(s)
    trying.clear()
    state = 'relay'
    let s: SocketLike
    try {
      s = opts.relay()
    } catch {
      queueMicrotask(shut)
      return
    }
    active = s
    s.onopen = () => {
      if (active === s) sock.onopen?.()
    }
    s.onmessage = (ev) => {
      if (active === s) sock.onmessage?.(ev)
    }
    s.onclose = () => {
      if (active !== s) return
      active = null
      tellClosed()
    }
    s.onerror = () => {
      /* onclose follows */
    }
  }

  function useLan(s: SocketLike): void {
    if (state !== 'trying') return quiet(s)
    trying.delete(s)
    cancelWait?.()
    cancelWait = null
    for (const o of trying) quiet(o)
    trying.clear()
    state = 'lan'
    active = s
    s.onmessage = (ev) => {
      if (active !== s) return
      const text = typeof ev.data === 'string' ? ev.data : ''
      if (!welcomed && text.startsWith('{"t":"welcome"')) {
        welcomed = true
        opts.onRoute?.('lan', true)
        return sock.onmessage?.(ev)
      }
      if (welcomed && text.startsWith('{"t":"s"')) return sock.onmessage?.(ev)
      shut() // anything else over the home network: not taken; the relay next time
    }
    s.onclose = () => {
      if (active !== s) return
      active = null
      tellClosed()
    }
    sock.onopen?.()
  }

  for (const url of opts.lan) {
    let s: SocketLike
    try {
      s = opts.open(url)
    } catch {
      continue // this page can't open a home-network socket (an https page in a plain browser)
    }
    trying.add(s)
    s.onopen = () => useLan(s)
    s.onmessage = null
    s.onerror = () => {
      /* onclose follows */
    }
    s.onclose = () => {
      if (!trying.delete(s)) return
      if (!trying.size && state === 'trying') {
        opts.onRoute?.('lan', false)
        goRelay()
      }
    }
  }
  if (!trying.size) {
    if (opts.lan.length) opts.onRoute?.('lan', false)
    goRelay()
  } else
    cancelWait = timer(() => {
      cancelWait = null
      if (state !== 'trying') return
      opts.onRoute?.('lan', false)
      goRelay()
    }, opts.waitMs ?? LAN_WAIT_MS)
  return sock
}
