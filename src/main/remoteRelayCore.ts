// Evani Remote over Evani's relay (docs/remote.md "Relay", relay/README.md): the PC's
// outbound transport. It sits beside the home-network listener (remoteLanCore.ts) and hands
// the same RemoteLinks to the same hub (remoteHubCore.ts), so pairing, sessions and
// every call and event work over it unchanged.
//
// - It dials out to the relay (no open ports), signs in with the PC's Ed25519 relay
//   key (its rendezvous id is that key's hash) and tells the relay which phones may
//   reach it (the relay ids of its paired phones) and, while a QR code is up, the
//   hash of that code's one-time ticket.
// - Each phone that comes through gets a channel; its first frame opens the tunnel
//   with the PC's box key (relayProtocol.acceptPhoneTunnel). The relay sees only
//   sealed bytes and ids.
// - It learns a phone's relay id when the hub welcomes that phone on its channel
//   (onPeer), so the PC can keep allowing it after a restart.
// - Premium only: it runs while entitled() says so, and stops by itself when it
//   doesn't (src/main/remote.ts passes relayEntitled()).
//
// No Electron here (tests run it in Node against relay/server.mjs).

import type { RemoteLink, RemoteTransport, RemoteTransportInfo } from './remoteHubCore'
import { fromB64, toB64, type KeyPair } from '../shared/remoteProtocol'
import {
  CHANNEL_HEADER_BYTES,
  RELAY_PROTOCOL,
  acceptPhoneTunnel,
  isRelayId,
  relayIdOf,
  relaySocketUrl,
  signAuth,
  ticketHash,
  type SignKeys,
  type Tunnel
} from '../shared/relayProtocol'

export type RelayStatus = 'connected' | 'connecting' | 'offline' | 'not-premium' | 'off'

export interface RelayView {
  status: RelayStatus
  url: string // the relay's base address
  id: string // this PC's rendezvous id (for the relay's list of PCs)
  why?: string // offline: why, in plain words
}

// A `ws` WebSocket client, or a stand-in in tests.
export interface PcSocket {
  binaryType: string
  readyState: number
  send(data: string | Uint8Array): void
  close(): void
  on(ev: 'open', cb: () => void): void
  on(ev: 'message', cb: (data: unknown, isBinary: boolean) => void): void
  on(ev: 'close', cb: () => void): void
  on(ev: 'error', cb: (e: Error) => void): void
}

export interface RelayTransportDeps {
  base: string // relayProtocol.relayBase(...)
  signKeys: SignKeys
  boxKeys: KeyPair // the desktop's long-term key pair (the hub's own)
  open: (url: string) => PcSocket
  entitled: () => boolean // Premium (remote.ts relayEntitled)
  allowed: () => string[] // relay ids of the phones the PC still pairs with
  onPeer: (devicePk: string, relayId: string) => void // a phone was welcomed on a channel
  onStatus?: (view: RelayView) => void
  timer?: (fn: () => void, ms: number) => () => void
  log?: (line: string) => void
}

export const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000, 60_000, 120_000]

const WHY: Record<string, string> = {
  'not-allowed': 'The relay isn’t taking new PCs until its next update. Trying again later…',
  blocked: 'The relay has turned this PC away. Ask Evani support.',
  idle: 'Resting: no phone has used the relay for a while. It connects again when you show the pairing code.',
  replaced: 'Another copy of Evani.App with this PC’s key took over the relay connection.',
  busy: 'The relay is full right now. Trying again…',
  'bad-auth': 'The relay didn’t accept this PC’s sign-in.',
  rate: 'Too much traffic for the relay just now. Trying again…',
  lost: 'Can’t reach the relay. Trying again…'
}

interface Channel {
  c: number
  peer: string
  tunnel: Tunnel | null
  closed: boolean
  hello: string | null // the device key in the phone's hello (until the hub welcomes it)
  frame: ((text: string) => void) | null
  closeCb: (() => void) | null
}

// Peek at the hub's own frames (here on the PC, already open) for the device's key:
// only 'hello' going in and 'welcome' coming out, so a phone's relay id is linked to
// the device only once the hub has accepted it.
function helloKey(text: string): string | null {
  if (!text.startsWith('{"t":"hello"') || text.length > 4096) return null
  try {
    const f = JSON.parse(text) as { dpk?: unknown }
    return typeof f.dpk === 'string' && f.dpk.length <= 64 ? f.dpk : null
  } catch {
    return null
  }
}

export function createRelayTransport(deps: RelayTransportDeps): RemoteTransport & {
  view(): RelayView
  allowChanged(): void
  ticket(ticket: string | null, exp?: number): void
  id(): string
  wake(): void
  resting(): boolean
} {
  const timer =
    deps.timer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms)
      return () => clearTimeout(t)
    })
  const log = (line: string) => deps.log?.(`[remote relay] ${line}`)
  const rid = relayIdOf(deps.signKeys.publicKey)
  let status: RelayStatus = 'off'
  let why: string | undefined
  let ws: PcSocket | null = null
  let ready = false
  let running = false
  let parked = false // the relay closed us as idle: no redialling until wake() (a QR code)
  let retries = 0
  let cancelRetry: (() => void) | null = null
  let onLink: ((link: RemoteLink) => void) | null = null
  let liveTicket: { h: string; exp: number } | null = null
  const channels = new Map<number, Channel>()

  const view = (): RelayView => ({ status, url: deps.base, id: rid, ...(why && status === 'offline' ? { why } : {}) })
  function setStatus(s: RelayStatus, w?: string): void {
    if (s === status && w === why) return
    status = s
    why = w
    deps.onStatus?.(view())
  }

  function sendJson(msg: unknown): void {
    if (!ws || !ready) return
    try {
      ws.send(JSON.stringify(msg))
    } catch {
      /* closing */
    }
  }

  function sendAllow(): void {
    sendJson({ t: 'allow', ids: [...new Set(deps.allowed().filter(isRelayId))].slice(0, 64) })
  }

  function sendTicket(): void {
    if (liveTicket && liveTicket.exp > Date.now()) sendJson({ t: 'ticket', h: liveTicket.h, exp: liveTicket.exp })
  }

  function endChannel(ch: Channel, tellRelay: boolean): void {
    if (ch.closed) return
    ch.closed = true
    ch.tunnel = null
    channels.delete(ch.c)
    if (tellRelay) sendJson({ t: 'close', c: ch.c })
    const cb = ch.closeCb
    ch.closeCb = null
    cb?.()
  }

  function dropAll(): void {
    for (const ch of [...channels.values()]) endChannel(ch, false)
  }

  function openChannel(c: number, peer: string): void {
    const old = channels.get(c)
    if (old) endChannel(old, false)
    const ch: Channel = { c, peer, tunnel: null, closed: false, hello: null, frame: null, closeCb: null }
    channels.set(c, ch)
    const socket = ws
    const link: RemoteLink = {
      send(text) {
        if (ch.closed || !ch.tunnel || ws !== socket || !socket) throw new Error('closed')
        if (ch.hello && text.startsWith('{"t":"welcome"')) {
          deps.onPeer(ch.hello, ch.peer)
          ch.hello = null
        }
        const body = ch.tunnel.seal(text)
        const out = new Uint8Array(CHANNEL_HEADER_BYTES + body.length)
        new DataView(out.buffer).setUint32(0, ch.c)
        out.set(body, CHANNEL_HEADER_BYTES)
        socket.send(out)
      },
      close() {
        endChannel(ch, true)
      },
      onFrame(cb) {
        ch.frame = cb
      },
      onClose(cb) {
        ch.closeCb = cb
      }
    }
    onLink?.(link)
  }

  function onBinary(bytes: Uint8Array): void {
    if (bytes.length <= CHANNEL_HEADER_BYTES) return
    const c = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
    const ch = channels.get(c)
    if (!ch) return sendJson({ t: 'close', c })
    const body = bytes.subarray(CHANNEL_HEADER_BYTES)
    let text: string | null
    if (!ch.tunnel) {
      const opened = acceptPhoneTunnel(body, deps.boxKeys.secretKey)
      if (opened) ch.tunnel = opened.tunnel
      text = opened?.text ?? null
    } else text = ch.tunnel.open(body)
    if (text === null) return endChannel(ch, true) // didn't open: someone else's, changed, or out of order
    const dpk = helloKey(text)
    if (dpk) ch.hello = dpk
    ch.frame?.(text)
  }

  function onText(text: string): void {
    let m: { t?: unknown; n?: unknown; id?: unknown; c?: unknown; peer?: unknown; code?: unknown } | null = null
    try {
      m = JSON.parse(text)
    } catch {
      return ws?.close()
    }
    if (m?.t === 'challenge' && !ready) {
      const n = fromB64(m.n, 64)
      if (!n || n.length !== 32) return ws?.close()
      ws?.send(JSON.stringify({ t: 'auth', v: RELAY_PROTOCOL, role: 'pc', spk: toB64(deps.signKeys.publicKey), sig: signAuth('pc', rid, n, deps.signKeys) }))
      return
    }
    if (m?.t === 'ok' && !ready) {
      if (m.id !== rid) return ws?.close()
      ready = true
      retries = 0
      sendAllow()
      sendTicket()
      setStatus('connected')
      log('connected')
      return
    }
    if (m?.t === 'open' && ready && Number.isInteger(m.c) && isRelayId(m.peer)) return openChannel(m.c as number, m.peer as string)
    if (m?.t === 'close' && Number.isInteger(m.c)) {
      const ch = channels.get(m.c as number)
      if (ch) endChannel(ch, false)
      return
    }
    if (m?.t === 'error') {
      const code = String(m.code)
      why = WHY[code] ?? WHY.lost
      if (code === 'replaced' || code === 'not-allowed' || code === 'bad-auth' || code === 'blocked') retries = RETRY_MS.length - 1 // no quick tug of war
      if (code === 'idle') parked = true
      log(`refused: ${code.replace(/[^a-z-]/g, '').slice(0, 20)}`)
      return
    }
  }

  function connect(): void {
    if (!running || ws) return
    if (!deps.entitled()) {
      running = false
      return setStatus('not-premium')
    }
    if (status !== 'offline') setStatus('connecting')
    let s: PcSocket
    try {
      s = deps.open(relaySocketUrl(deps.base, 'pc'))
    } catch {
      return retry(WHY.lost)
    }
    ws = s
    ready = false
    why = undefined
    s.binaryType = 'nodebuffer'
    s.on('message', (data, isBinary) => {
      if (ws !== s) return
      if (isBinary) {
        const bytes = data instanceof Uint8Array ? data : null
        if (bytes && ready) onBinary(bytes)
        return
      }
      onText(String(data))
    })
    s.on('close', () => {
      if (ws !== s) return
      ws = null
      ready = false
      dropAll()
      if (running && parked) setStatus('offline', WHY.idle)
      else if (running) retry(why ?? WHY.lost)
    })
    s.on('error', () => {
      /* close follows */
    })
  }

  // Dial now (resting after 'idle', or waiting to try again): a QR code is going up.
  function wake(): void {
    if (!running || ws) return
    parked = false
    retries = 0
    cancelRetry?.()
    cancelRetry = null
    connect()
  }

  function retry(w: string): void {
    setStatus('offline', w)
    const wait = RETRY_MS[Math.min(retries, RETRY_MS.length - 1)]
    retries++
    cancelRetry?.()
    cancelRetry = timer(() => {
      cancelRetry = null
      connect()
    }, wait)
  }

  return {
    async start(cb: (link: RemoteLink) => void): Promise<RemoteTransportInfo> {
      onLink = cb
      running = true
      parked = false
      retries = 0
      connect()
      return { url: `${deps.base}/` }
    },

    async stop(): Promise<void> {
      running = false
      cancelRetry?.()
      cancelRetry = null
      const s = ws
      ws = null
      ready = false
      dropAll()
      try {
        s?.close()
      } catch {
        /* gone */
      }
      setStatus(deps.entitled() ? 'off' : 'not-premium')
    },

    view,
    id: () => rid,
    wake,
    resting: () => parked && !ws,

    // The paired phones changed (paired, revoked): tell the relay at once.
    allowChanged(): void {
      sendAllow()
    },

    // The QR code's ticket (null: the code is gone).
    ticket(ticket: string | null, exp?: number): void {
      liveTicket = ticket && exp ? { h: ticketHash(ticket), exp } : null
      if (liveTicket) {
        if (!ws) wake() // resting or between tries: the ticket goes up as soon as it signs in
        sendTicket()
      } else sendJson({ t: 'untickets' })
    }
  }
}

// What Settings shows when the relay isn't running at all (pure, for remote.ts and tests).
export function relayIdle(opts: { entitled: boolean; enabled: boolean; base: string; id: string }): RelayView {
  return { status: opts.entitled ? 'off' : 'not-premium', url: opts.base, id: opts.id }
}

// Which phones the relay may let through: the relay ids learnt for devices that are
// still paired (a revoked or forgotten device drops off, so the relay cuts it off).
// peers: device public key -> relay id (remote.json, from onPeer).
export function allowedRelayIds(devices: readonly { pk: string }[], peers: Readonly<Record<string, string>>): string[] {
  const out = new Set<string>()
  for (const d of devices) {
    const id = peers[d.pk]
    if (isRelayId(id)) out.add(id)
  }
  return [...out].slice(0, 64)
}

// The peers worth keeping (paired devices only), so remote.json doesn't grow.
export function prunePeers(devices: readonly { pk: string }[], peers: Readonly<Record<string, string>>): Record<string, string> {
  const keep: Record<string, string> = {}
  for (const d of devices) if (isRelayId(peers[d.pk])) keep[d.pk] = peers[d.pk]
  return keep
}

// The QR code's address when it goes through the relay: the relay's own copy of the
// page, with the offer (and its relay part) in the #fragment, never sent to a server.
// Which way Settings' pairing code goes (remote.ts newOffer). Through the relay whenever it is in: it is the only
// way in. While it is still coming in (resting after 'idle' and just woken, or between tries), wait for it up to
// OFFER_RELAY_WAIT_MS ("Getting the code ready…"); after that, no code until it is in (it comes by itself then).
// 'local' is a hidden test copy's own server on 127.0.0.1 (remoteServer.ts), never a real PC.
export const OFFER_RELAY_WAIT_MS = 8_000
export type OfferWay = 'relay' | 'wait' | 'local' | 'none'
export function offerWay(o: { relay: RelayStatus | null; entitled: boolean; local: boolean; waitedMs: number | null }): OfferWay {
  if (o.entitled && o.relay === 'connected') return 'relay'
  const coming = o.entitled && (o.relay === 'connecting' || o.relay === 'offline')
  if (coming && (o.waitedMs === null || o.waitedMs < OFFER_RELAY_WAIT_MS)) return 'wait'
  return o.local ? 'local' : 'none'
}

export function relayOfferUrl(base: string, encodedOffer: string): string {
  return `${base}/#pair=${encodedOffer}`
}

