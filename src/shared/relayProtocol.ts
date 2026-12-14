// Evani Remote's relay (docs/remote.md "Relay", relay/README.md): what the PC, the
// phone and the relay server (relay/server.mjs) agree on. Shared by the desktop
// (src/main/remoteRelayCore.ts) and the phone page (src/shared/relaySocket.ts).
//
// The relay is blind. It forwards opaque bytes between a PC and its paired phones,
// keyed by random-looking ids, and never holds a key that opens them:
//
// 1. Sign-in to the relay (Ed25519 challenge, as Happy Coder does): the relay sends
//    32 random bytes; the PC or phone signs them with its own relay signing key,
//    bound to its role and the PC's rendezvous id. The PC's rendezvous id is the
//    hash of its signing public key, so nobody else can take it over.
// 2. Who may reach a PC: phones the PC lists (`allow`, the relay ids of its paired
//    phones) or, while a pairing QR code is up, a phone holding that code's
//    one-time ticket (the relay keeps only the ticket's hash).
// 3. The tunnel (end to end, the relay can't open it): the phone makes a fresh
//    X25519 key pair for each connection and boxes to the PC's long-term public key
//    from the QR code; both sides then seal every frame with secretbox under that
//    shared key, a direction byte plus a counter as the nonce (in order, once).
//    Inside the tunnel run the hub's own frames (pair / hello / sealed session),
//    unchanged: so traffic is sealed twice, and the relay sees neither layer's keys.
//
// No home-made primitives: TweetNaCl only (sign = Ed25519, box = X25519 +
// XSalsa20-Poly1305, hash = SHA-512). The relay server checks the same signatures
// and hashes with Node's own crypto (tests check both agree).

import nacl from 'tweetnacl'
import { fromB64, publicKeyOf, toB64 } from './remoteProtocol'

export const RELAY_PROTOCOL = 1
// The hosted relay (relay/README.md). Not live until it is deployed and its DNS set.
export const DEFAULT_RELAY_URL = 'https://relay.evani.app'
export const RELAY_PATHS = { pc: '/pc', phone: '/phone' } as const
export const TICKET_BYTES = 16
export const SIGN_SEED_BYTES = 32
export const CHANNEL_HEADER_BYTES = 4 // the relay's channel number, in front of each PC frame
export const MAX_PHONE_FRAME_BYTES = 1024 * 1024 // a phone's calls are small (MAX_FRAME_CHARS + sealing)
export const MAX_PC_FRAME_BYTES = 16 * 1024 * 1024 // a long chat or a big email, sealed

export type RelayRole = 'pc' | 'phone'

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

// ---- Ids and signing keys ----

export interface SignKeys {
  publicKey: Uint8Array // Ed25519, 32 bytes
  secretKey: Uint8Array // Ed25519, 64 bytes (seed + public key)
}

export const newSignSeed = (): Uint8Array => nacl.randomBytes(SIGN_SEED_BYTES)
export const signKeysFromSeed = (seed: Uint8Array): SignKeys => nacl.sign.keyPair.fromSeed(seed)

// A relay id: the first 16 bytes of SHA-512("evani-relay id v1\n" + signing public key),
// base64url (22 characters). The PC's is its rendezvous id; a phone's is what the PC allows.
export function relayIdOf(signPublicKey: Uint8Array): string {
  return toB64(nacl.hash(concat(enc.encode('evani-relay id v1\n'), signPublicKey)).subarray(0, 16))
}

export const isRelayId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{22}$/.test(v)

// What gets signed to sign in: the role and the PC's id bind the signature to this
// use, the relay's fresh challenge makes it good for this connection only.
export function authMessage(role: RelayRole, rid: string, challenge: Uint8Array): Uint8Array {
  return concat(enc.encode(`evani-relay auth v${RELAY_PROTOCOL}\n${role}\n${rid}\n`), challenge)
}

export function signAuth(role: RelayRole, rid: string, challenge: Uint8Array, keys: SignKeys): string {
  return toB64(nacl.sign.detached(authMessage(role, rid, challenge), keys.secretKey))
}

export function verifyAuth(role: RelayRole, rid: string, challenge: Uint8Array, signPublicKey: Uint8Array, signature: unknown): boolean {
  const sig = fromB64(signature, 128)
  if (!sig || sig.length !== nacl.sign.signatureLength || signPublicKey.length !== nacl.sign.publicKeyLength) return false
  return nacl.sign.detached.verify(authMessage(role, rid, challenge), sig, signPublicKey)
}

// ---- The pairing ticket ----

export const newTicket = (): string => toB64(nacl.randomBytes(TICKET_BYTES))

// What the relay keeps (and compares): the hash, never the ticket itself.
export function ticketHash(ticket: string): string {
  return toB64(nacl.hash(enc.encode(`evani-relay ticket v1\n${ticket}`)).subarray(0, 32))
}

// ---- Addresses ----

// The relay's base address, https (or http only for this PC itself, for tests); null otherwise.
export function relayBase(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 200) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null
  return `${u.protocol}//${u.host}`
}

export function relaySocketUrl(base: string, role: RelayRole): string {
  return base.replace(/^http/, 'ws') + RELAY_PATHS[role]
}

// ---- The tunnel ----

export interface Tunnel {
  seal(text: string): Uint8Array
  // The next frame's text, or null when it doesn't open (then the link is closed).
  open(bytes: Uint8Array): string | null
}

const DIRECTION = { phone: 0x31, pc: 0x32 } as const // apart from the hub's own 1 and 2

function nonceFor(direction: number, counter: number): Uint8Array {
  const n = new Uint8Array(nacl.secretbox.nonceLength)
  n[0] = direction
  const hi = Math.floor(counter / 0x1_0000_0000)
  const lo = counter >>> 0
  for (let i = 0; i < 4; i++) {
    n[16 + i] = (hi >>> (24 - 8 * i)) & 255
    n[20 + i] = (lo >>> (24 - 8 * i)) & 255
  }
  return n
}

function tunnel(key: Uint8Array, me: RelayRole): Tunnel {
  const out = DIRECTION[me]
  const back = DIRECTION[me === 'pc' ? 'phone' : 'pc']
  let sent = 0
  let received = 0
  let broken = false
  return {
    seal(text) {
      if (sent >= Number.MAX_SAFE_INTEGER) throw new Error('tunnel used up')
      return nacl.secretbox(enc.encode(text), nonceFor(out, sent++), key)
    },
    open(bytes) {
      if (broken) return null
      const plain = nacl.secretbox.open(bytes, nonceFor(back, received), key)
      if (!plain) {
        broken = true // one bad frame ends it
        return null
      }
      received++
      try {
        return dec.decode(plain)
      } catch {
        broken = true
        return null
      }
    }
  }
}

// The phone's end: a fresh key pair for this connection; its public key goes in
// front of the first frame (the only thing the PC needs to open it).
export function phoneTunnel(pcBoxPublicKey: Uint8Array): Tunnel {
  const eph = nacl.box.keyPair()
  const key = nacl.box.before(pcBoxPublicKey, eph.secretKey)
  eph.secretKey.fill(0)
  const t = tunnel(key, 'phone')
  let first = true
  return {
    seal(text) {
      const box = t.seal(text)
      if (!first) return box
      first = false
      return concat(eph.publicKey, box)
    },
    open: (bytes) => t.open(bytes)
  }
}

// The PC's end, from a phone's first frame: the tunnel and that frame's text, or null.
export function acceptPhoneTunnel(first: Uint8Array, pcBoxSecretKey: Uint8Array): { tunnel: Tunnel; text: string } | null {
  if (first.length <= nacl.box.publicKeyLength + nacl.secretbox.overheadLength) return null
  const epk = first.slice(0, nacl.box.publicKeyLength)
  const key = nacl.box.before(epk, pcBoxSecretKey)
  const t = tunnel(key, 'pc')
  const text = t.open(first.subarray(nacl.box.publicKeyLength))
  return text === null ? null : { tunnel: t, text }
}

// ---- The QR code's relay part ----

// In the pairing offer (remoteProtocol.PairOffer.r): which relay, the PC's
// rendezvous id and the one-time ticket. The PC's public key is the offer's own pk.
export interface RelayOfferPart {
  u: string // the relay's base address
  id: string // the PC's rendezvous id
  t: string // the pairing ticket
}

export function relayPartOf(v: unknown): RelayOfferPart | null {
  const r = v as Partial<RelayOfferPart> | null
  if (!r || typeof r !== 'object') return null
  const u = relayBase(r.u)
  const t = fromB64(r.t, 64)
  if (!u || !isRelayId(r.id) || !t || t.length !== TICKET_BYTES) return null
  return { u, id: r.id, t: r.t! }
}

// What the phone keeps for a relay pairing (next to remoteClient's StoredDevice).
export interface StoredRelay {
  v: 1
  u: string // relay base
  id: string // the PC's rendezvous id
  pk: string // the PC's box public key (the tunnel's other end)
  seed: string // this phone's Ed25519 signing seed for the relay
}

export function readStoredRelay(text: string | null): StoredRelay | null {
  if (!text) return null
  try {
    const r = JSON.parse(text) as Partial<StoredRelay>
    const seed = fromB64(r?.seed, 64)
    if (r?.v !== 1 || !relayBase(r.u) || !isRelayId(r.id) || !publicKeyOf(r.pk) || !seed || seed.length !== SIGN_SEED_BYTES) return null
    return r as StoredRelay
  } catch {
    return null
  }
}
