// Evani Remote's sealed channel (docs/remote.md), shared by the desktop
// (src/main/remoteHubCore.ts) and the phone page (src/renderer/src/remote/).
//
// No home-made primitives: everything is TweetNaCl (an audited port of NaCl):
// - nacl.box (X25519 + XSalsa20-Poly1305) seals the pairing request and the
//   hello / welcome between the desktop's and the device's long-term keys;
// - nacl.box.before gives the session key from two fresh (ephemeral) keys, so
//   a stolen long-term key can't open traffic recorded earlier;
// - nacl.secretbox (XSalsa20-Poly1305) seals every frame after that;
// - nacl.hash (SHA-512) makes the check code; nacl.randomBytes the secrets.
// The same library runs in Node and in the phone's browser (it only needs
// crypto.getRandomValues, which plain-http pages have), and a relay in the
// middle (phase 2) sees only sealed frames.
//
// What is ours is only the order of messages (a small handshake in the shape
// of Noise KK) and the framing: one direction byte and a counter as each
// frame's nonce, so frames must arrive exactly in order, once.

import nacl from 'tweetnacl'

export const REMOTE_PROTOCOL = 1
export const PAIR_TTL_MS = 120_000 // the QR code's one-time secret lasts 2 minutes
export const PAIR_MAX_FAILURES = 3 // then the code is locked and a new one is needed
export const PENDING_TTL_MS = 120_000 // a phone waits this long for you to approve it
export const MAX_FRAME_CHARS = 512 * 1024 // a device's frames (calls) are small
export const MAX_WIRE_CHARS = 64 * 1024 * 1024 // the desktop's (a long chat, a big email)

export type RemoteScope = 'view' | 'send'
export const isScope = (v: unknown): v is RemoteScope => v === 'view' || v === 'send'

// ---- Bytes and text ----

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const B64_INDEX = new Map([...B64].map((c, i) => [c, i]))

// Base64url without padding (fits in a URL fragment and a QR code).
export function toB64(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = bytes[i] << 16
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63]
  }
  return out
}

// Strict: anything that isn't base64url (or has a wrong length) gives null.
export function fromB64(text: unknown, maxBytes = 1 << 20): Uint8Array | null {
  if (typeof text !== 'string' || text.length % 4 === 1 || text.length > Math.ceil((maxBytes * 4) / 3)) return null
  const out = new Uint8Array(Math.floor((text.length * 3) / 4))
  let o = 0
  for (let i = 0; i < text.length; i += 4) {
    let n = 0
    const chunk = Math.min(4, text.length - i)
    for (let j = 0; j < 4; j++) {
      const v = j < chunk ? B64_INDEX.get(text[i + j]) : 0
      if (v === undefined) return null
      n = (n << 6) | v
    }
    out[o++] = (n >> 16) & 255
    if (chunk > 2) out[o++] = (n >> 8) & 255
    if (chunk > 3) out[o++] = n & 255
  }
  return out.subarray(0, o)
}

const keyOf = (v: unknown): Uint8Array | null => {
  const k = fromB64(v, 64)
  return k && k.length === nacl.box.publicKeyLength ? k : null
}
export const publicKeyOf = keyOf

function jsonBytes(value: unknown): Uint8Array {
  return enc.encode(JSON.stringify(value))
}

function parseBytes(bytes: Uint8Array | null): unknown {
  if (!bytes) return null
  try {
    return JSON.parse(dec.decode(bytes))
  } catch {
    return null
  }
}

// ---- Keys ----

export interface KeyPair {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export const newKeyPair = (): KeyPair => nacl.box.keyPair()
export const keyPairFromSecret = (secretKey: Uint8Array): KeyPair => nacl.box.keyPair.fromSecretKey(secretKey)
export const randomBytes = (n: number): Uint8Array => nacl.randomBytes(n)
export const randomId = (bytes = 12): string => toB64(nacl.randomBytes(bytes))

// Constant-time comparison of two byte strings (for the pairing secret).
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length || !a.length) return false
  return nacl.verify(a, b)
}

// ---- Public-key boxes (pairing, hello, welcome) ----

export interface Boxed {
  n: string // nonce
  c: string // ciphertext
}

export function sealTo(value: unknown, theirPublicKey: Uint8Array, mySecretKey: Uint8Array): Boxed {
  const nonce = nacl.randomBytes(nacl.box.nonceLength)
  return { n: toB64(nonce), c: toB64(nacl.box(jsonBytes(value), nonce, theirPublicKey, mySecretKey)) }
}

// The value, or null when it doesn't open (wrong keys, changed on the way, not JSON).
export function openFrom(boxed: { n?: unknown; c?: unknown }, theirPublicKey: Uint8Array, mySecretKey: Uint8Array): unknown {
  const nonce = fromB64(boxed?.n, 64)
  const box = fromB64(boxed?.c)
  if (!nonce || nonce.length !== nacl.box.nonceLength || !box) return null
  return parseBytes(nacl.box.open(box, nonce, theirPublicKey, mySecretKey))
}

// ---- The check code both screens show while pairing ----

// Six digits from both public keys: if they match on the phone and the
// desktop, nobody swapped a key in between.
export function checkCode(desktopPublicKey: Uint8Array, devicePublicKey: Uint8Array): string {
  const label = enc.encode('evani-remote check v1')
  const all = new Uint8Array(label.length + desktopPublicKey.length + devicePublicKey.length)
  all.set(label)
  all.set(desktopPublicKey, label.length)
  all.set(devicePublicKey, label.length + desktopPublicKey.length)
  const h = nacl.hash(all)
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0
  const digits = String(n % 1_000_000).padStart(6, '0')
  return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

// ---- The QR code ----

// What the QR code carries, in the page address's #fragment (never sent to
// any server, even the desktop's own): the desktop's public key, the offer's
// id and its one-time secret, and when it runs out.
export interface PairOffer {
  v: number
  pk: string // the desktop's long-term public key
  pid: string // this offer's id
  s: string // the one-time secret (32 random bytes)
  exp: number // ms since 1970
  // Through Evani's relay (relayProtocol.ts RelayOfferPart, checked there): the relay's
  // address, the PC's rendezvous id and a one-time ticket. None: the page's own address (a hidden test copy's server on this PC).
  r?: { u: string; id: string; t: string }
}

export function encodeOffer(offer: PairOffer): string {
  return toB64(jsonBytes(offer))
}

export function decodeOffer(text: unknown): PairOffer | null {
  const o = parseBytes(fromB64(text, 4096)) as Partial<PairOffer> | null
  if (!o || typeof o !== 'object' || o.v !== REMOTE_PROTOCOL) return null
  if (!keyOf(o.pk) || typeof o.pid !== 'string' || !o.pid || o.pid.length > 64) return null
  const s = fromB64(o.s, 64)
  if (!s || s.length !== 32 || typeof o.exp !== 'number' || !Number.isFinite(o.exp)) return null
  const r = o.r as Record<string, unknown> | undefined
  const relay = r && typeof r === 'object' && [r.u, r.id, r.t].every((x) => typeof x === 'string' && x.length <= 200) ? { r: { u: r.u as string, id: r.id as string, t: r.t as string } } : {}
  return { v: o.v, pk: o.pk!, pid: o.pid, s: o.s!, exp: o.exp, ...relay }
}

// ---- The session after the handshake ----

// Frames are sealed with one shared key and a nonce made of who sent it and a
// counter: the desktop and the device never use the same nonce, and each side
// opens frames only in the exact order they were sent (a frame replayed,
// dropped or swapped doesn't open, and the link is closed).
export type Side = 'desktop' | 'device'
const DIRECTION: Record<Side, number> = { device: 1, desktop: 2 }

function nonceFor(direction: number, counter: number): Uint8Array {
  const n = new Uint8Array(nacl.secretbox.nonceLength)
  n[0] = direction
  // The counter's 53 bits, big-endian, in the last 8 bytes.
  const hi = Math.floor(counter / 0x1_0000_0000)
  const lo = counter >>> 0
  n[16] = (hi >>> 24) & 255
  n[17] = (hi >>> 16) & 255
  n[18] = (hi >>> 8) & 255
  n[19] = hi & 255
  n[20] = (lo >>> 24) & 255
  n[21] = (lo >>> 16) & 255
  n[22] = (lo >>> 8) & 255
  n[23] = lo & 255
  return n
}

export interface Session {
  seal(value: unknown): string
  // The next frame's value, or null when it doesn't open (the caller closes the link).
  open(frame: unknown): unknown
}

export function sessionKey(theirEphemeralPublicKey: Uint8Array, myEphemeralSecretKey: Uint8Array): Uint8Array {
  return nacl.box.before(theirEphemeralPublicKey, myEphemeralSecretKey)
}

export function createSession(key: Uint8Array, me: Side): Session {
  if (key.length !== nacl.secretbox.keyLength) throw new Error('bad session key')
  const out = DIRECTION[me]
  const back = DIRECTION[me === 'desktop' ? 'device' : 'desktop']
  let sent = 0
  let received = 0
  let broken = false
  return {
    seal(value) {
      if (sent >= Number.MAX_SAFE_INTEGER) throw new Error('session used up')
      return toB64(nacl.secretbox(jsonBytes(value), nonceFor(out, sent++), key))
    },
    open(frame) {
      if (broken) return null
      const box = fromB64(frame, 64 << 20)
      const plain = box ? nacl.secretbox.open(box, nonceFor(back, received), key) : null
      if (!plain) {
        broken = true // one bad frame ends the session: no guessing at what went wrong
        return null
      }
      received++
      return parseBytes(plain)
    }
  }
}

// ---- Wire frames (text, JSON) ----
// Before the session: pair / pending / paired / refused, hello / welcome, error.
// After it: { t: 's', c } only, holding one of the inner messages below.

export type WireFrame =
  | ({ t: 'pair'; v: number; pid: string; dpk: string } & Boxed) // c: { s, name }
  | { t: 'pending' }
  | ({ t: 'paired' } & Boxed) // c: { id, name, scope }
  | ({ t: 'hello'; v: number; dpk: string } & Boxed) // c: { epk }
  | ({ t: 'welcome' } & Boxed) // c: { epk, id, name, scope }
  | { t: 's'; c: string }
  | { t: 'error'; code: RemoteErrorCode; msg?: string }

export type RemoteErrorCode = 'bad-frame' | 'expired' | 'locked' | 'refused' | 'unknown-device' | 'revoked' | 'busy' | 'closed' | 'version'

export type InnerMessage =
  | { k: 'call'; id: number; m: string; a: unknown[] } // device -> desktop
  | { k: 'reply'; id: number; ok: true; v: unknown } // desktop -> device
  | { k: 'reply'; id: number; ok: false; e: string }
  | { k: 'event'; ch: string; a: unknown[] }
  | { k: 'bye'; why: 'revoked' | 'off' | 'closed' }

export function parseWire(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || text.length > MAX_WIRE_CHARS) return null
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) && typeof v.t === 'string' ? v : null
  } catch {
    return null
  }
}
