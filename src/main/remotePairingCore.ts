// Evani Remote pairing (docs/remote.md): the QR code's one-time offer, phones
// waiting for you to approve them, the paired devices and the revoked keys.
// No Electron, no network, no crypto of its own: remoteHubCore.ts opens the
// sealed request and hands the secret in here; remote.ts saves the book.
//
// Rules:
// - One offer at a time; a new QR code replaces the old one.
// - The offer lasts PAIR_TTL_MS (2 minutes) and works once.
// - Any failed try against it (wrong id, wrong secret, a request that doesn't
//   open) counts; after PAIR_MAX_FAILURES (3) it's locked for good.
// - A phone that got through waits on the desktop for you: approve (with its
//   name and what it may do) or reject; nothing happens by itself, and a
//   request you don't answer runs out after PENDING_TTL_MS.
// - Except for an offer made with a grant (Settings' QR code: full access, read
//   and control): scanning that code is the approval, so the phone that brings
//   its secret is paired at once. It is still single-use, short-lived and locks
//   after 3 wrong tries, and it only reaches the PC through Evani's relay (or a test copy's own server).
// - Revoke forgets the device and keeps its key on the revoked list: that key
//   is refused from then on, for connecting and for pairing again.

import { PAIR_MAX_FAILURES, PAIR_TTL_MS, PENDING_TTL_MS, REMOTE_PROTOCOL, isScope, type PairOffer, type RemoteScope } from '../shared/remoteProtocol'

export interface RemoteDevice {
  id: string
  name: string
  scope: RemoteScope
  pk: string // its long-term public key (base64url)
  pairedAt: number
  lastSeen?: number
}

export interface PairingBook {
  devices: RemoteDevice[]
  revoked: string[] // public keys, newest last
}

export interface PendingDevice {
  id: string
  pk: string
  name: string // what the phone suggested; you can change it when approving
  code: string // the check code both screens show
  at: number
}

export type PairRefusal = 'expired' | 'locked' | 'refused' | 'revoked' | 'busy'
export type PairAttempt =
  | { ok: true; pending: PendingDevice; device?: undefined } // waits for your approval
  | { ok: true; device: RemoteDevice; pending?: undefined } // paired at once (an offer with a grant)
  | { ok: false; code: PairRefusal }

export interface PairingDeps {
  now: () => number
  newId: () => string // random, for offers and devices
  newSecret: () => string // 32 random bytes, base64url
  load: () => PairingBook
  save: (book: PairingBook) => void
  sameSecret: (a: string, b: string) => boolean // constant-time
}

export const MAX_PENDING = 3
export const MAX_DEVICES = 20
export const MAX_REVOKED = 500
export const MAX_NAME = 40

// A device name as shown in Settings: plain text, one line, not too long.
export function cleanName(name: unknown, fallback = 'Phone'): string {
  const s = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim() : ''
  return (s || fallback).slice(0, MAX_NAME)
}

export function createPairing(deps: PairingDeps) {
  let book: PairingBook = normalise(deps.load())
  let offer: { pid: string; secret: string; exp: number; failures: number; used: boolean; grant: RemoteScope | null } | null = null
  const pending = new Map<string, PendingDevice>()

  const save = () => deps.save(book)

  function dropStalePending(): void {
    const now = deps.now()
    for (const [id, p] of pending) if (now - p.at > PENDING_TTL_MS) pending.delete(id)
  }

  return {
    // A new QR code's offer (the old one stops working). With a grant, the phone
    // that brings its secret is paired at once with that scope (no approval step).
    newOffer(desktopPk: string, grant?: RemoteScope): PairOffer {
      offer = { pid: deps.newId(), secret: deps.newSecret(), exp: deps.now() + PAIR_TTL_MS, failures: 0, used: false, grant: isScope(grant) ? grant : null }
      return { v: REMOTE_PROTOCOL, pk: desktopPk, pid: offer.pid, s: offer.secret, exp: offer.exp }
    },

    cancelOffer(): void {
      offer = null
    },

    // The offer's state for Settings: live (with its expiry), or why not.
    offerState(): { state: 'none' } | { state: 'live'; exp: number; failures: number } | { state: 'expired' | 'locked' | 'used' } {
      if (!offer) return { state: 'none' }
      if (offer.used) return { state: 'used' }
      if (offer.failures >= PAIR_MAX_FAILURES) return { state: 'locked' }
      if (deps.now() > offer.exp) return { state: 'expired' }
      return { state: 'live', exp: offer.exp, failures: offer.failures }
    },

    // A phone's try. `secret` is null when its sealed request didn't open.
    tryPair(pid: unknown, devicePk: string, secret: string | null, name: unknown, code: string): PairAttempt {
      if (!offer || offer.used) return { ok: false, code: 'expired' }
      if (offer.failures >= PAIR_MAX_FAILURES) return { ok: false, code: 'locked' }
      if (deps.now() > offer.exp) return { ok: false, code: 'expired' }
      if (pid !== offer.pid || secret === null || !deps.sameSecret(secret, offer.secret)) {
        offer.failures++
        return { ok: false, code: offer.failures >= PAIR_MAX_FAILURES ? 'locked' : 'refused' }
      }
      if (book.revoked.includes(devicePk)) {
        offer.failures++
        return { ok: false, code: 'revoked' }
      }
      dropStalePending()
      if (pending.size >= MAX_PENDING || book.devices.length >= MAX_DEVICES) return { ok: false, code: 'busy' }
      offer.used = true // one phone per QR code
      if (offer.grant) {
        const device: RemoteDevice = { id: deps.newId(), name: cleanName(name), scope: offer.grant, pk: devicePk, pairedAt: deps.now() }
        book = { ...book, devices: [...book.devices.filter((d) => d.pk !== devicePk), device] }
        save()
        return { ok: true, device }
      }
      const p: PendingDevice = { id: deps.newId(), pk: devicePk, name: cleanName(name), code, at: deps.now() }
      pending.set(p.id, p)
      return { ok: true, pending: p }
    },

    pendingList(): PendingDevice[] {
      dropStalePending()
      return [...pending.values()]
    },

    isPending(id: string): boolean {
      dropStalePending()
      return pending.has(id)
    },

    // You approved it on the desktop: it becomes a paired device.
    approve(pendingId: string, name: unknown, scope: unknown): RemoteDevice | null {
      dropStalePending()
      const p = pending.get(pendingId)
      if (!p || !isScope(scope)) return null
      pending.delete(pendingId)
      if (book.revoked.includes(p.pk)) return null
      const device: RemoteDevice = { id: deps.newId(), name: cleanName(name, p.name), scope, pk: p.pk, pairedAt: deps.now() }
      book = { ...book, devices: [...book.devices.filter((d) => d.pk !== p.pk), device] }
      save()
      return device
    },

    reject(pendingId: string): boolean {
      return pending.delete(pendingId)
    },

    devices(): RemoteDevice[] {
      return book.devices.map((d) => ({ ...d }))
    },

    // The paired, not revoked device with this key, if any.
    deviceByKey(pk: unknown): RemoteDevice | null {
      if (typeof pk !== 'string' || book.revoked.includes(pk)) return null
      return book.devices.find((d) => d.pk === pk) ?? null
    },

    device(id: string): RemoteDevice | null {
      return book.devices.find((d) => d.id === id) ?? null
    },

    isRevoked(pk: unknown): boolean {
      return typeof pk === 'string' && book.revoked.includes(pk)
    },

    // Forget it and refuse its key from now on. The hub cuts its live links.
    revoke(deviceId: string): RemoteDevice | null {
      const d = book.devices.find((x) => x.id === deviceId)
      if (!d) return null
      book = { devices: book.devices.filter((x) => x.id !== deviceId), revoked: [...book.revoked.filter((k) => k !== d.pk), d.pk].slice(-MAX_REVOKED) }
      save()
      return d
    },

    // It connected or asked for something: "last seen" (saved at most once a minute).
    touch(deviceId: string): void {
      const d = book.devices.find((x) => x.id === deviceId)
      if (!d) return
      const now = deps.now()
      const before = d.lastSeen ?? 0
      d.lastSeen = now
      if (now - before > 60_000) save()
    },

    rename(deviceId: string, name: unknown): RemoteDevice | null {
      const d = book.devices.find((x) => x.id === deviceId)
      if (!d) return null
      d.name = cleanName(name, d.name)
      save()
      return { ...d }
    }
  }
}

export type Pairing = ReturnType<typeof createPairing>

// A saved book read back: anything malformed is left out.
export function normalise(raw: unknown): PairingBook {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<PairingBook>
  const devices = Array.isArray(r.devices)
    ? r.devices.filter(
        (d): d is RemoteDevice =>
          !!d && typeof d.id === 'string' && typeof d.pk === 'string' && isScope(d.scope) && typeof d.pairedAt === 'number'
      ).map((d) => ({ id: d.id, name: cleanName(d.name), scope: d.scope, pk: d.pk, pairedAt: d.pairedAt, ...(typeof d.lastSeen === 'number' ? { lastSeen: d.lastSeen } : {}) }))
    : []
  const revoked = Array.isArray(r.revoked) ? r.revoked.filter((k): k is string => typeof k === 'string').slice(-MAX_REVOKED) : []
  return { devices: devices.filter((d) => !revoked.includes(d.pk)), revoked }
}
