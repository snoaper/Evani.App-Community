// Evani.Collaborate invite codes: "EVN-7Q4K-M2XD-9PLA".
//
// A code is 12 characters of Crockford base32 (60 random bits), works once and lasts 10 minutes.
// It only lets the other person's Evani.App find this one and prove it was given the code; it
// carries no files and grants nothing by itself (the group still has to add the person, and both
// sides still pass the consent gate).
//
// The code itself is never written anywhere: the address book (the loopback rendezvous folder now,
// Evani's relay in stage 2) only sees the code's id (a hash), and the host keeps only a key derived
// from the code. Both sides prove they know the code with an HMAC over the handshake, so someone who
// reads the address book can't pose as either side. Three wrong proofs lock the code.
// Pure: no Electron, no files (the clock is passed in). tests/collabCore.test.mjs.

import crypto from 'node:crypto'
import nacl from 'tweetnacl'
import { fromB64, toB64 } from '../../../shared/remoteProtocol'

export const INVITE_TTL_MS = 10 * 60_000
export const INVITE_MAX_FAILURES = 3
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' // Crockford: no I, L, O or U

export function newInviteCode(random: (n: number) => Uint8Array = (n) => crypto.randomBytes(n)): string {
  const bytes = random(12)
  let out = ''
  for (let i = 0; i < 12; i++) out += ALPHABET[bytes[i] & 31]
  return formatCode(out)
}

const formatCode = (body12: string) => `EVN-${body12.slice(0, 4)}-${body12.slice(4, 8)}-${body12.slice(8, 12)}`

// What a person typed or pasted, cleaned ("evn 7q4k m2xd 9pla", O for 0, I or L for 1), or null.
export function normaliseCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 64) return null
  let s = input.toUpperCase().replace(/[\s\-_.]/g, '')
  if (!s.startsWith('EVN')) return null
  s = s.slice(3).replace(/O/g, '0').replace(/[IL]/g, '1')
  if (s.length !== 12 || [...s].some((c) => !ALPHABET.includes(c))) return null
  return formatCode(s)
}

export const looksLikeCode = (input: unknown): boolean => normaliseCode(input) !== null

const hash = (text: string) => crypto.createHash('sha256').update(text).digest()

// The code's public id: what the address book is keyed by.
export const inviteId = (code: string): string => hash(`evani-collab invite id v1|${code}`).toString('hex').slice(0, 32)
// The secret both sides derive from the code (the host stores this, never the code).
export const inviteKey = (code: string): string => hash(`evani-collab invite key v1|${code}`).toString('hex')

// The key that seals what the address book holds for a code (the host's address and the workspace's
// name): only someone who has the code can open it; the rendezvous folder or Evani's relay can't.
export const inviteBoxKey = (code: string): Uint8Array => new Uint8Array(hash(`evani-collab invite box v1|${code}`))

// Sealed with XSalsa20-Poly1305 (TweetNaCl's secretbox) under a fresh nonce: base64url(nonce + box).
export function sealBox(value: unknown, key: Uint8Array): string {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength)
  const box = nacl.secretbox(new TextEncoder().encode(JSON.stringify(value)), nonce, key)
  const out = new Uint8Array(nonce.length + box.length)
  out.set(nonce)
  out.set(box, nonce.length)
  return toB64(out)
}

// What a sealed box holds, or null (wrong key, changed, too big, not JSON).
export function openBox(text: unknown, key: Uint8Array, maxBytes = 16 * 1024): unknown {
  const raw = fromB64(text, maxBytes)
  if (!raw || raw.length <= nacl.secretbox.nonceLength + nacl.secretbox.overheadLength) return null
  const opened = nacl.secretbox.open(raw.subarray(nacl.secretbox.nonceLength), raw.subarray(0, nacl.secretbox.nonceLength), key)
  if (!opened) return null
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(opened))
  } catch {
    return null
  }
}

// side: who proves ('join' for the person joining, 'host' for the one who made the code).
export function inviteProof(key: string, side: 'join' | 'host', transcript: string): string {
  return crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(`${side}|${transcript}`).digest('hex')
}

export function sameProof(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/.test(a)) return false
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

// ---- The host's book of open codes ----

export interface InviteRecord {
  id: string
  key: string // inviteKey(code)
  code: string // kept in memory only, so the host's own screen can show it again; never saved
  createdAt: number
  expiresAt: number
  used: boolean
  failures: number
  usedBy?: string // the joiner's public key
}

export type InviteCheck = { ok: true; invite: InviteRecord } | { ok: false; why: 'unknown' | 'expired' | 'used' | 'locked' | 'bad-proof' }

export function createInviteBook(o: { now?: () => number; ttlMs?: number; maxFailures?: number; random?: (n: number) => Uint8Array } = {}) {
  const now = o.now ?? Date.now
  const ttl = o.ttlMs ?? INVITE_TTL_MS
  const maxFailures = o.maxFailures ?? INVITE_MAX_FAILURES
  const book = new Map<string, InviteRecord>()
  const tidy = () => {
    for (const [id, r] of book) if (r.expiresAt + ttl < now()) book.delete(id) // gone a while after it ran out
  }
  return {
    create(): InviteRecord {
      tidy()
      const code = newInviteCode(o.random)
      const rec: InviteRecord = { id: inviteId(code), key: inviteKey(code), code, createdAt: now(), expiresAt: now() + ttl, used: false, failures: 0 }
      book.set(rec.id, rec)
      return rec
    },
    // Check a joiner's proof. Success uses the code up (single use); a wrong proof counts towards the lock.
    check(id: unknown, proof: unknown, transcript: string, joinerKey: string): InviteCheck {
      const rec = typeof id === 'string' ? book.get(id) : undefined
      if (!rec) return { ok: false, why: 'unknown' }
      if (rec.used) return { ok: false, why: 'used' }
      if (rec.failures >= maxFailures) return { ok: false, why: 'locked' }
      if (now() > rec.expiresAt) return { ok: false, why: 'expired' }
      if (!sameProof(proof, inviteProof(rec.key, 'join', transcript))) {
        rec.failures++
        return { ok: false, why: rec.failures >= maxFailures ? 'locked' : 'bad-proof' }
      }
      rec.used = true
      rec.usedBy = joinerKey
      return { ok: true, invite: rec }
    },
    get: (id: string) => book.get(id) ?? null,
    open: (): InviteRecord[] => [...book.values()].filter((r) => !r.used && r.failures < maxFailures && r.expiresAt >= now()),
    revoke(id: string): boolean {
      return book.delete(id)
    }
  }
}
export type InviteBook = ReturnType<typeof createInviteBook>

export const INVITE_REFUSAL: Record<Exclude<InviteCheck, { ok: true }>['why'], string> = {
  unknown: 'That code isn’t open any more. Ask for a new one.',
  expired: 'That code ran out (they last 10 minutes). Ask for a new one.',
  used: 'That code was already used. Each code works once; ask for a new one.',
  locked: 'That code was tried wrongly too many times and is locked. Ask for a new one.',
  'bad-proof': 'That code doesn’t match. Check it and try again.'
}
