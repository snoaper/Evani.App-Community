// Voice control ("Hey Evani"), the main-process side. Listening and speech
// recognition happen in the window (a Web Worker, see src/renderer/src/voice/);
// no audio ever reaches this process or leaves the computer. Here:
//
//   Models       prepared during installation or startup repair (compatible
//                local caches first, otherwise pinned files checked against
//                hashes), kept in userData/voice-models, and handed to the
//                speech worker file by file over IPC. Nothing is fetched later.
//   Microphone   only Evani.App's own page may use it, and only for audio.
//   Push-to-talk a global shortcut (Ctrl+Alt+T by default).
//   Taskbar      a red dot on the taskbar button while the microphone is live.
//   EVANI AI agent   one Claude call per command (tess.ts, tessAgent.ts): it
//                understands what you said and picks app actions from an
//                allowlist. Only the words and a summary of the window.
//   Routing      the fallback when the agent can't answer: one cheap Haiku
//                call (`claude -p`) when you didn't name a project.
//   History      the last 200 voice commands (userData/voice-history.json).
//   Commands     EVANI AI's commands: Run and Stop on her card, and the history of
//                the ones she ran (tessCommands.ts, userData/tess-commands.json).

import { app, globalShortcut, nativeImage, net, type BrowserWindow, type NativeImage, type WebContents } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileAtomicSync } from './atomicWriteCore'
import {
  CLASSIFIER_SYSTEM,
  VAD_MODEL,
  VOICE_MODELS,
  classifierPrompt,
  parseClassifierReply,
  type ClassifierProject,
  type ClassifyResult,
  type VoiceHistoryEntry,
  type VoiceModelId,
  type VoiceModelInfo,
  type VoiceModelStatus
} from '../shared/voice'
import { runModel } from './runModel'
import { askTess, forgetTessConversation, registerTessHomeChannels, runConfirmedCommand, setTessUi } from './tess'
import { clearCommandLog, getCommandLog, showCommandLog, stopCommands } from './tessCommands'
import type { TessRequest } from '../shared/tessTools'
import { isArtifactUrl } from '../shared/artifactViewer'
import { getActivity } from './activity'
import { headless } from './health'
import { onServiceQuit } from './serviceShutdown'
import { watchMayCapture } from './watchGrant'
import { getNextSteps, getState } from './store'
import voiceFileHashes from '../shared/voiceFileHashes.json' with { type: 'json' }
import { provisionVoiceFiles } from './voiceProvisionCore'
import { healthLog } from './freezeWatch'
import { appMediaAllowed } from '../shared/macCamera'
import { provisionFlags, type ProvisionRun } from '../shared/speechReadiness'
import { readMicWindows } from './micWindowsCore'
import { runPowerShell } from './projectOsTasks'

const CLASSIFIER_MODEL = 'haiku'
const MAX_HISTORY = 200

let win: BrowserWindow | null = null
let ui: WebContents | null = null

// ---- The window: microphone permission ----

// Evani.App's own page: the dev server in `npm run dev`, else its bundled index.html.
function isAppUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    const dev = process.env.ELECTRON_RENDERER_URL
    if (dev && u.origin === new URL(dev).origin) return true
    if (u.protocol === 'file:') {
      const root = path.resolve(__dirname, '../renderer') + path.sep
      return path.resolve(fileURLToPath(u)).toLowerCase().startsWith(root.toLowerCase())
    }
  } catch {
    // Not a URL we know.
  }
  return false
}

export function setVoiceUi(window: BrowserWindow): void {
  win = window
  ui = window.webContents
  setTessUi(window.webContents)
  const session = window.webContents.session
  // The microphone: only Evani.App's own page in its own window, audio only (on a Mac also video,
  // for the Evani.live tab's cameras: appMediaAllowed).
  // Every other permission is answered as before (Electron allows them by default).
  session.setPermissionRequestHandler((wc, permission, callback, details) => {
    // Pages in the artifact viewer get nothing (artifactViewer.ts).
    if (isArtifactUrl(details.requestingUrl)) return callback(false)
    if (permission !== 'media') return callback(true)
    const types = ('mediaTypes' in details ? details.mediaTypes : undefined) ?? []
    // Watching an agent at work: one window, as video, just after asking for it (watch.ts).
    if (watchMayCapture(wc, types)) return callback(true)
    const own = wc === win?.webContents && isAppUrl(details.requestingUrl || wc.getURL())
    // The microphone; on a Mac also the camera, for the Evani.live tab (src/shared/macCamera.ts).
    callback(own && appMediaAllowed(process.platform, types))
  })
  session.setPermissionCheckHandler((wc, permission, origin, details) => {
    if (isArtifactUrl(details.requestingUrl) || isArtifactUrl(origin)) return false
    if (permission !== 'media') return true
    if (details.mediaType === 'video' && watchMayCapture(wc, ['video'])) return true
    const own = !!wc && wc === win?.webContents && isAppUrl(details.requestingUrl || wc.getURL())
    return own && (details.mediaType !== 'video' || appMediaAllowed(process.platform, ['video']))
  })
}

// ---- Models ----

const modelsDir = () => path.join(app.getPath('userData'), 'voice-models')
const manifestFile = (m: VoiceModelInfo) => path.join(modelsDir(), m.repo, '.vibedeck-model.json')

interface Manifest {
  repo: string
  revision: string
  files: { path: string; size: number }[]
  at: number
}

function readManifest(m: VoiceModelInfo): Manifest | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile(m), 'utf8')) as Manifest
    if (manifest.repo !== m.repo || manifest.revision !== m.revision || !Array.isArray(manifest.files) || manifest.files.length !== m.files.length) return null
    for (const file of m.files) {
      const f = manifest.files.find(f => f.path === file)
      if (!f || fs.statSync(path.join(modelsDir(), m.repo, file)).size !== f.size) return null
    }
    return manifest
  } catch {
    return null
  }
}

// A setup run per model: its progress, and whether it's only re-checking files that were already
// installed (every start does that) or a real setup (src/shared/speechReadiness.ts provisionFlags).
const downloads = new Map<VoiceModelId, { bytes: number; total: number } & ProvisionRun>()
const errors = new Map<VoiceModelId, string>()
const removedMarker = () => path.join(app.getPath('userData'), 'voice-models-removed.json')
let automaticSetup: Promise<unknown> | undefined
// Off in a test start, except for the voice-loading check (scripts/voice-loading-check.mjs), whose hidden
// copy runs the real start-up check on a test copy of the files (they are all there: nothing is fetched).
const provisionOff = () => headless && process.env.EVANI_VOICE_PROVISION_TEST !== '1'

export function prepareVoiceAutomatically(): Promise<unknown> {
  if (provisionOff() || fs.existsSync(removedMarker())) return Promise.resolve()
  if (!automaticSetup) {
    const choice = getState().settings.voice?.model
    const id: VoiceModelId = choice && VOICE_MODELS[choice] ? choice : 'whisper-tiny.en'
    automaticSetup = downloadModel(id).catch(() => {})
  }
  return automaticSetup
}

export function modelStatus(id: VoiceModelId): VoiceModelStatus {
  const m = VOICE_MODELS[id]
  const progress = downloads.get(id)
  const status: VoiceModelStatus = { model: id, ready: false, ...provisionFlags(progress) }
  // Installed files found damaged or missing and being fetched again: the mic's note says "repairing".
  if (progress) Object.assign(status, { bytes: progress.bytes, total: progress.total }, progress.installed && progress.fetching ? { repairing: true } : {})
  const main = readManifest(m)
  const vad = readManifest(VAD_MODEL)
  if (main && vad && !progress && !errors.has(id)) {
    status.ready = true
    status.sizeMB = Math.round(([...main.files, ...vad.files].reduce((n, f) => n + f.size, 0) / 1e6) * 10) / 10
  }
  const error = errors.get(id)
  if (error && !progress) status.error = error
  return status
}

export function modelStatuses(): Record<VoiceModelId, VoiceModelStatus> {
  return Object.fromEntries((Object.keys(VOICE_MODELS) as VoiceModelId[]).map((id) => [id, modelStatus(id)])) as Record<VoiceModelId, VoiceModelStatus>
}

function emitStatus(id: VoiceModelId): void {
  if (ui && !ui.isDestroyed()) ui.send('voice:modelStatus', modelStatus(id))
}

// Download the speech model (and the voice activity detector) once.
export async function downloadModel(id: VoiceModelId): Promise<VoiceModelStatus> {
  const model = VOICE_MODELS[id]
  if (!model) throw new Error('Unknown voice model')
  if (downloads.has(id)) return modelStatus(id)
  if (provisionOff()) throw new Error('Downloads are off in headless mode.')
  fs.rmSync(removedMarker(), { force: true })
  // Read before the run: it takes the "installed" mark away until every file is checked again.
  const installed = !!readManifest(model) && !!readManifest(VAD_MODEL)
  const progress = { bytes: 0, total: 0, installed, fetching: false }
  downloads.set(id, progress)
  errors.delete(id)
  emitStatus(id)
  let lastEmit = 0
  const startedAt = Date.now()
  let outcome: { reusedFiles: number; downloadedFiles: number } | null = null
  try {
    // Checked off the main thread, stopped after a minute with no progress (voiceProvisionCore.ts).
    outcome = await provisionVoiceFiles({ destination: modelsDir(), pins: voiceFileHashes, repos: [VAD_MODEL.repo, model.repo], fetchImpl: (url, init) => net.fetch(url instanceof URL ? url.href : url, init), progress: next => {
      progress.bytes = next.bytes; progress.total = next.total
      // A re-check that has to fetch a file again is a real setup from here on: say so at once.
      const nowFetching = next.phase === 'downloading' && !progress.fetching
      if (nowFetching) progress.fetching = true
      if (nowFetching || Date.now() - lastEmit > 250 || next.phase === 'ready') { lastEmit = Date.now(); emitStatus(id) }
    } })
  } catch (e) {
    errors.set(id, (e as Error).message)
  } finally {
    downloads.delete(id)
    emitStatus(id)
    // How long the mic waited, for the health log (the slow start of 2026-12-08 had no line of its own).
    healthLog('voice-ready', { model: id, ms: Date.now() - startedAt, installed, fetched: progress.fetching, ...(outcome ?? {}), ...(errors.has(id) ? { error: errors.get(id) } : { ok: true }) })
  }
  return modelStatus(id)
}

// Delete every downloaded voice model.
export function removeModels(): Record<VoiceModelId, VoiceModelStatus> {
  if (!downloads.size) {
    fs.writeFileSync(removedMarker(), JSON.stringify({ at: Date.now() }))
    fs.rmSync(modelsDir(), { recursive: true, force: true })
  }
  return modelStatuses()
}

// One model file for the speech worker, by "<repo>/<file>"; null if it isn't
// one we downloaded (the worker treats that as "not found").
export function readModelFile(rel: string): Uint8Array | null {
  const clean = String(rel).replace(/\\/g, '/').replace(/^\/+/, '')
  const model = [VAD_MODEL, ...Object.values(VOICE_MODELS)].find((m) => clean.startsWith(m.repo + '/'))
  if (!model || !model.files.includes(clean.slice(model.repo.length + 1)) || !readManifest(model)) return null
  const full = path.resolve(modelsDir(), clean)
  if (!full.startsWith(path.resolve(modelsDir()) + path.sep)) return null
  try {
    return fs.readFileSync(full)
  } catch {
    return null
  }
}

// ---- Push-to-talk ----

let hotkey = ''

export function setHotkey(accelerator: string): { ok: boolean; error?: string } {
  if (hotkey) globalShortcut.unregister(hotkey)
  hotkey = ''
  const accel = String(accelerator || '').trim()
  if (!accel || headless) return { ok: true }
  try {
    if (!globalShortcut.register(accel, () => ui && !ui.isDestroyed() && ui.send('voice:pushToTalk'))) {
      return { ok: false, error: `${accel} is already used by another app.` }
    }
    hotkey = accel
    return { ok: true }
  } catch {
    return { ok: false, error: `"${accel}" isn't a shortcut Evani.App understands. Try something like Ctrl+Alt+T.` }
  }
}

onServiceQuit('voice shortcut', () => {
  if (hotkey) globalShortcut.unregister(hotkey)
})

// ---- Taskbar hint while the microphone is live ----

const dots = new Map<string, NativeImage>()

function dot(rgb: [number, number, number]): NativeImage {
  const key = rgb.join(',')
  if (!dots.has(key)) {
    const size = 16
    const pixels = Buffer.alloc(size * size * 4)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x - 7.5, y - 7.5)
        const alpha = Math.max(0, Math.min(1, 7 - d)) // soft edge
        const i = (y * size + x) * 4
        pixels[i] = rgb[2] // BGRA
        pixels[i + 1] = rgb[1]
        pixels[i + 2] = rgb[0]
        pixels[i + 3] = Math.round(alpha * 255)
      }
    }
    dots.set(key, nativeImage.createFromBitmap(pixels, { width: size, height: size }))
  }
  return dots.get(key)!
}

export function setIndicator(state: 'off' | 'live' | 'awake'): void {
  if (!win || win.isDestroyed() || process.platform !== 'win32') return
  if (state === 'off') win.setOverlayIcon(null, '')
  else if (state === 'awake') win.setOverlayIcon(dot([239, 68, 68]), 'EVANI AI is listening to a command')
  else win.setOverlayIcon(dot([220, 120, 60]), 'Microphone on: listening for "Hey Evani"')
}

// ---- Which project? (one cheap Haiku call) ----

function classifierSettings(): string {
  const file = path.join(app.getPath('userData'), 'voice-classifier-settings.json')
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ alwaysThinkingEnabled: false }))
  }
  return file
}

// Recent topics of a project: its latest threads and open next steps.
function topics(projectId: string): string[] {
  const runs = getActivity(projectId).runs.slice(0, 6).map((r) => r.task)
  const steps = getNextSteps(projectId)
    .steps.filter((s) => s.status === 'open')
    .slice(0, 4)
    .map((s) => s.title)
  return [...runs, ...steps]
}

export async function classify(command: string, currentId: string | null): Promise<ClassifyResult> {
  const projects: ClassifierProject[] = getState().projects.map((p) => ({
    id: p.id,
    name: p.name,
    folder: path.basename(p.path),
    topics: topics(p.id)
  }))
  if (!projects.length) throw new Error('There are no projects yet.')
  // Across all projects, so no project's account applies: runs on the default
  // account (Account 1), like other app-wide calls.
  const raw = await runModel({
    kind: 'Voice command',
    cwd: app.getPath('userData'),
    timeoutMs: 60_000,
    input: classifierPrompt(command, projects, currentId),
    args: [
      '-p',
      '--safe-mode',
      '--model',
      CLASSIFIER_MODEL,
      '--settings',
      classifierSettings(),
      '--system-prompt',
      CLASSIFIER_SYSTEM,
      '--tools',
      '',
      '--no-session-persistence',
      '--output-format',
      'json'
    ]
  })
  const result = JSON.parse(raw)
  if (result.is_error) throw new Error(String(result.result || 'Claude reported an error'))
  return parseClassifierReply(String(result.result ?? ''), projects, command)
}

// ---- History ----

const historyFile = () => path.join(app.getPath('userData'), 'voice-history.json')
let history: VoiceHistoryEntry[] | null = null

export function getHistory(): VoiceHistoryEntry[] {
  if (!history) {
    try {
      history = JSON.parse(fs.readFileSync(historyFile(), 'utf8'))
      if (!Array.isArray(history)) history = []
    } catch {
      history = []
    }
  }
  return history!
}

function saveHistory(): void {
  writeFileAtomicSync(historyFile(), JSON.stringify(history ?? [])) // never cut short by a crash (code audit 2026-10-22)
}

export function addHistory(entry: Omit<VoiceHistoryEntry, 'id' | 'at'>): VoiceHistoryEntry[] {
  const clip = (s: string | undefined) => (s === undefined ? undefined : String(s).slice(0, 2000))
  const item: VoiceHistoryEntry = {
    ...entry,
    heard: clip(entry.heard) ?? '',
    command: clip(entry.command),
    id: crypto.randomUUID(),
    at: Date.now()
  }
  history = [item, ...getHistory()].slice(0, MAX_HISTORY)
  saveHistory()
  return history
}

export function clearHistory(): VoiceHistoryEntry[] {
  history = []
  fs.rmSync(historyFile(), { force: true })
  return history
}

// ---- IPC (index.ts passes its `handle`, which also records the channels) ----

export function registerVoice(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  // Covers app-only Restart & update as well as the installer. Never waits on
  // model setup before opening the app, and never enables/open the microphone.
  void app.whenReady().then(() => prepareVoiceAutomatically()).catch(() => {})
  handle('voice:models', () => modelStatuses())
  // Whether the window warms the speech model up after it appears (src/shared/speechModelLife.ts):
  // never in a test start (--smoke-test, VIBEDECK_HEADLESS, Restart & update's test start), so
  // dictation can't hold one up. EVANI_SPEECH_WARMUP_TEST=1 lets a headless check measure it.
  // The recording devices' own mute and level in Windows, for the "no sound" notice (micWindowsCore.ts; read only).
  handle('voice:micWindows', () => readMicWindows((script, ms) => runPowerShell(script, ms)))
  handle('voice:keepReady', () => ({ testStart: headless && process.env.EVANI_SPEECH_WARMUP_TEST !== '1' }))
  handle('voice:download', (id: VoiceModelId) => downloadModel(id))
  handle('voice:removeModels', () => removeModels())
  handle('voice:file', (rel: string) => readModelFile(rel))
  handle('voice:classify', (command: string, currentId: string | null) => classify(String(command).slice(0, 4000), currentId))
  // The EVANI AI agent (tess.ts): one Claude call that understands a command.
  handle('voice:agent', (request: TessRequest) => askTess(request))
  handle('voice:agentForget', () => forgetTessConversation())
  // Her own conversation (tessHome.ts): its chat, notes from the window, Stop and New conversation.
  registerTessHomeChannels(handle)
  // EVANI AI's commands (tessCommands.ts): Run on her card (the window only has the token),
  // Stop, and the history in Settings > Voice.
  handle('voice:commandRun', (token: string) => runConfirmedCommand(String(token)))
  handle('voice:commandStop', () => stopCommands())
  handle('voice:commandLog', () => getCommandLog())
  handle('voice:commandLogClear', () => clearCommandLog())
  handle('voice:commandLogShow', () => showCommandLog())
  handle('voice:hotkey', (accelerator: string) => setHotkey(accelerator))
  handle('voice:indicator', (state: 'off' | 'live' | 'awake') => setIndicator(state))
  handle('voice:history', () => getHistory())
  handle('voice:log', (entry: Omit<VoiceHistoryEntry, 'id' | 'at'>) => addHistory(entry))
  handle('voice:clearHistory', () => clearHistory())
}
