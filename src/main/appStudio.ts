// App Studio (the "App Studio" tab): design a mobile app in a phone or tablet
// frame, change it by voice or text, and ship the same source as an Android
// build. This is the main-process side; the parts without Electron are:
//
//   shared/appStudio.ts   devices, release stages, the ship plan per stage, failure summaries
//   appStudioScaffold.ts  a new design's files (Vite + plain JS + Capacitor), studio.json
//   appStudioDev.ts       npm, the Capacitor CLI and the design's Vite dev server
//   appStudioEdit.ts      one design edit: a focused Agent SDK call (Sonnet 5.5, low)
//   appStudioGuard.ts     which files the edit (and the history) may touch
//   appStudioHistory.ts   snapshots before and after every edit; undo / redo
//   appStudioBuild.ts     the toolchain check, the ship pipeline, signing keys
//   appStudioPlay.ts      uploading a bundle to Google Play
//
// Here: where a project's designs live (default <project>/apps/<name>/, set
// per project), starting and stopping each design's dev server with the tab,
// the edit queue (one edit at a time per design, each a thread in the
// Threads tab with its cost, on the project's Claude account), history and
// thumbnails, builds (log streamed to the studio), signing keys (in
// Evani.App's app data, passwords encrypted with safeStorage, made only when
// you click) and the Play upload: only after the build's confirmation and a
// second, explicit one in the studio, and only with Play credentials you set
// up; never by itself.
//
// App data: userData/app-studio/settings.json (designs folder per project,
// signing keys, the encrypted Play service account), userData/app-studio/keys/.

import { app, dialog, nativeImage, safeStorage, shell, BrowserWindow, type WebContents } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_DESIGNS_FOLDER,
  EDIT_LABEL,
  EDIT_WORKER,
  deviceViewport,
  devicePreset,
  shipPlan,
  stageOf,
  summariseBuildFailure,
  type BuildState,
  type EditRequest,
  type EditStatus,
  type PlayTrack,
  type ShipPlan,
  type StudioDesign,
  type StudioHistory,
  type StudioList,
  type StudioSigning,
  type StudioStage,
  type ToolchainStatus
} from '../shared/appStudio'
import type { Project } from '../shared/types'
import { accountOf } from './accountDirs'
import { accountName } from './procOwner'
import { projectClaudeEnv } from './accounts'
import { startExternalRun, updateExternalRun } from './activity'
import { recordRunUsage } from './agentUsage'
import { checkToolchain, createKeystore, runShip, type SigningKey } from './appStudioBuild'
import { installDesign, startDevServer, type DevServer } from './appStudioDev'
import { runDesignEdit } from './appStudioEdit'
import { checkImages } from '../shared/imageAttach'
import * as history from './appStudioHistory'
import { parseServiceAccount, uploadBundle } from './appStudioPlay'
import { readManifest, scaffoldDesign, writeManifest } from './appStudioScaffold'
import { findProject, getState } from './store'
import { projectKeyEnv } from './keyVault'
import { raiseBuild, settleBuildFailures } from './attentionSpots'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

let ui: WebContents | null = null

function send(channel: string, ...args: unknown[]): void {
  if (ui && !ui.isDestroyed()) ui.send(channel, ...args)
}

export function setAppStudioUi(webContents: WebContents): void {
  ui = webContents
  // The window going away (closed or crashed): no preview servers left behind.
  webContents.once('destroyed', () => void stopAllStudio())
  webContents.on('render-process-gone', () => void stopAllStudio())
}

// ---- Settings (userData/app-studio/settings.json) ----

interface KeyRecord {
  appId: string
  file: string
  alias: string
  password: string // encrypted with safeStorage (base64)
  createdAt: number
}

interface StudioSettings {
  version: 1
  folders: Record<string, string> // project id -> designs folder, relative to the project
  keys: Record<string, KeyRecord> // Android app id -> its upload key
  play?: { account: string; email: string; setAt: number } // the service account JSON, encrypted (base64)
}

const dataDir = (...parts: string[]) => path.join(app.getPath('userData'), 'app-studio', ...parts)
let settingsCache: StudioSettings | null = null

function settings(): StudioSettings {
  if (!settingsCache) {
    try {
      const saved = JSON.parse(fs.readFileSync(dataDir('settings.json'), 'utf8'))
      settingsCache = { version: 1, folders: saved?.folders ?? {}, keys: saved?.keys ?? {}, ...(saved?.play ? { play: saved.play } : {}) }
    } catch {
      settingsCache = { version: 1, folders: {}, keys: {} }
    }
  }
  return settingsCache!
}

function saveSettings(change: (s: StudioSettings) => void): StudioSettings {
  const s = settings()
  change(s)
  fs.mkdirSync(dataDir(), { recursive: true })
  const temp = dataDir(`settings.json.${process.pid}.tmp`)
  fs.writeFileSync(temp, JSON.stringify(s, null, 2))
  fs.renameSync(temp, dataDir('settings.json'))
  return s
}

function encrypt(text: string): string {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer can’t encrypt secrets for Evani.App, so it won’t store a password or key.')
  return safeStorage.encryptString(text).toString('base64')
}

const decrypt = (b64: string) => safeStorage.decryptString(Buffer.from(b64, 'base64'))

// ---- Designs ----

const DESIGN_ID = /^[a-z0-9][a-z0-9-]{0,59}$/

// The designs folder of a project, relative to it (forward slashes).
function folderRel(projectId: string): string {
  return settings().folders[projectId] ?? DEFAULT_DESIGNS_FOLDER
}

function designsRoot(project: Project): string {
  return path.join(project.path, ...folderRel(project.id).split('/'))
}

function cleanFolder(project: Project, rel: string): string {
  const clean = String(rel ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!clean || clean.length > 120) throw new Error('Give a folder inside the project, like "apps".')
  const full = path.resolve(project.path, clean)
  const inside = path.relative(path.resolve(project.path), full)
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) throw new Error('The designs folder has to be inside the project folder.')
  if (clean.split('/').some((p) => !p || p === '.' || p === '..' || /[<>:"|?*]/.test(p) || /^(node_modules|\.git)$/i.test(p))) throw new Error('That folder name isn’t allowed.')
  return clean
}

function toDesign(project: Project, id: string, root: string): StudioDesign | null {
  const m = readManifest(root)
  if (!m) return null
  return {
    id,
    name: m.name,
    appId: m.appId,
    stage: m.stage,
    version: m.version,
    versionCode: m.versionCode,
    rel: path.relative(project.path, root).split(path.sep).join('/'),
    path: root,
    createdAt: m.createdAt,
    installed: fs.existsSync(path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')),
    android: fs.existsSync(path.join(root, 'android', 'app', 'build.gradle')),
    ...(m.description ? { description: m.description } : {})
  }
}

export function listDesigns(projectId: string): StudioList {
  const project = findProject(projectId)
  const dir = designsRoot(project)
  const designs: StudioDesign[] = []
  let names: string[] = []
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && DESIGN_ID.test(e.name)).map((e) => e.name)
  } catch {
    // no designs folder yet
  }
  for (const name of names) {
    const d = toDesign(project, name, path.join(dir, name))
    if (d) designs.push(d)
  }
  designs.sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name))
  return { folder: folderRel(project.id), designs }
}

function design(projectId: string, designId: string): { project: Project; design: StudioDesign; root: string } {
  const project = findProject(projectId)
  if (typeof designId !== 'string' || !DESIGN_ID.test(designId)) throw new Error('Unknown design.')
  const root = path.join(designsRoot(project), designId)
  const d = toDesign(project, designId, root)
  if (!d) throw new Error('That design is gone (no studio.json in its folder).')
  return { project, design: d, root }
}

export function setDesignsFolder(projectId: string, rel: string): StudioList {
  const project = findProject(projectId)
  const clean = cleanFolder(project, rel)
  saveSettings((s) => {
    if (clean === DEFAULT_DESIGNS_FOLDER) delete s.folders[project.id]
    else s.folders[project.id] = clean
  })
  return listDesigns(projectId)
}

// Install a design's building blocks (its own node_modules), streaming npm's lines.
const installing = new Map<string, Promise<void>>()

function ensureInstalled(projectId: string, designId: string, root: string): Promise<void> {
  if (fs.existsSync(path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'))) return Promise.resolve()
  const running = installing.get(root)
  if (running) return running
  const run = (async () => {
    send('studio:install', projectId, designId, { phase: 'running', line: 'Installing the app’s building blocks (about 15 seconds the first time)…' })
    const r = await installDesign(root, { onLine: (line) => line.trim() && send('studio:install', projectId, designId, { phase: 'running', line }) })
    if (r.code !== 0) {
      const { summary, detail } = summariseBuildFailure(r.output, 'install the app’s building blocks')
      send('studio:install', projectId, designId, { phase: 'failed', line: summary })
      throw new Error(`${summary}\n${detail}`)
    }
    send('studio:install', projectId, designId, { phase: 'done', line: 'Installed.' })
  })().finally(() => installing.delete(root))
  installing.set(root, run)
  return run
}

export async function createDesign(projectId: string, input: { name: string; description?: string }): Promise<StudioDesign> {
  const project = findProject(projectId)
  const parent = designsRoot(project)
  fs.mkdirSync(parent, { recursive: true })
  const made = scaffoldDesign(parent, { name: String(input?.name ?? ''), description: input?.description })
  const d = toDesign(project, made.slug, made.root)!
  await ensureInstalled(projectId, d.id, made.root)
  return toDesign(project, made.slug, made.root)!
}

export function setStage(projectId: string, designId: string, stage: StudioStage): StudioDesign {
  const { project, root } = design(projectId, designId)
  writeManifest(root, (m) => {
    m.stage = stageOf(stage)
  })
  return toDesign(project, designId, root)!
}

// ---- Dev servers: one per open design ----

const servers = new Map<string, { server: DevServer; projectId: string; designId: string }>()
const starting = new Map<string, Promise<DevServer>>()

export async function openDesign(projectId: string, designId: string): Promise<{ url: string; design: StudioDesign }> {
  const { design: d, root } = design(projectId, designId)
  await ensureInstalled(projectId, designId, root)
  const running = servers.get(root)
  if (running && !running.server.exited) return { url: running.server.url, design: design(projectId, designId).design }
  let pending = starting.get(root)
  if (!pending) {
    pending = startDevServer(root, { extraEnv: projectKeyEnv(projectId) }).finally(() => starting.delete(root)) // with the project's keys
    starting.set(root, pending)
  }
  const server = await pending
  servers.set(root, { server, projectId, designId })
  server.onExit((code) => {
    if (servers.get(root)?.server === server) servers.delete(root)
    send('studio:server', projectId, designId, { running: false, code, log: server.log.slice(-8) })
  })
  return { url: server.url, design: d }
}

export async function closeDesign(projectId: string, designId: string): Promise<void> {
  const { root } = design(projectId, designId)
  const entry = servers.get(root)
  servers.delete(root)
  await entry?.server.stop()
}

export async function stopAllStudio(): Promise<void> {
  const all = [...servers.values()]
  servers.clear()
  for (const job of editQueues.values()) job.running?.abort.abort()
  for (const b of builds.values()) b.abort.abort()
  await Promise.all(all.map((e) => e.server.stop().catch(() => {})))
}

// ---- Edits: one at a time per design, each a thread ----

interface Job {
  id: string
  projectId: string
  designId: string
  root: string
  request: EditRequest
  status: EditStatus
  abort: AbortController
}

const editQueues = new Map<string, { running: Job | null; waiting: Job[] }>()

function queueOf(root: string) {
  let q = editQueues.get(root)
  if (!q) editQueues.set(root, (q = { running: null, waiting: [] }))
  return q
}

function emitStatus(job: Job): void {
  const q = queueOf(job.root)
  if (job.status.phase === 'applying' || job.status.phase === 'queued') job.status.waiting = q.waiting.length
  send('studio:edit', job.projectId, job.designId, { ...job.status })
}

export function applyEdit(projectId: string, designId: string, request: EditRequest): EditStatus {
  const { root } = design(projectId, designId)
  const text = String(request?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000)
  if (!text) throw new Error('Say what to change.')
  const images = checkImages(request?.images)
  const job: Job = {
    id: crypto.randomUUID(),
    projectId,
    designId,
    root,
    request: { ...request, text, images },
    status: { id: '', text, phase: 'queued', startedAt: Date.now() },
    abort: new AbortController()
  }
  job.status.id = job.id
  const q = queueOf(root)
  q.waiting.push(job)
  emitStatus(job)
  void pump(root)
  return { ...job.status }
}

export function cancelEdits(projectId: string, designId: string): void {
  const { root } = design(projectId, designId)
  const q = queueOf(root)
  for (const job of q.waiting) {
    job.status = { ...job.status, phase: 'cancelled' }
    emitStatus(job)
  }
  q.waiting = []
  q.running?.abort.abort()
}

async function pump(root: string): Promise<void> {
  const q = queueOf(root)
  if (q.running) return
  const job = q.waiting.shift()
  if (!job) return
  q.running = job
  try {
    await runJob(job)
  } catch (e) {
    job.status = { ...job.status, phase: 'failed', error: (e as Error).message }
    emitStatus(job)
  } finally {
    q.running = null
    void pump(root)
  }
}

async function runJob(job: Job): Promise<void> {
  const project = findProject(job.projectId)
  const { design: d } = design(job.projectId, job.designId)
  const started = Date.now()
  job.status = { ...job.status, phase: 'applying', startedAt: started, doing: 'Reading the app' }
  emitStatus(job)

  const before = history.snapshot(job.root)
  const recent = (() => {
    const h = history.getHistory(job.root)
    return h.entries.slice(0, h.position).slice(-5).map((e) => e.label)
  })()
  const preset = devicePreset(job.request.device)
  const orientation = job.request.orientation === 'landscape' ? 'landscape' : 'portrait'
  const view = deviceViewport(preset.id, orientation)

  // The thread in the Threads tab.
  const runId = crypto.randomUUID()
  let steps = 0
  startExternalRun(job.projectId, {
    id: runId,
    worker: EDIT_WORKER,
    task: `App Studio · ${d.name}: ${job.request.text}`.slice(0, 200),
    steps: 0,
    startedAt: started,
    account: accountOf(project),
    model: EDIT_LABEL.split(' · ')[0],
    effort: 'low'
  })

  const outcome = await runDesignEdit(
    {
      root: job.root,
      designName: d.name,
      request: job.request.text,
      ...(job.request.screen ? { screen: job.request.screen } : {}),
      ...(job.request.screens ? { screens: job.request.screens.slice(0, 40) } : {}),
      device: { label: preset.label, width: view.width, height: view.height, orientation },
      recent,
      ...(job.request.images?.length ? { images: job.request.images } : {})
    },
    {
      env: projectClaudeEnv(project),
      claudePath: getState().settings.claudePath.trim() || undefined,
      owned: { account: accountName(accountOf(project)), project: project.path, projectId: project.id },
      signal: job.abort.signal,
      onTool: (doing) => {
        steps++
        job.status = { ...job.status, doing }
        emitStatus(job)
        updateExternalRun(job.projectId, runId, { now: doing, steps })
      },
      onWrite: (_rel, at) => {
        if (job.status.firstChangeMs === undefined) {
          job.status = { ...job.status, firstChangeMs: at }
          emitStatus(job)
        }
      }
    }
  )

  const rec = history.recordEdit(job.root, before, {
    label: job.request.text,
    source: job.request.source ?? 'box',
    costUsd: outcome.costUsd,
    ms: outcome.ms
  })
  updateExternalRun(job.projectId, runId, {
    endedAt: Date.now(),
    now: undefined,
    steps,
    summary: (outcome.ok ? outcome.text : `${outcome.error ?? 'It didn’t work.'}${outcome.text ? `\n${outcome.text}` : ''}`).slice(0, 2000),
    files: rec.changed.map((rel) => path.join(job.root, ...rel.split('/'))),
    ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {})
  })
  if (outcome.costUsd || outcome.turns) {
    recordRunUsage(job.projectId, runId, {
      tokens: { input: outcome.inputTokens, output: outcome.outputTokens, cacheWrite5m: outcome.cacheWriteTokens, cacheWrite1h: 0, cacheRead: outcome.cacheReadTokens },
      cost: outcome.costUsd,
      messages: outcome.turns,
      models: [outcome.model]
    })
  }

  const phase: EditStatus['phase'] = outcome.reason === 'cancelled' ? 'cancelled' : !outcome.ok ? 'failed' : rec.changed.length ? 'done' : 'nothing'
  job.status = {
    ...job.status,
    phase,
    doing: undefined,
    ms: outcome.ms,
    costUsd: outcome.costUsd,
    summary: outcome.text || undefined,
    changed: rec.changed,
    ...(rec.entry ? { entryId: rec.entry.id } : {}),
    ...(phase === 'failed'
      ? { error: outcome.reason === 'login' ? 'Claude isn’t signed in for this project’s account (Settings › Accounts).' : outcome.error ?? 'It didn’t work.' }
      : {})
  }
  emitStatus(job)
  if (rec.entry) send('studio:history', job.projectId, job.designId, history.getHistory(job.root))
}

// ---- History ----

function assertIdle(root: string): void {
  const q = editQueues.get(root)
  if (q?.running || q?.waiting.length) throw new Error('Wait for the change in progress to finish (or cancel it) first.')
}

export function getHistory(projectId: string, designId: string): StudioHistory {
  return history.getHistory(design(projectId, designId).root)
}

export function undoEdit(projectId: string, designId: string): { history: StudioHistory; label: string | null } {
  const { root } = design(projectId, designId)
  assertIdle(root)
  const r = history.undo(root)
  return { history: history.getHistory(root), label: r?.label ?? null }
}

export function redoEdit(projectId: string, designId: string): { history: StudioHistory; label: string | null } {
  const { root } = design(projectId, designId)
  assertIdle(root)
  const r = history.redo(root)
  return { history: history.getHistory(root), label: r?.label ?? null }
}

export function goToEdit(projectId: string, designId: string, entryId: string | null): StudioHistory {
  const { root } = design(projectId, designId)
  assertIdle(root)
  history.goTo(root, entryId === null ? null : String(entryId))
  return history.getHistory(root)
}

// A picture of the preview after an edit (the window captured it), made small.
export function saveThumb(projectId: string, designId: string, entryId: string, pngBase64: string): void {
  const { root } = design(projectId, designId)
  const image = nativeImage.createFromBuffer(Buffer.from(String(pngBase64), 'base64'))
  if (image.isEmpty()) return
  const small = image.resize({ width: 96, quality: 'good' })
  history.saveThumb(root, String(entryId), small.toPNG())
}

// ---- Toolchain ----

let toolchainCache: { at: number; value: Promise<ToolchainStatus> } | null = null

export function getToolchain(refresh = false): Promise<ToolchainStatus> {
  if (!refresh && toolchainCache && Date.now() - toolchainCache.at < 60_000) return toolchainCache.value
  const value = checkToolchain()
  toolchainCache = { at: Date.now(), value }
  value.catch(() => (toolchainCache = null))
  return value
}

// ---- Signing keys ----

function keyFor(appId: string): KeyRecord | null {
  const k = settings().keys[appId]
  return k && fs.existsSync(k.file) ? k : null
}

export function signingInfo(projectId: string, designId: string): StudioSigning {
  const { design: d } = design(projectId, designId)
  const k = keyFor(d.appId)
  return { exists: !!k, ...(k ? { alias: k.alias, createdAt: k.createdAt } : {}), canEncrypt: safeStorage.isEncryptionAvailable() }
}

// Only when you click "Create signing key".
export async function createSigningKey(projectId: string, designId: string): Promise<StudioSigning> {
  const { design: d } = design(projectId, designId)
  if (keyFor(d.appId)) throw new Error('This app already has a signing key.')
  const tools = await getToolchain()
  if (!tools.javaHome) throw new Error('Java (JDK 21) is needed to make a signing key. See what to install in the Ship panel.')
  const password = crypto.randomBytes(18).toString('base64url')
  const encrypted = encrypt(password)
  const file = dataDir('keys', `${d.appId}.p12`)
  await createKeystore({ javaHome: tools.javaHome, file, alias: 'upload', password, name: d.name })
  saveSettings((s) => {
    s.keys[d.appId] = { appId: d.appId, file, alias: 'upload', password: encrypted, createdAt: Date.now() }
  })
  return signingInfo(projectId, designId)
}

// Show the key file in Explorer (to back it up), or its password (explicit clicks only).
export function showSigningKey(projectId: string, designId: string): void {
  const k = keyFor(design(projectId, designId).design.appId)
  if (!k) throw new Error('No signing key yet.')
  shell.showItemInFolder(k.file)
}

export function revealSigningPassword(projectId: string, designId: string): string {
  const k = keyFor(design(projectId, designId).design.appId)
  if (!k) throw new Error('No signing key yet.')
  return decrypt(k.password)
}

function signingKey(appId: string): SigningKey | undefined {
  const k = keyFor(appId)
  return k ? { file: k.file, alias: k.alias, password: decrypt(k.password) } : undefined
}

// ---- Google Play credentials (a service account you made; never invented) ----

export function playStatus(): { configured: boolean; email?: string } {
  const p = settings().play
  return p ? { configured: true, email: p.email } : { configured: false }
}

export async function setPlayAccount(): Promise<{ configured: boolean; email?: string }> {
  const win = BrowserWindow.getAllWindows()[0]
  const picked = await dialog.showOpenDialog(win, {
    title: 'Google Play service account key (JSON)',
    properties: ['openFile'],
    filters: [{ name: 'Service account key', extensions: ['json'] }]
  })
  if (picked.canceled || !picked.filePaths[0]) return playStatus()
  const text = fs.readFileSync(picked.filePaths[0], 'utf8')
  const sa = parseServiceAccount(text)
  const encrypted = encrypt(text)
  saveSettings((s) => {
    s.play = { account: encrypted, email: sa.client_email, setAt: Date.now() }
  })
  return playStatus()
}

export function removePlayAccount(): { configured: boolean } {
  saveSettings((s) => {
    delete s.play
  })
  return playStatus()
}

// ---- Shipping ----

interface BuildEntry {
  state: BuildState
  abort: AbortController
  log: string[]
}

const builds = new Map<string, BuildEntry>()

export function getShipPlan(projectId: string, designId: string): ShipPlan {
  const { design: d } = design(projectId, designId)
  return shipPlan({ name: d.name, stage: d.stage, hasKeystore: !!keyFor(d.appId), playConfigured: !!settings().play, androidAdded: d.android, installed: d.installed })
}

export function getBuild(projectId: string, designId: string): { state: BuildState | null; log: string[] } {
  const { root } = design(projectId, designId)
  const b = builds.get(root)
  return { state: b ? { ...b.state } : null, log: b ? b.log.slice(-400) : [] }
}

// Start a build after you confirmed this plan (`kind` is the build you saw and confirmed).
export async function ship(projectId: string, designId: string, confirmedKind: string): Promise<BuildState> {
  const { design: d, root } = design(projectId, designId)
  const current = builds.get(root)
  if (current?.state.phase === 'running') throw new Error('A build of this app is already running.')
  const plan = getShipPlan(projectId, designId)
  if (plan.kind !== confirmedKind) throw new Error('The plan changed since you confirmed it; check it again.')
  if (plan.blockers.length) throw new Error(plan.blockers.join(' '))
  const tools = await getToolchain(true)
  const missing = tools.checks.filter((c) => !c.ok && !c.optional)
  if (missing.length || !tools.javaHome || !tools.androidHome) {
    throw new Error(`This computer is missing: ${missing.map((c) => c.label).join(', ')}. The Ship panel says what to install.`)
  }
  // Every signed build gets a new version code (Google Play needs a higher one each time).
  const manifest = plan.signed ? writeManifest(root, (m) => void (m.versionCode += 1)) : readManifest(root)!
  const key = plan.signed ? signingKey(d.appId) : undefined
  const entry: BuildEntry = {
    abort: new AbortController(),
    log: [],
    state: { id: crypto.randomUUID(), designId, phase: 'running', plan, step: 'Starting', stepIndex: 0, startedAt: Date.now() }
  }
  builds.set(root, entry)
  settleBuildFailures(projectId, designId) // an earlier failure of this app no longer needs you
  const emit = () => send('studio:build', projectId, designId, { ...entry.state })
  let pendingLines: string[] = []
  let flushTimer: NodeJS.Timeout | null = null
  const flush = () => {
    flushTimer = null
    if (pendingLines.length) send('studio:buildLog', projectId, designId, pendingLines)
    pendingLines = []
  }
  const onLine = (line: string) => {
    entry.log.push(line)
    if (entry.log.length > 3000) entry.log.splice(0, entry.log.length - 3000)
    pendingLines.push(line)
    flushTimer ??= setTimeout(flush, 200)
  }
  emit()
  void runShip({
    root,
    plan,
    manifest,
    javaHome: tools.javaHome,
    androidHome: tools.androidHome,
    key,
    signal: entry.abort.signal,
    onStep: (index, step) => {
      entry.state = { ...entry.state, step: step.label, stepIndex: index }
      emit()
    },
    onLine
  })
    .then((r) => {
      if (r.ok) entry.state = { ...entry.state, phase: 'done', endedAt: Date.now(), artifact: r.artifact }
      else if (r.cancelled) entry.state = { ...entry.state, phase: 'cancelled', endedAt: Date.now() }
      else {
        const { summary, detail } = summariseBuildFailure(r.output, r.step.label)
        entry.state = { ...entry.state, phase: 'failed', endedAt: Date.now(), failure: { summary, detail, step: r.step.label } }
      }
    })
    .catch((e) => {
      entry.state = { ...entry.state, phase: 'failed', endedAt: Date.now(), failure: { summary: (e as Error).message, detail: '', step: entry.state.step } }
    })
    .finally(() => {
      flush()
      emit()
      // Finished or failed (not cancelled): a heads-up or a "needs you" card in the project's chat, with a notification.
      const end = entry.state
      if (end.phase === 'done' || end.phase === 'failed') {
        try {
          raiseBuild({ projectId, appKey: designId, appName: d.name, target: 'android', startedAt: end.startedAt, ok: end.phase === 'done', reason: end.failure?.summary, detail: end.failure?.detail })
        } catch (e) {
          console.warn(`Raising the build result failed: ${(e as Error).message}`)
        }
      }
    })
  return { ...entry.state }
}

export function cancelBuild(projectId: string, designId: string): void {
  builds.get(design(projectId, designId).root)?.abort.abort()
}

// Show the last build's file in Explorer.
export function showArtifact(projectId: string, designId: string): void {
  const { root } = design(projectId, designId)
  const file = builds.get(root)?.state.artifact?.path
  const outputs = path.join(root, 'android', 'app', 'build', 'outputs') + path.sep
  if (!file || !file.toLowerCase().startsWith(outputs.toLowerCase()) || !fs.existsSync(file)) throw new Error('There is no build to show.')
  shell.showItemInFolder(file)
}

// ---- Uploading to Google Play: prepare (what, where), then upload with that ticket ----

const uploadTickets = new Map<string, { root: string; projectId: string; designId: string; track: PlayTrack; file: string; at: number }>()

export function prepareUpload(projectId: string, designId: string, track: PlayTrack): { ticket: string; summary: string; track: PlayTrack; file: string; email: string } {
  const { design: d, root } = design(projectId, designId)
  const play = settings().play
  if (!play) throw new Error('Google Play isn’t set up in Evani.App yet (Ship › Google Play: add a service account key).')
  const b = builds.get(root)
  const artifact = b?.state.phase === 'done' ? b.state.artifact : undefined
  if (!artifact || artifact.kind !== 'release-aab' || !fs.existsSync(artifact.path)) throw new Error('Build the signed Play bundle first.')
  const wanted: PlayTrack = track === 'production' ? 'production' : 'internal'
  const ticket = crypto.randomUUID()
  uploadTickets.set(ticket, { root, projectId, designId, track: wanted, file: artifact.path, at: Date.now() })
  const summary =
    wanted === 'internal'
      ? `Upload ${d.name} ${d.version} (code ${d.versionCode}) to Google Play's internal testing track. Your internal testers get it.`
      : `Upload ${d.name} ${d.version} (code ${d.versionCode}) to Google Play's production track as a draft. Nobody gets it until you roll it out in Play Console.`
  return { ticket, summary, track: wanted, file: artifact.path, email: play.email }
}

// The second, explicit confirmation: only with a ticket from prepareUpload, within two minutes.
export async function upload(ticket: string): Promise<BuildState> {
  const t = uploadTickets.get(String(ticket))
  uploadTickets.delete(String(ticket))
  if (!t || Date.now() - t.at > 120_000) throw new Error('That upload confirmation has expired; confirm it again.')
  const play = settings().play
  if (!play) throw new Error('Google Play isn’t set up.')
  const { design: d } = design(t.projectId, t.designId)
  const entry = builds.get(t.root)
  if (!entry) throw new Error('Build the signed Play bundle first.')
  const emit = () => send('studio:build', t.projectId, t.designId, { ...entry.state })
  entry.state = { ...entry.state, upload: { phase: 'running', track: t.track, message: 'Signing in to Google Play' } }
  emit()
  try {
    const r = await uploadBundle({
      sa: parseServiceAccount(decrypt(play.account)),
      packageName: d.appId,
      aabPath: t.file,
      track: t.track,
      releaseName: `${d.version} (${d.versionCode})`,
      onStep: (message) => {
        entry.state = { ...entry.state, upload: { phase: 'running', track: t.track, message } }
        emit()
      }
    })
    const message =
      r.track === 'internal' && r.status === 'completed'
        ? `Uploaded (version code ${r.versionCode}). Internal testers can install it from Google Play.`
        : `Uploaded (version code ${r.versionCode}) as a draft on the ${r.track === 'internal' ? 'internal testing' : 'production'} track. Roll it out in Play Console.`
    entry.state = { ...entry.state, upload: { phase: 'done', track: t.track, message } }
  } catch (e) {
    entry.state = { ...entry.state, upload: { phase: 'failed', track: t.track, message: (e as Error).message } }
  }
  emit()
  return { ...entry.state }
}

// ---- The bridge ----

export function registerAppStudio(handle: Handle): void {
  handle('studio:list', (id: string) => listDesigns(id))
  handle('studio:setFolder', (id: string, rel: string) => setDesignsFolder(id, rel))
  handle('studio:create', (id: string, input: { name: string; description?: string }) => createDesign(id, input))
  handle('studio:open', (id: string, designId: string) => openDesign(id, designId))
  handle('studio:close', (id: string, designId: string) => closeDesign(id, designId))
  handle('studio:setStage', (id: string, designId: string, stage: StudioStage) => setStage(id, designId, stage))
  handle('studio:edit', (id: string, designId: string, request: EditRequest) => applyEdit(id, designId, request))
  handle('studio:cancelEdits', (id: string, designId: string) => cancelEdits(id, designId))
  handle('studio:history', (id: string, designId: string) => getHistory(id, designId))
  handle('studio:undo', (id: string, designId: string) => undoEdit(id, designId))
  handle('studio:redo', (id: string, designId: string) => redoEdit(id, designId))
  handle('studio:goTo', (id: string, designId: string, entryId: string | null) => goToEdit(id, designId, entryId))
  handle('studio:saveThumb', (id: string, designId: string, entryId: string, png: string) => saveThumb(id, designId, entryId, png))
  handle('studio:toolchain', (refresh?: boolean) => getToolchain(!!refresh))
  handle('studio:plan', (id: string, designId: string) => getShipPlan(id, designId))
  handle('studio:build', (id: string, designId: string) => getBuild(id, designId))
  handle('studio:ship', (id: string, designId: string, kind: string) => ship(id, designId, kind))
  handle('studio:cancelBuild', (id: string, designId: string) => cancelBuild(id, designId))
  handle('studio:showArtifact', (id: string, designId: string) => showArtifact(id, designId))
  handle('studio:signing', (id: string, designId: string) => signingInfo(id, designId))
  handle('studio:createKey', (id: string, designId: string) => createSigningKey(id, designId))
  handle('studio:showKey', (id: string, designId: string) => showSigningKey(id, designId))
  handle('studio:revealKeyPassword', (id: string, designId: string) => revealSigningPassword(id, designId))
  handle('studio:play', () => playStatus())
  handle('studio:setPlay', () => setPlayAccount())
  handle('studio:removePlay', () => removePlayAccount())
  handle('studio:prepareUpload', (id: string, designId: string, track: PlayTrack) => prepareUpload(id, designId, track))
  handle('studio:upload', (ticket: string) => upload(ticket))
}
