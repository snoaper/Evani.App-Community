// Evani.Collaborate (docs/collaboration/evani-collaborate-design.md): who is who.
//
// Every Evani install has one Ed25519 identity (TweetNaCl's nacl.sign, the same audited library the
// Remote pairing uses). A person is known to peers by their public key only, never by an IP address
// or an account server. Everything a peer signs (governance events, room messages, the handshake) is
// signed over a canonical JSON form, so the same object always gives the same bytes.
// Pure: no Electron, no files. tests/collabCore.test.mjs.

import crypto from 'node:crypto'
import nacl from 'tweetnacl'
import { fromB64, toB64 } from '../../../shared/remoteProtocol'

export interface CollabIdentity {
  publicKey: string // base64url, 32 bytes
  secretKey: Uint8Array // 64 bytes (seed + public key), never leaves this PC
}

export const newIdentity = (): CollabIdentity => {
  const k = nacl.sign.keyPair()
  return { publicKey: toB64(k.publicKey), secretKey: k.secretKey }
}

export function identityFromSecret(secretB64: unknown): CollabIdentity | null {
  const secret = fromB64(secretB64, 128)
  if (!secret || secret.length !== nacl.sign.secretKeyLength) return null
  const k = nacl.sign.keyPair.fromSecretKey(secret)
  return { publicKey: toB64(k.publicKey), secretKey: k.secretKey }
}

export const secretOf = (id: CollabIdentity): string => toB64(id.secretKey)

export const isPublicKey = (v: unknown): v is string => {
  const k = fromB64(v, 64)
  return !!k && k.length === nacl.sign.publicKeyLength
}

export const sha256Hex = (data: string | Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex')

// The key one project's iroh endpoint uses (net/irohHostCore.ts): derived from the Collaborate key's
// seed and the project, under its own label. So the network helper process never holds the key that
// signs workspace events, the relay's endpoint ids aren't people's own keys, and two workspaces on one
// PC are two endpoints. A 32-byte Ed25519 seed (iroh's SecretKey).
export const irohSecret = (id: CollabIdentity, scope: string): Uint8Array =>
  new Uint8Array(crypto.createHash('sha256').update('evani-collab iroh key v1|').update(id.secretKey.subarray(0, 32)).update(`|${scope}`).digest())

// The endpoint's own signature (the same key iroh uses: an Ed25519 key from that seed).
export function signWithSeed(text: string, seed: Uint8Array): string {
  return toB64(nacl.sign.detached(enc.encode(text), nacl.sign.keyPair.fromSeed(seed).secretKey))
}
export const seedPublicHex = (seed: Uint8Array): string => Buffer.from(nacl.sign.keyPair.fromSeed(seed).publicKey).toString('hex')

// A short, stable id for a key (file names, the loopback address book).
export const keyId = (publicKey: string): string => sha256Hex(`evani-collab key v1|${publicKey}`).slice(0, 32)

// What people compare on both screens: "3f9a…c41e" (short) and the full one in groups of four.
export function fingerprint(publicKey: string): { short: string; full: string } {
  const hex = sha256Hex(`evani-collab fingerprint v1|${publicKey}`).slice(0, 32)
  return { short: `${hex.slice(0, 4)}…${hex.slice(-4)}`, full: hex.match(/.{4}/g)!.join(' ') }
}

// ---- Canonical JSON and signatures ----

// Keys sorted at every level, no undefined values: the same object always gives the same text.
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v === undefined ? null : v)).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(',')}}`
}

const enc = new TextEncoder()

export function signText(text: string, secretKey: Uint8Array): string {
  return toB64(nacl.sign.detached(enc.encode(text), secretKey))
}

export function verifyText(text: string, signature: unknown, publicKey: string): boolean {
  const sig = fromB64(signature, 128)
  const pk = fromB64(publicKey, 64)
  if (!sig || sig.length !== nacl.sign.signatureLength || !pk || pk.length !== nacl.sign.publicKeyLength) return false
  try {
    return nacl.sign.detached.verify(enc.encode(text), sig, pk)
  } catch {
    return false
  }
}

// Sign an object (its canonical form, under a label so a signature for one purpose never counts for another).
export const signObject = (label: string, value: unknown, secretKey: Uint8Array): string => signText(`${label}\n${canonical(value)}`, secretKey)
export const verifyObject = (label: string, value: unknown, signature: unknown, publicKey: string): boolean =>
  verifyText(`${label}\n${canonical(value)}`, signature, publicKey)
