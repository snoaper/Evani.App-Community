// The provenance check for a reference picture (Evani.commons, docs/evani-commons.md 2.3): a PNG
// made by an AI image service carries a C2PA manifest (a caBX chunk). This reads it and checks, with
// node:crypto only:
//   - the hard binding (c2pa.hash.data): SHA-256 of the file without the manifest equals the signed
//     hash, and the only bytes left out are the manifest's own chunk;
//   - every assertion the claim lists hashes to the value the claim signed;
//   - the claim's COSE_Sign1 signature verifies with the leaf certificate in its x5chain;
//   - the leaf chains, through the certificate authorities the picture carries, to a trust anchor on
//     the official C2PA Trust List (c2paTrustList.ts), each link a CA valid when the picture was made;
//   - the leaf is for document signing, belongs to a trusted signer and was valid when it was made;
//   - the claim says the picture was created by an AI model (c2pa.created, trainedAlgorithmicMedia).
// Pure: no network, no files. The anchors are the C2PA's own list (platform/scripts/c2pa-trust-list.mjs
// writes them; `--fetch --check` says whether they are still current). OpenAI's image service signs
// with "SSL.com C2PA ICA R1 2025", which "SSL.com C2PA RSA Root CA 2025" on that list issued.

import { createHash, constants as cryptoConstants, verify as cryptoVerify, X509Certificate } from 'node:crypto'
import { C2PA_TRUST_LIST, type C2paAnchor } from './c2paTrustList.ts'

// ---- Trust ----

export interface C2paTrust {
  // Trust anchors: the certificate authorities on the C2PA Trust List (base64 DER).
  anchors: Pick<C2paAnchor, 'name' | 'der'>[]
  // Signers whose pictures count as an AI image generator's own record: the leaf's organisation.
  signers: { organisation: string; words: string }[]
}

export const C2PA_TRUST: C2paTrust = {
  anchors: C2PA_TRUST_LIST.anchors,
  signers: [{ organisation: 'OpenAI OpCo, LLC', words: 'OpenAI’s image service' }]
}

const anchorCache = new WeakMap<object, X509Certificate | null>()
const anchorCert = (a: Pick<C2paAnchor, 'der'>): X509Certificate | null => {
  if (!anchorCache.has(a)) {
    try {
      anchorCache.set(a, new X509Certificate(Buffer.from(a.der, 'base64')))
    } catch {
      anchorCache.set(a, null)
    }
  }
  return anchorCache.get(a) ?? null
}

const validAt = (c: X509Certificate, at: number) => !Number.isFinite(at) || (at >= Date.parse(c.validFrom) && at <= Date.parse(c.validTo))

// The path from the leaf to a trust anchor: each step issued and signed by the next, every authority a CA
// valid at `at`. The anchor may be one the picture carries (a listed intermediate) or only on the list (a root).
export function chainToAnchor(leaf: X509Certificate, carried: X509Certificate[], trust: C2paTrust, at: number): { anchor: string } | null {
  const anchors = trust.anchors.map((a) => ({ name: a.name, cert: anchorCert(a) })).filter((a): a is { name: string; cert: X509Certificate } => !!a.cert)
  const signs = (child: X509Certificate, parent: X509Certificate) => parent.ca && child.checkIssued(parent) && child.verify(parent.publicKey) && validAt(parent, at)
  let cur = leaf
  const used = new Set<string>([leaf.fingerprint256])
  for (let depth = 0; depth < 6; depth++) {
    const listed = anchors.find((a) => signs(cur, a.cert))
    if (listed) return { anchor: listed.name }
    const next = carried.find((c) => !used.has(c.fingerprint256) && signs(cur, c))
    if (!next) return null
    // A carried authority that is itself on the list ends the path there.
    const same = anchors.find((a) => a.cert.fingerprint256 === next.fingerprint256)
    if (same) return { anchor: same.name }
    used.add(next.fingerprint256)
    cur = next
  }
  return null
}

const DOCUMENT_SIGNING = ['1.3.6.1.5.5.7.3.36', '1.3.6.1.4.1.62558.2.1']
const AI_SOURCE = /\/trainedAlgorithmicMedia$/

export type C2paResult =
  | { ok: true; signer: string; organisation: string; issuer: string; generator: string; agent: string | null; created: string | null; digitalSourceType: string }
  | { ok: false; reason: string }

// ---- A small CBOR reader (definite lengths only, which C2PA uses) ----

export type Cbor = number | bigint | string | boolean | null | undefined | Buffer | Cbor[] | Map<Cbor, Cbor> | { tag: number; value: Cbor }

export function readCbor(buf: Buffer, at = 0, depth = 0): [Cbor, number] {
  if (depth > 32) throw new Error('nested too deep')
  if (at >= buf.length) throw new Error('truncated')
  const ib = buf[at++]
  const mt = ib >> 5
  const ai = ib & 31
  let n = ai
  if (ai === 24) n = buf[at++]
  else if (ai === 25) (n = buf.readUInt16BE(at)), (at += 2)
  else if (ai === 26) (n = buf.readUInt32BE(at)), (at += 4)
  else if (ai === 27) {
    const big = buf.readBigUInt64BE(at)
    at += 8
    if (mt === 7) return [buf.readDoubleBE(at - 8), at]
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      if (mt === 0) return [big, at]
      throw new Error('too large')
    }
    n = Number(big)
  } else if (ai > 27) throw new Error('indefinite or reserved length')
  switch (mt) {
    case 0:
      return [n, at]
    case 1:
      return [-1 - n, at]
    case 2:
      if (at + n > buf.length) throw new Error('truncated')
      return [buf.subarray(at, at + n), at + n]
    case 3:
      if (at + n > buf.length) throw new Error('truncated')
      return [buf.toString('utf8', at, at + n), at + n]
    case 4: {
      if (n > 10_000) throw new Error('too long')
      const out: Cbor[] = []
      for (let i = 0; i < n; i++) {
        const [v, next] = readCbor(buf, at, depth + 1)
        out.push(v)
        at = next
      }
      return [out, at]
    }
    case 5: {
      if (n > 10_000) throw new Error('too long')
      const m = new Map<Cbor, Cbor>()
      for (let i = 0; i < n; i++) {
        const [k, a] = readCbor(buf, at, depth + 1)
        const [v, b] = readCbor(buf, a, depth + 1)
        m.set(k, v)
        at = b
      }
      return [m, at]
    }
    case 6: {
      const [v, next] = readCbor(buf, at, depth + 1)
      return [{ tag: n, value: v }, next]
    }
    default:
      if (ai === 20) return [false, at]
      if (ai === 21) return [true, at]
      if (ai === 22) return [null, at]
      if (ai === 23) return [undefined, at]
      if (ai === 25) return [halfFloat(buf.readUInt16BE(at - 2)), at]
      if (ai === 26) return [buf.readFloatBE(at - 4), at]
      throw new Error('unsupported simple value')
  }
}

function halfFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1
  const e = (h >> 10) & 0x1f
  const f = h & 0x3ff
  return e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024)
}

const head = (mt: number, n: number): Buffer => {
  if (n < 24) return Buffer.from([(mt << 5) | n])
  if (n < 256) return Buffer.from([(mt << 5) | 24, n])
  if (n < 65536) return Buffer.from([(mt << 5) | 25, n >> 8, n & 255])
  const b = Buffer.alloc(5)
  b[0] = (mt << 5) | 26
  b.writeUInt32BE(n, 1)
  return b
}
const bstr = (b: Buffer): Buffer => Buffer.concat([head(2, b.length), b])
const tstr = (s: string): Buffer => {
  const b = Buffer.from(s, 'utf8')
  return Buffer.concat([head(3, b.length), b])
}

const get = (m: Cbor, k: Cbor): Cbor => (m instanceof Map ? m.get(k) : undefined)
const textOf = (v: Cbor): string | null => (typeof v === 'string' ? v : v && typeof v === 'object' && 'tag' in v && typeof v.value === 'string' ? v.value : null)

// ---- JUMBF boxes ----

interface Box {
  label: string
  payload: Buffer // the superbox's contents after its own header (jumd and its content boxes): what assertion hashes cover
  content: Buffer[] // the content boxes' payloads (after their 8-byte headers)
  children: Box[]
}

function readBoxes(d: Buffer, depth = 0): Box[] {
  if (depth > 8) throw new Error('nested too deep')
  const out: Box[] = []
  let j = 0
  while (j < d.length) {
    if (j + 8 > d.length) throw new Error('truncated box')
    let len = d.readUInt32BE(j)
    const type = d.toString('latin1', j + 4, j + 8)
    let hdr = 8
    if (len === 1) {
      len = Number(d.readBigUInt64BE(j + 8))
      hdr = 16
    } else if (len === 0) len = d.length - j
    if (len < hdr || j + len > d.length) throw new Error('bad box length')
    if (type === 'jumb') {
      const body = d.subarray(j + hdr, j + len)
      if (body.length < 8 || body.toString('latin1', 4, 8) !== 'jumd') throw new Error('a superbox without its description')
      const jdLen = body.readUInt32BE(0)
      if (jdLen < 8 + 17 || jdLen > body.length) throw new Error('bad description box')
      const toggles = body[8 + 16]
      const label = toggles & 2 ? body.subarray(8 + 17, jdLen).toString('utf8').split('\0')[0] : ''
      const rest = body.subarray(jdLen)
      const children = readBoxes(rest, depth + 1)
      const content: Buffer[] = []
      for (let k = 0; k < rest.length; ) {
        const l = rest.readUInt32BE(k)
        if (l < 8 || k + l > rest.length) break
        if (rest.toString('latin1', k + 4, k + 8) !== 'jumb') content.push(rest.subarray(k + 8, k + l))
        k += l
      }
      out.push({ label, payload: body, content, children })
    }
    j += len
  }
  return out
}

// ---- The PNG ----

export function c2paChunkOf(png: Buffer): { store: Buffer; start: number; length: number } | null {
  if (png.length < 8 || !png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return null
  let found: { store: Buffer; start: number; length: number } | null = null
  for (let i = 8; i + 12 <= png.length; ) {
    const n = png.readUInt32BE(i)
    const type = png.toString('latin1', i + 4, i + 8)
    if (i + 12 + n > png.length) return null
    if (type === 'caBX') {
      if (found) return null // two manifests: refused
      found = { store: png.subarray(i + 8, i + 8 + n), start: i, length: 12 + n }
    }
    if (type === 'IEND') break
    i += 12 + n
  }
  return found
}

const sha = (alg: string, ...parts: Buffer[]): Buffer => {
  const h = createHash(alg === 'sha384' ? 'sha384' : alg === 'sha512' ? 'sha512' : 'sha256')
  for (const p of parts) h.update(p)
  return h.digest()
}

// The PNG's provenance, or why not, in plain words.
export function verifyC2paPng(png: Buffer, trust: C2paTrust = C2PA_TRUST): C2paResult {
  const chunk = c2paChunkOf(png)
  if (!chunk) return { ok: false, reason: 'The reference picture has no content credentials (C2PA) from an image generator, so where it came from can’t be checked. Use the untouched picture the image step saved.' }
  return verifyC2paStore(chunk.store, {
    trust,
    binding: (exclusions, alg) => {
      // Only the manifest's own chunk may be left out of the hash.
      if (exclusions.length !== 1 || exclusions[0].start !== chunk.start || exclusions[0].length !== chunk.length) return null
      return sha(alg, png.subarray(0, chunk.start), png.subarray(chunk.start + chunk.length))
    }
  })
}

const fail = (reason: string): C2paResult => ({ ok: false, reason })

// The manifest store's checks; `binding` hashes the file without the given ranges (null: ranges not allowed).
export function verifyC2paStore(store: Buffer, o: { trust: C2paTrust; binding: (exclusions: { start: number; length: number }[], alg: string) => Buffer | null }): C2paResult {
  let boxes: Box[]
  try {
    boxes = readBoxes(store)
  } catch {
    return fail('The reference picture’s content credentials are damaged.')
  }
  const root = boxes.find((b) => b.label === 'c2pa')
  const manifest = root?.children.filter((b) => b.label.startsWith('urn:c2pa:') || b.label.startsWith('urn:uuid:')).pop() // the active manifest is the last one
  if (!manifest) return fail('The reference picture’s content credentials have no manifest.')
  const claimBox = manifest.children.find((b) => b.label === 'c2pa.claim.v2' || b.label === 'c2pa.claim')
  const sigBox = manifest.children.find((b) => b.label === 'c2pa.signature')
  const assertions = manifest.children.find((b) => b.label === 'c2pa.assertions')
  if (!claimBox?.content[0] || !sigBox?.content[0] || !assertions) return fail('The reference picture’s content credentials are incomplete.')
  const claimBytes = claimBox.content[0]
  let claim: Cbor
  let sig: Cbor
  try {
    claim = readCbor(claimBytes)[0]
    sig = readCbor(sigBox.content[0])[0]
  } catch {
    return fail('The reference picture’s content credentials can’t be read.')
  }
  const alg = textOf(get(claim, 'alg')) ?? 'sha256'
  if (!['sha256', 'sha384', 'sha512'].includes(alg)) return fail('The content credentials use an unknown hash.')

  // Every listed assertion hashes to what the claim signed.
  const listed = get(claim, 'created_assertions') ?? get(claim, 'assertions')
  if (!Array.isArray(listed) || !listed.length) return fail('The content credentials list no assertions.')
  const byLabel = new Map(assertions.children.map((b) => [b.label, b]))
  for (const ref of listed) {
    const url = textOf(get(ref, 'url'))
    const want = get(ref, 'hash')
    const label = url?.split('/').pop()
    const box = label ? byLabel.get(label) : undefined
    if (!box || !Buffer.isBuffer(want) || !sha(textOf(get(ref, 'alg')) ?? alg, box.payload).equals(want)) return fail('The content credentials don’t match the picture’s own records: it was changed after it was made.')
  }
  const listedLabels = new Set(listed.map((r) => textOf(get(r, 'url'))?.split('/').pop()))

  // The hard binding: the picture's bytes are exactly the ones signed.
  const hd = byLabel.get('c2pa.hash.data')
  if (!hd?.content[0] || !listedLabels.has('c2pa.hash.data')) return fail('The content credentials don’t bind the picture’s bytes.')
  let hash: Cbor
  try {
    hash = readCbor(hd.content[0])[0]
  } catch {
    return fail('The content credentials’ picture hash can’t be read.')
  }
  const ex = get(hash, 'exclusions')
  const exclusions = Array.isArray(ex) ? ex.map((e) => ({ start: Number(get(e, 'start')), length: Number(get(e, 'length')) })) : []
  const bound = o.binding(exclusions, textOf(get(hash, 'alg')) ?? alg)
  const signedHash = get(hash, 'hash')
  if (!bound || !Buffer.isBuffer(signedHash) || !bound.equals(signedHash)) return fail('The reference picture was changed after the image generator made it (its bytes don’t match its content credentials).')

  // What made it: an AI model, created (not edited from a photo).
  const actionsBox = byLabel.get('c2pa.actions.v2') ?? byLabel.get('c2pa.actions')
  let created: Cbor = undefined
  if (actionsBox?.content[0] && (listedLabels.has('c2pa.actions.v2') || listedLabels.has('c2pa.actions'))) {
    try {
      const acts = get(readCbor(actionsBox.content[0])[0], 'actions')
      if (Array.isArray(acts)) created = acts.find((a) => textOf(get(a, 'action')) === 'c2pa.created')
    } catch {
      created = undefined
    }
  }
  const source = textOf(get(created, 'digitalSourceType')) ?? ''
  if (!created || !AI_SOURCE.test(source)) return fail('The content credentials don’t say the picture was created by an AI image generator.')
  const agent = get(created, 'softwareAgent')
  const agentWords = typeof agent === 'string' ? agent : [textOf(get(agent, 'name')), textOf(get(agent, 'version'))].filter(Boolean).join(' ') || null
  const when = textOf(get(created, 'when'))

  // The signature: COSE_Sign1 (tag 18) over the claim, detached.
  const cose = sig && typeof sig === 'object' && 'tag' in sig ? (sig.tag === 18 ? sig.value : null) : sig
  if (!Array.isArray(cose) || cose.length !== 4 || !Buffer.isBuffer(cose[0]) || !Buffer.isBuffer(cose[3])) return fail('The content credentials’ signature can’t be read.')
  let prot: Cbor
  try {
    prot = cose[0].length ? readCbor(cose[0])[0] : new Map()
  } catch {
    return fail('The content credentials’ signature can’t be read.')
  }
  const coseAlg = get(prot, 1)
  const x5 = get(prot, 33) ?? get(cose[1], 33)
  const chain = (Array.isArray(x5) ? x5 : [x5]).filter((c): c is Buffer => Buffer.isBuffer(c))
  if (!chain.length) return fail('The content credentials carry no signing certificate.')
  let certs: X509Certificate[]
  try {
    certs = chain.map((c) => new X509Certificate(c))
  } catch {
    return fail('The content credentials’ certificates can’t be read.')
  }
  const leaf = certs[0]
  const toBeSigned = Buffer.concat([head(4, 4), tstr('Signature1'), bstr(cose[0]), bstr(Buffer.alloc(0)), bstr(claimBytes)])
  let good = false
  try {
    const key = leaf.publicKey
    if (coseAlg === -37 || coseAlg === -38 || coseAlg === -39) {
      const h = coseAlg === -37 ? 'sha256' : coseAlg === -38 ? 'sha384' : 'sha512'
      good = cryptoVerify(h, toBeSigned, { key, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: h === 'sha256' ? 32 : h === 'sha384' ? 48 : 64 }, cose[3])
    } else if (coseAlg === -7 || coseAlg === -35 || coseAlg === -36) {
      good = cryptoVerify(coseAlg === -7 ? 'sha256' : coseAlg === -35 ? 'sha384' : 'sha512', toBeSigned, { key, dsaEncoding: 'ieee-p1363' }, cose[3])
    } else if (coseAlg === -8) good = cryptoVerify(null, toBeSigned, key, cose[3])
  } catch {
    good = false
  }
  if (!good) return fail('The content credentials’ signature doesn’t verify: they weren’t signed by the image generator.')

  // The chain: from the leaf to a trust anchor on the C2PA Trust List, for document signing, to a trusted signer.
  const at = when ? Date.parse(when) : NaN
  const path = chainToAnchor(leaf, certs.slice(1), o.trust, at)
  if (!path) return fail('The content credentials weren’t issued by a certificate authority on the C2PA Trust List.')
  if (!(leaf.keyUsage ?? []).some((u) => DOCUMENT_SIGNING.includes(u))) return fail('The signing certificate isn’t one for content credentials.')
  const org = /(?:^|\n)O=([^\n]+)/.exec(leaf.subject)?.[1]?.replace(/\\,/g, ',') ?? ''
  const signer = o.trust.signers.find((s) => s.organisation === org)
  if (!signer) return fail(`The picture was signed by ${org || 'someone'}, which isn’t an image generator Evani takes references from.`)
  if (!validAt(leaf, at)) return fail('The signing certificate wasn’t valid when the picture was made.')
  const cn = /(?:^|\n)CN=([^\n]+)/.exec(leaf.subject)?.[1] ?? org
  const gen = textOf(get(get(claim, 'claim_generator_info'), 'name')) ?? textOf(get(claim, 'claim_generator')) ?? cn
  return { ok: true, signer: cn, organisation: org, issuer: path.anchor, generator: gen, agent: agentWords, created: when, digitalSourceType: source }
}
