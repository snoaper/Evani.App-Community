// Settings › Recover: put back the version Evani.App had before its last update.
//
// One earlier version is kept (rust-shell/scripts/previousVersion.mjs): the app
// files or the whole install a Restart & update replaced (kept by
// shell-updater.mjs once the update worked), or, after the download updater
// installed a new release, just which release it was (keepRunningRelease below),
// downloaded again from the release site and checked against the release key
// when Recover runs (releaseVerify.mjs).
//
// Recover takes Restart & update's own path (pauseControl.ts beginRecover): the
// same confirm, the same safe pause, then shell-updater.mjs --recover closes
// Evani.App, swaps the kept version back in, checks it starts and reopens it,
// or puts today's version back with an error report. It never touches the data
// folder's projects, chats or settings.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { RecoverInfo } from '../shared/types'
import * as pv from '../../rust-shell/scripts/previousVersion.mjs'
import { verifyRelease } from '../../rust-shell/scripts/releaseVerify.mjs'
import { headless } from './health'
import { appendUpdateLog, fullUpdateRunning, startRecoverUpdater } from './update'
import { SHELL_UPDATER, inShell, selfBuilt, updateSourceDir } from './shellSelfBuild'
import { UPDATE_FEED_URL } from './appUpdateCore'
import { appUpdateState } from './appUpdate'

const MAX_INSTALLER_BYTES = 600 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000

const dataDir = () => app.getPath('userData')
const installDir = (): string | null => (process.env.EVANI_SHELL_EXE ? path.dirname(process.env.EVANI_SHELL_EXE) : null)
const layoutFor = (dir: string) => pv.previousLayout({ dataDir: dataDir(), installDir: dir })
const recoverDir = () => path.join(dataDir(), 'update', 'recover')
const runtimeDir = () => path.join(dataDir(), 'update', 'runtime', 'updater')

// The release site's feed: the usual one; a test run may name its own (as appUpdate.ts does).
const feedBase = () => (headless && process.env.EVANI_UPDATE_URL ? process.env.EVANI_UPDATE_URL : UPDATE_FEED_URL)

export const DATA_NOTE = 'Your projects, chats and settings stay as they are. The earlier version may not show things only today’s version knows about until you update again.'

// Is there one to go back to? The plain answer for Settings.
export function recoverInfo(): RecoverInfo {
  const dir = installDir()
  if (!inShell() || !dir) return { available: false, why: 'Recover works in the installed Evani.App.' }
  const installed = pv.readInstalled(dir)
  const current = installed.version ?? app.getVersion()
  const currentLabel = pv.labelOf(installed.stamp, current)
  const layout = layoutFor(dir)
  const c = pv.recoverCheck({ layout, installed, installDir: dir })
  const r = c.record
  const base: RecoverInfo = { available: false, current, currentLabel }
  if (r) Object.assign(base, { version: r.version ?? undefined, label: r.label, keptAt: r.keptAt, how: r.kind, ...(typeof r.sizeMb === 'number' ? { sizeMb: r.sizeMb } : {}) })
  if (!c.ok) return { ...base, why: c.why }
  if (fullUpdateRunning()) return { ...base, why: 'An update is running now. Try again once it has finished.' }
  // A download install needs its updater, which only newer releases carry.
  if (!selfBuilt() && !fs.existsSync(path.join(dir, 'resources', 'app', 'resources', 'updater', 'shell-updater.mjs'))) {
    return { ...base, why: 'This version of Evani.App can’t go back by itself. Download the earlier version from the website instead.' }
  }
  return { ...base, available: true, dataNote: DATA_NOTE }
}

// What beginRecover got ready before the pause: for a release, its installer, downloaded and checked.
export interface PreparedRecover {
  kind: pv.KeptKind
  label: string
  version: string | null
  // What the pause window calls it, as Settings does: "version 0.2.2", or "the
  // version from 15 Oct, 20:42" when today's has the same number.
  name: string
  installer?: string
}

export function plainRecoverName(r: { version: string | null; label: string; keptAt?: string }, current?: string): string {
  if (r.version && r.version !== current) return `version ${r.version}`
  const d = r.keptAt ? new Date(r.keptAt) : null
  if (d && !Number.isNaN(d.getTime())) return `the version from ${d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`
  return r.version ? `the earlier version ${r.version}` : 'the earlier version'
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), cache: 'no-store' })
  if (!res.ok) throw new Error(`the website answered ${res.status}`)
  return res.json()
}

async function download(url: string, file: string): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!res.ok || !res.body) throw new Error(`the website answered ${res.status}`)
  const size = Number(res.headers.get('content-length') ?? 0)
  if (size > MAX_INSTALLER_BYTES) throw new Error('the download is far bigger than an Evani.App installer')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.part`
  let seen = 0
  const body = Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>)
  body.on('data', (chunk: Buffer) => {
    seen += chunk.length
    if (seen > MAX_INSTALLER_BYTES) body.destroy(new Error('the download is far bigger than an Evani.App installer'))
  })
  try {
    await pipeline(body, fs.createWriteStream(tmp))
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

// Before anything pauses: check again, and for a released version download its
// installer and check its signature. Throws a plain reason; nothing has changed then.
let touched = false // a Recover was asked for since start: its download stays
export async function prepareRecover(): Promise<PreparedRecover> {
  touched = true
  const info = recoverInfo()
  if (!info.available) throw new Error(info.why ?? 'There is no earlier version to go back to.')
  const dir = installDir()!
  const layout = layoutFor(dir)
  const c = pv.recoverCheck({ layout, installed: pv.readInstalled(dir), installDir: dir })
  if (!c.ok || !c.record) throw new Error(c.why)
  const r = c.record
  const prepared: PreparedRecover = { kind: r.kind, label: r.label, version: r.version, name: plainRecoverName(r, info.current) }
  appendUpdateLog(`[recover] Going back to ${r.label}${r.version ? ` (version ${r.version})` : ''}, kept ${r.keptAt} (${r.kind})`)
  if (r.kind !== 'release') return prepared
  const version = r.version!
  const base = feedBase()
  let pick: ReturnType<typeof pv.pickRelease>
  try {
    pick = pv.pickRelease(await fetchJson(pv.releaseFeedUrl(base, version)), { version, feedBase: base })
  } catch (e) {
    throw new Error(`Couldn’t reach the Evani.App website to get version ${version} (${(e as Error).message}). Nothing was changed.`)
  }
  if (!pick.ok) throw new Error(`Couldn’t get version ${version} from the Evani.App website: ${pick.why}. Nothing was changed.`)
  // Only one download at a time, and none left from before.
  fs.rmSync(recoverDir(), { recursive: true, force: true, maxRetries: 3 })
  const file = path.join(recoverDir(), `evani-app-${version.replace(/[^\w.-]/g, '_')}-x64-setup.exe`)
  try {
    await download(pick.url, file)
  } catch (e) {
    throw new Error(`Couldn’t download version ${version} (${(e as Error).message}). Nothing was changed.`)
  }
  const v = await verifyRelease(file, pick.signature, { expectVersion: version })
  if (!v.ok) {
    fs.rmSync(file, { force: true })
    appendUpdateLog(`[recover] The download of ${version} failed its signature check: ${v.why}`)
    throw new Error(`The download of version ${version} isn’t the real release (${v.why}), so it wasn’t used. Nothing was changed.`)
  }
  appendUpdateLog(`[recover] Downloaded ${version} from ${pick.url}; its signature checks out`)
  // The updater checks the same signature again before it runs the installer.
  pv.writeRecord(layout, { ...r, url: pick.url, signature: pick.signature })
  return { ...prepared, installer: file }
}

// After the pause (pauseControl.ts startUpdate): start shell-updater.mjs --recover, then quit.
export async function launchRecover(p: PreparedRecover, quit: () => void): Promise<void> {
  const extra = ['--recover', ...(p.installer ? ['--prepared-installer', p.installer] : [])]
  if (selfBuilt()) {
    const repo = updateSourceDir()
    return startRecoverUpdater(quit, { script: path.join(repo, SHELL_UPDATER), repo, cwd: repo, extra })
  }
  // A download install: its updater runs from a copy outside the install folder, which gets replaced.
  const dir = installDir()
  if (!dir) throw new Error("Evani.App didn't say where it is installed, so it can't go back.")
  const from = path.join(dir, 'resources', 'app', 'resources', 'updater')
  const to = runtimeDir()
  fs.rmSync(to, { recursive: true, force: true, maxRetries: 3 })
  for (const f of pv.UPDATER_FILES) {
    const src = path.join(from, f)
    if (!fs.existsSync(src)) throw new Error('This version of Evani.App can’t go back by itself (its updater isn’t included).')
    fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true })
    fs.copyFileSync(src, path.join(to, f))
  }
  return startRecoverUpdater(quit, { script: path.join(to, 'shell-updater.mjs'), repo: null, cwd: to, extra })
}

// Restart & update is about to install a downloaded release (appUpdate.ts, a
// download install): the release running now becomes the one kept, replacing any kept local copy.
export function keepBeforeDownloadInstall(): void {
  if (selfBuilt() || !app.isPackaged) return
  const s = appUpdateState()
  if (s.phase === 'ready') keepRunningRelease(s.version)
}

export function keepRunningRelease(nextVersion: string | undefined): void {
  try {
    const dir = installDir()
    if (!inShell() || !dir || !nextVersion) return
    const installed = pv.readInstalled(dir)
    const before = { version: installed.version ?? app.getVersion(), product: installed.product }
    void pv
      .keepRelease({ layout: layoutFor(dir), before, after: { version: nextVersion, product: installed.product }, installDir: dir })
      .then((r) => appendUpdateLog(r.kept ? `[recover] Kept version ${before.version} for Recover (downloaded again if needed)` : `[recover] Nothing kept for Recover: ${r.why}`))
      .catch((e) => appendUpdateLog(`[recover] Couldn't keep version ${before.version} for Recover: ${(e as Error).message}`))
  } catch (e) {
    appendUpdateLog(`[recover] Couldn't keep the version before for Recover: ${(e as Error).message}`)
  }
}

// A Recover download left from before (it worked, or Evani.App closed first) goes once nothing runs.
app.whenReady().then(() => {
  setTimeout(() => {
    try {
      if (!touched && !fullUpdateRunning()) fs.rmSync(recoverDir(), { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // Tried again next start.
    }
  }, 60_000).unref()
})
