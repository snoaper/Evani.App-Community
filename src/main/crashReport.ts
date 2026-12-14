// Crash and error reports: caught here, scrubbed on this computer, kept (the
// newest 20), and sent to the developer's collector only with your consent.
// The rules and the scrubbing are in crashQueueCore.ts and crashScrubCore.ts;
// the words in shared/crashReports.ts; the collector in collector/crash-worker/.
//
// What's caught:
//   - errors and promise failures nothing caught, in the main process and in
//     the window (the window forwards them over 'app:rendererError', health.ts)
//   - the window's, a page's or a helper process's process stopping
//     (render-process-gone, child-process-gone); the window is reloaded
//   - native crashes: Electron's crash reporter (Crashpad) is started before
//     the app is ready and writes crash files to app.getPath('crashDumps');
//     it never uploads them itself (uploadToServer: false). New files are
//     found after a crash (or at the next start) and become reports.
//
// Consent: a report waits ('ask') for the card (CrashReportCard.tsx: Send /
// Don't send / Always send, with "error details only" or "include crash
// data"), unless Settings › General › Send crash reports is on. Nothing is
// sent without one of those.
//
// Where to: Settings (the report address), else EVANI_CRASH_ENDPOINT, else the
// build's MAIN_VITE_CRASH_ENDPOINT. None: reports stay here, and Settings
// offers "Save report to file". Sending starts once start-up has settled
// (EVANI_CRASH_IDLE_MS, default 45 s), never blocks it, and backs off while
// the collector can't be reached.
//
// Files: <userData>/crash-reports/ settings.json (switch, detail, address),
// state.json (the random install id, crash files already seen), reports/.

import { app, BrowserWindow, crashReporter, dialog, ipcMain, type WebContents } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fromOwnWindow, headless, NOT_OWN_WINDOW, registeredChannels, untrustedSenders } from './health'
import { redactSecrets } from './secretRedact'
import { buildReport, createCrashStore, crashBody, legacyReport, readLogTail, reportBody, reportUrl, retryable, sendDue, summaryOf, type CrashStore, type ReportInput, type SendResult, type StoredReport } from './crashQueueCore'
import type { ScrubContext } from './crashScrubCore'
import { registerFeedback } from './feedback'
import { sendFeedbackOne } from './feedbackCore'
import { detailOf, isCrashKind, type CrashChoice, type CrashDetail, type CrashKind, type CrashView } from '../shared/crashReports'
import { isExpectedState } from '../shared/expectedState'
import { cleanContext } from '../shared/errorContext'
import { isShellSidecar } from './shellSelfBuild'
import { readDumpFacts, type DumpFacts } from './minidumpCore'
import { appClosedNear, crashTrail, describeNativeCrash, type TrailMarker } from './nativeCrashCore'
import { unreadableWhy } from './nodeReportCore'
import { heapOf } from './heapWatchCore'
import type { SnapshotMemory } from './systemMemoryCore'
import { benignWindowNotice } from '../shared/benignWindowErrors'

const PRODUCT = 'Evani.App'
const LOG_READ_LINES = 400 // read, then sorted into errors, events and the tail (crashQueueCore splitLog)
const MAX_NEW_PER_RUN = 15 // the same error again only adds to its count
const SEND_TIMEOUT_MS = 20_000
const MAX_DUMP_BYTES = 5 * 1024 * 1024 // the collector's cap

interface CrashSettings {
  send: boolean
  detail: CrashDetail
  endpoint: string
}
interface CrashState {
  installId: string
  seenDumps: string[]
  dumpsScanned?: boolean
}

const root = () => path.join(app.getPath('userData'), 'crash-reports')
const settingsFile = () => path.join(root(), 'settings.json')
const stateFile = () => path.join(root(), 'state.json')

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}
function writeJson(file: string, value: unknown): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 1))
    fs.renameSync(`${file}.tmp`, file)
  } catch {
    // next time
  }
}

let settings: CrashSettings = { send: false, detail: 'errors', endpoint: '' }
let state: CrashState = { installId: '', seenDumps: [] }
let store: CrashStore | null = null
let started = false

function loadSettings(): CrashSettings {
  const s = readJson<Partial<CrashSettings>>(settingsFile()) ?? {}
  return { send: s.send === true, detail: detailOf(s.detail), endpoint: cleanEndpoint(s.endpoint) }
}

// An https address (or http on this computer, for tests). Anything else: none.
export function cleanEndpoint(v: unknown): string {
  if (typeof v !== 'string') return ''
  const s = v.trim().replace(/\/+$/, '')
  if (!s) return ''
  try {
    const u = new URL(s)
    if (u.username || u.password || u.search || u.hash) return ''
    if (u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) return s
  } catch {
    // not an address
  }
  return ''
}

const BUILD_ENDPOINT = (() => {
  try {
    return cleanEndpoint((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.MAIN_VITE_CRASH_ENDPOINT)
  } catch {
    return ''
  }
})()

function endpointOf(): { url: string; from: CrashView['endpointFrom'] } {
  if (settings.endpoint) return { url: settings.endpoint, from: 'setting' }
  const env = cleanEndpoint(process.env.EVANI_CRASH_ENDPOINT)
  if (env) return { url: env, from: 'env' }
  if (BUILD_ENDPOINT) return { url: BUILD_ENDPOINT, from: 'build' }
  return { url: '', from: 'none' }
}

// ---- What a report knows about this copy ----

type BuildStamp = { short?: string; commit?: string; dirty?: boolean; shell?: string; source?: unknown }
let stampCache: BuildStamp | null | undefined
const stampOf = (): BuildStamp | null => (stampCache === undefined ? (stampCache = readJson<BuildStamp>(path.join(__dirname, 'vibedeck-build.json'))) : stampCache)

function buildId(): string | undefined {
  const b = stampOf()
  return b?.short || b?.commit?.slice(0, 12) || undefined
}

// How this copy was installed: a downloaded release, a build made on this PC
// from a source folder (Restart & update), or Electron run on the source
// folder. Never the folder itself.
function installOf(): { install: string; shell: string; dirty?: boolean } {
  const b = stampOf()
  const shell = isShellSidecar(process.env) || b?.shell === 'tauri' ? 'rust' : 'electron'
  const install = typeof b?.source === 'string' && b.source ? 'self-built' : shell === 'rust' || app.isPackaged ? 'download' : 'source'
  return { install, shell, ...(b?.dirty ? { dirty: true } : {}) }
}

// Projects added, as a number (no names).
function countsOf(): { projects?: number } {
  const saved = readJson<{ projects?: unknown[] }>(path.join(app.getPath('userData'), 'settings.json'))
  return Array.isArray(saved?.projects) ? { projects: saved.projects.length } : {}
}

// The app's version. Started on a script rather than the app folder (test
// instances), Electron answers its own version: read package.json instead.
function versionOf(): string {
  const v = app.getVersion()
  if (v !== process.versions.electron) return v
  return readJson<{ version?: string }>(path.join(__dirname, '..', '..', 'package.json'))?.version || v
}

let appInfo: ReportInput['app'] | null = null
const appOf = (): ReportInput['app'] =>
  (appInfo ??= {
    name: PRODUCT,
    version: versionOf(),
    ...(buildId() ? { build: buildId() } : {}),
    ...installOf(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  })
const localeOf = (): string | undefined => {
  try {
    const l = app.getLocale()
    return /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(l) ? l : undefined
  } catch {
    return undefined
  }
}
const osOf = (): ReportInput['os'] => ({ platform: process.platform, release: os.release(), arch: process.arch, ...(localeOf() ? { locale: localeOf() } : {}) })

// Who and what to scrub: you, your home folder, your projects, the key vault's values.
function scrubContext(): ScrubContext {
  let username = ''
  try {
    username = os.userInfo().username
  } catch {
    username = process.env.USERNAME || process.env.USER || ''
  }
  const saved = readJson<{ projects?: { path?: string; name?: string }[] }>(path.join(app.getPath('userData'), 'settings.json'))
  const projects = Array.isArray(saved?.projects) ? saved.projects : []
  return {
    home: os.homedir(),
    username,
    projectPaths: projects.map((p) => String(p?.path ?? '')).filter(Boolean),
    projectNames: projects.map((p) => String(p?.name ?? '')).filter(Boolean),
    extra: redactSecrets
  }
}

const logFiles = () => ['app-errors.log', 'health.log'].map((f) => path.join(app.getPath('userData'), 'logs', f))

// ---- Making reports ----

const thisRun = new Map<string, string>() // signature -> report id
let newThisRun = 0
let ui: WebContents | null = null

function view(): CrashView {
  const all = (store?.list() ?? []).filter((r) => r.report.kind !== 'feedback') // feedback has its own form (feedback.ts)
  const ask = all.filter((r) => r.status === 'ask')
  const ep = endpointOf()
  return {
    sendAlways: settings.send,
    detail: settings.detail,
    endpointSet: !!ep.url,
    endpointFrom: ep.from,
    endpoint: ep.url,
    reports: all.map(summaryOf),
    ask: ask.length,
    askCrash: ask.some((r) => isCrashKind(r.report.kind)),
    queued: all.filter((r) => r.status === 'queued').length,
    preview: ask.length ? JSON.stringify(ask[0].report, null, 1).slice(0, 4000) : ''
  }
}

function tellUi(): void {
  try {
    if (ui && !ui.isDestroyed()) ui.send('crash:update', view())
  } catch {
    // the window is going
  }
}

// Never throws: reporting must not be the thing that fails.
export function recordCrash(kind: CrashKind, input: { error?: unknown; message?: string; process?: ReportInput['process']; dump?: ReportInput['dump']; time?: number; context?: ReportInput['context']; stuck?: ReportInput['stuck']; crash?: ReportInput['crash'] }): string | null {
  if (!store) return null
  try {
    const ctx = scrubContext()
    const { report, local } = buildReport(
      { kind, ...input, time: input.time ?? Date.now(), installId: state.installId, app: appOf(), os: osOf(), counts: countsOf(), logLines: readLogTail(logFiles(), LOG_READ_LINES) },
      ctx
    )
    const same = thisRun.get(report.signature)
    if (same) {
      const bumped = store.update(same, (cur) => (cur.status === 'sent' ? cur : { ...cur, report: { ...cur.report, count: cur.report.count + 1 } }))
      if (bumped && bumped.status !== 'sent') {
        tellUi()
        return same
      }
    }
    if (newThisRun >= MAX_NEW_PER_RUN) return null
    newThisRun++
    thisRun.set(report.signature, report.id)
    store.add({ report, status: settings.send ? 'queued' : 'ask', ...(settings.send ? { detail: settings.detail } : {}), attempts: 0, ...(local ? { local } : {}) })
    tellUi()
    scheduleSend()
    return report.id
  } catch (e) {
    try {
      console.error('[crash-reports] could not record a report:', e)
    } catch {
      // nothing more to do
    }
    return null
  }
}

// For the "Send to Evani support" popup (supportReport.ts): the kept reports
// (read only; their status here isn't changed) and what a report says about this copy.
export const reportsForSupport = (): StoredReport[] => store?.list() ?? []
export const supportMeta = (): { app: ReportInput['app']; os: ReportInput['os'] } => ({ app: appOf(), os: osOf() })

// ---- Crash files (Crashpad) ----

function dumpFiles(): { name: string; path: string; bytes: number; time: number }[] {
  const out: { name: string; path: string; bytes: number; time: number }[] = []
  const walk = (dir: string, depth: number) => {
    let names: fs.Dirent[] = []
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of names) {
      const full = path.join(dir, d.name)
      if (d.isDirectory() && depth < 3) walk(full, depth + 1)
      else if (d.isFile() && d.name.toLowerCase().endsWith('.dmp')) {
        try {
          const st = fs.statSync(full)
          out.push({ name: d.name, path: full, bytes: st.size, time: st.mtimeMs })
        } catch {
          // gone
        }
      }
    }
  }
  try {
    walk(app.getPath('crashDumps'), 0)
  } catch {
    // no crash folder
  }
  return out.sort((a, b) => a.time - b.time)
}

const startedAt = Date.now()

// Crash files not seen before (and, with `before`, only ones written before then).
function newDumps(before = Infinity): ReturnType<typeof dumpFiles> {
  const seen = new Set(state.seenDumps)
  const fresh = dumpFiles().filter((d) => !seen.has(d.name) && d.time < before)
  if (fresh.length) {
    state.seenDumps = [...state.seenDumps, ...fresh.map((d) => d.name)].slice(-200)
    writeJson(stateFile(), state)
  }
  return fresh
}

// At start: crash files from last time become reports. The very first time,
// older files are only noted (they're from before reports existed). Files from
// this run are left for the report of the process that stopped.
function scanDumpsAtStart(): void {
  const fresh = newDumps(startedAt)
  if (!state.dumpsScanned) {
    state.dumpsScanned = true
    writeJson(stateFile(), state)
    return
  }
  const prev = readJson<{ heartbeatAt?: unknown; snapshot?: { pc?: SnapshotMemory }; heap?: unknown } & TrailMarker>(path.join(app.getPath('userData'), 'logs', 'last-activity.previous.json'))
  for (const d of fresh.slice(-3)) {
    // Which part crashed, how and where, from the file itself; the memory at the time and the last steps
    // before it (the Browser tab's too) from the crashed run's marker, when that run's last sign of life
    // was right before the file (nativeCrashCore.ts). A file that gives no facts says why (crash report 1d4a6c50).
    const closed = appClosedNear(prev?.heartbeatAt, d.time)
    const trail = closed ? crashTrail(prev, d.time) : []
    const read = dumpFactsOf(d.path)
    const { process: proc, crash } = describeNativeCrash({ facts: read.facts, unreadable: read.unreadable, platform: process.platform, snapshot: closed ? prev?.snapshot?.pc : null, appClosed: closed, trail, heap: closed ? heapOf(prev?.heap) : null })
    recordCrash('native-crash', { process: proc, crash, dump: { file: d.name, bytes: d.bytes, path: d.path }, time: d.time })
  }
}

const DUMP_READ_MAX = 64 * 1024 * 1024

// The few facts a crash file holds about itself (minidumpCore.ts), or why it gives none (nodeReportCore.ts unreadableWhy).
function dumpFactsOf(file: string): { facts: DumpFacts | null; unreadable: ReturnType<typeof unreadableWhy> | null } {
  let bytes = 0
  try {
    bytes = fs.statSync(file).size
    if (bytes > DUMP_READ_MAX) {
      // Too big to read whole: its first part may still be Node's own report (read by name).
      const fd = fs.openSync(file, 'r')
      const head = Buffer.alloc(512 * 1024)
      try { fs.readSync(fd, head, 0, head.length, 0) } finally { fs.closeSync(fd) }
      const facts = readDumpFacts(head)
      return facts?.node ? { facts, unreadable: null } : { facts: null, unreadable: unreadableWhy({ bytes, head, maxBytes: DUMP_READ_MAX }) }
    }
    const buf = fs.readFileSync(file)
    const facts = readDumpFacts(buf)
    return facts ? { facts, unreadable: null } : { facts: null, unreadable: unreadableWhy({ bytes, head: buf.subarray(0, 64) }) }
  } catch (e) {
    return { facts: null, unreadable: unreadableWhy({ bytes, error: String((e as NodeJS.ErrnoException)?.code ?? 'error') }) }
  }
}

// After a process stopped this run: its crash file (written a moment later) joins its report.
function attachDumpSoon(reportId: string | null): void {
  if (!reportId) return
  const look = (tries: number) => {
    const fresh = store ? newDumps() : []
    const d = fresh[fresh.length - 1]
    if (!d) {
      if (tries > 1) setTimeout(() => look(tries - 1), 3000).unref?.()
      return
    }
    store?.update(reportId, (cur) => (cur.status === 'sent' || cur.report.dump ? cur : { ...cur, report: { ...cur.report, dump: { file: d.name, bytes: d.bytes } }, local: { dumpPath: d.path } }))
    tellUi()
  }
  setTimeout(() => look(4), 2000).unref?.()
}

// ---- Sending ----

let sendTimer: NodeJS.Timeout | null = null
let sending = false
let idle = false // start-up has settled

async function sendOne(rec: StoredReport): Promise<SendResult> {
  const { url } = endpointOf()
  if (rec.report.kind === 'feedback') return sendFeedbackOne(rec, url)
  if (!url) return { ok: false, retry: true, error: 'no report address' }
  const headers = { 'X-Install-Id': rec.report.installId, 'User-Agent': `${PRODUCT}/${rec.report.app.version}` }
  if (!rec.jsonSent) {
    let res = await fetch(reportUrl(url, 'report'), { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: reportBody(rec), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) })
    // A collector from before schema 2 turns it away (400): once more in the schema 1 shape it knows,
    // with every field still in it (legacyReport), so the report isn't lost to the order of updates.
    const legacy = res.status === 400 ? legacyReport(rec.report) : null
    if (legacy) res = await fetch(reportUrl(url, 'report'), { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(legacy), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) })
    if (!res.ok) return { ok: false, retry: retryable(res.status), error: `the collector answered ${res.status}` }
  }
  const dumpPath = rec.local?.dumpPath
  if (rec.detail !== 'full' || !rec.report.dump || !dumpPath) return { ok: true }
  let dump: Buffer
  try {
    dump = fs.readFileSync(dumpPath)
  } catch {
    return { ok: true } // Crashpad tidied it away: the details went
  }
  if (dump.length > MAX_DUMP_BYTES) return { ok: true }
  const { body, contentType } = crashBody(rec, dump)
  const res = await fetch(reportUrl(url, 'crash'), { method: 'POST', headers: { ...headers, 'Content-Type': contentType }, body, signal: AbortSignal.timeout(SEND_TIMEOUT_MS * 3) })
  if (!res.ok) return { ok: false, retry: retryable(res.status), error: `the collector answered ${res.status} for the crash data`, jsonSent: true }
  return { ok: true }
}

function scheduleSend(delayMs = 0, force = false): void {
  if ((!idle && !force) || !store || !endpointOf().url) return
  if (sendTimer) clearTimeout(sendTimer)
  sendTimer = setTimeout(() => void runSend(), Math.max(0, delayMs))
  sendTimer.unref?.()
}

async function runSend(): Promise<void> {
  sendTimer = null
  if (sending || !store) return
  sending = true
  let next: number | null = null
  try {
    next = await sendDue(store, sendOne, Date.now)
  } catch {
    next = Date.now() + 5 * 60_000
  } finally {
    sending = false
  }
  tellUi()
  if (next !== null) scheduleSend(Math.max(1000, next - Date.now()), true)
}

// One round of sending, now, and wait for it: the Feedback form's Send (the person is
// using the app, so start-up has settled) and its retry when the computer is back online.
async function sendNow(): Promise<void> {
  if (!store || !endpointOf().url) return
  for (let i = 0; i < 300 && sending; i++) await new Promise((r) => setTimeout(r, 100))
  await runSend()
}

// ---- Your answers ----

function answer(choice: CrashChoice, detail: CrashDetail): CrashView {
  if (!store) return view()
  if (choice === 'always') {
    settings = { ...settings, send: true, detail }
    writeJson(settingsFile(), settings)
  }
  for (const r of store.list().filter((x) => x.status === 'ask')) {
    store.update(r.report.id, (cur) => (cur.status !== 'ask' ? cur : choice === 'dont' ? { ...cur, status: 'declined' } : { ...cur, status: 'queued', detail, nextTryAt: undefined }))
  }
  scheduleSend()
  return view()
}

function setCrashSettings(change: { send?: unknown; detail?: unknown; endpoint?: unknown }): CrashView {
  if (change.send !== undefined) settings.send = change.send === true
  if (change.detail !== undefined) settings.detail = detailOf(change.detail)
  if (change.endpoint !== undefined) {
    const clean = cleanEndpoint(change.endpoint)
    if (String(change.endpoint ?? '').trim() && !clean) throw new Error('That isn’t a web address starting with https://.')
    settings.endpoint = clean
  }
  writeJson(settingsFile(), settings)
  // Turning it off stops anything not sent yet.
  if (change.send === false && store) for (const r of store.list().filter((x) => x.status === 'queued' && x.report.kind !== 'feedback')) store.update(r.report.id, (cur) => (cur.status === 'queued' ? { ...cur, status: 'declined' } : cur))
  scheduleSend()
  tellUi()
  return view()
}

// Every report kept here, in one file you choose (or `target`, for tests).
async function saveToFile(target?: string): Promise<string | null> {
  const all = (store?.list() ?? []).filter((r) => r.report.kind !== 'feedback')
  let file = typeof target === 'string' && headless ? target : ''
  if (!file) {
    if (headless) return null // no dialogs in a test instance
    const owner = BrowserWindow.getAllWindows().find((w) => fromOwnWindow(w.webContents))
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const options = { title: 'Save crash reports', defaultPath: path.join(app.getPath('downloads'), `evani-crash-reports-${stamp}.json`), filters: [{ name: 'JSON', extensions: ['json'] }] }
    const r = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options)
    if (r.canceled || !r.filePath) return null
    file = r.filePath
  }
  fs.writeFileSync(file, JSON.stringify({ product: PRODUCT, saved: new Date().toISOString(), reports: all.map((r) => ({ status: r.status, ...r.report })) }, null, 1))
  return file
}

// ---- Wiring ----

function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return fn(event, ...args)
  })
  registeredChannels.add(channel) // checked by the updater's smoke test
}

const reloads: number[] = []
const STOPPED = new Set(['crashed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure', 'memory-eviction'])

// The window's process stopped: reload it (up to 3 times in 5 minutes; after
// that, ask, outside test instances).
function recoverWindow(wc: WebContents): void {
  const now = Date.now()
  while (reloads.length && now - reloads[0] > 5 * 60_000) reloads.shift()
  const reload = () => {
    try {
      if (!wc.isDestroyed()) wc.reload()
    } catch {
      // gone
    }
  }
  if (reloads.length < 3) {
    reloads.push(now)
    setTimeout(reload, 1000)
    return
  }
  if (headless) return
  void dialog
    .showMessageBox({ type: 'warning', title: PRODUCT, message: `${PRODUCT}’s window stopped again.`, detail: 'Reload it to carry on. Your work is saved.', buttons: ['Reload', 'Not now'], defaultId: 0, cancelId: 1 })
    .then((r) => {
      if (r.response === 0) {
        reloads.push(Date.now())
        reload()
      }
    })
    .catch(() => {})
}

// Runs once, when index.ts imports this (straight after health.ts, before the
// app is ready: the crash reporter has to start then).
export function startCrashReports(): void {
  if (started) return
  started = true
  try {
    settings = loadSettings()
    const saved = readJson<Partial<CrashState>>(stateFile())
    state = {
      installId: typeof saved?.installId === 'string' && /^[0-9a-f-]{36}$/.test(saved.installId) ? saved.installId : randomUUID(),
      seenDumps: Array.isArray(saved?.seenDumps) ? saved.seenDumps.map(String) : [],
      dumpsScanned: saved?.dumpsScanned === true
    }
    if (!saved?.installId) writeJson(stateFile(), state)
    store = createCrashStore(path.join(root(), 'reports'))
  } catch (e) {
    console.error('[crash-reports] could not start:', e)
    return
  }

  // Crashpad: writes crash files; never uploads by itself (we do, with consent).
  try {
    const ep = endpointOf().url
    crashReporter.start({
      productName: PRODUCT,
      ...(ep ? { submitURL: reportUrl(ep, 'crash') } : {}),
      uploadToServer: false,
      compress: true,
      rateLimit: true,
      extra: { install_id: state.installId, ver: versionOf(), ...(buildId() ? { build: buildId()! } : {}) }
    })
  } catch (e) {
    console.error('[crash-reports] the crash reporter did not start:', e)
  }

  process.on('uncaughtException', (error) => void recordCrash('main-exception', { error }))
  process.on('unhandledRejection', (reason) => {
    console.warn('Unhandled promise rejection:', reason) // what Electron prints without a listener
    if (isExpectedState(reason)) return // a normal, fixable state (e.g. an inbox's token to reconnect), not a crash
    void recordCrash('main-rejection', { error: reason })
  })
  ipcMain.on('app:rendererError', (event, kind: unknown, message: unknown, context?: unknown) => {
    if (untrustedSenders.has(event.sender) || !fromOwnWindow(event.sender)) return
    // A benign browser notice from an older window that still sends it (ResizeObserver loops): never a report.
    if (benignWindowNotice(message)) return
    const c = cleanContext(context) // the window's view, breadcrumbs, size, memory (optional: older windows send none)
    recordCrash(kind === 'rejection' ? 'window-rejection' : 'window-error', { message: String(message ?? '').slice(0, 20_000), ...(c ? { context: c } : {}) })
  })
  app.on('render-process-gone', (_e, wc, d) => {
    if (d.reason === 'clean-exit') return
    const own = fromOwnWindow(wc)
    if (STOPPED.has(d.reason)) attachDumpSoon(recordCrash(own ? 'window-gone' : 'page-gone', { process: { type: own ? 'window' : 'page', reason: d.reason, exitCode: d.exitCode } }))
    if (own) recoverWindow(wc)
  })
  app.on('child-process-gone', (_e, d) => {
    if (!STOPPED.has(d.reason)) return
    // The Rust shell's bridge (rust-shell/bridge/shim/processGone.cjs) sends one per stop, with how many pages heard it
    // and WebView2's own reason. Recorded on the next turn, so the lines the other listeners write for it (freezeWatch
    // child-gone, gpuGuard gpu-guard) are in the report's log tail.
    const x = d as typeof d & { pages?: number; webview2Reason?: string }
    const name = d.name || d.serviceName || (x.webview2Reason ? `WebView2: ${x.webview2Reason}` : undefined)
    setImmediate(() => attachDumpSoon(recordCrash('process-gone', { process: { type: d.type, reason: d.reason, exitCode: d.exitCode, ...(name ? { name } : {}), ...(typeof x.pages === 'number' ? { pages: x.pages } : {}) } })))
  })

  handle('crash:status', (event) => {
    ui = event.sender
    return view()
  })
  handle('crash:set', (_e, change: unknown) => setCrashSettings(change && typeof change === 'object' ? (change as Record<string, unknown>) : {}))
  handle('crash:answer', (_e, choice: unknown, detail: unknown) => {
    if (choice !== 'send' && choice !== 'dont' && choice !== 'always') throw new Error('Unknown choice.')
    return answer(choice, detailOf(detail))
  })
  handle('crash:save', (_e, target?: unknown) => saveToFile(typeof target === 'string' ? target : undefined))
  registerFeedback({
    root,
    store: () => store,
    installId: () => state.installId,
    app: appOf,
    os: osOf,
    scrubContext,
    endpoint: () => endpointOf().url,
    sendNow,
    handle
  })

  // After start-up: last time's crash files, then sending once things have settled.
  void app.whenReady().then(() => {
    setTimeout(() => {
      try {
        scanDumpsAtStart()
      } catch {
        // next start
      }
      tellUi()
    }, 2000).unref?.()
    const idleMs = Number(process.env.EVANI_CRASH_IDLE_MS) >= 0 && process.env.EVANI_CRASH_IDLE_MS ? Number(process.env.EVANI_CRASH_IDLE_MS) : 45_000
    setTimeout(() => {
      idle = true
      scheduleSend()
    }, idleMs).unref?.()
  })
}

// Started on import (index.ts imports this straight after health.ts and gpuGuard.ts).
startCrashReports()
