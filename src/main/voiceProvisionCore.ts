// Installer and main-process provisioning. No microphone, renderer or model code
// runs here: only exact pinned files are verified, reused or downloaded.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { Worker } from 'node:worker_threads'

export interface VoicePinFile { path: string; size: number; sha256?: string; sha1?: string }
export interface VoicePin { revision: string; files: VoicePinFile[] }
export type VoicePins = Record<string, VoicePin>
export interface VoiceProvisionProgress { bytes: number; total: number; phase: 'checking' | 'reusing' | 'downloading' | 'ready'; file?: string }

// How long a run may go without any progress before it stops with VOICE_STALLED (the owner's choice,
// 2026-12-08: about 60 seconds, then the mic shows the failure with a way to retry).
export const VOICE_STALL_MS = 60_000
export const VOICE_STALLED = 'Voice loading made no progress for a minute.'
export interface VoiceCheckItem { file: string; pin: VoicePinFile }
export type VoiceVerifyMany = (items: VoiceCheckItem[], onBytes: (checked: number) => void, signal: AbortSignal) => Promise<boolean[]>

export function voiceCacheRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.USERPROFILE || env.HOME || os.homedir()
  return [...new Set([
    env.HF_HUB_CACHE, env.HUGGINGFACE_HUB_CACHE,
    env.HF_HOME && path.join(env.HF_HOME, 'hub'), path.join(home, '.cache', 'huggingface', 'hub'),
    env.APPDATA && path.join(env.APPDATA, 'Evani.App', 'voice-models'),
    env.APPDATA && path.join(env.APPDATA, 'Evani.App Beta', 'voice-models')
  ].filter((p): p is string => !!p && path.isAbsolute(p)))]
}
export function voiceCandidates(root: string, repo: string, revision: string, file: string): string[] {
  return [path.join(root, repo, file), path.join(root, 'models--' + repo.replaceAll('/', '--'), 'snapshots', revision, file)]
}
export async function verifyVoiceFile(file: string, pin: VoicePinFile): Promise<boolean> {
  try {
    if (fs.statSync(file).size !== pin.size) return false
    const hash = crypto.createHash(pin.sha256 ? 'sha256' : 'sha1')
    if (!pin.sha256) hash.update(`blob ${pin.size}\0`)
    for await (const part of fs.createReadStream(file)) hash.update(part)
    return hash.digest('hex') === (pin.sha256 ?? pin.sha1)
  } catch { return false }
}

// The installed files' check at every start, off the main thread (2026-12-08). It used to stream each file
// through the main thread in 64 KB pieces, each waiting for a free turn there: 66 ms of work took two minutes
// on the owner's PC right after a restart (health.log start 07:28:20, manifests 07:30:19 UTC) while the mic
// said "still loading". This worker reads with plain synchronous reads, so neither a busy main thread nor the
// shared file thread pool holds it up, and it reports the bytes it has checked as it goes.
const VERIFY_WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs'), crypto = require('node:crypto')
const buf = Buffer.allocUnsafe(1 << 20)
let checked = 0, last = 0
const results = []
for (const { file, pin } of workerData.items) {
  let ok = false, fd = -1, seen = 0
  try {
    if (fs.statSync(file).size === pin.size) {
      const hash = crypto.createHash(pin.sha256 ? 'sha256' : 'sha1')
      if (!pin.sha256) hash.update('blob ' + pin.size + '\\0')
      fd = fs.openSync(file, 'r')
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null)
        if (!n) break
        hash.update(buf.subarray(0, n)); seen += n; checked += n
        if (checked - last >= 4 << 20) { last = checked; parentPort.postMessage({ checked }) }
      }
      ok = seen === pin.size && hash.digest('hex') === (pin.sha256 || pin.sha1)
    }
  } catch {} finally { if (fd >= 0) try { fs.closeSync(fd) } catch {} }
  checked += pin.size - seen
  results.push(ok)
  parentPort.postMessage({ checked })
}
parentPort.postMessage({ results })
`
export function verifyVoiceFilesOffThread(items: VoiceCheckItem[], onBytes: (checked: number) => void = () => {}, signal?: AbortSignal): Promise<boolean[]> {
  // No worker (it couldn't start): the same check here, file by file.
  const inThread = async (): Promise<boolean[]> => {
    const out: boolean[] = []
    let checked = 0
    for (const { file, pin } of items) { signal?.throwIfAborted(); out.push(await verifyVoiceFile(file, pin)); checked += pin.size; onBytes(checked) }
    return out
  }
  return new Promise<boolean[]>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    let worker: Worker
    try { worker = new Worker(VERIFY_WORKER, { eval: true, workerData: { items } }) } catch { return void inThread().then(resolve, reject) }
    let heard = false, done = false
    const onAbort = () => finish(() => { void worker.terminate(); reject(signal?.reason ?? Error('Aborted')) })
    const finish = (fn: () => void) => { if (done) return; done = true; signal?.removeEventListener('abort', onAbort); fn() }
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.on('message', (m: { checked?: number; results?: boolean[] }) => {
      heard = true
      if (m.results) finish(() => resolve(m.results!))
      else if (typeof m.checked === 'number') onBytes(m.checked)
    })
    worker.once('error', (e) => finish(() => { if (heard) reject(e); else inThread().then(resolve, reject) }))
    worker.once('exit', () => finish(() => reject(Error('The voice file check stopped early.'))))
  })
}

function validatePin(repo: string, pin: VoicePin): void {
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || repo.split('/').some(p => p === '.' || p === '..') || !/^[a-f0-9]{40}$/.test(pin.revision) || !pin.files.length) throw Error('Invalid pinned voice model.')
  for (const f of pin.files) if (!/^[\w./-]+$/.test(f.path) || f.path.startsWith('/') || f.path.split('/').some(p => p === '..' || !p) || !Number.isSafeInteger(f.size) || f.size <= 0 || f.size > 150_000_000 || !(f.sha256 ? /^[a-f0-9]{64}$/.test(f.sha256) : /^[a-f0-9]{40}$/.test(f.sha1 ?? ''))) throw Error('Invalid pinned voice file.')
}

export async function provisionVoiceFiles(options: {
  destination: string; pins: VoicePins; repos: string[]; cacheRoots?: string[];
  fetchImpl?: typeof fetch; signal?: AbortSignal; progress?: (p: VoiceProvisionProgress) => void
  // The installed files' check (default: off the main thread, verifyVoiceFilesOffThread).
  verifyMany?: VoiceVerifyMany
  // No progress for this long: the run stops with VOICE_STALLED (default VOICE_STALL_MS; 0: never).
  stallMs?: number
}): Promise<{ reusedFiles: number; downloadedFiles: number }> {
  const { destination, pins, repos } = options
  for (const repo of repos) { if (!pins[repo]) throw Error('Unknown voice model.'); validatePin(repo, pins[repo]) }
  const stall = new AbortController(), stallMs = options.stallMs ?? VOICE_STALL_MS
  const signal = AbortSignal.any([stall.signal, options.signal ?? AbortSignal.timeout(300_000)])
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const kick = () => { clearTimeout(stallTimer); if (stallMs > 0) stallTimer = setTimeout(() => stall.abort(Error(VOICE_STALLED)), stallMs) }
  const fetchImpl = options.fetchImpl ?? fetch, roots = options.cacheRoots ?? voiceCacheRoots()
  const verifyMany = options.verifyMany ?? verifyVoiceFilesOffThread
  const total = repos.reduce((n, repo) => n + pins[repo].files.reduce((sum, f) => sum + f.size, 0), 0)
  let bytes = 0, reusedFiles = 0, downloadedFiles = 0
  const report = (phase: VoiceProvisionProgress['phase'], file?: string, partial = 0) => { kick(); options.progress?.({ bytes: Math.min(total, bytes + partial), total, phase, ...(file ? { file } : {}) }) }
  try {
    report('checking')
    signal.throwIfAborted()
    // A prior size-only manifest must not declare a corrupt cache ready while
    // verification/repair is incomplete. Recreate it only after every hash passes.
    for (const repo of repos) fs.rmSync(path.join(destination, repo, '.vibedeck-model.json'), { force: true })
    // Every installed file, checked in one pass off the main thread, with its real progress.
    const items = repos.flatMap(repo => pins[repo].files.map(pin => ({ file: path.join(destination, repo, pin.path), pin })))
    const good = await verifyMany(items, checked => report('checking', undefined, checked), signal)
    let index = 0
    for (const repo of repos) {
      const pin = pins[repo]
      signal.throwIfAborted()
      for (const file of pin.files) {
        signal.throwIfAborted()
        const dest = path.join(destination, repo, file.path)
        if (good[index++]) { reusedFiles++; bytes += file.size; report('reusing', file.path); continue }
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        const temp = dest + '.' + crypto.randomUUID() + '.part'
        let copied = false
        try {
          for (const root of roots) {
            for (const candidate of voiceCandidates(root, repo, pin.revision, file.path)) {
              signal.throwIfAborted()
              if (path.resolve(candidate) === path.resolve(dest) || !await verifyVoiceFile(candidate, file)) continue
              fs.copyFileSync(candidate, temp)
              if (!await verifyVoiceFile(temp, file)) throw Error('The cached voice file changed during reuse.')
              copied = true; break
            }
            if (copied) break
          }
          if (copied) { reusedFiles++; report('reusing', file.path) }
          else {
            for (let attempt = 0; ; attempt++) {
              try {
                signal.throwIfAborted(); report('downloading', file.path)
                const response = await fetchImpl(`https://huggingface.co/${repo}/resolve/${pin.revision}/${file.path}`, { signal, redirect: 'follow' })
                if (!response.ok || !response.body) throw Error(`Voice download returned HTTP ${response.status}.`)
                const out = await fs.promises.open(temp, 'w'), reader = response.body.getReader()
                let received = 0
                try {
                  for (;;) {
                    const part = await reader.read(); if (part.done) break
                    received += part.value.byteLength
                    if (received > file.size) { await reader.cancel(); throw Error('Voice download exceeds its pinned size.') }
                    await out.writeFile(part.value); report('downloading', file.path, received)
                  }
                } finally { reader.releaseLock(); await out.close() }
                if (!await verifyVoiceFile(temp, file)) throw Error('Voice download did not match its pinned checksum.')
                break
              } catch (error) {
                fs.rmSync(temp, { force: true })
                if (attempt >= 1 || signal.aborted) throw signal.aborted ? signal.reason : error
              }
            }
            downloadedFiles++
          }
          signal.throwIfAborted(); fs.renameSync(temp, dest)
          bytes += file.size; report(copied ? 'reusing' : 'downloading', file.path)
        } finally { fs.rmSync(temp, { force: true }) }
      }
      const manifest = path.join(destination, repo, '.vibedeck-model.json'), temp = manifest + '.' + crypto.randomUUID() + '.part'
      fs.writeFileSync(temp, JSON.stringify({ repo, revision: pin.revision, files: pin.files, at: Date.now() }, null, 2))
      fs.renameSync(temp, manifest)
    }
    report('ready'); return { reusedFiles, downloadedFiles }
  } finally { clearTimeout(stallTimer) }
}
