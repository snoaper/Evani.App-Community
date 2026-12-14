// Close-up crop evidence of an Evani.commons round (TOOL-45, the owner's rule of 2026-12-03): before a new build is handed
// in, its author compares 3 to 5 close-up crops of its render with the same regions of the locked reference, keeps
// improving until they match, and hands the crops in with a verdict for each and notes of what it changed. The file is the
// engine's own format (Evani.Dev tools/studio/closeup-crops.mjs, "evani-closeup/1"); Evani.App reads it here, at the
// hand-in (src/main/commons/index.ts closeupOf), and keeps it on the build's proof line, never in the package or the round's
// record. Electron-free: the main side reads the files, this only judges the words.

export const CLOSEUP_FORMAT = 'evani-closeup/1'
// The file's default name in the round's work folder (briefs.ts WORK_FILES.closeup); round_built may name another there.
export const CLOSEUP_FILE = 'closeup.json'
// The name the engine's own tool gives the evidence (Evani.Dev tools/studio/closeup-crops.mjs write: round<N>-closeup.json),
// taken in the round's work folder when the hand-in names no file and closeup.json is not there.
export const closeupEngineFile = (n: number): string => `round${Math.max(0, Math.trunc(n))}-closeup.json`
export const CLOSEUP_MIN_CROPS = 3
export const CLOSEUP_MAX_CROPS = 5
export const CLOSEUP_MAX_LINES = 12
export const CLOSEUP_LINE_CHARS = 200
export const CLOSEUP_REGION_CHARS = 80
export const CLOSEUP_MAX_BYTES = 64 * 1024
export const CLOSEUP_VERDICTS = ['match', 'close', 'differs'] as const
export type CloseupVerdict = (typeof CLOSEUP_VERDICTS)[number]
export const CLOSEUP_COVERS = ['material', 'detail'] as const
export type CloseupCovers = (typeof CLOSEUP_COVERS)[number]
export const CLOSEUP_OUTCOMES = ['matched', 'best-effort'] as const
export type CloseupOutcome = (typeof CLOSEUP_OUTCOMES)[number]

export type Box = [number, number, number, number]
export interface CloseupCrop {
  region: string
  covers: CloseupCovers
  reference_box: Box
  render_box: Box
  // A plain file name beside the evidence file: one PNG, the reference crop on the left and the render crop on the right.
  file: string
  sha256: string
  verdict: CloseupVerdict
  note?: string
}
export interface Closeup {
  format: typeof CLOSEUP_FORMAT
  round: number
  picture: string
  picture_sha256: string
  reference_sha256: string
  crops: CloseupCrop[]
  changes: string[]
  reused: string[]
  outcome: CloseupOutcome
  remaining_differences: string[]
  stopped_because?: string
}
// What the hand-in must match: the round's picture as round_built names it, and the run's locked reference.
export interface CloseupWant {
  picture_sha256: string
  reference_sha256: string
}

const SHA_RE = /^[0-9a-f]{64}$/
// A crop's file: a plain PNG name beside the evidence file (no folder, no "..").
const CROP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.png$/
const FIELDS = ['format', 'round', 'picture', 'picture_sha256', 'reference_sha256', 'crops', 'changes', 'reused', 'outcome', 'remaining_differences', 'stopped_because']
const CROP_FIELDS = ['region', 'covers', 'reference_box', 'render_box', 'file', 'sha256', 'verdict', 'note']
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() !== '' && v.length <= max ? v.replace(/\s+/g, ' ').trim() : null)
const box = (v: unknown): Box | null => (Array.isArray(v) && v.length === 4 && v.every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 100_000) && (v[2] as number) > 0 && (v[3] as number) > 0 ? (v.slice() as Box) : null)
function lines(v: unknown, what: string, min: number): string[] | string {
  if (v === undefined && min === 0) return []
  if (!Array.isArray(v) || v.length < min || v.length > CLOSEUP_MAX_LINES) return `${what} is a list of ${min > 0 ? `${min} to ` : 'up to '}${CLOSEUP_MAX_LINES} plain lines`
  const out: string[] = []
  for (const x of v) {
    const t = text(x, CLOSEUP_LINE_CHARS)
    if (t === null) return `each line of ${what} is plain words, ${CLOSEUP_LINE_CHARS} characters at most`
    out.push(t)
  }
  return out
}

// The evidence file read and judged: its record, or the one plain line the author acts on (what to put right).
export function readCloseup(raw: string, want: CloseupWant): { ok: true; closeup: Closeup } | { ok: false; why: string } {
  const bad = (why: string): { ok: false; why: string } => ({ ok: false, why })
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return bad('the close-up evidence file is not JSON')
  }
  if (!isObj(v)) return bad('the close-up evidence file must hold one object')
  const extra = Object.keys(v).find((k) => !FIELDS.includes(k))
  if (extra !== undefined) return bad(`“${extra.slice(0, 40)}” is not a field of the close-up evidence (${FIELDS.join(', ')})`)
  if (v.format !== CLOSEUP_FORMAT) return bad(`the close-up evidence’s format must be "${CLOSEUP_FORMAT}"`)
  if (!Number.isInteger(v.round) || (v.round as number) < 1) return bad('the close-up evidence’s round is the round’s number (1 or more)')
  const picture = text(v.picture, 200)
  if (picture === null) return bad('the close-up evidence’s picture names the round’s picture file')
  if (typeof v.picture_sha256 !== 'string' || !SHA_RE.test(v.picture_sha256)) return bad('the close-up evidence’s picture_sha256 is the SHA-256 of the round’s picture (64 hex digits)')
  if (v.picture_sha256 !== want.picture_sha256) return bad('the close-up crops were cut from another picture than the one handed in: cut them again from this round’s picture')
  if (typeof v.reference_sha256 !== 'string' || !SHA_RE.test(v.reference_sha256)) return bad('the close-up evidence’s reference_sha256 is the SHA-256 of the reference it was compared with (64 hex digits)')
  if (v.reference_sha256 !== want.reference_sha256) return bad('the close-up crops were compared with another picture than this run’s locked reference: cut them again against the reference your brief names')
  if (!Array.isArray(v.crops) || v.crops.length < CLOSEUP_MIN_CROPS || v.crops.length > CLOSEUP_MAX_CROPS) return bad(`the close-up evidence needs ${CLOSEUP_MIN_CROPS} to ${CLOSEUP_MAX_CROPS} crops`)
  const crops: CloseupCrop[] = []
  const files = new Set<string>()
  for (const [i, c] of v.crops.entries()) {
    const at = `crop ${i + 1}`
    if (!isObj(c)) return bad(`${at} must be an object`)
    const cx = Object.keys(c).find((k) => !CROP_FIELDS.includes(k))
    if (cx !== undefined) return bad(`“${cx.slice(0, 40)}” is not a field of a crop (${CROP_FIELDS.join(', ')})`)
    const region = text(c.region, CLOSEUP_REGION_CHARS)
    if (region === null) return bad(`${at}’s region says in a few words which part it shows (${CLOSEUP_REGION_CHARS} characters at most)`)
    if (!(CLOSEUP_COVERS as readonly unknown[]).includes(c.covers)) return bad(`${at}’s covers is "material" or "detail"`)
    const rb = box(c.reference_box)
    const pb = box(c.render_box)
    if (rb === null || pb === null) return bad(`${at}’s reference_box and render_box are [x, y, width, height] in pixels of each picture`)
    if (typeof c.file !== 'string' || !CROP_NAME_RE.test(c.file)) return bad(`${at}’s file is a plain PNG name beside the evidence file`)
    if (files.has(c.file)) return bad(`${at} names the same file as another crop`)
    files.add(c.file)
    if (typeof c.sha256 !== 'string' || !SHA_RE.test(c.sha256)) return bad(`${at}’s sha256 is the SHA-256 of its file (64 hex digits)`)
    if (!(CLOSEUP_VERDICTS as readonly unknown[]).includes(c.verdict)) return bad(`${at}’s verdict is "match", "close" or "differs"`)
    let note: string | undefined
    if (c.note !== undefined) {
      const n = text(c.note, CLOSEUP_LINE_CHARS)
      if (n === null) return bad(`${at}’s note is plain words, ${CLOSEUP_LINE_CHARS} characters at most`)
      note = n
    }
    crops.push({ region, covers: c.covers as CloseupCovers, reference_box: rb, render_box: pb, file: c.file, sha256: c.sha256, verdict: c.verdict as CloseupVerdict, ...(note !== undefined ? { note } : {}) })
  }
  if (!crops.some((c) => c.covers === 'material') || !crops.some((c) => c.covers === 'detail')) return bad('at least one crop covers material and at least one covers detail')
  const changes = lines(v.changes, 'changes (what you improved in materials, geometry or lighting to make the crops match)', 1)
  if (typeof changes === 'string') return bad(changes)
  const reused = lines(v.reused, 'reused (the existing parts you kept and why they match)', 0)
  if (typeof reused === 'string') return bad(reused)
  if (!(CLOSEUP_OUTCOMES as readonly unknown[]).includes(v.outcome)) return bad('the close-up evidence’s outcome is "matched" or "best-effort"')
  const outcome = v.outcome as CloseupOutcome
  const differs = crops.some((c) => c.verdict === 'differs')
  if (outcome === 'matched' && differs) return bad('a crop still differs, so the outcome is not "matched": keep improving it, or hand in "best-effort" with what still differs and why you stopped')
  const remaining = lines(v.remaining_differences, 'remaining_differences', 0)
  if (typeof remaining === 'string') return bad(remaining)
  if ((outcome === 'best-effort' || differs) && remaining.length === 0) return bad('list what still differs from the reference under remaining_differences')
  let stopped: string | undefined
  if (v.stopped_because !== undefined) {
    const s = text(v.stopped_because, CLOSEUP_LINE_CHARS)
    if (s === null) return bad(`stopped_because is one plain line, ${CLOSEUP_LINE_CHARS} characters at most`)
    stopped = s
  }
  if (outcome === 'best-effort' && stopped === undefined) return bad('a best-effort hand-in says why you stopped improving (stopped_because: the triangle budget, the rounds or what you can do)')
  return {
    ok: true,
    closeup: { format: CLOSEUP_FORMAT, round: v.round as number, picture, picture_sha256: v.picture_sha256, reference_sha256: v.reference_sha256, crops, changes, reused, outcome, remaining_differences: remaining, ...(stopped !== undefined ? { stopped_because: stopped } : {}) }
  }
}

// What the build's proof line keeps of it (for the reviewer and the event log): the evidence file's own hash, each crop's
// region, kind, verdict, note and file hash (the files are in Evani.App's store), and the notes.
export interface CloseupKept {
  sha256: string
  outcome: CloseupOutcome
  crops: { region: string; covers: CloseupCovers; verdict: CloseupVerdict; file: string; sha256: string; note?: string }[]
  changes: string[]
  reused?: string[]
  remaining_differences?: string[]
  stopped_because?: string
}
export function closeupKept(c: Closeup, sha256: string): CloseupKept {
  return {
    sha256,
    outcome: c.outcome,
    crops: c.crops.map((x) => ({ region: x.region, covers: x.covers, verdict: x.verdict, file: x.file, sha256: x.sha256, ...(x.note !== undefined ? { note: x.note } : {}) })),
    changes: c.changes,
    ...(c.reused.length ? { reused: c.reused } : {}),
    ...(c.remaining_differences.length ? { remaining_differences: c.remaining_differences } : {}),
    ...(c.stopped_because !== undefined ? { stopped_because: c.stopped_because } : {})
  }
}
// The kept record read back from a proof line (for the reviewer's brief); null when the line has none or it is not one.
export function readCloseupKept(v: unknown): CloseupKept | null {
  if (!isObj(v) || typeof v.sha256 !== 'string' || !SHA_RE.test(v.sha256) || !(CLOSEUP_OUTCOMES as readonly unknown[]).includes(v.outcome) || !Array.isArray(v.crops)) return null
  const crops: CloseupKept['crops'] = []
  for (const c of v.crops) {
    if (!isObj(c) || typeof c.region !== 'string' || !(CLOSEUP_COVERS as readonly unknown[]).includes(c.covers) || !(CLOSEUP_VERDICTS as readonly unknown[]).includes(c.verdict) || typeof c.file !== 'string' || !CROP_NAME_RE.test(c.file) || typeof c.sha256 !== 'string' || !SHA_RE.test(c.sha256)) return null
    crops.push({ region: c.region, covers: c.covers as CloseupCovers, verdict: c.verdict as CloseupVerdict, file: c.file, sha256: c.sha256, ...(typeof c.note === 'string' ? { note: c.note } : {}) })
  }
  const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : [])
  return {
    sha256: v.sha256,
    outcome: v.outcome as CloseupOutcome,
    crops,
    changes: strs(v.changes),
    ...(strs(v.reused).length ? { reused: strs(v.reused) } : {}),
    ...(strs(v.remaining_differences).length ? { remaining_differences: strs(v.remaining_differences) } : {}),
    ...(typeof v.stopped_because === 'string' ? { stopped_because: v.stopped_because } : {})
  }
}
