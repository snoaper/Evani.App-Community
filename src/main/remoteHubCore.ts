// Evani Remote's hub (docs/remote.md): every connection from a phone or
// browser, whatever carries it (Evani's relay, the home network, or a hidden test
// copy's own server on this PC), goes through here. A link starts unknown and has two ways forward:
//
// 1. Pairing (a new phone that scanned the QR code):
//      phone   -> { t: 'pair', pid, dpk, n, c }   c = box({ s, name }, desktop pk, phone sk)
//      desktop -> { t: 'pending' }                 both screens show the check code
//      ...you approve it in Settings, naming it and choosing view or send...
//      desktop -> { t: 'paired', n, c }            c = box({ id, name, scope }, phone pk, desktop sk)
//    Settings' QR code carries a grant (full access): then 'paired' comes at
//    once, with no 'pending' and no approval step.
// 2. A session (a paired phone):
//      phone   -> { t: 'hello', dpk, n, c }        c = box({ epk }, desktop pk, phone sk)
//      desktop -> { t: 'welcome', n, c }           c = box({ epk, id, name, scope }, phone pk, desktop sk)
//      both    -> { t: 's', c }                    secretbox frames with the ephemeral keys' shared key
//
// Unknown, revoked or wrong keys, frames that don't open and anything out of
// order end the link. Only the transport changes in phase 2: it implements
// RemoteTransport and hands links to attach().

import {
  PENDING_TTL_MS,
  REMOTE_PROTOCOL,
  checkCode,
  createSession,
  newKeyPair,
  openFrom,
  parseWire,
  publicKeyOf,
  sealTo,
  sessionKey,
  toB64,
  type KeyPair,
  type RemoteErrorCode,
  type Session
} from '../shared/remoteProtocol'
import type { Pairing, PendingDevice, RemoteDevice } from './remotePairingCore'
import { createRateLimiter } from './remoteNetCore'

// ---- The transport interface (the relay, the home network, the test copy's server) ----

// One connection, carrying text frames. The transport never sees inside them.
export interface RemoteLink {
  send(text: string): void
  close(): void
  onFrame(cb: (text: string) => void): void
  onClose(cb: () => void): void
}

export interface RemoteTransportInfo {
  url: string // where a phone opens the page (the QR code's address)
}

export interface RemoteTransport {
  start(onLink: (link: RemoteLink) => void): Promise<RemoteTransportInfo>
  stop(): Promise<void>
}

// ---- The hub ----

export interface HubDeps {
  keys: KeyPair // the desktop's long-term key pair
  pairing: Pairing
  // Answer one call for this device (remoteApiCore.callRemote over the app's backend).
  call: (device: RemoteDevice, method: string, args: unknown[]) => Promise<unknown>
  onChange: () => void // pending phones, devices or connections changed (Settings redraws)
  timer?: (fn: () => void, ms: number) => () => void
  callsPerMinute?: number // per device (CALLS_PER_MINUTE)
  now?: () => number
  log?: (line: string) => void
}

export const MAX_LINKS = 16
export const HANDSHAKE_MS = 15_000 // a link must pair or say hello by then
export const MAX_IN_FLIGHT = 16 // calls a device may have waiting at once
export const CALLS_PER_MINUTE = 900 // calls one device may make in any minute (a busy phone makes about 100)

type State =
  | { kind: 'new' }
  | { kind: 'pending'; pending: PendingDevice; dpk: Uint8Array }
  | { kind: 'session'; deviceId: string; session: Session }
  | { kind: 'closed' }

interface Entry {
  link: RemoteLink
  state: State
  inFlight: number
  cancel: (() => void) | null
}

export function createHub(deps: HubDeps) {
  const timer = deps.timer ?? ((fn, ms) => {
    const t = setTimeout(fn, ms)
    return () => clearTimeout(t)
  })
  const entries = new Set<Entry>()
  const log = (line: string) => deps.log?.(`[remote] ${line}`)
  const calls = createRateLimiter({ limit: deps.callsPerMinute ?? CALLS_PER_MINUTE, windowMs: 60_000, now: deps.now })

  function plain(entry: Entry, frame: unknown): void {
    if (entry.state.kind === 'closed') return
    try {
      entry.link.send(JSON.stringify(frame))
    } catch {
      end(entry)
    }
  }

  function sealed(entry: Entry, message: unknown): void {
    if (entry.state.kind !== 'session') return
    let text: string
    try {
      text = JSON.stringify({ t: 's', c: entry.state.session.seal(message) })
    } catch {
      return end(entry)
    }
    try {
      entry.link.send(text)
    } catch {
      end(entry)
    }
  }

  function end(entry: Entry): void {
    if (entry.state.kind === 'closed') return
    const was = entry.state
    entry.state = { kind: 'closed' }
    entry.cancel?.()
    entry.cancel = null
    entries.delete(entry)
    if (was.kind === 'pending') deps.pairing.reject(was.pending.id)
    try {
      entry.link.close()
    } catch {
      /* gone already */
    }
    if (was.kind !== 'new') deps.onChange()
  }

  function fail(entry: Entry, code: RemoteErrorCode): void {
    plain(entry, { t: 'error', code })
    end(entry)
  }

  function onFrame(entry: Entry, text: string): void {
    const state = entry.state
    if (state.kind === 'closed') return
    const f = parseWire(text)
    if (!f) return fail(entry, 'bad-frame')
    if (state.kind === 'session') return onSessionFrame(entry, state, f)
    if (state.kind === 'pending') return fail(entry, 'bad-frame') // nothing to say until you decide
    if (f.v !== REMOTE_PROTOCOL) return fail(entry, 'version')
    const dpk = publicKeyOf(f.dpk)
    if (!dpk) return fail(entry, 'bad-frame')
    if (f.t === 'pair') return onPair(entry, f, dpk)
    if (f.t === 'hello') return onHello(entry, f, dpk)
    fail(entry, 'bad-frame')
  }

  function onPair(entry: Entry, f: Record<string, unknown>, dpk: Uint8Array): void {
    const opened = openFrom(f as { n?: unknown; c?: unknown }, dpk, deps.keys.secretKey) as { s?: unknown; name?: unknown } | null
    const secret = typeof opened?.s === 'string' ? opened.s : null
    const result = deps.pairing.tryPair(f.pid, f.dpk as string, secret, opened?.name, checkCode(deps.keys.publicKey, dpk))
    if (!result.ok) {
      log(`pairing refused (${result.code})`)
      deps.onChange() // the offer may be locked now
      return fail(entry, result.code)
    }
    entry.cancel?.()
    if (result.device) {
      // Settings' full-access QR code: scanning it was the approval. Paired now;
      // the phone says hello on this same link next.
      const device = result.device
      plain(entry, { t: 'paired', ...sealTo({ id: device.id, name: device.name, scope: device.scope }, dpk, deps.keys.secretKey) })
      entry.cancel = timer(() => {
        if (entry.state.kind === 'new') fail(entry, 'closed')
      }, HANDSHAKE_MS)
      log(`${device.name} paired by its QR code`)
      deps.onChange()
      return
    }
    entry.state = { kind: 'pending', pending: result.pending, dpk }
    entry.cancel = timer(() => {
      if (entry.state.kind === 'pending') fail(entry, 'expired')
    }, PENDING_TTL_MS)
    plain(entry, { t: 'pending' })
    log('a phone asks to pair')
    deps.onChange()
  }

  function onHello(entry: Entry, f: Record<string, unknown>, dpk: Uint8Array): void {
    if (deps.pairing.isRevoked(f.dpk)) return fail(entry, 'revoked')
    const device = deps.pairing.deviceByKey(f.dpk)
    if (!device) return fail(entry, 'unknown-device')
    const opened = openFrom(f as { n?: unknown; c?: unknown }, dpk, deps.keys.secretKey) as { epk?: unknown } | null
    const theirs = publicKeyOf(opened?.epk)
    if (!theirs) return fail(entry, 'refused')
    const mine = newKeyPair()
    plain(entry, { t: 'welcome', ...sealTo({ epk: toB64(mine.publicKey), id: device.id, name: device.name, scope: device.scope }, dpk, deps.keys.secretKey) })
    entry.cancel?.()
    entry.cancel = null
    entry.state = { kind: 'session', deviceId: device.id, session: createSession(sessionKey(theirs, mine.secretKey), 'desktop') }
    mine.secretKey.fill(0)
    deps.pairing.touch(device.id)
    log(`${device.name} connected`)
    deps.onChange()
  }

  function onSessionFrame(entry: Entry, state: Extract<State, { kind: 'session' }>, f: Record<string, unknown>): void {
    if (f.t !== 's') return fail(entry, 'bad-frame')
    const m = state.session.open(f.c) as { k?: unknown; id?: unknown; m?: unknown; a?: unknown } | null
    if (!m || typeof m !== 'object') return fail(entry, 'bad-frame')
    // Revoked (or forgotten) since it connected: cut off now.
    const device = deps.pairing.device(state.deviceId)
    if (!device) {
      sealed(entry, { k: 'bye', why: 'revoked' })
      return end(entry)
    }
    if (m.k === 'ping') return sealed(entry, { k: 'pong' })
    if (m.k !== 'call' || !Number.isSafeInteger(m.id) || typeof m.m !== 'string' || !Array.isArray(m.a)) return fail(entry, 'bad-frame')
    const id = m.id as number
    if (entry.inFlight >= MAX_IN_FLIGHT) return sealed(entry, { k: 'reply', id, ok: false, e: 'Too many requests at once.' })
    if (!calls.allow(device.id)) return sealed(entry, { k: 'reply', id, ok: false, e: 'Too many requests. Try again in a minute.' })
    entry.inFlight++
    deps.pairing.touch(device.id)
    void Promise.resolve()
      .then(() => deps.call(device, m.m as string, m.a as unknown[]))
      .then(
        (v) => sealed(entry, { k: 'reply', id, ok: true, v: v ?? null }),
        (e) => sealed(entry, { k: 'reply', id, ok: false, e: errorText(e) })
      )
      .finally(() => {
        entry.inFlight--
      })
  }

  return {
    // A new connection from the transport.
    attach(link: RemoteLink): void {
      const entry: Entry = { link, state: { kind: 'new' }, inFlight: 0, cancel: null }
      if (entries.size >= MAX_LINKS) {
        try {
          link.send(JSON.stringify({ t: 'error', code: 'busy' }))
          link.close()
        } catch {
          /* gone */
        }
        return
      }
      entries.add(entry)
      entry.cancel = timer(() => {
        if (entry.state.kind === 'new') fail(entry, 'closed')
      }, HANDSHAKE_MS)
      link.onFrame((text) => onFrame(entry, text))
      link.onClose(() => end(entry))
    },

    // You approved a waiting phone in Settings.
    approve(pendingId: string, name: unknown, scope: unknown): RemoteDevice | null {
      const device = deps.pairing.approve(pendingId, name, scope)
      for (const entry of entries) {
        const s = entry.state
        if (s.kind !== 'pending' || s.pending.id !== pendingId) continue
        entry.cancel?.()
        if (!device) {
          fail(entry, 'refused')
          continue
        }
        plain(entry, { t: 'paired', ...sealTo({ id: device.id, name: device.name, scope: device.scope }, s.dpk, deps.keys.secretKey) })
        // It may say hello on this same link next.
        entry.state = { kind: 'new' }
        entry.cancel = timer(() => {
          if (entry.state.kind === 'new') fail(entry, 'closed')
        }, HANDSHAKE_MS)
      }
      deps.onChange()
      return device
    },

    reject(pendingId: string): void {
      for (const entry of entries) {
        const s = entry.state
        if (s.kind === 'pending' && s.pending.id === pendingId) fail(entry, 'refused')
      }
      deps.pairing.reject(pendingId)
      deps.onChange()
    },

    // An event for every connected device (already picked and masked by remoteApiCore.remoteEvent).
    broadcast(event: { ch: string; a: unknown[] }): void {
      for (const entry of entries) if (entry.state.kind === 'session') sealed(entry, { k: 'event', ch: event.ch, a: event.a })
    },

    // Forget a device: its live links are cut and its key is refused from now on.
    revoke(deviceId: string): RemoteDevice | null {
      const device = deps.pairing.revoke(deviceId)
      for (const entry of [...entries]) {
        if (entry.state.kind === 'session' && entry.state.deviceId === deviceId) {
          sealed(entry, { k: 'bye', why: 'revoked' })
          end(entry)
        }
      }
      deps.onChange()
      return device
    },

    // Remote access turned off (or Evani.App closing): everyone is told and cut off.
    closeAll(): void {
      for (const entry of [...entries]) {
        if (entry.state.kind === 'session') sealed(entry, { k: 'bye', why: 'off' })
        end(entry)
      }
    },

    online(): Set<string> {
      const ids = new Set<string>()
      for (const e of entries) if (e.state.kind === 'session') ids.add(e.state.deviceId)
      return ids
    },

    linkCount(): number {
      return entries.size
    }
  }
}

export type Hub = ReturnType<typeof createHub>

// What a refused or failed call says (plain, short, nothing from inside).
function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : ''
  return (msg || 'Something went wrong.').slice(0, 300)
}
