// The Evani harness request protocol, shared by the server (platform/server)
// and the Evani.App harness (src/main/evaniPlatformCore.ts), so both sign and
// check requests the same way. Pure: node:crypto only, no other imports.
//
// Every upload, download, fork and library request from the harness carries:
//   - Authorization: Bearer <access token>   (the harness session)
//   - X-Evani-Device:    the device id (a hash of the device's Ed25519 public key)
//   - X-Evani-Timestamp: milliseconds since 1970
//   - X-Evani-Nonce:     16 random bytes, base64url, never reused
//   - X-Evani-Signature: Ed25519 signature of canonicalRequest(...) by the
//                        device's private key, which never leaves the harness
// The canonical request covers the method, path, query, timestamp, nonce,
// device, a hash of the body and a hash of the bearer token, so a signature
// can't be moved to another request, another body or another session.

import crypto from 'node:crypto'

export const PROTOCOL = 'EVANI-HARNESS-1'

export const HEADERS = {
  device: 'x-evani-device',
  timestamp: 'x-evani-timestamp',
  nonce: 'x-evani-nonce',
  signature: 'x-evani-signature'
} as const

// How far a request's timestamp may be from the server's clock.
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000
// How long a nonce is remembered (longer than the skew window both ways).
export const NONCE_TTL_MS = 2 * MAX_CLOCK_SKEW_MS + 60 * 1000

export const b64url = (buf: Uint8Array): string => Buffer.from(buf).toString('base64url')
export const fromB64url = (s: string): Buffer => Buffer.from(s, 'base64url')
export const sha256Hex = (data: Uint8Array | string): string => crypto.createHash('sha256').update(data).digest('hex')

// Sorted, encoded query string ('' when there is none).
export function canonicalQuery(query: Record<string, string | undefined> | undefined): string {
  if (!query) return ''
  return Object.keys(query)
    .filter((k) => query[k] !== undefined)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(query[k]))}`)
    .join('&')
}

export interface CanonicalParts {
  method: string
  path: string
  query?: Record<string, string | undefined>
  timestamp: string
  nonce: string
  deviceId: string
  body?: Uint8Array | string
  token?: string // the bearer token, if the request has one
}

export function canonicalRequest(p: CanonicalParts): string {
  return [
    PROTOCOL,
    p.method.toUpperCase(),
    p.path,
    canonicalQuery(p.query),
    p.timestamp,
    p.nonce,
    p.deviceId,
    sha256Hex(p.body ?? ''),
    p.token ? sha256Hex(p.token) : '-'
  ].join('\n')
}

// ---- Device keys ----

export interface DeviceKey {
  publicKey: string // raw 32-byte Ed25519 public key, base64url
  privateKeyPkcs8: string // PKCS#8 DER, base64url (kept encrypted by the harness)
  deviceId: string
}

export function deviceIdFor(publicKey: string): string {
  return b64url(crypto.createHash('sha256').update(fromB64url(publicKey)).digest()).slice(0, 32)
}

export function generateDeviceKey(): DeviceKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string }
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer
  return { publicKey: jwk.x, privateKeyPkcs8: b64url(pkcs8), deviceId: deviceIdFor(jwk.x) }
}

export function isPublicKey(s: unknown): s is string {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s) && fromB64url(s).length === 32
}

function publicKeyObject(publicKey: string): crypto.KeyObject {
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' })
}

// ---- Signing (harness) ----

export interface SignInput {
  method: string
  path: string
  query?: Record<string, string | undefined>
  body?: Uint8Array | string
  token?: string
  key: Pick<DeviceKey, 'privateKeyPkcs8' | 'deviceId'>
  now?: number
  nonce?: string
}

// The headers to add to a request (Authorization is added by the caller).
export function signRequest(input: SignInput): Record<string, string> {
  const timestamp = String(input.now ?? Date.now())
  const nonce = input.nonce ?? b64url(crypto.randomBytes(16))
  const canonical = canonicalRequest({ ...input, timestamp, nonce, deviceId: input.key.deviceId })
  const priv = crypto.createPrivateKey({ key: fromB64url(input.key.privateKeyPkcs8), format: 'der', type: 'pkcs8' })
  const signature = b64url(crypto.sign(null, Buffer.from(canonical), priv))
  return {
    [HEADERS.device]: input.key.deviceId,
    [HEADERS.timestamp]: timestamp,
    [HEADERS.nonce]: nonce,
    [HEADERS.signature]: signature
  }
}

// ---- Checking (server) ----

export interface SignedHeaders {
  deviceId: string
  timestamp: string
  nonce: string
  signature: string
}

// The four signature headers, or null when any is missing or malformed.
export function readSignedHeaders(headers: Record<string, string | undefined>): SignedHeaders | null {
  const deviceId = headers[HEADERS.device]
  const timestamp = headers[HEADERS.timestamp]
  const nonce = headers[HEADERS.nonce]
  const signature = headers[HEADERS.signature]
  if (!deviceId || !timestamp || !nonce || !signature) return null
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(deviceId)) return null
  if (!/^\d{10,16}$/.test(timestamp)) return null
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return null
  if (!/^[A-Za-z0-9_-]{40,200}$/.test(signature)) return null
  return { deviceId, timestamp, nonce, signature }
}

export type SignatureProblem = 'stale-signature' | 'bad-signature' | 'device-mismatch'

// Checks the signature against the device's public key. The nonce's
// single use is the caller's job (it needs storage).
export function checkSignature(
  signed: SignedHeaders,
  req: { method: string; path: string; query?: Record<string, string | undefined>; body?: Uint8Array | string; token?: string },
  publicKey: string,
  now: number
): SignatureProblem | null {
  if (deviceIdFor(publicKey) !== signed.deviceId) return 'device-mismatch'
  if (Math.abs(now - Number(signed.timestamp)) > MAX_CLOCK_SKEW_MS) return 'stale-signature'
  const canonical = canonicalRequest({ ...req, timestamp: signed.timestamp, nonce: signed.nonce, deviceId: signed.deviceId })
  try {
    return crypto.verify(null, Buffer.from(canonical), publicKeyObject(publicKey), fromB64url(signed.signature)) ? null : 'bad-signature'
  } catch {
    return 'bad-signature'
  }
}

// ---- PKCE (RFC 7636, S256) ----

export function pkceVerifier(): string {
  return b64url(crypto.randomBytes(32))
}

export function pkceChallenge(verifier: string): string {
  return b64url(crypto.createHash('sha256').update(verifier).digest())
}

// A loopback redirect the harness may use (RFC 8252 section 7.3).
export function isLoopbackRedirect(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 200) return false
  try {
    const u = new URL(uri)
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === '[::1]') && !!u.port && u.pathname === '/callback' && !u.search && !u.hash && !u.username
  } catch {
    return false
  }
}

// ---- Shared request and reply shapes ----

export { PLAYGROUND_DEFINITION, PLAYGROUND_MAX_TOTAL_BYTES, PLAYGROUND_MAX_TOTAL_MB, PLAYGROUND_SIZE_RULE, ASSET_TYPE_NAMES, ASSET_TYPES, ITEM_KINDS, KIND_CHOICES, KIND_NAMES, kindOf, kindTitleOf, kindWithA, kindWordOf, needsShowcase, parseAssetType, readKind, SHOWCASE_TYPES, DEFAULT_LICENCE, isOpenLicence, LICENCES, licenceById, OPEN_LICENCE_CHOICES, OPEN_LICENCES, OPEN_PROMISE, parseKind, readOneKind, ONE_KIND_SHORT, UPLOAD_LIMITS, type AssetType, type ItemKind, type Licence, type OneKind, type Visibility } from './catalog.ts'

// A version's read-only code preview: the file list and the text of small text files.
export interface PreviewManifest {
  files: { path: string; size: number }[]
  texts: { path: string; text: string }[]
}

export const PREVIEW_LIMITS = { files: 2000, texts: 40, textBytes: 64 * 1024, totalBytes: 512 * 1024 } as const

