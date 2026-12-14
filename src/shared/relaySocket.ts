// The phone's way to the PC through Evani's relay (src/shared/relayProtocol.ts,
// docs/remote.md "Relay"). It looks like a WebSocket to remoteClient.ts (the same
// SocketLike), so pairing, the hello and the sealed session are exactly the hub's,
// unchanged; underneath it signs in to the relay with the phone's own Ed25519 key,
// names the PC, and carries every frame through the tunnel sealed to the PC's key.
//
// What the relay can do to us is limited to not passing things on: it can't read or
// change a frame (each opens only in order, once, with the tunnel's key).

import { fromB64, publicKeyOf, toB64 } from './remoteProtocol'
import { RELAY_PROTOCOL, phoneTunnel, relaySocketUrl, signAuth, signKeysFromSeed, type Tunnel } from './relayProtocol'

// A browser WebSocket or `ws`'s (both have these).
export interface RawSocket {
  binaryType: string
  readyState: number
  send(data: string | Uint8Array): void
  close(): void
  onopen: (() => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
}

// The same shape as remoteClient's SocketLike (kept separate so this file has no page code).
export interface RelaySocketLike {
  send(text: string): void
  close(): void
  onopen: (() => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: (() => void) | null
  onerror: (() => void) | null
}

export interface RelaySocketOptions {
  base: string // the relay's base address
  rid: string // the PC's rendezvous id
  pcPk: string // the PC's box public key (the tunnel's other end)
  seed: string // this phone's Ed25519 signing seed for the relay
  ticket?: string | null // the QR code's one-time ticket, while pairing
  open: (url: string) => RawSocket
}

// The relay's refusals, as the hub's own error frames (remoteClient knows what to say).
// 'not-allowed' with no ticket: the PC no longer lists this phone (revoked or forgotten).
// 'offline': the PC isn't signed in to the relay (off, asleep, Evani.App closed).
export function asHubError(code: string, hadTicket: boolean): string | null {
  if (code === 'not-allowed') return hadTicket ? 'expired' : 'unknown-device'
  if (code === 'busy') return 'busy'
  if (code === 'offline') return 'pc-offline'
  return null // rate, slow, replaced...: just closed; remoteClient tries again
}

const toBytes = (data: unknown): Uint8Array | null => {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data) && data.every((d) => d instanceof Uint8Array)) {
    const n = data.reduce((s: number, d: Uint8Array) => s + d.length, 0)
    const out = new Uint8Array(n)
    let o = 0
    for (const d of data as Uint8Array[]) {
      out.set(d, o)
      o += d.length
    }
    return out
  }
  return null
}

export function createRelaySocket(opts: RelaySocketOptions): RelaySocketLike {
  const pcPk = publicKeyOf(opts.pcPk)
  const seed = fromB64(opts.seed, 64)
  const sock: RelaySocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(text: string) {
      if (stage !== 'open' || !tunnel) throw new Error('not open')
      raw.send(tunnel.seal(text))
    },
    close() {
      shut()
    }
  }
  let stage: 'auth' | 'wait' | 'open' | 'closed' = 'auth'
  let tunnel: Tunnel | null = null
  let closedTold = false
  const raw = opts.open(relaySocketUrl(opts.base, 'phone'))
  raw.binaryType = 'arraybuffer'

  function tellClosed(): void {
    if (closedTold) return
    closedTold = true
    sock.onclose?.()
  }

  function shut(): void {
    if (stage === 'closed') return
    stage = 'closed'
    tunnel = null
    try {
      raw.close()
    } catch {
      /* gone */
    }
    tellClosed()
  }

  if (!pcPk || !seed || seed.length !== 32) {
    queueMicrotask(shut)
    return sock
  }
  const keys = signKeysFromSeed(seed)

  raw.onmessage = (ev) => {
    if (stage === 'closed') return
    if (typeof ev.data === 'string') {
      let m: { t?: unknown; n?: unknown; code?: unknown } | null = null
      try {
        m = JSON.parse(ev.data)
      } catch {
        return shut()
      }
      if (m?.t === 'challenge' && stage === 'auth') {
        const n = fromB64(m.n, 64)
        if (!n || n.length !== 32) return shut()
        stage = 'wait'
        raw.send(
          JSON.stringify({
            t: 'auth',
            v: RELAY_PROTOCOL,
            role: 'phone',
            rid: opts.rid,
            spk: toB64(keys.publicKey),
            sig: signAuth('phone', opts.rid, n, keys),
            ...(opts.ticket ? { ticket: opts.ticket } : {})
          })
        )
        return
      }
      if (m?.t === 'ok' && stage === 'wait') {
        stage = 'open'
        tunnel = phoneTunnel(pcPk)
        sock.onopen?.()
        return
      }
      if (m?.t === 'error') {
        const hub = asHubError(String(m.code), !!opts.ticket)
        if (hub) sock.onmessage?.({ data: JSON.stringify({ t: 'error', code: hub }) })
        return shut()
      }
      return shut()
    }
    if (stage !== 'open' || !tunnel) return shut()
    const bytes = toBytes(ev.data)
    const text = bytes ? tunnel.open(bytes) : null
    if (text === null) return shut()
    sock.onmessage?.({ data: text })
  }
  raw.onclose = () => {
    stage = 'closed'
    tunnel = null
    tellClosed()
  }
  raw.onerror = () => {
    /* onclose follows */
  }
  return sock
}
