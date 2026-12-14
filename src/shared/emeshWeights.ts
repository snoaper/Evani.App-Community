// E.Mesh's model files (about 16 GB) taken up from the E.Mesh copy already on this PC instead of downloaded again (the Evani
// Bible's TOOL-47; docs/emesh-download.md, "Model files from the copy already on this PC"). This file is the pure part:
//
//   - what the files must be: E.Mesh's own list, backend/emesh/weights_manifest.json at the pinned commit (weightsEntriesOf reads
//     it the way E.Mesh's weights.py entries() does). scripts/emesh-tab-vendor.mjs --pin-source writes its SHA-256 and its entries
//     into src/shared/emeshSourcePin.ts, and only when it is whole (weightsEntriesOf) and covers every model source E.Mesh's
//     pins.py downloads (weightsCoverProblem); otherwise the pin says none and nothing is taken up;
//   - the folders a donor must hold no unlisted code file in (modelFoldersOf, as E.Mesh's model_folders), and which files count
//     as code (RISKY_EXTENSIONS, as E.Mesh's RISKY);
//   - the words.
//
// Pure: no Node, no Electron.

/** Where E.Mesh keeps its list of model files, inside its own folder. */
export const WEIGHTS_MANIFEST_REL = 'backend/emesh/weights_manifest.json'
/** E.Mesh's own list of what each model source must be (it downloads only these): read by the pin tool from the pinned commit. */
export const PINS_PY_REL = 'backend/emesh/pins.py'

/** One model file: its path inside a weights folder (posix), its size and SHA-256. */
export interface WeightsEntry {
  rel: string
  size: number
  sha256: string
}

const HEX40 = /^[0-9a-f]{40}$/
const HEX64 = /^[0-9a-f]{64}$/
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._+ -]{0,199}$/
const MAX_ENTRIES = 1000
const MAX_FILE = 64 * 1024 ** 3

/** Files that can run code when a model folder is loaded (E.Mesh's weights.py RISKY): one unlisted in a model folder refuses the donor. */
export const RISKY_EXTENSIONS = ['.py', '.pyc', '.pyd', '.pyw', '.pth', '.pt', '.bin', '.pkl', '.pickle', '.ckpt', '.dll', '.so', '.exe', '.bat', '.cmd', '.ps1'] as const
export const riskyName = (name: string): boolean => RISKY_EXTENSIONS.some((x) => name.toLowerCase().endsWith(x))

/** A relative posix path of plain names: no drive, no leading slash, no backslash, no "." or "..", nothing a cmd line or a stream reads. */
export function safeRel(rel: unknown): rel is string {
  if (typeof rel !== 'string' || !rel || rel.length > 400) return false
  const parts = rel.split('/')
  return parts.every((p) => SEGMENT.test(p) && p !== '.' && p !== '..' && !p.endsWith('.') && !p.endsWith(' '))
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)

/** The cache folder of one Hugging Face repository at one revision, as E.Mesh's weights.py snapshot_rel names it. */
export const snapshotRel = (repo: string, revision: string): string => `hf/hub/models--${repo.split('/').join('--')}/snapshots/${revision}`

/**
 * Every file of a complete weights folder from E.Mesh's weights_manifest.json, as E.Mesh's weights.py entries() lists them (the
 * Hugging Face files under their pinned snapshot, every file of each zip under its `dest`), and the model folders. Refused, with
 * why, when anything in it isn't the form E.Mesh writes: a repository, revision, size or SHA-256 out of form, a path that
 * leaves its folder, a zip whose `dest` isn't one plain name, the same file twice, no files.
 */
export function weightsEntriesOf(manifest: unknown): { ok: true; entries: WeightsEntry[]; bytes: number; folders: string[] } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why })
  if (!isObj(manifest) || !isObj(manifest.hf) || !isObj(manifest.zips)) return no('it has no "hf" and "zips" sections')
  const entries: WeightsEntry[] = []
  const folders: string[] = []
  const file = (base: string, rel: string, f: unknown): string | null => {
    if (!safeRel(rel)) return `a path that isn’t a plain one (${String(rel).slice(0, 60)})`
    if (!isObj(f) || !Number.isInteger(f.size) || (f.size as number) <= 0 || (f.size as number) > MAX_FILE) return `${rel}: no size`
    if (typeof f.sha256 !== 'string' || !HEX64.test(f.sha256)) return `${rel}: no SHA-256`
    entries.push({ rel: `${base}/${rel}`, size: f.size as number, sha256: f.sha256 })
    return null
  }
  for (const [repo, sec] of Object.entries(manifest.hf)) {
    if (!REPO.test(repo)) return no(`a Hugging Face repository out of form (${repo.slice(0, 60)})`)
    if (!isObj(sec) || typeof sec.revision !== 'string' || !HEX40.test(sec.revision)) return no(`${repo}: no pinned revision`)
    if (!isObj(sec.files) || !Object.keys(sec.files).length) return no(`${repo}: no files`)
    const base = snapshotRel(repo, sec.revision)
    folders.push(base)
    for (const [rel, f] of Object.entries(sec.files)) {
      const bad = file(base, rel, f)
      if (bad) return no(bad)
    }
  }
  for (const [name, sec] of Object.entries(manifest.zips)) {
    if (!isObj(sec) || typeof sec.zip_sha256 !== 'string' || !HEX64.test(sec.zip_sha256)) return no(`${name.slice(0, 60)}: no zip SHA-256`)
    // One plain name, never "hf" (the Hugging Face files' own folder: modelFoldersOf tells the two apart by it).
    if (typeof sec.dest !== 'string' || !safeRel(sec.dest) || sec.dest.includes('/') || sec.dest.toLowerCase() === 'hf') return no(`${name.slice(0, 60)}: its folder isn’t one plain name`)
    if (!isObj(sec.files) || !Object.keys(sec.files).length) return no(`${name.slice(0, 60)}: no files`)
    const tops = new Set<string>()
    for (const [rel, f] of Object.entries(sec.files)) {
      const bad = file(sec.dest, rel, f)
      if (bad) return no(bad)
      tops.add(rel.split('/')[0])
    }
    for (const t of [...tops].sort()) folders.push(`${sec.dest}/${t}`)
  }
  if (!entries.length) return no('it lists no files')
  if (entries.length > MAX_ENTRIES) return no('it lists too many files')
  const seen = new Set<string>()
  for (const e of entries) {
    const key = e.rel.toLowerCase()
    if (seen.has(key)) return no(`${e.rel} is listed twice`)
    seen.add(key)
  }
  // A model folder inside another would let one section's files stand in for the other's.
  const fl = folders.map((f) => f.toLowerCase())
  if (fl.some((a, i) => fl.some((b, j) => i !== j && (a === b || a.startsWith(`${b}/`))))) return no('two of its model folders overlap')
  return { ok: true, entries, bytes: entries.reduce((n, e) => n + e.size, 0), folders }
}

/**
 * Whether the list covers every model E.Mesh's setup downloads, as its pins.py names them (read as text; nothing of it runs):
 * each Hugging Face repository of HF_REVISIONS at that revision, and each model zip (EXTRA_MODELS' and RTMPose's SHA-256) as a
 * zip of the list. A list that misses one is partial: nothing is taken up (null: it covers them all).
 */
export function weightsCoverProblem(manifest: unknown, pinsPy: string): string | null {
  if (!isObj(manifest) || !isObj(manifest.hf) || !isObj(manifest.zips)) return 'the list has no "hf" and "zips" sections'
  if (typeof pinsPy !== 'string' || pinsPy.length > 512 * 1024) return 'E.Mesh’s pins.py can’t be read'
  const hfBlock = /^HF_REVISIONS\s*=\s*\{([\s\S]*?)^\}/m.exec(pinsPy)?.[1]
  const extraBlock = /^EXTRA_MODELS\s*=\s*\{([\s\S]*?)^\}/m.exec(pinsPy)?.[1]
  const rtm = /^RTMPOSE_SHA256\s*=\s*"([0-9a-f]{64})"/m.exec(pinsPy)?.[1]
  if (hfBlock === undefined || extraBlock === undefined || !rtm) return 'E.Mesh’s pins.py doesn’t name its model sources the way this check reads them'
  const revisions = [...hfBlock.matchAll(/"([^"\n]+)"\s*:\s*"([0-9a-f]{40})"/g)].map((m) => [m[1], m[2]] as const)
  const zipShas = [...extraBlock.matchAll(/"sha256"\s*:\s*"([0-9a-f]{64})"/g)].map((m) => m[1])
  if (!revisions.length || !zipShas.length) return 'E.Mesh’s pins.py names no model sources'
  const hf = manifest.hf as Record<string, unknown>
  for (const [repo, rev] of revisions) {
    const sec = hf[repo]
    if (!isObj(sec) || sec.revision !== rev) return `the list doesn’t cover ${repo} at its pinned revision`
  }
  const listed = new Set(Object.values(manifest.zips as Record<string, unknown>).map((s) => (isObj(s) ? s.zip_sha256 : null)))
  for (const sha of [...zipShas, rtm]) if (!listed.has(sha)) return `the list doesn’t cover the model zip ${sha.slice(0, 12)}…`
  return null
}

/** The model folders of a list of entries (as weightsEntriesOf gives them): each snapshot folder and each zip's top folder. */
export function modelFoldersOf(entries: readonly WeightsEntry[]): string[] {
  const out = new Set<string>()
  for (const e of entries) {
    const parts = e.rel.split('/')
    out.add(parts.slice(0, parts[0] === 'hf' ? 5 : 2).join('/'))
  }
  return [...out].sort()
}

/** Gigabytes as Windows shows them (1024³ bytes), at least 1. */
export const gbOf = (bytes: number): number => Math.max(1, Math.round((Number.isFinite(bytes) && bytes > 0 ? bytes : 0) / 1024 ** 3))
