// Evani Plus promo codes (Settings › Evani Plus › Promo code). A promo code is another source of
// the same Premium answer every gate reads (src/shared/entitlement.ts resolvePremium, source
// 'promo'); nothing here decides on its own what counts as Plus.
//
// A signed code is checked offline: the owner signs it with an Ed25519 key that never leaves
// their keys folder (scripts/promo-mint.mjs), and the app ships only the public key
// (promoPublicKey.ts). So a code can't be made up, and its end date can't be changed: both are
// inside what is signed. The stored entitlement is the code itself, checked again every time it
// is loaded, so editing entitlement.json can't extend it either.
//
// Format: "EVANI-" then groups of 5 Crockford base32 characters (0-9 and A-Z without I, L, O, U),
// 117 characters for 73 bytes:
//   [0]      version (1)
//   [1..4]   end: seconds since 1970, big-endian
//   [5..8]   code id: 4 random bytes (tells codes apart; the mint script logs it with its note)
//   [9..72]  Ed25519 signature over "evani-promo v1\n" + bytes 0..8
// Reading forgives case, spaces, dashes and the look-alikes I/L (1) and O (0).
//
// Entering a code goes through PromoVerifier, so a later online check (short, single-use codes
// that the evani.app server swaps for a signed proof) can plug in without changing the UI or the
// entitlement: whatever a verifier accepts, what is stored is a signed proof this file checks.
//
// Pure (tweetnacl only, no relative imports), so scripts/promo-mint.mjs can import it directly.

import nacl from 'tweetnacl'

export const PROMO_PREFIX = 'EVANI'
export const PROMO_VERSION = 1
const PAYLOAD_BYTES = 9
const SIG_BYTES = 64
const CODE_BYTES = PAYLOAD_BYTES + SIG_BYTES
const BODY_CHARS = Math.ceil((CODE_BYTES * 8) / 5) // 117
const GROUP = 5
export const PROMO_MAX_INPUT = 400 // longest text the promo box passes on (spaces, dashes and all)
const DOMAIN = 'evani-promo v1\n'
// No real code ends before this (2026-01-01): an earlier end means a broken code.
const EARLIEST_END = 1767225600

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const VALUE: Record<string, number> = {}
for (let i = 0; i < ALPHABET.length; i++) VALUE[ALPHABET[i]] = i
VALUE.I = 1
VALUE.L = 1
VALUE.O = 0

export function base32Encode(bytes: Uint8Array): string {
  let out = ''
  let acc = 0
  let bits = 0
  for (const b of bytes) {
    acc = (acc << 8) | b
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(acc >>> (bits - 5)) & 31]
      bits -= 5
    }
    acc &= (1 << bits) - 1
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31]
  return out
}

// null: a character outside the alphabet, or leftover bits that aren't zero (not a code we made).
export function base32Decode(text: string, byteCount: number): Uint8Array | null {
  if (text.length !== Math.ceil((byteCount * 8) / 5)) return null
  const out = new Uint8Array(byteCount)
  let acc = 0
  let bits = 0
  let n = 0
  for (const ch of text) {
    const v = VALUE[ch]
    if (v === undefined) return null
    acc = (acc << 5) | v
    bits += 5
    if (bits >= 8) {
      if (n < byteCount) out[n++] = (acc >>> (bits - 8)) & 255
      bits -= 8
    }
    acc &= (1 << bits) - 1
  }
  if (n !== byteCount || acc !== 0) return null
  return out
}

const signedMessage = (payload: Uint8Array): Uint8Array => {
  const d = new TextEncoder().encode(DOMAIN)
  const m = new Uint8Array(d.length + payload.length)
  m.set(d, 0)
  m.set(payload, d.length)
  return m
}

const group = (body: string): string => body.match(new RegExp(`.{1,${GROUP}}`, 'g'))!.join('-')

// The code as the mint script prints it: EVANI-XXXXX-XXXXX-…
export const formatPromoCode = (bytes: Uint8Array): string => `${PROMO_PREFIX}-${group(base32Encode(bytes))}`

// What a typed or pasted code says, before any signature check.
export type PromoParse =
  | { ok: true; bytes: Uint8Array; version: number; expiresAt: number; id: string; canonical: string }
  | { ok: false }

export function parsePromoCode(raw: unknown): PromoParse {
  if (typeof raw !== 'string' || raw.length > PROMO_MAX_INPUT) return { ok: false }
  const flat = raw.toUpperCase().replace(/[\s\-‐-―_.]+/g, '')
  if (!flat.startsWith(PROMO_PREFIX)) return { ok: false }
  const body = flat.slice(PROMO_PREFIX.length)
  const bytes = base32Decode(body, CODE_BYTES)
  if (!bytes || bytes[0] !== PROMO_VERSION) return { ok: false }
  const expiresSec = ((bytes[1] << 24) >>> 0) + (bytes[2] << 16) + (bytes[3] << 8) + bytes[4]
  if (expiresSec < EARLIEST_END) return { ok: false }
  const id = Array.from(bytes.subarray(5, 9), (b) => b.toString(16).padStart(2, '0')).join('')
  return { ok: true, bytes, version: bytes[0], expiresAt: expiresSec * 1000, id, canonical: formatPromoCode(bytes) }
}

// The signature check alone (the end date is the caller's to compare with now).
export type SignedPromo = { status: 'signed'; id: string; expiresAt: number; proof: string } | { status: 'invalid' } | { status: 'tampered' }

export function checkSignedPromo(raw: unknown, publicKey: Uint8Array | null | undefined): SignedPromo {
  const p = parsePromoCode(raw)
  if (!p.ok) return { status: 'invalid' }
  if (!publicKey || publicKey.length !== nacl.sign.publicKeyLength) return { status: 'tampered' }
  const payload = p.bytes.subarray(0, PAYLOAD_BYTES)
  const sig = p.bytes.subarray(PAYLOAD_BYTES)
  let good = false
  try {
    good = nacl.sign.detached.verify(signedMessage(payload), sig, publicKey)
  } catch {
    good = false
  }
  return good ? { status: 'signed', id: p.id, expiresAt: p.expiresAt, proof: p.canonical } : { status: 'tampered' }
}

// Making a code (scripts/promo-mint.mjs and the tests, with their own keys).
export function mintPromoCode(o: { secretKey: Uint8Array; expiresAt: number; id?: Uint8Array }): string {
  const sec = Math.floor(o.expiresAt / 1000)
  if (!Number.isFinite(sec) || sec < EARLIEST_END || sec > 0xffffffff) throw new Error('The end date is out of range.')
  const id = o.id ?? nacl.randomBytes(4)
  if (id.length !== 4) throw new Error('A code id is 4 bytes.')
  const payload = new Uint8Array(PAYLOAD_BYTES)
  payload[0] = PROMO_VERSION
  payload[1] = (sec >>> 24) & 255
  payload[2] = (sec >>> 16) & 255
  payload[3] = (sec >>> 8) & 255
  payload[4] = sec & 255
  payload.set(id, 5)
  const sig = nacl.sign.detached(signedMessage(payload), o.secretKey)
  const all = new Uint8Array(CODE_BYTES)
  all.set(payload, 0)
  all.set(sig, PAYLOAD_BYTES)
  return formatPromoCode(all)
}

export const newPromoKeyPair = (): { publicKey: Uint8Array; secretKey: Uint8Array } => nacl.sign.keyPair()
export const promoKeyPairFromSeed = (seed: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } => nacl.sign.keyPair.fromSeed(seed)
export const PROMO_BODY_CHARS = BODY_CHARS

export function publicKeyFromBase64(b64: string): Uint8Array | null {
  if (typeof b64 !== 'string' || !b64.trim()) return null
  try {
    const k = Uint8Array.from(atob(b64.trim()), (c) => c.charCodeAt(0))
    return k.length === nacl.sign.publicKeyLength ? k : null
  } catch {
    return null
  }
}

// ---- Entering a code: the verifier interface ----

// What a verifier says about a code. ok: the signed proof to store (always checkable offline).
export type PromoCheck =
  | { ok: true; proof: string; id: string; expiresAt: number }
  | { ok: false; outcome: 'invalid' | 'tampered' | 'expired'; expiresAt?: number }

export interface PromoVerifier {
  name: string
  // This verifier knows this kind of code (a signed EVANI code; later perhaps a short one).
  handles(code: string): boolean
  // Async so an online check can plug in; the signed one answers at once.
  verify(code: string, now: number): Promise<PromoCheck>
}

export function signedPromoVerifier(publicKey: Uint8Array | null): PromoVerifier {
  return {
    name: 'signed',
    handles: (code) => code.toUpperCase().replace(/[\s\-‐-―_.]+/g, '').startsWith(PROMO_PREFIX),
    verify: async (code, now) => {
      const s = checkSignedPromo(code, publicKey)
      if (s.status !== 'signed') return { ok: false, outcome: s.status }
      if (s.expiresAt <= now) return { ok: false, outcome: 'expired', expiresAt: s.expiresAt }
      return { ok: true, proof: s.proof, id: s.id, expiresAt: s.expiresAt }
    }
  }
}
