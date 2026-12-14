// Checks that a downloaded Evani.App installer is one the owner released: its
// minisign signature (the one in the release site's update feed,
// shell/latest.json platforms.windows-x86_64.signature) against the release key
// the app trusts (rust-shell/shell/tauri.conf.json plugins.updater.pubkey, the
// same check the shell's own updater makes). Used by Settings › Recover before
// it puts an earlier released version back (src/main/recover.ts), and again by
// shell-updater.mjs --recover before it runs that installer.
//
// minisign, as tauri-plugin-updater writes and checks it:
//   public key  base64 of "untrusted comment: …\n<base64: 'Ed' | key id (8) | ed25519 key (32)>\n"
//   signature   base64 of "untrusted comment: …\n<base64: 'ED' | key id (8) | signature (64)>\n
//               trusted comment: timestamp:… file:… version:<v>\n<base64: global signature (64)>\n"
//   'ED' signs the file's BLAKE2b-512 hash ('Ed', the file itself); the global
//   signature covers the signature followed by the trusted comment, so the
//   version it names can't be changed either.
// No new dependency: Node's crypto has ed25519 and BLAKE2b-512.

import crypto from 'node:crypto'
import fs from 'node:fs'

// The release key (tauri.conf.json plugins.updater.pubkey; tests check they match).
export const RELEASE_PUBKEY =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEJERDQwODA5ODExRTNERkYKUldUL1BSNkJDUWpVdlVxUXYwWUpRT2YvalpndWtPTFZqV1R6bk1iRUh5eVNhVDI2QUp6dmp6VnQK'

// The text of a key or signature, given as itself or base64 of it (Tauri's form).
function textOf(value) {
  const s = String(value ?? '').trim()
  if (!s) return ''
  if (s.includes('untrusted comment:')) return s
  try {
    return Buffer.from(s, 'base64').toString('utf8')
  } catch {
    return ''
  }
}

const lines = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)

// { keyId (hex), key (32 bytes) } or throws.
export function parsePublicKey(value) {
  const l = lines(textOf(value))
  const body = Buffer.from(l.find((x) => !x.startsWith('untrusted comment:')) ?? '', 'base64')
  if (body.length !== 42 || body.subarray(0, 2).toString('latin1') !== 'Ed') throw new Error("the release key isn't a minisign public key")
  return { keyId: body.subarray(2, 10).toString('hex'), key: body.subarray(10) }
}

// { alg, keyId, sig, trusted, globalSig } or throws.
export function parseSignature(value) {
  const l = lines(textOf(value))
  const i = l.findIndex((x) => !x.startsWith('untrusted comment:'))
  const body = Buffer.from(l[i] ?? '', 'base64')
  const trustedLine = l[i + 1] ?? ''
  const globalSig = Buffer.from(l[i + 2] ?? '', 'base64')
  const alg = body.subarray(0, 2).toString('latin1')
  if (body.length !== 74 || (alg !== 'ED' && alg !== 'Ed')) throw new Error("the signature isn't a minisign signature")
  if (!trustedLine.startsWith('trusted comment: ') || globalSig.length !== 64) throw new Error('the signature has no trusted comment')
  return { alg, keyId: body.subarray(2, 10).toString('hex'), sig: body.subarray(10), trusted: trustedLine.slice('trusted comment: '.length), globalSig }
}

// The version the trusted comment names ("… version:0.2.2"), or null.
export function trustedVersion(trusted) {
  const m = /(?:^|\s)version:(\S+)/.exec(String(trusted ?? ''))
  return m ? m[1] : null
}

function ed25519(key) {
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key).toString('base64url') }, format: 'jwk' })
}

// Check `data` (the file's bytes, or for 'ED' its BLAKE2b-512 hash: `prehashed`)
// against a parsed signature and key. Returns { ok, why, version }.
export function verifyParsed({ message, prehashed }, sig, pub) {
  if (sig.keyId !== pub.keyId) return { ok: false, why: 'it was signed with a different key than the release key', version: null }
  if ((sig.alg === 'ED') !== prehashed) return { ok: false, why: 'the signature and the check disagree on hashing', version: null }
  const key = ed25519(pub.key)
  if (!crypto.verify(null, message, key, sig.sig)) return { ok: false, why: "its signature doesn't match the file (it was changed or damaged)", version: null }
  const global = Buffer.concat([sig.sig, Buffer.from(sig.trusted, 'utf8')])
  if (!crypto.verify(null, global, key, sig.globalSig)) return { ok: false, why: "the signature's trusted comment was changed", version: null }
  return { ok: true, why: '', version: trustedVersion(sig.trusted) }
}

async function blake2b512(file) {
  const hash = crypto.createHash('blake2b512')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest()
}

// Is `file` the release `version` the owner signed? Returns { ok, why, version }.
// `expectVersion`: the version it must be (the trusted comment names it).
export async function verifyRelease(file, signature, { pubkey = RELEASE_PUBKEY, expectVersion = null } = {}) {
  let sig
  let pub
  try {
    sig = parseSignature(signature)
    pub = parsePublicKey(pubkey)
  } catch (e) {
    return { ok: false, why: e.message, version: null }
  }
  let r
  try {
    r = sig.alg === 'ED' ? verifyParsed({ message: await blake2b512(file), prehashed: true }, sig, pub) : verifyParsed({ message: fs.readFileSync(file), prehashed: false }, sig, pub)
  } catch (e) {
    return { ok: false, why: `it couldn't be read (${e.message})`, version: null }
  }
  if (r.ok && expectVersion && r.version !== expectVersion) return { ok: false, why: `it is signed as version ${r.version ?? '(none)'}, not ${expectVersion}`, version: r.version }
  return r
}
