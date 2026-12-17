/// <reference types="electron-vite/node" />
// EVANI AI's voice, the main-process side (see src/shared/tts.ts for the voices).
//
//   Model     Kokoro-82M, downloaded once when you click Download in Settings >
//             Voice (pinned revision, every file checked against Hugging Face's
//             hashes) into userData/tess-voice. Nothing is fetched later.
//   Process   the speech process (ttsProcess.ts, an Electron utility process)
//             starts the first time EVANI AI speaks with a Kokoro voice, and stops
//             after a while unused. The window asks for one sentence at a time
//             (tts:synth) and plays the samples itself; nothing is sent anywhere.
//   Fallback  if the process can't start, `engineError` says why and the window
//             uses the computer's own voices instead.

import { app, BrowserWindow, net, utilityProcess, type UtilityProcess } from 'electron'
import { onServiceQuit } from './serviceShutdown'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import speechProcessPath from './ttsProcess?modulePath'
import { KOKORO_MODEL, type KokoroStatus } from '../shared/tts'
import type { KokoroVoiceMix } from '../shared/kokoro'
import type { FromSpeech, ToSpeech } from './ttsService'
import { headless } from './health'

const IDLE_MS = 20 * 60_000 // stop the speech process after this long unused
const THREADS = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)))

// ---- The model on disk ----

const rootDir = () => path.join(app.getPath('userData'), 'tess-voice')
const modelDir = () => path.join(rootDir(), KOKORO_MODEL.repo)
const manifestFile = () => path.join(modelDir(), '.vibedeck-model.json')

interface Manifest {
  repo: string
  revision: string
  files: { path: string; size: number }[]
  at: number
}

function readManifest(): Manifest | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestFile(), 'utf8')) as Manifest
    if (manifest.revision !== KOKORO_MODEL.revision) return null
    for (const f of KOKORO_MODEL.files) {
      const entry = manifest.files.find((m) => m.path === f)
      if (!entry || fs.statSync(path.join(modelDir(), f)).size !== entry.size) return null
    }
    return manifest
  } catch {
    return null
  }
}

let download: { bytes: number; total: number } | null = null
let downloadError = ''
let engineError = ''

export function ttsStatus(): KokoroStatus {
  const status: KokoroStatus = { ready: false, downloading: !!download, ...(download ?? {}) }
  const manifest = download ? null : readManifest()
  if (manifest) {
    status.ready = true
    status.sizeMB = Math.round((manifest.files.reduce((n, f) => n + f.size, 0) / 1e6) * 10) / 10
    if (engineError) status.engineError = engineError
  }
  if (downloadError && !download) status.error = downloadError
  return status
}

function emitStatus(): void {
  const status = ttsStatus()
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('tts:status', status)
}

interface RemoteFile {
  path: string
  size: number
  sha256?: string // large (LFS) files
  sha1?: string // small files: their git blob hash
}

async function listFiles(): Promise<RemoteFile[]> {
  const { repo, revision } = KOKORO_MODEL
  const res = await net.fetch(`https://huggingface.co/api/models/${repo}/tree/${revision}?recursive=1`)
  if (!res.ok) throw new Error(`Hugging Face answered ${res.status} for ${repo}`)
  const tree = (await res.json()) as any[]
  return KOKORO_MODEL.files.map((file) => {
    const entry = tree.find((e) => e.path === file && e.type === 'file')
    if (!entry) throw new Error(`${repo} has no ${file}`)
    return entry.lfs ? { path: file, size: entry.lfs.size, sha256: entry.lfs.oid } : { path: file, size: entry.size, sha1: entry.oid }
  })
}

// One file to its place, checking its size and hash on the way.
async function downloadFile(f: RemoteFile, onBytes: (n: number) => void): Promise<void> {
  const dest = path.join(modelDir(), f.path)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const res = await net.fetch(`https://huggingface.co/${KOKORO_MODEL.repo}/resolve/${KOKORO_MODEL.revision}/${f.path}`)
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) for ${f.path}`)
  const hash = crypto.createHash(f.sha256 ? 'sha256' : 'sha1')
  if (!f.sha256) hash.update(`blob ${f.size}\0`)
  const temp = `${dest}.part`
  const out = fs.createWriteStream(temp)
  let size = 0
  try {
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
      size += value.length
      onBytes(value.length)
      if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()))
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())))
  } catch (e) {
    out.destroy()
    fs.rmSync(temp, { force: true })
    throw e
  }
  if (size !== f.size || hash.digest('hex') !== (f.sha256 ?? f.sha1)) {
    fs.rmSync(temp, { force: true })
    throw new Error(`${f.path} didn't match its published checksum; nothing was kept.`)
  }
  fs.renameSync(temp, dest)
}

// Download Kokoro once (only when you click Download in Settings > Voice).
export async function downloadKokoro(): Promise<KokoroStatus> {
  if (download) return ttsStatus()
  if (headless) throw new Error('Downloads are off in headless mode.')
  if (readManifest()) return ttsStatus()
  download = { bytes: 0, total: 0 }
  downloadError = ''
  engineError = ''
  emitStatus()
  let lastEmit = 0
  try {
    const files = await listFiles()
    download.total = files.reduce((n, f) => n + f.size, 0)
    for (const f of files) {
      const existing = path.join(modelDir(), f.path)
      // A file kept from an interrupted download, if it's the right size (checked again below).
      if (fs.existsSync(existing) && fs.statSync(existing).size === f.size && (await fileHash(existing, f)) === (f.sha256 ?? f.sha1)) {
        download.bytes += f.size
        continue
      }
      await downloadFile(f, (n) => {
        download!.bytes += n
        if (Date.now() - lastEmit > 250) {
          lastEmit = Date.now()
          emitStatus()
        }
      })
    }
    const manifest: Manifest = {
      repo: KOKORO_MODEL.repo,
      revision: KOKORO_MODEL.revision,
      files: files.map((f) => ({ path: f.path, size: f.size })),
      at: Date.now()
    }
    fs.writeFileSync(manifestFile(), JSON.stringify(manifest, null, 2))
  } catch (e) {
    downloadError = (e as Error).message
  } finally {
    download = null
    emitStatus()
  }
  return ttsStatus()
}

function fileHash(file: string, f: RemoteFile): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(f.sha256 ? 'sha256' : 'sha1')
    if (!f.sha256) hash.update(`blob ${f.size}\0`)
    fs.createReadStream(file)
      .on('data', (d) => hash.update(d))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

// Delete the downloaded voice (EVANI AI goes back to the computer's voices).
export function removeKokoro(): KokoroStatus {
  if (download) return ttsStatus()
  stopProcess()
  fs.rmSync(rootDir(), { recursive: true, force: true })
  engineError = ''
  emitStatus()
  return ttsStatus()
}

// ---- The speech process ----

let proc: UtilityProcess | null = null
let ready: Promise<void> | null = null
let abortStart: ((e: Error) => void) | null = null
let crashes = 0
let nextId = 1
const pending = new Map<number, { resolve: (v: Synth | null) => void; reject: (e: Error) => void }>()
let idleTimer: ReturnType<typeof setTimeout> | null = null

export interface Synth {
  samples: Float32Array
  sampleRate: number
}

let keepWarm = false // voice control is on: keep the speech process loaded

function touch(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    if (!pending.size && !keepWarm) stopProcess()
    else touch()
  }, IDLE_MS)
}

function stopProcess(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  const child = proc
  proc = null
  ready = null
  abortStart?.(new Error('The speech process was stopped.'))
  abortStart = null
  for (const p of pending.values()) p.resolve(null)
  pending.clear()
  child?.kill()
}

function failEngine(message: string): void {
  engineError = message
  emitStatus()
}

function startProcess(): Promise<void> {
  if (ready) return ready
  if (!readManifest()) return Promise.reject(new Error('Kokoro isn’t downloaded.'))
  if (engineError) return Promise.reject(new Error(engineError))
  let child: UtilityProcess
  try {
    child = utilityProcess.fork(speechProcessPath, [], { serviceName: 'Evani.App speech', stdio: 'ignore' })
  } catch (e) {
    failEngine(`Couldn't start the speech process: ${(e as Error).message}`)
    return Promise.reject(e)
  }
  proc = child
  let wasReady = false
  const started = new Promise<void>((resolve, reject) => {
    abortStart = reject
    child.on('message', (m: FromSpeech) => {
      if (proc !== child) return
      if (m.type === 'ready') {
        wasReady = true
        abortStart = null
        return resolve()
      }
      if (m.type === 'audio') {
        pending.get(m.id)?.resolve({ samples: m.samples, sampleRate: m.sampleRate })
        pending.delete(m.id)
        return
      }
      if (m.type === 'error') {
        if (m.id !== undefined) {
          pending.get(m.id)?.reject(new Error(m.message))
          pending.delete(m.id)
        }
        if (m.fatal) {
          failEngine(m.message)
          reject(new Error(m.message))
          stopProcess()
        }
      }
    })
    child.on('exit', (code) => {
      if (proc !== child) return
      proc = null
      ready = null
      abortStart = null
      const error = new Error(`The speech process stopped (exit code ${code}).`)
      for (const p of pending.values()) p.reject(error)
      pending.clear()
      // Stopped before it was ready, or twice: don't keep trying (the window
      // uses the computer's voices until Retry). Otherwise it starts again when needed.
      if (!wasReady || ++crashes >= 2) failEngine(error.message)
      reject(error)
    })
  })
  ready = started
  started.catch(() => {})
  child.postMessage({ type: 'load', dir: modelDir(), model: KOKORO_MODEL.model, threads: THREADS } satisfies ToSpeech)
  touch()
  return started
}

// Short, common phrases ("Yes?") are kept, so they're said at once next time.
const cache = new Map<string, Synth>()
const CACHE_MAX = 24
const CACHE_CHARS = 40

const VOICE_FILES = new Set(KOKORO_MODEL.files.filter((f) => f.startsWith('voices/')).map((f) => f.slice(7, -4)))

function cleanMix(voice: unknown): KokoroVoiceMix {
  const mix = (Array.isArray(voice) ? voice : [])
    .slice(0, 4)
    .map((m) => ({ id: String(m?.id ?? ''), weight: Number(m?.weight) }))
    .filter((m) => VOICE_FILES.has(m.id) && Number.isFinite(m.weight) && m.weight > 0)
  if (!mix.length) throw new Error('Unknown Kokoro voice')
  return mix
}

// One sentence or so -> samples (null if it was cancelled).
export async function synth(text: string, voice: unknown, speed: number): Promise<Synth | null> {
  const mix = cleanMix(voice)
  const said = String(text ?? '').slice(0, 2000)
  const pace = Math.min(2, Math.max(0.5, Number(speed) || 1))
  const key = `${JSON.stringify(mix)}|${pace}|${said}`
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  await startProcess()
  touch()
  const child = proc
  if (!child) return null
  const id = nextId++
  const result = await new Promise<Synth | null>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    child.postMessage({ type: 'synth', id, text: said, voice: mix, speed: pace } satisfies ToSpeech)
  })
  if (result && said.length <= CACHE_CHARS) {
    cache.set(key, result)
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!)
  }
  return result
}

// EVANI AI was interrupted: drop the sentences not started yet.
export function cancel(): void {
  if (!pending.size) return
  proc?.postMessage({ type: 'cancel', ids: [...pending.keys()] } satisfies ToSpeech)
  for (const p of pending.values()) p.resolve(null)
  pending.clear()
}

// Voice control is on: start the speech process ahead of time, keep it
// loaded, and have "Yes?" ready for the first "Hey Evani". null: it's off
// again (the process stops after a while unused).
export async function warm(voice: unknown, speed: number): Promise<void> {
  keepWarm = voice != null
  if (!keepWarm || !readManifest() || engineError) return
  await startProcess().catch(() => {})
  await synth('Yes?', voice, speed).catch(() => {})
}

onServiceQuit('speech synthesis', () => stopProcess())

// ---- IPC (index.ts passes its `handle`) ----

export function registerTts(handle: (channel: string, fn: (...args: any[]) => unknown) => void): void {
  handle('tts:status', () => ttsStatus())
  handle('tts:download', () => downloadKokoro())
  handle('tts:remove', () => removeKokoro())
  handle('tts:synth', (text: string, voice: KokoroVoiceMix, speed: number) => synth(text, voice, speed))
  handle('tts:cancel', () => cancel())
  handle('tts:warm', (voice: KokoroVoiceMix | null, speed: number) => warm(voice, speed))
  // Try the speech process again after it failed.
  handle('tts:retry', () => {
    engineError = ''
    crashes = 0
    stopProcess()
    emitStatus()
    return ttsStatus()
  })
}
