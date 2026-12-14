// The Viewer tab: models, textures and scenery, with an approval system.
// Types and plain logic shared by the main process and the UI. Nothing here
// uses Electron or three.js, so the tests run it in Node.

import { isProgressPath, type ProgressGroup } from './progressShots'

// ---- Assets ----

//   model        glb, gltf, fbx, obj, stl, ply
//   texture      images (png, jpg, webp, ktx2, tga...)
//   environment  HDR / EXR lighting
//   source       Blender files: listed and reviewable, not previewed
export type AssetKind = 'model' | 'texture' | 'environment' | 'source'

export const ASSET_KINDS: Record<string, AssetKind> = {
  glb: 'model',
  gltf: 'model',
  fbx: 'model',
  obj: 'model',
  stl: 'model',
  ply: 'model',
  png: 'texture',
  jpg: 'texture',
  jpeg: 'texture',
  webp: 'texture',
  avif: 'texture',
  gif: 'texture',
  bmp: 'texture',
  tga: 'texture',
  ktx2: 'texture',
  hdr: 'environment',
  exr: 'environment',
  blend: 'source'
}

export const KIND_LABELS: Record<AssetKind, string> = {
  model: 'Models',
  texture: 'Textures',
  environment: 'HDR / EXR',
  source: 'Blender'
}

// Files the asset protocol will serve: the assets themselves plus what they
// pull in (glTF buffers, OBJ materials). Blender files are never served.
export const SERVED_EXTENSIONS = new Set([...Object.keys(ASSET_KINDS).filter((e) => e !== 'blend'), 'bin', 'mtl'])

export function extOf(rel: string): string {
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function assetKind(rel: string): AssetKind | null {
  return ASSET_KINDS[extOf(rel)] ?? null
}

// ---- What the Viewer never lists ----
// Throwaway files, judged by where they come from, whatever the ignore lists say: a scratch
// folder can be made by hand without its self-ignoring .gitignore (src/main/evaniDirCore.ts),
// in the project or in a helper's copy of it, and a test browser's profile in it holds thousands
// of Chrome's own app icons (the same picture at 256…32 px). Listing them flooded the Viewer and,
// as git sees them as new, the review queue.
//   - `.evani/tmp/` at any depth (temp copies, test-browser profiles, probe kits, logs) and the
//     old loose `.evani-tmp-*` folders. `.evani/shots/` (screenshots) is not skipped, except
//     `.evani/shots/progress/`: agents' progress screenshots get their own Progress section
//     (AssetIndex.progress, shared/progressShots.ts) and never enter the review queue.
//   - a browser profile folder anywhere: one holding a `Local State` file (Chrome, Edge and
//     Electron write it at the top of every --user-data-dir). The scan finds those and returns
//     them in `AssetIndex.skipped`, so the UI can ignore changes inside them too.
// The Viewer only ever leaves things out of its list: it never touches the files.

export const BROWSER_PROFILE_MARKER = 'Local State'

// Is the folder at `rel` (forward slashes, inside the project) one the Viewer never goes into?
export function viewerSkipsDir(rel: string): boolean {
  // Progress screenshots have their own section (AssetIndex.progress), never the asset list or queue.
  if (isProgressPath(rel)) return true
  const parts = rel.toLowerCase().split('/')
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith('.evani-tmp-')) return true
    if (parts[i] === '.evani' && parts[i + 1] === 'tmp') return true
  }
  return false
}

// Is anything at `rel` (a file or a folder) inside a folder the Viewer never lists?
// `skipped`: the browser profile folders the last scan found.
export function viewerSkipsPath(rel: string, skipped: readonly string[] = []): boolean {
  if (viewerSkipsDir(rel)) return true
  return skipped.some((dir) => rel === dir || rel.startsWith(dir + '/'))
}

// Every folder that holds a listed asset (at any depth), so a removed folder can be told
// apart from one the Viewer never listed anything in.
export function assetFolders(paths: Iterable<string>): Set<string> {
  const folders = new Set<string>()
  for (const p of paths) {
    let i = p.lastIndexOf('/')
    while (i > 0) {
      const dir = p.slice(0, i)
      if (folders.has(dir)) break
      folders.add(dir)
      i = dir.lastIndexOf('/')
    }
  }
  return folders
}

// What a batch of file changes on disk means for the Viewer: the asset files to flag as changed
// this session, and whether to list again (an asset changed or went, or a folder holding listed
// assets went — a helper's copy cleaned up, say). Changes inside skipped folders mean nothing.
export function viewerChanges(
  paths: readonly string[],
  folders: ReadonlySet<string>,
  skipped: readonly string[] = []
): { touched: string[]; reload: boolean } {
  const touched: string[] = []
  let reload = false
  for (const p of paths) {
    // A new progress screenshot: its section lists again (it is never an asset to flag).
    if (isProgressPath(p)) {
      reload = true
      continue
    }
    if (viewerSkipsPath(p, skipped)) continue
    if (assetKind(p)) {
      touched.push(p)
      reload = true
    } else if (folders.has(p)) reload = true
  }
  return { touched, reload }
}

// What the glTF JSON says, read from the file's header without loading it.
export interface GltfMeta {
  nodes: number
  joints: number // nodes that are skeleton bones
  meshes: number
  materials: number
  textures: number
  animations: number
  skins: number
  extensions: string[] // extensionsUsed
  required: string[] // extensionsRequired
}

// Big, many-node glTFs are scenery: they open with the scene graph and fly mode on hand.
export function isSceneSized(meta: GltfMeta | undefined, size: number): boolean {
  if (!meta) return false
  return meta.nodes - meta.joints >= 150 || (meta.meshes >= 60 && size >= 4 * 1024 * 1024)
}

export interface AssetEntry {
  path: string // relative to the project folder, forward slashes
  kind: AssetKind
  ext: string
  size: number
  mtimeMs: number
  // Uncommitted in git: a new file (not in HEAD) or a changed one (HEAD has an older version).
  git?: 'new' | 'changed'
  scene?: boolean // scene-sized glTF
  meta?: GltfMeta
  thumbKey: string // the cached thumbnail's name (path + modified time + size)
  thumb: boolean // a thumbnail is cached
  review: ReviewState
  // Listed because something asked to see it here although the scan leaves it out (src/main/viewerPinsCore.ts):
  // src, when set, is where it is read from (after the asset base) instead of its project path: the chat's kept copy.
  pinned?: { src?: string }
}

export interface AssetIndex {
  assets: AssetEntry[]
  truncated: boolean // the project has more assets than are listed
  skipped?: string[] // browser profile folders the scan left out (viewerSkipsPath)
  progress?: ProgressGroup[] // progress screenshots by task, newest first (shared/progressShots.ts)
  scannedAt: number
  isRepo: boolean
  reviews: Record<string, ReviewRecord> // by asset path or live:<id>
  live: { view: LiveView; review: ReviewState }[] // saved live views
  summary: ReviewSummary // assets and live views together
  settings: ViewerSettings
}

// ---- Reviews ----

export type ReviewStatus = 'pending' | 'approved' | 'changes' | 'rejected'

export const REVIEW_LABELS: Record<ReviewStatus, string> = {
  pending: 'Pending review',
  approved: 'Approved',
  changes: 'Changes requested',
  rejected: 'Rejected'
}

export interface ReviewEvent {
  at: number
  status: ReviewStatus
  // Set by Evani.App, not you: the file changed after a decision, so it's pending again.
  auto?: 'changed'
  hash?: string // the content the event is about
  comment?: string
  screenshot?: string // file name in userData/viewer-shots/<project id>/
}

// One asset's (or saved live view's) review, stored by path. The decision
// holds for the content it was made on: `hash`.
export interface ReviewRecord {
  status: ReviewStatus // the latest decision
  hash?: string
  at: number
  history: ReviewEvent[] // oldest first
  // The last time the file was hashed, so an unchanged file isn't read again.
  file?: { mtimeMs: number; size: number; hash: string }
}

export interface ReviewState {
  status: ReviewStatus // what counts now
  changedSinceReview?: boolean // pending because the file changed after a decision
  decided?: ReviewStatus // that decision
}

// Where an asset stands. `currentHash` undefined means "not known": the
// decision stands. A different hash means the file changed since the
// decision, so it's pending again (the decision stays in the history).
export function reviewState(record: ReviewRecord | undefined, currentHash?: string): ReviewState {
  if (!record || record.status === 'pending') return { status: 'pending' }
  if (record.hash && currentHash && currentHash !== record.hash) {
    return { status: 'pending', changedSinceReview: true, decided: record.status }
  }
  return { status: record.status }
}

export interface DecisionInput {
  status: ReviewStatus
  hash?: string
  comment?: string
  screenshot?: string
  at: number
}

// Record a decision (a new record if there wasn't one). Returns a new record.
export function decide(record: ReviewRecord | undefined, input: DecisionInput): ReviewRecord {
  const event: ReviewEvent = { at: input.at, status: input.status }
  if (input.hash) event.hash = input.hash
  if (input.comment?.trim()) event.comment = input.comment.trim()
  if (input.screenshot) event.screenshot = input.screenshot
  return {
    ...record,
    status: input.status,
    hash: input.hash,
    at: input.at,
    history: [...(record?.history ?? []), event]
  }
}

// The file's content is now `currentHash`. If that's different from what the
// decision was made on, add one "changed since" event to the history (once per
// new version). Returns the new record, or null when nothing changed.
export function noteChange(record: ReviewRecord | undefined, currentHash: string | undefined, at: number): ReviewRecord | null {
  if (!record || !currentHash || record.status === 'pending' || !record.hash || record.hash === currentHash) return null
  const lastDecision = record.history.findLastIndex((e) => !e.auto)
  const noted = record.history.slice(lastDecision + 1).some((e) => e.auto === 'changed' && e.hash === currentHash)
  if (noted) return null
  return { ...record, history: [...record.history, { at, status: 'pending', auto: 'changed', hash: currentHash }] }
}

export interface ReviewSummary {
  total: number
  pending: number
  approved: number
  changes: number
  rejected: number
  changedSinceReview: number // pending again after a decision
  // What needs a look: changed since a decision, or new/changed in git with no decision yet.
  toReview: number
}

export function summarize(items: { review: ReviewState; git?: 'new' | 'changed' }[]): ReviewSummary {
  const s: ReviewSummary = { total: items.length, pending: 0, approved: 0, changes: 0, rejected: 0, changedSinceReview: 0, toReview: 0 }
  for (const { review, git } of items) {
    s[review.status]++
    if (review.changedSinceReview) s.changedSinceReview++
    if (review.changedSinceReview || (review.status === 'pending' && git)) s.toReview++
  }
  return s
}

// Review queue order: what needs a look first, then the rest of the pending,
// then changes requested, rejected and approved.
export function reviewRank(asset: { review: ReviewState; git?: 'new' | 'changed' }): number {
  const { review, git } = asset
  if (review.changedSinceReview) return 0
  if (review.status === 'pending') return git ? 1 : 2
  return { changes: 3, rejected: 4, approved: 5, pending: 2 }[review.status]
}

// ---- Approval log export ----

const csvCell = (value: string | number | undefined): string => {
  const text = value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) || /^[=+\-@\t]/.test(text) ? `"${(/^[=+\-@\t]/.test(text) ? "'" : '') + text.replace(/"/g, '""')}"` : text
}

const iso = (at: number) => new Date(at).toISOString()

function eventLabel(e: ReviewEvent): string {
  return e.auto === 'changed' ? 'Changed since review' : REVIEW_LABELS[e.status]
}

// One row per event, oldest first per asset; assets in path order.
export function reviewLogCsv(reviews: Record<string, ReviewRecord>, current: Record<string, ReviewState> = {}): string {
  const lines = [['time', 'asset', 'event', 'current status', 'content hash', 'comment', 'screenshot'].join(',')]
  for (const key of Object.keys(reviews).sort()) {
    const record = reviews[key]
    const now = current[key] ?? reviewState(record)
    for (const e of record.history) {
      lines.push([iso(e.at), key, eventLabel(e), stateLabel(now), e.hash?.slice(0, 12), e.comment, e.screenshot].map(csvCell).join(','))
    }
  }
  return lines.join('\r\n') + '\r\n'
}

export function stateLabel(state: ReviewState): string {
  return state.changedSinceReview ? `Pending (changed since ${REVIEW_LABELS[state.decided!].toLowerCase()})` : REVIEW_LABELS[state.status]
}

const mdEscape = (text: string) => text.replace(/([\\`*_[\]|<>])/g, '\\$1')

export function reviewLogMarkdown(title: string, reviews: Record<string, ReviewRecord>, current: Record<string, ReviewState> = {}, at = Date.now()): string {
  const keys = Object.keys(reviews).sort()
  const states = keys.map((k) => current[k] ?? reviewState(reviews[k]))
  const count = (pred: (s: ReviewState) => boolean) => states.filter(pred).length
  const out = [
    `# Approval log: ${mdEscape(title)}`,
    '',
    `Exported ${iso(at)} from Evani.App.`,
    '',
    '| Status | Count |',
    '| --- | --- |',
    `| Approved | ${count((s) => s.status === 'approved')} |`,
    `| Changes requested | ${count((s) => s.status === 'changes')} |`,
    `| Rejected | ${count((s) => s.status === 'rejected')} |`,
    `| Pending (changed since review) | ${count((s) => !!s.changedSinceReview)} |`,
    `| Pending | ${count((s) => s.status === 'pending' && !s.changedSinceReview)} |`,
    ''
  ]
  keys.forEach((key, i) => {
    out.push(`## ${mdEscape(key)}`, '', `**${stateLabel(states[i])}**`, '')
    for (const e of reviews[key].history) {
      const parts = [`${iso(e.at)}: ${eventLabel(e)}`]
      if (e.hash) parts.push(`(content ${e.hash.slice(0, 12)})`)
      out.push(`- ${parts.join(' ')}${e.comment ? `\n  > ${mdEscape(e.comment).replace(/\r?\n/g, '\n  > ')}` : ''}${e.screenshot ? `\n  Screenshot: ${mdEscape(e.screenshot)}` : ''}`)
    }
    out.push('')
  })
  return out.join('\n')
}

// ---- Budgets and problems ----

export interface ViewerThresholds {
  maxTriangles: number
  maxTextureSize: number // px, the longer side
  maxFileSizeMB: number
  maxDrawCalls: number
  maxMaterials: number
}

export const DEFAULT_THRESHOLDS: ViewerThresholds = {
  maxTriangles: 100_000,
  maxTextureSize: 2048,
  maxFileSizeMB: 25,
  maxDrawCalls: 150,
  maxMaterials: 32
}

export interface TextureInfo {
  name: string
  width: number
  height: number
  slots: string[] // e.g. "Body: map", "Glass: normalMap"
  format?: string // e.g. "webp", "KTX2 (BC7)", "HDR float"
  gpuBytes?: number // rough GPU memory, with mipmaps
  failed?: boolean // didn't load
}

export interface ModelStats {
  triangles: number
  vertices: number
  meshes: number
  instances: number // extra copies drawn by instanced meshes
  drawCalls: number
  materials: number
  nodes: number
  skinnedMeshes: number
  bones: number
  morphTargets: number
  points: number // point-cloud vertices (PLY scans)
  lines: number
  textures: TextureInfo[]
  animations: { name: string; duration: number; tracks: number }[]
  size: { x: number; y: number; z: number } // bounding box, metres
  fileSize?: number
}

export interface Problem {
  level: 'error' | 'warn' | 'info'
  text: string
}

const fmt = (n: number) => n.toLocaleString('en-GB')

export function modelProblems(stats: ModelStats, t: ViewerThresholds = DEFAULT_THRESHOLDS): Problem[] {
  const out: Problem[] = []
  if (!stats.triangles && !stats.points && !stats.lines) out.push({ level: 'error', text: 'No geometry.' })
  if (t.maxTriangles > 0 && stats.triangles > t.maxTriangles) {
    out.push({
      level: stats.triangles > t.maxTriangles * 2 ? 'error' : 'warn',
      text: `${fmt(stats.triangles)} triangles: over the ${fmt(t.maxTriangles)} budget.`
    })
  }
  if (t.maxDrawCalls > 0 && stats.drawCalls > t.maxDrawCalls) out.push({ level: 'warn', text: `${fmt(stats.drawCalls)} draw calls: over the ${fmt(t.maxDrawCalls)} budget.` })
  if (t.maxMaterials > 0 && stats.materials > t.maxMaterials) out.push({ level: 'warn', text: `${fmt(stats.materials)} materials: over the ${fmt(t.maxMaterials)} budget.` })
  if (t.maxFileSizeMB > 0 && stats.fileSize !== undefined && stats.fileSize > t.maxFileSizeMB * 1024 * 1024) {
    out.push({ level: 'warn', text: `File is ${(stats.fileSize / 1024 / 1024).toFixed(1)} MB: over the ${t.maxFileSizeMB} MB budget.` })
  }
  out.push(...textureProblems(stats.textures, t))
  const longest = Math.max(stats.size.x, stats.size.y, stats.size.z)
  if (Number.isFinite(longest) && longest > 0) {
    if (longest > 2000) out.push({ level: 'warn', text: `${fmt(Math.round(longest))} m across: check the units (exported in cm?).` })
    else if (longest < 0.01) out.push({ level: 'warn', text: `${(longest * 1000).toFixed(2)} mm across: check the units.` })
  }
  return out
}

export function textureProblems(textures: TextureInfo[], t: ViewerThresholds = DEFAULT_THRESHOLDS): Problem[] {
  const out: Problem[] = []
  const pot = (n: number) => n > 0 && (n & (n - 1)) === 0
  const npot: TextureInfo[] = []
  for (const tex of textures) {
    if (tex.failed) {
      out.push({ level: 'error', text: `Texture ${tex.name} didn't load.` })
      continue
    }
    if (t.maxTextureSize > 0 && Math.max(tex.width, tex.height) > t.maxTextureSize) {
      out.push({ level: 'warn', text: `Texture ${tex.name} is ${tex.width}×${tex.height}: over ${t.maxTextureSize}px.` })
    }
    if (tex.width && tex.height && (!pot(tex.width) || !pot(tex.height))) npot.push(tex)
  }
  if (npot.length === 1) out.push({ level: 'info', text: `Texture ${npot[0].name} is ${npot[0].width}×${npot[0].height}: not a power of two.` })
  else if (npot.length > 1) out.push({ level: 'info', text: `${npot.length} textures aren't power-of-two sizes (e.g. ${npot[0].name}, ${npot[0].width}×${npot[0].height}).` })
  return out
}

// ---- Per-project Viewer settings ----

// A saved view of the running game (Live scene), reviewed like an asset under `live:<id>`.
export interface LiveView {
  id: string
  name: string
  url: string
  createdAt: number
  screenshot?: string // file name in userData/viewer-shots/<project id>/
}

export interface ViewerSettings {
  thresholds: ViewerThresholds
  liveUrl: string // the Live scene page, e.g. http://localhost:5183/test-road.html
  liveViews: LiveView[]
}

export const DEFAULT_VIEWER_SETTINGS: ViewerSettings = { thresholds: DEFAULT_THRESHOLDS, liveUrl: '', liveViews: [] }

// What Evani.App stores per project (userData/viewer.json).
export interface ViewerProjectData {
  settings: ViewerSettings
  reviews: Record<string, ReviewRecord> // by asset path, or live:<id>
}

// A review you're recording from the UI.
export interface ReviewInput {
  key: string // asset path, or live:<id>
  status: ReviewStatus
  comment?: string
  screenshot?: string // PNG, base64
}

// What the main process sends back after a review.
export interface ReviewResult {
  key: string
  record: ReviewRecord
  review: ReviewState
}

// A dev server port found in the project's config, and whether it's answering.
export interface DevServer {
  port: number
  source: string // where it was found, e.g. ".claude/launch.json (game)"
  running: boolean
  pages: string[] // HTML pages it serves, e.g. "test-road.html"
}

// Live scene only shows pages from this machine.
export function isLocalDevUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return (u.protocol === 'http:' || u.protocol === 'https:') && ['localhost', '127.0.0.1'].includes(u.hostname) && !u.username && !u.password
  } catch {
    return false
  }
}

// The key a live view's review is stored under.
export const liveKey = (id: string) => `live:${id}`

// ---- Asset URLs (served by the main process; see src/main/assetProtocol.ts) ----

export const ASSET_SCHEME = 'vibedeck-asset'

// Each path segment URL-encoded, so names with spaces, # or ? survive.
export function encodeRelPath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/')
}
