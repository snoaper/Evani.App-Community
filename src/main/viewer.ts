// The Viewer tab's main-process side: the project's assets (with git's
// new/changed flags, glTF header facts and cached thumbnails), reviews and
// approvals, review screenshots, the last committed version of an asset,
// dev servers for the Live scene, and exporting the approval log.
//
// Files reach the renderer only through the asset protocol (assetProtocol.ts).

import { app, BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Project } from '../shared/types'
import {
  ASSET_KINDS,
  assetKind,
  decide,
  extOf,
  isLocalDevUrl,
  isSceneSized,
  liveKey,
  noteChange,
  reviewLogCsv,
  reviewLogMarkdown,
  reviewState,
  summarize,
  type AssetEntry,
  type AssetIndex,
  type DevServer,
  type GltfMeta,
  type LiveView,
  type ReviewInput,
  type ReviewRecord,
  type ReviewResult,
  type ReviewState,
  type ViewerSettings,
  type ViewerThresholds
} from '../shared/viewer'
import { registerAssetBriefs } from './assetBrief'
import { checkRelPath, GuardError, resolveInProject } from './assetGuard'
import { assetBase, handleAssetProtocol, registerAssetScheme } from './assetProtocol'
import { findAssets, readGltfMeta, type FoundAsset } from './assetScan'
import { createViewerPins, isChatPin, type KeptFile, type PinResult, type PinTarget } from './viewerPinsCore'
import { findDevServers } from './devServers'
import { readProgress } from './progressShotsCore'
import { fromOwnWindow, NOT_OWN_WINDOW, registeredChannels } from './health'
import { gitStatus, repo, statAll } from './git'
import { findProject, getState, getViewerData, updateViewerData } from './store'

const REVIEWABLE = new Set(Object.keys(ASSET_KINDS))
const MAX_HEAD_BLOB = 512 * 1024 * 1024
const MAX_SCREENSHOT = 20 * 1024 * 1024
const MAX_THUMB = 2 * 1024 * 1024
const MAX_THUMBS = 40_000

const userDir = (...parts: string[]) => path.join(app.getPath('userData'), ...parts)
const thumbsDir = () => userDir('viewer-thumbs')
const shotsDir = (projectId: string) => userDir('viewer-shots', projectId)

const isProjectId = (id: string) => /^[0-9a-f-]{8,64}$/i.test(id)

function projectRoot(projectId: string): string | null {
  return getState().projects.find((p) => p.id === projectId)?.path ?? null
}

// ---- Files listed on request (viewerPinsCore.ts) ----

// The chat's kept copy of one item (set by chatEmbeds.ts, which knows where the chat keeps them).
let keptSource: ((projectId: string, embedId: string, key: string) => Promise<KeptFile | null>) | null = null
export function setViewerKeptSource(source: (projectId: string, embedId: string, key: string) => Promise<KeptFile | null>): void {
  keptSource = source
}
const pins = createViewerPins({ kept: (projectId, embedId, key) => keptSource?.(projectId, embedId, key) ?? Promise.resolve(null) })

// "Open in Viewer tab" on a finished model's card or a chat viewer: list its file (where it is) and say its path.
export async function pinViewerFile(projectId: string, target: PinTarget): Promise<PinResult> {
  const project = findProject(projectId)
  const t: PinTarget = {
    ...(typeof target?.rel === 'string' ? { rel: target.rel } : {}),
    ...(target?.embed && typeof target.embed.id === 'string' && typeof target.embed.key === 'string' ? { embed: { id: target.embed.id, key: target.embed.key } } : {})
  }
  const r = await pins.pin(project, t)
  if (r.ok) listCache.delete(project.id)
  return r
}

// ---- Protocol ----

// Called from index.ts before the app is ready.
export function setupViewerProtocol(): void {
  registerAssetScheme()
  app.whenReady().then(() =>
    handleAssetProtocol({
      projectRoot,
      headBlob: (projectId, rel) => headBlob(projectRoot(projectId)!, rel),
      thumbFile: (name) => (/^[0-9a-f]{40}\.webp$/.test(name) ? path.join(thumbsDir(), name) : null),
      shotFile: (projectId, name) => (isProjectId(projectId) && /^[0-9a-f-]{36}\.png$/.test(name) ? path.join(shotsDir(projectId), name) : null),
      decoderFile
    })
  )
}

export function viewerInfo(): { base: string } {
  return { base: assetBase }
}

// The DRACO and KTX2 (Basis) decoders ship with three.js; serve those files only.
const DECODERS: Record<string, { dir: string[]; files: string[] }> = {
  draco: { dir: ['draco', 'gltf'], files: ['draco_wasm_wrapper.js', 'draco_decoder.wasm', 'draco_decoder.js'] },
  basis: { dir: ['basis'], files: ['basis_transcoder.js', 'basis_transcoder.wasm'] }
}

function decoderFile(lib: string, name: string): string | null {
  const entry = Object.hasOwn(DECODERS, lib) ? DECODERS[lib] : null
  if (!entry || !entry.files.includes(name)) return null
  return path.join(app.getAppPath(), 'node_modules', 'three', 'examples', 'jsm', 'libs', ...entry.dir, name)
}

// ---- The last committed version of a file (read-only) ----

async function headBlob(folder: string, rel: string): Promise<Buffer> {
  const { root, prefix } = await repo(folder)
  const repoRel = prefix ? `${prefix}/${rel}` : rel
  const data = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn('git', ['cat-file', 'blob', `HEAD:${repoRel}`], { cwd: root, windowsHide: true })
    const chunks: Buffer[] = []
    let size = 0
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_HEAD_BLOB) child.kill()
      else chunks.push(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (size > MAX_HEAD_BLOB) reject(new GuardError('Too large', 413))
      else if (code !== 0) reject(new GuardError('Not in the last commit', 404))
      else resolve(Buffer.concat(chunks))
    })
  })
  if (data.length < 300 && data.toString('latin1').startsWith('version https://git-lfs')) {
    throw new GuardError('The committed version is stored in Git LFS', 409)
  }
  return data
}

// ---- Content hashes (for approvals) ----

const hashCache = new Map<string, string>() // full path + mtime + size -> sha256

function hashFile(full: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    fs.createReadStream(full)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')))
  })
}

// The file's hash, reusing the stored one while its modified time and size match.
async function currentHash(full: string, mtimeMs: number, size: number, record?: ReviewRecord): Promise<string> {
  if (record?.file && record.file.mtimeMs === mtimeMs && record.file.size === size) return record.file.hash
  const key = `${full}\n${mtimeMs}\n${size}`
  let hash = hashCache.get(key)
  if (!hash) {
    hash = await hashFile(full)
    if (hashCache.size > 20_000) hashCache.clear()
    hashCache.set(key, hash)
  }
  return hash
}

const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('hex')

// ---- Thumbnails (userData/viewer-thumbs, by path + modified time + size) ----

let thumbs: Promise<Set<string>> | null = null
let pruning: Promise<void> | null = null

function thumbSet(): Promise<Set<string>> {
  return thumbs ??= fs.promises.readdir(thumbsDir()).then(names => new Set(names.filter(n => n.endsWith('.webp'))))
    .catch(() => { thumbs = null; return new Set<string>() })
}

const thumbName = (projectId: string, rel: string, mtimeMs: number, size: number) =>
  crypto.createHash('sha1').update(`${projectId}\n${rel}\n${mtimeMs}\n${size}`).digest('hex') + '.webp'

const isWebp = (b: Uint8Array) => b.length > 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP'
const isPng = (b: Uint8Array) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47

export async function saveThumb(projectId: string, rel: string, mtimeMs: number, size: number, data: Uint8Array): Promise<string> {
  findProject(projectId)
  checkRelPath(rel, REVIEWABLE)
  if (!(data instanceof Uint8Array) || data.length > MAX_THUMB || !isWebp(data)) throw new Error('Not a thumbnail')
  const name = thumbName(projectId, rel, Number(mtimeMs), Number(size))
  await fs.promises.mkdir(thumbsDir(), { recursive: true })
  await fs.promises.writeFile(path.join(thumbsDir(), name), data)
  const set = await thumbSet()
  set.add(name)
  if (set.size > MAX_THUMBS && !pruning) {
    pruning = pruneThumbs(set).catch(() => {}).finally(() => { pruning = null })
  }
  return name
}

// Too many cached: drop the oldest quarter.
async function pruneThumbs(set: Set<string>): Promise<void> {
  const dir = thumbsDir()
  const names = [...set]
  const times = await mapLimit(names, 16, n => fs.promises.stat(path.join(dir, n)).then(s => s.mtimeMs, () => Infinity))
  const order = names.map((n, i) => [n, times[i]] as const).sort((a, b) => a[1] - b[1])
  for (const [name, time] of order.slice(0, Math.floor(names.length / 4))) {
    if (!Number.isFinite(time)) continue
    try {
      await fs.promises.unlink(path.join(dir, name))
      set.delete(name)
    } catch { /* a locked thumbnail can wait */ }
  }
}

// ---- Listing ----

const metaCache = new Map<string, GltfMeta | undefined>() // full path + mtime + size
const listCache = new Map<string, { at: number; result: Promise<AssetIndex> }>()
const LIST_REUSE_MS = 1500

// Uncommitted assets from git: new (not in HEAD) and changed (HEAD has an older version).
async function gitFlags(folder: string): Promise<{ isRepo: boolean; flag: (rel: string) => 'new' | 'changed' | undefined }> {
  const status = await gitStatus(folder).catch(() => null)
  if (!status?.isRepo) return { isRepo: false, flag: () => undefined }
  const flags = new Map<string, 'new' | 'changed'>()
  const newDirs: string[] = []
  const strip = (p: string) => (status.prefix ? p.slice(status.prefix.length + 1) : p)
  for (const f of status.files) {
    if (status.prefix && !f.path.startsWith(status.prefix + '/')) continue
    const rel = strip(f.path)
    const letters = f.index + f.workingDir
    const isNew = letters.includes('?') || f.index === 'A' || f.index === 'R' || f.index === 'C'
    if (rel.endsWith('/')) {
      if (isNew) newDirs.push(rel)
      continue
    }
    if (isNew) flags.set(rel, 'new')
    else if (/[MTU]/.test(letters)) flags.set(rel, 'changed')
  }
  return {
    isRepo: true,
    flag: (rel) => flags.get(rel) ?? (newDirs.some((d) => rel.startsWith(d)) ? 'new' : undefined)
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return out
}

async function buildIndex(project: Project): Promise<AssetIndex> {
  const root = project.path
  const [{ assets: scanned, truncated, skipped }, git, progress] = await Promise.all([findAssets(root), gitFlags(root), readProgress(root).catch(() => [])])
  // Plus the files asked for that the scan leaves out (viewerPinsCore.ts), where they are.
  const listed = new Set(scanned.map((a) => a.path))
  const found: (FoundAsset & { full: string; pinned?: { src?: string } })[] = scanned.map((a) => ({ ...a, full: path.join(root, ...a.path.split('/')) }))
  for (const p of pins.list(project.id)) {
    const kind = assetKind(p.key)
    if (kind && !listed.has(p.key)) found.push({ path: p.key, kind, ext: extOf(p.key), full: p.full, pinned: p.src ? { src: p.src } : {} })
  }
  const stats = await statAll(found.map((a) => a.full))
  const data = getViewerData(project.id)
  const reviews = data.reviews
  const set = await thumbSet()

  const entries: AssetEntry[] = []
  const changedRecords = new Map<string, ReviewRecord>()
  const now = Date.now()
  await mapLimit(found, 16, async (a, i) => {
    const st = stats[i]
    if (!st || !st.isFile) return
    const full = a.full
    let meta: GltfMeta | undefined
    if (a.ext === 'glb' || a.ext === 'gltf') {
      const key = `${full}\n${st.mtimeMs}\n${st.size}`
      if (!metaCache.has(key)) {
        if (metaCache.size > 50_000) metaCache.clear()
        metaCache.set(key, await readGltfMeta(full, a.ext, st.size))
      }
      meta = metaCache.get(key)
    }
    // Decided assets: is it still the content the decision was made on?
    const record = reviews[a.path]
    let review: ReviewState = { status: 'pending' }
    if (record && record.status !== 'pending') {
      const hash = await currentHash(full, st.mtimeMs, st.size, record).catch(() => undefined)
      review = reviewState(record, hash)
      let next = noteChange(record, hash, now)
      if (hash && (record.file?.hash !== hash || record.file.mtimeMs !== st.mtimeMs || record.file.size !== st.size)) {
        next = { ...(next ?? record), file: { mtimeMs: st.mtimeMs, size: st.size, hash } }
      }
      if (next) changedRecords.set(a.path, next)
    }
    const thumbKey = thumbName(project.id, a.path, st.mtimeMs, st.size)
    entries.push({
      path: a.path,
      kind: a.kind,
      ext: a.ext,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ...(git.flag(a.path) ? { git: git.flag(a.path) } : {}),
      ...(meta ? { meta } : {}),
      ...(isSceneSized(meta, st.size) ? { scene: true } : {}),
      thumbKey,
      thumb: set.has(thumbKey),
      review,
      ...(a.pinned ? { pinned: a.pinned } : {})
    })
  })

  // Keep the "changed since review" history and the hashes we just worked out.
  if (changedRecords.size) {
    updateViewerData(project.id, (d) => {
      for (const [key, record] of changedRecords) if (d.reviews[key]?.at === record.at) d.reviews[key] = record
    })
  }

  const fresh = getViewerData(project.id)
  const live = fresh.settings.liveViews.map((view) => ({ view, review: reviewState(fresh.reviews[liveKey(view.id)], sha256(view.url)) }))
  entries.sort((a, b) => a.path.localeCompare(b.path))
  return {
    assets: entries,
    truncated,
    skipped,
    progress,
    scannedAt: now,
    isRepo: git.isRepo,
    reviews: fresh.reviews,
    live,
    summary: summarize([...entries, ...live]),
    settings: fresh.settings
  }
}

// Every asset in the project. Calls within a moment of each other share one scan.
export function listAssets(projectId: string, force = false): Promise<AssetIndex> {
  const project = findProject(projectId)
  const cached = listCache.get(projectId)
  if (cached && !force && Date.now() - cached.at < LIST_REUSE_MS) return cached.result
  const result = buildIndex(project)
  listCache.set(projectId, { at: Date.now(), result })
  result.catch(() => listCache.delete(projectId))
  return result
}

export async function viewerSummary(projectId: string) {
  return (await listAssets(projectId)).summary
}

// ---- Reviews ----

function saveScreenshot(projectId: string, base64: string): string {
  const data = Buffer.from(base64, 'base64')
  if (data.length > MAX_SCREENSHOT || !isPng(data)) throw new Error('The screenshot must be a PNG under 20 MB.')
  const name = `${crypto.randomUUID()}.png`
  fs.mkdirSync(shotsDir(projectId), { recursive: true })
  fs.writeFileSync(path.join(shotsDir(projectId), name), data)
  return name
}

export async function recordReview(projectId: string, input: ReviewInput): Promise<ReviewResult> {
  const project = findProject(projectId)
  if (!['pending', 'approved', 'changes', 'rejected'].includes(input.status)) throw new Error('Unknown status')
  const comment = typeof input.comment === 'string' ? input.comment.slice(0, 20_000) : undefined
  let hash: string
  let file: ReviewRecord['file']
  if (input.key.startsWith('live:')) {
    const view = getViewerData(project.id).settings.liveViews.find((v) => liveKey(v.id) === input.key)
    if (!view) throw new Error('That live view no longer exists.')
    hash = sha256(view.url)
  } else {
    // The chat's kept copy listed on request (a ":chat/" path, viewerPinsCore.ts): its own file. Anything else: inside
    // the project for real (no symlink or junction out of it).
    const kept = isChatPin(input.key) ? pins.file(project.id, input.key) : null
    if (isChatPin(input.key) && !kept) throw new Error('That file is no longer there.')
    const full = kept ?? (await resolveInProject(project.path, checkRelPath(input.key, REVIEWABLE))).full
    const st = await fs.promises.stat(full)
    hash = await currentHash(full, st.mtimeMs, st.size)
    file = { mtimeMs: st.mtimeMs, size: st.size, hash }
  }
  const screenshot = input.screenshot ? saveScreenshot(project.id, input.screenshot) : undefined
  let record!: ReviewRecord
  updateViewerData(project.id, (d) => {
    record = decide(d.reviews[input.key], { status: input.status, hash, comment, screenshot, at: Date.now() })
    if (file) record.file = file
    d.reviews[input.key] = record
  })
  listCache.delete(project.id)
  return { key: input.key, record, review: reviewState(record, hash) }
}

// ---- Settings and live views ----

export function getViewerSettings(projectId: string): ViewerSettings {
  return getViewerData(findProject(projectId).id).settings
}

export function setViewerSettings(projectId: string, changes: { thresholds?: Partial<ViewerThresholds>; liveUrl?: string }): ViewerSettings {
  const id = findProject(projectId).id
  if (changes.liveUrl !== undefined && changes.liveUrl !== '' && !isLocalDevUrl(changes.liveUrl)) {
    throw new Error('Live scene only shows pages on this computer (http://localhost:… or http://127.0.0.1:…).')
  }
  return updateViewerData(id, (d) => {
    if (changes.liveUrl !== undefined) d.settings.liveUrl = changes.liveUrl
    for (const [key, value] of Object.entries(changes.thresholds ?? {})) {
      if (key in d.settings.thresholds && Number.isFinite(value) && value >= 0 && value <= 1e9) {
        d.settings.thresholds[key as keyof ViewerThresholds] = Math.round(value)
      }
    }
  }).settings
}

export function saveLiveView(projectId: string, input: { name: string; url: string; screenshot?: string }): LiveView {
  const id = findProject(projectId).id
  if (!isLocalDevUrl(input.url)) throw new Error('Live scene only shows pages on this computer.')
  const view: LiveView = { id: crypto.randomUUID(), name: (input.name || input.url).slice(0, 200), url: input.url, createdAt: Date.now() }
  if (input.screenshot) view.screenshot = saveScreenshot(id, input.screenshot)
  updateViewerData(id, (d) => {
    d.settings.liveViews.push(view)
  })
  listCache.delete(id)
  return view
}

// The view goes; its review history stays in the log.
export function removeLiveView(projectId: string, viewId: string): ViewerSettings {
  const id = findProject(projectId).id
  listCache.delete(id)
  return updateViewerData(id, (d) => {
    d.settings.liveViews = d.settings.liveViews.filter((v) => v.id !== viewId)
  }).settings
}

// ---- Dev servers for the Live scene (see devServers.ts) ----

export function findProjectDevServers(projectId: string): Promise<DevServer[]> {
  const own = process.env.ELECTRON_RENDERER_URL ? Number(new URL(process.env.ELECTRON_RENDERER_URL).port) : 0
  return findDevServers(findProject(projectId).path, own)
}

// ---- Screenshots of the window (Live scene: the frame can't be read from the page) ----

export async function captureRect(sender: WebContents, rect: { x: number; y: number; width: number; height: number }): Promise<string> {
  const r = {
    x: Math.max(0, Math.round(Number(rect?.x) || 0)),
    y: Math.max(0, Math.round(Number(rect?.y) || 0)),
    width: Math.max(1, Math.round(Number(rect?.width) || 0)),
    height: Math.max(1, Math.round(Number(rect?.height) || 0))
  }
  const image = await sender.capturePage(r)
  return image.toPNG().toString('base64')
}

// ---- Export ----

export async function exportReviews(win: BrowserWindow | null, projectId: string, format: 'md' | 'csv'): Promise<string | null> {
  const project = findProject(projectId)
  const index = await listAssets(projectId, true)
  const states: Record<string, ReviewState> = {}
  for (const a of index.assets) if (index.reviews[a.path]) states[a.path] = a.review
  for (const l of index.live) states[liveKey(l.view.id)] = l.review
  // Name live views in the log by their name and URL.
  const named: Record<string, ReviewRecord> = {}
  const labels = new Map(index.live.map((l) => [liveKey(l.view.id), `Live view "${l.view.name}" (${l.view.url})`]))
  const namedStates: Record<string, ReviewState> = {}
  for (const [key, record] of Object.entries(index.reviews)) {
    const label = labels.get(key) ?? key
    named[label] = record
    if (states[key]) namedStates[label] = states[key]
  }
  const text = format === 'csv' ? reviewLogCsv(named, namedStates) : reviewLogMarkdown(project.name, named, namedStates)
  const day = new Date().toISOString().slice(0, 10)
  const safeName = project.name.replace(/[\\/:*?"<>|]/g, '_')
  const options = {
    title: 'Export approval log',
    defaultPath: path.join(app.getPath('documents'), `${safeName}-approvals-${day}.${format}`),
    filters: format === 'csv' ? [{ name: 'CSV', extensions: ['csv'] }] : [{ name: 'Markdown', extensions: ['md'] }]
  }
  const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return null
  await fs.promises.writeFile(result.filePath, text, 'utf8')
  return result.filePath
}

// ---- IPC ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

// The Viewer's requests. Each takes a project id, never a raw folder.
export function registerViewer(handle: Handle): void {
  handle('viewer:info', () => viewerInfo())
  handle('viewer:list', (id: string, force?: boolean) => listAssets(id, !!force))
  handle('viewer:summary', (id: string) => viewerSummary(id))
  handle('viewer:review', (id: string, input: ReviewInput) => recordReview(id, input))
  handle('viewer:saveThumb', (id: string, rel: string, mtimeMs: number, size: number, data: Uint8Array) => saveThumb(id, rel, mtimeMs, size, data))
  handle('viewer:settings', (id: string) => getViewerSettings(id))
  handle('viewer:setSettings', (id: string, changes: Parameters<typeof setViewerSettings>[1]) => setViewerSettings(id, changes))
  handle('viewer:saveLiveView', (id: string, input: { name: string; url: string; screenshot?: string }) => saveLiveView(id, input))
  handle('viewer:removeLiveView', (id: string, viewId: string) => removeLiveView(id, viewId))
  handle('viewer:devServers', (id: string) => findProjectDevServers(id))
  handle('viewer:pin', (id: string, target: PinTarget) => pinViewerFile(id, target))
  // "What you're reviewing" notes (assetBrief.ts).
  registerAssetBriefs(handle)
  // These need the window that asked.
  // (Evani.App's own window only, like index.ts's handle().)
  ipcMain.handle('viewer:capture', (event, rect: { x: number; y: number; width: number; height: number }) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return captureRect(event.sender, rect)
  })
  ipcMain.handle('viewer:export', (event, id: string, format: 'md' | 'csv') => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return exportReviews(BrowserWindow.fromWebContents(event.sender), id, format === 'csv' ? 'csv' : 'md')
  })
  registeredChannels.add('viewer:capture')
  registeredChannels.add('viewer:export')
}
