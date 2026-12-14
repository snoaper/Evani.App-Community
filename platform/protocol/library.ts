// The Evani Library manifest: `evani-library/1` (docs/evani-commons.md 5.8). Shared by the server
// (platform/server/src/library.ts), the library builder (platform/scripts/commons-worker.ts --library), Evani.App's
// sync (src/main/evaniLibraryCore.ts) and the tests. Electron-free, Node built-ins only (ed25519 and SHA-256 from
// node:crypto), so the Rust shell (Windows) and the Electron Mac build check it the same way.
//
// The owner, 10 Nov 2026: "the library downloads from the website … it pulls. Every time something is updated, it grabs
// it straight away. It doesn't have to wait for an update of the actual application. Then, Evani Commons is supposed to
// push to the website." One manifest lists the ready-built library (the "viewer": its files by SHA-256, size and
// download stage, signed by the library builder's key) and every asset it carries. Only versions the owner approved
// ever appear in `assets` (the server computes the list from its own records: server/src/library.ts).
//
// Where it lives:
//   <file host>/library/<stage>/manifest.json   this manifest, cache-control no-cache (always revalidated), written
//                                               LAST, after every file it names is on the host
//   <file host>/library/blobs/<sha256>          a file's bytes (immutable, a year), or
//   <file host>/library/blobs/<sha256>.gz       its gzip copy, when the file has `gz` (only one of the two is stored)
//   GET /v1/public/library                      the same manifest from the API (the fallback), ETag, no-cache
// Addresses are always made from the hash (blobKey), never read from the manifest, so a manifest can't send the app
// anywhere else.

import crypto from 'node:crypto'

export const LIBRARY_FORMAT = 'evani-library/1'
export const LIBRARY_STAGES = ['live', 'test'] as const
export type LibraryStage = (typeof LIBRARY_STAGES)[number]
// The first Evani.App that has the Library (part A3). An older app keeps what it has and says it needs an update.
export const LIBRARY_MIN_APP = '0.5.3'

// Limits (the app refuses a manifest past any of them; the server never writes one).
export const LIBRARY_LIMITS = {
  files: 400,
  fileBytes: 16 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  pathChars: 200,
  assets: 2000,
  manifestBytes: 2 * 1024 * 1024
} as const

// The score categories every asset is judged on, and their weights (out of 100). Per asset, `score_categories` gives
// each one's score (0..5) when the server record has it; null until then (the radar work the owner stopped on 9 Nov).
export const SCORE_CATEGORIES = [
  { id: 'silhouette', label: 'Silhouette', weight: 25 },
  { id: 'structure', label: 'Structure', weight: 25 },
  { id: 'material', label: 'Material', weight: 20 },
  { id: 'colour', label: 'Colour', weight: 15 },
  { id: 'lighting', label: 'Lighting', weight: 15 }
] as const
export type ScoreCategory = (typeof SCORE_CATEGORIES)[number]['id']

export const SHA256_RE = /^[0-9a-f]{64}$/
const HASH12_RE = /^[0-9a-f]{12}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const KEY_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
const BUILD_RE = /^[0-9a-f]{12}$/
const PATH_PART_RE = /^[A-Za-z0-9._-]+$/
const ITEM_ID_RE = /^[a-z0-9][a-z0-9-]{1,60}@[a-z0-9][a-z0-9-]{1,30}$/
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/

// 1 = needed to open the library (html, js, wasm, snippets, build facts, contents); 2 = models; 3 = pictures.
export type LibraryFileStage = 1 | 2 | 3

export interface LibraryFile {
  path: string // inside the library folder, e.g. "models/cow.glb"
  sha256: string // of the file's own bytes
  size: number
  type: string // the content type to serve it with
  stage: LibraryFileStage
  gz?: { sha256: string; size: number } // stored gzip-compressed: check the gz, unzip, check the raw hash
}

// The ready-built library, made and signed by the library builder (never by the server, which holds no signing key).
export interface LibraryViewer {
  build: string // 12 hex: names this build
  base: { engine: string; set_by: string; set_at: string } // the engine commit every approved version was applied to
  built_at: string
  entry: string // the page to open, one of files[].path
  contents: string // the builder's list of what it carries (library-contents.json), one of files[].path
  files: LibraryFile[]
  total: { size: number; download: number } // raw bytes on disk; bytes to download (gz where there is one)
  key: string // the id of the builder key that signed it
  signature: string // base64 ed25519 over canonicalJson(viewer without `signature`)
}

// in-library: the build carries this version; arriving: approved, the next build will carry it; base: no version is
// published, the base engine's own; held-back: approved, but the build couldn't take it (`why` says why).
export const ASSET_STATES = ['in-library', 'arriving', 'base', 'held-back'] as const
export type LibraryAssetState = (typeof ASSET_STATES)[number]

export interface LibraryAsset {
  id: string // asset@style
  asset: string
  style: string
  name: string
  category: string
  area: 'official' | 'community'
  version: string | null // hash12 of the approved version; null only for `base`
  content_hash: string | null // "sha256:<64>" of that version's package; null only for `base`
  server_score: number | null // the server's own score (0..5); null only for `base`
  score_categories: Record<ScoreCategory, number> | null
  author: string | null // @handle of its maker
  approved_at: string | null
  approved_by: string | null // @handle of who approved it ("owner's switch" when it went live by his automatic switch)
  state: LibraryAssetState
  why?: string // held-back only
  in_library_since?: string // in-library only: when the build that carries it was published
  reference: { sha256: string; type: string } | null // the item's reference picture (on the file host by its hash)
}

export interface LibraryManifest {
  format: typeof LIBRARY_FORMAT
  stage: LibraryStage
  rev: number // rises by one at every write, never goes down
  published_at: string
  min_app: string
  score_weights: { id: ScoreCategory; label: string; weight: number }[]
  viewer: LibraryViewer
  assets: LibraryAsset[]
}

// A version as builds and jobs name it: "<asset>@<style>#<hash12>".
export const versionRef = (itemId: string, h12: string): string => `${itemId}#${h12}`
export const VERSION_REF_RE = /^[a-z0-9][a-z0-9-]{1,60}@[a-z0-9][a-z0-9-]{1,30}#[0-9a-f]{12}$/

// The file host key (and URL path) of a file's stored bytes.
export const blobKey = (f: Pick<LibraryFile, 'sha256' | 'gz'>): string => `library/blobs/${f.sha256}${f.gz ? '.gz' : ''}`
export const manifestKey = (stage: LibraryStage): string => `library/${stage}/manifest.json`
// What is stored for a file: its gzip copy when it has one, else its own bytes.
export const storedOf = (f: Pick<LibraryFile, 'sha256' | 'size' | 'gz'>): { sha256: string; size: number } => f.gz ?? { sha256: f.sha256, size: f.size }

// ---- Canonical JSON and the builder's signature ----

// Keys sorted at every level, no spaces: the bytes that are signed.
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('canonicalJson: not a finite number')
    return JSON.stringify(v)
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`
}

export const signedBytesOf = (viewer: Omit<LibraryViewer, 'signature'> & { signature?: string }): Buffer => {
  const { signature: _drop, ...rest } = viewer
  return Buffer.from(canonicalJson(rest), 'utf8')
}

// Public keys: raw 32-byte ed25519, standard base64, by key id.
export type LibraryKeys = Record<string, string>

export function libraryKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x
  return { publicKey: Buffer.from(x, 'base64url').toString('base64'), privateKey: (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64') }
}

// The public half (raw, base64) of a private key (PKCS#8 DER, base64).
export function publicKeyOf(privateKey: string): string {
  const pub = crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' }))
  return Buffer.from((pub.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('base64')
}

// Signs a viewer block (the builder; tests). privateKey: PKCS#8 DER, base64 (EVANI_LIBRARY_SIGN_KEY).
export function signViewer(viewer: Omit<LibraryViewer, 'signature' | 'key'>, keyId: string, privateKey: string): LibraryViewer {
  const unsigned = { ...viewer, key: keyId }
  const priv = crypto.createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' })
  return { ...unsigned, signature: crypto.sign(null, signedBytesOf(unsigned), priv).toString('base64') }
}

// null when the viewer is signed by one of `keys`; else what is wrong.
export function verifyViewer(viewer: LibraryViewer, keys: LibraryKeys): string | null {
  const pub = Object.prototype.hasOwnProperty.call(keys, viewer.key) ? keys[viewer.key] : undefined
  if (!pub) return `it is signed by a key this side doesn't know (${String(viewer.key).slice(0, 40)})`
  try {
    const raw = Buffer.from(pub, 'base64')
    if (raw.length !== 32) return 'the known key is not an ed25519 public key'
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' })
    const sig = Buffer.from(String(viewer.signature ?? ''), 'base64')
    if (sig.length !== 64) return 'its signature is missing or malformed'
    return crypto.verify(null, signedBytesOf(viewer), key, sig) ? null : 'its signature does not match'
  } catch {
    return 'its signature could not be checked'
  }
}

// ---- Strict reading ----

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isInt = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
const isStr = (v: unknown, max = 300): v is string => typeof v === 'string' && v.length > 0 && v.length <= max
const isIso = (v: unknown): v is string => typeof v === 'string' && ISO_RE.test(v)
const TYPE_RE = /^[a-z]+\/[a-z0-9.+-]+(; ?charset=[a-z0-9-]+)?$/

// A path inside the library folder: ASCII [A-Za-z0-9._-] parts joined by "/", no "." or ".." parts, no leading "/",
// so no absolute path and no URL ("://" has an empty part and a ":"); at most 200 characters.
export function safeLibraryPath(p: unknown): p is string {
  if (typeof p !== 'string' || !p || p.length > LIBRARY_LIMITS.pathChars) return false
  return p.split('/').every((part) => PATH_PART_RE.test(part) && part !== '.' && part !== '..')
}

const VIEWER_FIELDS = ['build', 'base', 'built_at', 'entry', 'contents', 'files', 'total', 'key', 'signature']
const FILE_FIELDS = ['path', 'sha256', 'size', 'type', 'stage', 'gz']

export function readLibraryViewer(raw: unknown): LibraryViewer | string {
  if (!isObj(raw)) return 'the viewer block is missing'
  for (const k of Object.keys(raw)) if (!VIEWER_FIELDS.includes(k)) return `the viewer has an unknown field ${k.slice(0, 40)}`
  if (typeof raw.build !== 'string' || !BUILD_RE.test(raw.build)) return 'the build id is not 12 hex characters'
  const b = raw.base
  if (!isObj(b) || typeof b.engine !== 'string' || !COMMIT_RE.test(b.engine) || !isStr(b.set_by, 80) || !isIso(b.set_at)) return 'the base engine commit is missing or malformed'
  if (!isIso(raw.built_at)) return 'built_at is not a time'
  if (!Array.isArray(raw.files) || !raw.files.length) return 'the viewer lists no files'
  if (raw.files.length > LIBRARY_LIMITS.files) return `the viewer lists more than ${LIBRARY_LIMITS.files} files`
  const files: LibraryFile[] = []
  const seen = new Set<string>()
  let size = 0
  let download = 0
  for (const f of raw.files) {
    if (!isObj(f)) return 'a file entry is malformed'
    if (!safeLibraryPath(f.path)) return `a file path is not allowed: ${String(f.path).slice(0, 80)}`
    for (const k of Object.keys(f)) if (!FILE_FIELDS.includes(k)) return `${f.path}: unknown field ${k.slice(0, 40)}`
    if (seen.has(f.path.toLowerCase())) return `a file is listed twice: ${f.path}`
    seen.add(f.path.toLowerCase())
    if (typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) return `${f.path}: its SHA-256 is malformed`
    if (!isInt(f.size, 0, LIBRARY_LIMITS.fileBytes)) return `${f.path}: its size is missing or over ${LIBRARY_LIMITS.fileBytes} bytes`
    if (typeof f.type !== 'string' || !TYPE_RE.test(f.type)) return `${f.path}: its content type is malformed`
    if (f.stage !== 1 && f.stage !== 2 && f.stage !== 3) return `${f.path}: its stage is not 1, 2 or 3`
    const out: LibraryFile = { path: f.path, sha256: f.sha256, size: f.size, type: f.type, stage: f.stage }
    if (f.gz !== undefined) {
      if (!isObj(f.gz) || typeof f.gz.sha256 !== 'string' || !SHA256_RE.test(f.gz.sha256) || !isInt(f.gz.size, 1, LIBRARY_LIMITS.fileBytes)) return `${f.path}: its gzip copy is malformed`
      out.gz = { sha256: f.gz.sha256, size: f.gz.size }
    }
    size += out.size
    download += storedOf(out).size
    files.push(out)
  }
  if (size > LIBRARY_LIMITS.totalBytes) return `the library is over ${LIBRARY_LIMITS.totalBytes} bytes`
  if (!isStr(raw.entry, 200) || !files.some((f) => f.path === raw.entry && f.stage === 1)) return 'the entry page is not one of the first-stage files'
  if (!isStr(raw.contents, 200) || !files.some((f) => f.path === raw.contents && f.stage === 1)) return 'the contents list is not one of the first-stage files'
  const t = raw.total
  if (!isObj(t) || t.size !== size || t.download !== download) return 'the totals do not add up'
  if (typeof raw.key !== 'string' || !KEY_ID_RE.test(raw.key)) return 'the signing key id is malformed'
  if (typeof raw.signature !== 'string' || !raw.signature || raw.signature.length > 200) return 'the signature is missing'
  return { build: raw.build, base: { engine: b.engine, set_by: b.set_by, set_at: b.set_at }, built_at: raw.built_at, entry: raw.entry, contents: raw.contents, files, total: { size, download }, key: raw.key, signature: raw.signature }
}

function readAsset(raw: unknown): LibraryAsset | string {
  if (!isObj(raw)) return 'an asset entry is malformed'
  const id = raw.id
  if (typeof id !== 'string' || !ITEM_ID_RE.test(id) || `${raw.asset}@${raw.style}` !== id) return `an asset id is malformed: ${String(id).slice(0, 80)}`
  if (!(ASSET_STATES as readonly string[]).includes(String(raw.state))) return `${id}: unknown state`
  const state = raw.state as LibraryAssetState
  const base = state === 'base'
  if (base ? raw.version !== null : typeof raw.version !== 'string' || !HASH12_RE.test(raw.version)) return `${id}: its version is malformed`
  if (base ? raw.content_hash !== null : typeof raw.content_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(raw.content_hash)) return `${id}: its content hash is malformed`
  if (raw.server_score !== null && !(typeof raw.server_score === 'number' && raw.server_score >= 0 && raw.server_score <= 5)) return `${id}: its score is malformed`
  if (!base && raw.server_score === null) return `${id}: an approved version needs its server score`
  let cats: LibraryAsset['score_categories'] = null
  if (raw.score_categories !== null && raw.score_categories !== undefined) {
    if (!isObj(raw.score_categories)) return `${id}: its score categories are malformed`
    const c: Record<string, number> = {}
    for (const s of SCORE_CATEGORIES) {
      const v = raw.score_categories[s.id]
      if (!(typeof v === 'number' && v >= 0 && v <= 5)) return `${id}: its ${s.id} score is malformed`
      c[s.id] = v
    }
    cats = c as Record<ScoreCategory, number>
  }
  const ref = raw.reference
  if (ref !== null && !(isObj(ref) && typeof ref.sha256 === 'string' && SHA256_RE.test(ref.sha256) && typeof ref.type === 'string' && /^image\/(png|jpeg|webp)$/.test(ref.type))) return `${id}: its reference is malformed`
  const optStr = (v: unknown, max: number) => v === null || isStr(v, max)
  if (!optStr(raw.author, 80) || !optStr(raw.approved_by, 80) || !(raw.approved_at === null || isIso(raw.approved_at))) return `${id}: who approved it is malformed`
  if (!base && (raw.approved_at === null || raw.approved_by === null)) return `${id}: an approved version needs who approved it and when`
  if (!isStr(raw.name, 120) || !isStr(raw.category, 60) || (raw.area !== 'official' && raw.area !== 'community')) return `${id}: its name, category or area is malformed`
  if (state === 'held-back' && !isStr(raw.why, 400)) return `${id}: held back without a reason`
  return {
    id,
    asset: String(raw.asset),
    style: String(raw.style),
    name: raw.name,
    category: raw.category,
    area: raw.area,
    version: raw.version as string | null,
    content_hash: raw.content_hash as string | null,
    server_score: raw.server_score as number | null,
    score_categories: cats,
    author: raw.author as string | null,
    approved_at: raw.approved_at as string | null,
    approved_by: raw.approved_by as string | null,
    state,
    ...(state === 'held-back' ? { why: raw.why as string } : {}),
    ...(state === 'in-library' && isIso(raw.in_library_since) ? { in_library_since: raw.in_library_since } : {}),
    reference: isObj(ref) ? { sha256: String(ref.sha256), type: String(ref.type) } : null
  }
}

// Reads a manifest (text, bytes or parsed). Anything off is refused with what is wrong; the app downloads nothing then.
export function readLibraryManifest(input: unknown): LibraryManifest | string {
  let raw: unknown = input
  if (typeof input === 'string' || input instanceof Uint8Array) {
    const text = typeof input === 'string' ? input : Buffer.from(input).toString('utf8')
    if (Buffer.byteLength(text) > LIBRARY_LIMITS.manifestBytes) return 'the manifest is too big'
    try {
      raw = JSON.parse(text)
    } catch {
      return 'the manifest is not JSON'
    }
  }
  if (!isObj(raw)) return 'the manifest is not an object'
  if (raw.format !== LIBRARY_FORMAT) return `the format is not ${LIBRARY_FORMAT}`
  if (!(LIBRARY_STAGES as readonly string[]).includes(String(raw.stage))) return 'the stage is not live or test'
  if (!isInt(raw.rev, 1)) return 'the rev is not a whole number from 1'
  if (!isIso(raw.published_at)) return 'published_at is not a time'
  if (typeof raw.min_app !== 'string' || !/^\d+\.\d+\.\d+$/.test(raw.min_app)) return 'min_app is not a version'
  const viewer = readLibraryViewer(raw.viewer)
  if (typeof viewer === 'string') return viewer
  if (!Array.isArray(raw.assets) || raw.assets.length > LIBRARY_LIMITS.assets) return 'the asset list is missing or too long'
  const assets: LibraryAsset[] = []
  const ids = new Set<string>()
  for (const a of raw.assets) {
    const x = readAsset(a)
    if (typeof x === 'string') return x
    if (ids.has(x.id)) return `${x.id} is listed twice`
    ids.add(x.id)
    assets.push(x)
  }
  return { format: LIBRARY_FORMAT, stage: raw.stage as LibraryStage, rev: raw.rev, published_at: raw.published_at, min_app: raw.min_app, score_weights: SCORE_CATEGORIES.map((c) => ({ ...c })), viewer, assets }
}

// Is app version `have` at least `need`? ("0.5.10" > "0.5.9"; a "-beta" suffix is ignored.)
export function appAtLeast(have: string, need: string): boolean {
  const a = have.split(/[.+-]/).map((n) => Number.parseInt(n, 10) || 0)
  const b = need.split('.').map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  return true
}
