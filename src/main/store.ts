// App settings and the project list, kept in one JSON file in the user's
// app-data folder (e.g. %APPDATA%\Evani.App\settings.json).

import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AppState, ArchivedChange, PermissionModeName, Project } from '../shared/types'
import type { NextStepsState, ThreadMark } from '../shared/types'
import type { MessageQueue } from '../shared/types'
import type { SchedulesFile } from '../shared/types'
import { DEFAULT_VIEWER_SETTINGS, type ViewerProjectData } from '../shared/viewer'
import { DEFAULT_REPLY_DETAIL, replyDetailOf } from '../shared/replyDetail'
import { cloudMediaPreferredOf } from '../shared/cloudMediaPreference'
import { migrateProjectGoals, normalizeGoal } from '../shared/projectGoal'
import { pickDataFolder, resolveLegacyDataPaths } from '../../scripts/dataFolder.mjs'
import { ensureAssistantIn, userProjects } from '../shared/assistant'
import { parseGroups, parseOrder } from '../shared/projectGroups'
import { cliSetting } from './cliOnly'
import { migrateModelSettings } from '../shared/modelDefaults'
import { migrateDailyCreditLimits } from '../shared/dailyCreditLimits'
import { migrateChatOrchestrator, migrateSavedOrchestratorDefaults } from '../shared/accountOrchestrator'
import { holdOffModelRuns } from './modelRunGuard'
import { togglesOf } from '../shared/modelToggles'
import { qqRoundsOf } from '../shared/qqLoop'
import { keepUnreadableCopy, sweepStaleTemps, writeFileAtomic, writeFileAtomicSync } from './atomicWriteCore'
import { loadStateFile } from './stateFileCore'
import { createSaveQueue } from './saveQueueCore'
import { QUIT_SAVE_MS, saveThread } from './saveThreadCore'
import { applySavedSelection, parseSavedSelection, savedSelectionText } from '../shared/projectSwitch'
import { marksOf, parseThreadMarks, withThreadMark, type ThreadMarksFile } from './threadMarksCore'

const defaults: AppState = {
  projects: [],
  selectedProjectId: null,
  settings: {
    computerUse: false,
    claudePath: '',
    orchestratorEffort: 'high',
    // Marks current profiles even if saved before any model catalog is available.
    // Their default effort must not look like a legacy explicit choice on reload.
    accountOrchestrators: {},
    replyDetail: DEFAULT_REPLY_DETAIL,
    projectsRoot: process.platform === 'win32' ? 'C:\\VibeArea' : path.join(os.homedir(), 'VibeArea')
  }
}

let state: AppState | null = null
// How settings.json was read at start-up: as saved ('file'), or from an older copy after it couldn't be read
// ('last-good', 'temp') or not at all ('none'). The keys-folder grants' own record (keyGrantRecordCore.ts) puts back
// what such a rollback lost.
let loadInfo: { from: 'file' | 'last-good' | 'temp' | 'none'; copySavedAt?: number } | null = null
export function stateLoadInfo(): { from: 'file' | 'last-good' | 'temp' | 'none'; copySavedAt?: number } | null {
  getState()
  return loadInfo
}

function filePath(): string {
  return path.join(app.getPath('userData'), 'settings.json')
}

// What happened to settings.json when it was loaded (stateFileCore.ts): one JSON line per event in
// logs/settings-recovery.log, and on the console. Logging must never be the thing that fails.
// Also used by the thread histories (activity.ts, activityFileCore.ts).
export function logStateEvent(kind: string, data: Record<string, unknown>): void {
  const line = JSON.stringify({ at: new Date().toISOString(), kind, ...data })
  console.warn(`[settings] ${line}`)
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'settings-recovery.log'), `${line}\n`)
  } catch {
    // Not written; the console line stays.
  }
}

export function getState(): AppState {
  if (!state) {
    try {
      // A damaged file is set aside and logged, and the last good copy loaded
      // instead; the defaults only when there is no good copy at all (stateFileCore.ts).
      const loaded = loadStateFile<AppState>(filePath(), { log: logStateEvent })
      loadInfo = { from: loaded.from, ...(typeof loaded.copySavedAt === 'number' ? { copySavedAt: loaded.copySavedAt } : {}) }
      if (!loaded.saved) throw new Error('no settings')
      // Paths saved before the data folder's rename (VibeDeck -> Evani.App) are
      // read as pointing into the folder now in use. Nothing is rewritten for
      // this (the old path is also a link to the new folder, so either works).
      const appData = app.getPath('appData')
      const saved = resolveLegacyDataPaths(loaded.saved, { appData, active: pickDataFolder(appData) })
      migrateSavedOrchestratorDefaults(saved.settings)
      state ={ ...defaults, ...saved, settings: { ...defaults.settings, ...saved.settings } }
      // Reply detail: missing (saved before the setting existed) or invalid becomes the default, Brief.
      state!.settings.replyDetail = replyDetailOf(state!.settings)
      // Preferred Evani Cloud media models: none before they existed; unknown keys and odd ids are dropped.
      if (state!.settings.cloudMediaPreferred !== undefined) state!.settings.cloudMediaPreferred = cloudMediaPreferredOf(state!.settings.cloudMediaPreferred)
      // Evani.App uses the Claude Code CLI only: a saved path into a desktop app's folders is dropped (cliOnlyCore.ts).
      state!.settings.claudePath = cliSetting(state!.settings.claudePath)
      // Project goals are optional: none before they existed; a broken or empty one is dropped.
      migrateProjectGoals(state!.projects)
    } catch {
      // A damaged file was already moved aside by loadStateFile. One that loaded
      // but couldn't be taken in (an odd shape) is still copied aside first: the
      // next save would otherwise replace every project with the defaults.
      keepUnreadableCopy(filePath())
      loadInfo = { from: 'none' }
      state = structuredClone(defaults)
    }
    migrateModelSettings(state!.settings)
    // The old always-on OpenAI daily credit ceiling becomes an optional switch, off (dailyCreditLimits.ts; the owner,
    // 3 Dec 2026: "remove the credit limit"); his figure is kept for when he switches it on.
    migrateDailyCreditLimits(state!.settings)
    state!.projects.forEach(migrateChatOrchestrator)
    state!.settings.qqRounds = qqRoundsOf(state!.settings.qqRounds)
    // EVANI AI is a project of her own (src/shared/assistant.ts): added once, at the end; never changed here.
    ensureAssistantIn(state!.projects, state!.settings.projectsRoot, path.join)
    // Project groups (src/shared/projectGroups.ts): none in older settings; malformed ones and missing projects dropped.
    if (state!.projectGroups !== undefined) state!.projectGroups = parseGroups(state!.projectGroups, userProjects(state!.projects).map((p) => p.id))
    if (state!.projectOrder !== undefined) state!.projectOrder = parseOrder(state!.projectOrder, userProjects(state!.projects).map((p) => p.id))
    // The project last switched to is saved by itself (switchProject, below): newer than the settings file, it wins.
    try {
      let settingsAt = 0
      try {
        settingsAt = fs.statSync(filePath()).mtimeMs
      } catch {
        // No settings file yet.
      }
      applySavedSelection(state!, parseSavedSelection(fs.readFileSync(selectionFile(), 'utf8')), settingsAt)
    } catch {
      // No switch saved since the settings were.
    }
  }
  return state!
}

// ---- Which project is on screen (userData/selection.json) ----
// A switch changes the state in memory and saves the choice in a small file of its own, in the background: it never
// rewrites the settings file (megabytes, flushed to the disk, on the main thread: 196 ms inside a 2.1 s stall in the
// health log of 16 Nov 2026) and never waits for the drive. One write at a time, always the newest choice
// (saveQueueCore.ts). The next save of the settings has the choice in it anyway; at the next start the newer of
// the two wins (src/shared/projectSwitch.ts applySavedSelection).
const selectionFile = (): string => path.join(app.getPath('userData'), 'selection.json')
let selectionAt = 0
const selectionSaves = createSaveQueue<'selection'>({
  snapshot: () => savedSelectionText(getState().selectedProjectId ?? '', selectionAt),
  write: (_key, text) => writeFileAtomic(selectionFile(), text),
  onError: (_key, e, failures) => {
    if (failures === 1) logStateEvent('selection-save-failed', { error: String((e as Error)?.message ?? e).slice(0, 200) })
  }
})

// The project `id` on screen (its orchestrator chat), and the one Evani.App starts with next time.
export function switchProject(id: string): AppState {
  const s = getState()
  if (!s.projects.some((p) => p.id === id)) throw new Error('Unknown project')
  if (s.selectedProjectId !== id || s.lastActiveProjectId !== id || s.selectedWebChatId) {
    s.selectedProjectId = id
    s.lastActiveProjectId = id
    s.selectedWebChatId = null // a project opens on its orchestrator (local chat)
    selectionAt = Date.now()
    selectionSaves.request('selection')
  }
  return s
}

// ---- Saving the settings (userData/settings.json) without holding the app ----
// Each change is in memory at once; the file is written on the app's save thread (saveThreadCore.ts), through a
// temporary file flushed to the disk and a rename, never half written. A burst of changes in one turn is one save
// (the JSON is made when the write starts, so it is always the newest), and while a write is under way only "save
// again" waits behind it (saveQueueCore.ts). Quitting (flushState: before-quit, and the process's exit for app.exit)
// writes the newest copy and waits for it; from then on every change is written straight away.
// Why (21 Nov 2026, scripts/load-stall-check.mjs): every Claude placement saved the 3.7 MB file on the main thread,
// flushed to the disk: 0.5-4.6 s stalls, the main thread held half the time under the owner's everyday load.
let settingsQueued = false
let settingsQuitting = false
let settingsSwept = false
const settingsText = (): string => JSON.stringify(getState(), null, 2)
const settingsSaves = createSaveQueue<'settings'>({
  snapshot: () => settingsText(),
  write: (_key, text) => {
    if (!settingsSwept) {
      settingsSwept = true
      sweepStaleTemps(filePath()) // a crash's leftover temporary files (atomicWriteCore.ts)
    }
    return saveThread().write(filePath(), text, { durable: true }).done.then((r) => {
      if (!r.ok) throw Object.assign(new Error(r.error ?? 'not saved'), r.code ? { code: r.code } : {})
      return true
    })
  },
  onError: (_key, e, failures) => {
    if (failures === 1 || failures % 10 === 0) logStateEvent('settings-save-failed', { failures, error: String((e as Error)?.message ?? e).slice(0, 200) })
  },
  onLate: (_key, late) => logStateEvent('settings-save-late', { behindMs: late.ms, failures: late.failures, writing: late.writing, ...(late.error ? { error: late.error } : {}) }),
  onCaughtUp: (_key, { lateMs }) => logStateEvent('settings-save-caught-up', { lateMs })
})
const settingsLateCheck = setInterval(() => settingsSaves.check(), 10_000)
settingsLateCheck.unref?.()

function saveState(): void {
  if (settingsQuitting) {
    writeStateNow(QUIT_SAVE_MS)
    return
  }
  if (settingsQueued) return
  settingsQueued = true
  // After this turn: every change made in it is in the one save.
  setImmediate(() => {
    if (!settingsQueued) return // flushState wrote it meanwhile
    settingsQueued = false
    settingsSaves.request('settings')
  })
}

// The newest settings written now, behind any write under way (so it lands last), waited for at most `limitMs`:
// a drive that holds it can't hold the quit for long. Returns what happened ('written' also when nothing waited).
function writeStateNow(limitMs: number): 'written' | 'failed' | 'timeout' {
  settingsQueued = false
  settingsSaves.settled('settings')
  const thread = saveThread()
  const w = thread.write(filePath(), settingsText(), { durable: true })
  const r = thread.waitSync(w.id, limitMs)
  if (r !== 'written') logStateEvent(r === 'timeout' ? 'settings-save-quit-timeout' : 'settings-save-quit-failed', { waitedMs: limitMs })
  return r
}

// Write any settings change not yet on disk and wait for it (quitting, or a test that reads the file). `quitting`:
// every later change is written straight away too. Nothing waiting: nothing is written.
export function flushState(opts: { limitMs?: number; quitting?: boolean } = {}): 'written' | 'failed' | 'timeout' {
  if (opts.quitting) settingsQuitting = true
  if (!state || (!settingsQueued && !settingsSaves.busy().length)) return 'written'
  return writeStateNow(opts.limitMs ?? QUIT_SAVE_MS)
}
// app.exit (an update's quit, a crash's restart) skips before-quit: the newest settings still reach the disk.
process.on('exit', () => {
  try { flushState({ limitMs: 2_000, quitting: true }) } catch { /* best effort while exiting */ }
})

// How far behind the settings file is (null: up to date). For the health log and tests.
export function settingsSaveBehind(): { ms: number; failures: number } | null {
  const b = settingsSaves.behind('settings')
  if (b) return { ms: b.ms, failures: b.failures }
  return settingsQueued ? { ms: 0, failures: 0 } : null
}

// Change the state in place; it is saved straight after (saveState).
export function updateState(change: (s: AppState) => void): AppState {
  const s = getState()
  change(s)
  holdOffModelRuns(togglesOf(s.settings))
  // A removed project leaves its group (the group stays; the project's folder is never touched).
  if (s.projectGroups?.length) s.projectGroups = parseGroups(s.projectGroups, userProjects(s.projects).map((p) => p.id))
  if (s.projectOrder?.length) s.projectOrder = parseOrder(s.projectOrder, userProjects(s.projects).map((p) => p.id))
  saveState()
  return s
}

// Remember which Claude Code conversation is the project's orchestrator.
export function setProjectSession(projectId: string, sessionId: string): void {
  const project = getState().projects.find((p) => p.id === projectId)
  if (project && sessionId && project.sessionId !== sessionId) {
    updateState((s) => {
      const p = s.projects.find((x) => x.id === projectId)
      if (p) p.sessionId = sessionId
    })
  }
}

export function setProjectPermissionMode(projectId: string, mode: PermissionModeName): void {
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (p) p.permissionMode = mode
  })
}

// CEO mode (OWN-13, src/shared/ceoMode.ts): only the owner's own pick in the permission menu (chat.ts setPermissionMode)
// sets or clears it; it is saved with the project, so it holds across a restart. Returns whether it changed.
export function setProjectCeo(projectId: string, on: boolean, now = Date.now()): boolean {
  let changed = false
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (on && p.ceo?.on !== true) {
      p.ceo = { on: true, since: now }
      changed = true
    } else if (!on && p.ceo) {
      delete p.ceo
      changed = true
    }
  })
  return changed
}

// The claude.ai/design design system linked to a project (the Design tab); null unlinks it.
export function setProjectDesign(projectId: string, link: Project['design'] | null): void {
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (link) p.design = link
    else delete p.design
  })
}

// The project's goal (src/shared/projectGoal.ts); empty clears it. Returns the goal as saved.
export function setProjectGoal(projectId: string, goal: unknown): string {
  const clean = normalizeGoal(goal)
  updateState((s) => {
    const p = s.projects.find((x) => x.id === projectId)
    if (!p) return
    if (clean) p.goal = clean
    else delete p.goal
  })
  return clean
}

export function findProject(id: string) {
  const project = getState().projects.find((p) => p.id === id)
  if (!project) throw new Error('Unknown project')
  return project
}

// ---- Archived changes in the Git tab (userData/git-archive.json) ----
// Archiving only hides a change in Evani.App; nothing in the repo changes.
// Kept apart from settings.json because a project can archive thousands.

type GitArchive = Record<string, Record<string, ArchivedChange>> // project id -> repo path -> entry

let gitArchive: GitArchive | null = null
const gitArchiveFile = () => path.join(app.getPath('userData'), 'git-archive.json')

function loadGitArchive(): GitArchive {
  if (!gitArchive) {
    try {
      gitArchive = JSON.parse(fs.readFileSync(gitArchiveFile(), 'utf8'))
    } catch {
      gitArchive = {}
    }
  }
  return gitArchive!
}

// A copy of one project's archived changes.
export function getGitArchive(projectId: string): Record<string, ArchivedChange> {
  return { ...loadGitArchive()[projectId] }
}

// Change one project's archived changes in place, then write them to disk.
export function updateGitArchive(projectId: string, change: (entries: Record<string, ArchivedChange>) => void): void {
  const all = loadGitArchive()
  const entries = all[projectId] ?? {}
  change(entries)
  if (Object.keys(entries).length) all[projectId] = entries
  else delete all[projectId]
  writeFileAtomicSync(gitArchiveFile(), JSON.stringify(all))
}

// ---- Next steps (userData/next-steps.json, see nextsteps.ts) ----
// Each project's suggested next steps and its recent reviews.

type NextStepsFile = Record<string, NextStepsState> // project id -> its list

let nextSteps: NextStepsFile | null = null
const nextStepsFile = () => path.join(app.getPath('userData'), 'next-steps.json')

function loadNextSteps(): NextStepsFile {
  if (!nextSteps) {
    try {
      nextSteps = JSON.parse(fs.readFileSync(nextStepsFile(), 'utf8'))
    } catch {
      keepUnreadableCopy(nextStepsFile())
      nextSteps = {}
    }
  }
  return nextSteps!
}

// One project's next steps (the stored object; change it with updateNextSteps).
export function getNextSteps(projectId: string): NextStepsState {
  return loadNextSteps()[projectId] ?? { steps: [], reviews: [] }
}

// Change one project's next steps in place, then write them to disk.
export function updateNextSteps(projectId: string, change: (state: NextStepsState) => void): NextStepsState {
  const all = loadNextSteps()
  const entry = all[projectId] ?? { steps: [], reviews: [] }
  change(entry)
  all[projectId] = entry
  // `reviewing`, `reference` and `archived` (the archive's counts, nextsteps.ts) are worked out live, not stored.
  writeFileAtomicSync(nextStepsFile(), JSON.stringify(all, (key, value) => (key === 'reviewing' || key === 'reference' || key === 'archived' ? undefined : value)))
  return entry
}

// ---- Threads you've marked by hand (userData/thread-marks.json) ----
// "Verified" or "Resolved", by project id and agent id. Everything else about
// a thread's state is worked out (see threadReview.ts).

// The file's shape and its reading and writing: threadMarksCore.ts (tested without Electron).

let threadMarks: ThreadMarksFile | null = null
const threadMarksFile = () => path.join(app.getPath('userData'), 'thread-marks.json')

function loadThreadMarks(): ThreadMarksFile {
  if (!threadMarks) {
    try {
      threadMarks = parseThreadMarks(fs.readFileSync(threadMarksFile(), 'utf8'))
    } catch {
      threadMarks = {}
    }
  }
  return threadMarks!
}

// One project's marks: agent id -> mark.
export function getThreadMarks(projectId: string): Record<string, ThreadMark> {
  return marksOf(loadThreadMarks(), projectId)
}

// Set (or with null, clear) one thread's mark.
export function setThreadMark(projectId: string, agentId: string, mark: ThreadMark | null): void {
  const all = withThreadMark(loadThreadMarks(), projectId, agentId, mark, Date.now())
  writeFileAtomicSync(threadMarksFile(), JSON.stringify(all))
}

// ---- Queued and thread messages (userData/message-queue.json, see queue.ts) ----
// Messages held until the orchestrator is ready, and messages for threads.

type MessageQueueFile = Record<string, MessageQueue> // project id -> its queue

let messageQueues: MessageQueueFile | null = null
const messageQueueFile = () => path.join(app.getPath('userData'), 'message-queue.json')

function loadMessageQueues(): MessageQueueFile {
  if (!messageQueues) {
    try {
      messageQueues = JSON.parse(fs.readFileSync(messageQueueFile(), 'utf8'))
    } catch {
      keepUnreadableCopy(messageQueueFile()) // your queued messages, kept before an empty queue is saved over them
      messageQueues = {}
    }
  }
  return messageQueues!
}

// Every project's queue (the stored objects; change them with updateMessageQueue).
export function getMessageQueues(): MessageQueueFile {
  return loadMessageQueues()
}

// Change one project's queue in place, then write it to disk.
export function updateMessageQueue(projectId: string, change: (queue: MessageQueue) => void): MessageQueue {
  const all = loadMessageQueues()
  const entry = all[projectId] ?? { chat: [], threads: [] }
  change(entry)
  if (entry.chat.length || entry.threads.length || entry.skipped?.length || entry.threadNotes?.entries.length || entry.directThreads?.length) all[projectId] = entry
  else delete all[projectId]
  // `held` and `checking` are worked out live, not stored.
  writeFileAtomicSync(messageQueueFile(), JSON.stringify(all, (key, value) => (key === 'held' || key === 'checking' ? undefined : value)))
  return entry
}

// ---- Schedules (userData/schedules.json, see scheduler.ts) ----
// Each schedule and its run history.

const schedulesFile = () => path.join(app.getPath('userData'), 'schedules.json')

export function loadSchedules(): SchedulesFile {
  try {
    return JSON.parse(fs.readFileSync(schedulesFile(), 'utf8'))
  } catch {
    return { version: 1, schedules: [], runs: {} }
  }
}

// Write then rename, so a half-written file is never read.
export function saveSchedules(file: SchedulesFile): void {
  // The rename is retried for a moment when Windows' scanner holds the file.
  writeFileAtomicSync(schedulesFile(), JSON.stringify(file))
}

// ---- The Viewer tab (userData/viewer.json, see viewer.ts) ----
// Each project's asset reviews (by path, with the content hash each decision
// was made on, and the full history) and its Viewer settings: budgets, the
// Live scene page and saved live views.

type ViewerFile = Record<string, ViewerProjectData> // project id -> its data

let viewerData: ViewerFile | null = null
const viewerFile = () => path.join(app.getPath('userData'), 'viewer.json')

function loadViewerData(): ViewerFile {
  if (!viewerData) {
    try {
      viewerData = JSON.parse(fs.readFileSync(viewerFile(), 'utf8'))
    } catch {
      viewerData = {}
    }
  }
  return viewerData!
}

function withDefaults(entry: Partial<ViewerProjectData> | undefined): ViewerProjectData {
  const settings = { ...DEFAULT_VIEWER_SETTINGS, ...entry?.settings }
  settings.thresholds = { ...DEFAULT_VIEWER_SETTINGS.thresholds, ...entry?.settings?.thresholds }
  return { settings, reviews: entry?.reviews ?? {} }
}

// One project's Viewer data (the stored object; change it with updateViewerData).
export function getViewerData(projectId: string): ViewerProjectData {
  const all = loadViewerData()
  return (all[projectId] = withDefaults(all[projectId]))
}

// Change one project's Viewer data in place, then write it to disk. Approvals
// matter, so it's written to a temporary file first and then swapped in.
export function updateViewerData(projectId: string, change: (data: ViewerProjectData) => void): ViewerProjectData {
  const all = loadViewerData()
  const entry = withDefaults(all[projectId])
  change(entry)
  all[projectId] = entry
  writeFileAtomicSync(viewerFile(), JSON.stringify(all))
  return entry
}

// ---- "Needs you" requests (userData/ask-user.json, see askUserCore.ts) ----
// Questions threads and orchestrators asked you with ask_user: pending,
// answered or dismissed. Written then renamed, so a half-written file is never read.

const askFile = () => path.join(app.getPath('userData'), 'ask-user.json')

export function loadAskRequests(): import('../shared/askUser').AskRequest[] {
  try {
    const saved = JSON.parse(fs.readFileSync(askFile(), 'utf8'))
    return Array.isArray(saved?.requests) ? saved.requests : []
  } catch {
    return []
  }
}

export function saveAskRequests(requests: import('../shared/askUser').AskRequest[]): void {
  writeFileAtomicSync(askFile(), JSON.stringify({ version: 1, requests }))
}

// ---- "Send to <project>" offers (userData/handoffs.json, see handoffCore.ts) ----
// The cards orchestrators offered with offer_handoff: offered, sent or dismissed,
// with your pictures while still offered. Written then renamed, like ask-user.json.

const handoffFile = () => path.join(app.getPath('userData'), 'handoffs.json')

export function loadHandoffs(): import('./handoffCore').StoredOffer[] {
  try {
    const saved = JSON.parse(fs.readFileSync(handoffFile(), 'utf8'))
    return Array.isArray(saved?.offers) ? saved.offers : []
  } catch {
    return []
  }
}

export function saveHandoffs(offers: import('./handoffCore').StoredOffer[]): void {
  writeFileAtomicSync(handoffFile(), JSON.stringify({ version: 1, offers }))
}
