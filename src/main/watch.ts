// Watching an agent at work (src/shared/watch.ts): while a thread drives Chrome,
// Blender or a desktop app, the window shows "Open" beside its line, and Open
// shows a live, watch-only view of that window (WatchPanel.tsx).
//
// Event-driven, no model calls and no polling: the hooks every orchestrator
// and worker already report (activity.ts) say who called which tool; a turn
// or thread ending (Stop, SubagentStop, a thread you stopped, the turn's end)
// ends its targets at once, and one timer ends the ones idle for WATCH_IDLE_MS.
//
// Seeing the window. Electron lists the windows (titles and ids only, no
// pictures: thumbnailSize 0) once when a panel opens; watchCore.ts picks one.
// The window's page then captures just that window as a small video stream,
// a few frames a second, scaled down (navigator.mediaDevices with the source
// id). Capturing never focuses, raises, resizes or clicks the window, and
// nothing in the panel can be clicked through to it. The page may capture
// video only just after asking here for a source (watchGrant.ts, used by
// voice.ts's permission handlers), and only from Evani.App's own window.
//
//   watch:targets   (to the window) what's being driven now, newest first
//
// The PC button's rows: one PowerShell look at those programs' main windows
// (Get-Process, cached 10 s) when its list is open, never in the background.

import { desktopCapturer, ipcMain, type WebContents } from 'electron'
import { execFile } from 'node:child_process'
import path from 'node:path'
import type { ProcWatch, WatchSource, WatchTarget } from '../shared/watch'
import { notFoundWords, WATCH_WORDS } from '../shared/watch'
import { getActivity, handleHook, onActivityChange, onHookEvent } from './activity'
import { onTurnEnd } from './chat'
import { getChromeActivity } from './chrome'
import { fromOwnWindow, headless, NOT_OWN_WINDOW, registeredChannels } from './health'
import { getState } from './store'
import { armWatchCapture } from './watchGrant'
import { createWatchTracker, handleOfSource, parseProcWindows, pickWindow, procWatch, procWindowsScript, sourceIdOf, type ProcLike, type ProcWindowFact, type WindowSource } from './watchCore'

const PUSH_GAP_MS = 150
const PROC_CACHE_MS = 10_000
const PROC_TIMEOUT_MS = 8000

// Test instances (headless, VIBEDECK_CHAT_TEST=1) may only ever show windows their own test opened.
const testing = headless && process.env.VIBEDECK_CHAT_TEST === '1'
const testWindows = new Set<number>()
const allowedInTest = (hwnd: number | null) => !testing || (hwnd !== null && testWindows.has(hwnd))

const tracker = createWatchTracker()
let ui: WebContents | null = null

// ---- Telling the window ----

let pushTimer: NodeJS.Timeout | null = null
let lastPushed = ''
function changed(): void {
  schedule()
  if (pushTimer) return
  pushTimer = setTimeout(() => {
    pushTimer = null
    const list = tracker.list()
    const text = JSON.stringify(list)
    if (text === lastPushed || !ui || ui.isDestroyed()) return
    lastPushed = text
    ui.send('watch:targets', list)
  }, PUSH_GAP_MS)
}

// One timer, for the next target to go idle.
let idleTimer: NodeJS.Timeout | null = null
function schedule(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  const wait = tracker.nextExpiry()
  if (wait === null) return
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (tracker.sweep()) changed()
    else schedule()
  }, wait + 50)
  idleTimer.unref?.()
}

// ---- Who is driving what (the hooks) ----

function threadName(projectId: string, agentId: string): string {
  if (agentId === 'orchestrator') return 'Orchestrator'
  return getActivity(projectId).runs.find((r) => r.id === agentId)?.task || 'A worker'
}

onHookEvent((project, event, _activity, input) => {
  const agentId: string = input?.agent_id || 'orchestrator'
  if (event === 'PreToolUse') {
    const moved = tracker.call({
      projectId: project.id,
      projectName: project.name,
      agentId,
      thread: threadName(project.id, agentId),
      toolName: String(input?.tool_name ?? ''),
      toolUseId: typeof input?.tool_use_id === 'string' ? input.tool_use_id : undefined,
      input: input?.tool_input
    })
    if (moved) changed()
    else schedule()
  } else if (event === 'Stop') {
    if (tracker.endAgent(project.id, 'orchestrator')) changed()
  } else if (event === 'SubagentStop' && input?.agent_id) {
    if (tracker.endAgent(project.id, String(input.agent_id))) changed()
  }
})

// The orchestrator's turn ended any way (done, error, you pressed Stop).
onTurnEnd((projectId) => {
  if (tracker.endAgent(projectId, 'orchestrator')) changed()
})

// A thread you stopped ends without a SubagentStop.
onActivityChange((projectId, a) => {
  const running = (agentId: string) => a.runs.some((r) => r.id === agentId && !r.endedAt)
  if (tracker.endedWorkers(projectId, running)) changed()
}, 'watch')

// ---- Finding the window ----

async function windowList(): Promise<WindowSource[]> {
  const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false })
  return sources.map((s) => ({ id: s.id, name: s.name }))
}

async function sourceFor(target: WatchTarget): Promise<WatchSource> {
  const sources = await windowList().catch(() => [] as WindowSource[])
  const only = (s: WindowSource) => allowedInTest(handleOfSource(s.id))
  if (target.kind === 'desktop') {
    // Desktop control names its window exactly: that one, even if Electron's list leaves it out.
    const hwnd = target.windowId ?? 0
    if (!hwnd || !allowedInTest(hwnd)) return { ok: false, message: notFoundWords('desktop') }
    const listed = pickWindow('desktop', sources, { windowId: hwnd, only })
    return { ok: true, sourceId: listed?.id ?? sourceIdOf(hwnd), title: listed?.name || 'The app' }
  }
  const tabTitles =
    target.kind === 'chrome'
      ? getChromeActivity()
          .tabs.filter((t) => t.projectId === target.projectId && t.agentId === target.agentId && t.title)
          .map((t) => t.title!)
      : []
  const hit = pickWindow(target.kind, sources, { tabTitles, only })
  return hit ? { ok: true, sourceId: hit.id, title: hit.name } : { ok: false, message: notFoundWords(target.kind) }
}

// ---- The PC button's rows ----

const powershell = () => path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const procCache = new Map<number, { at: number; fact: ProcWindowFact }>()

function lookProcs(pids: number[]): Promise<Map<number, ProcWindowFact>> {
  const script = procWindowsScript(pids)
  if (!script || process.platform !== 'win32') return Promise.resolve(new Map())
  return new Promise((resolve) => {
    execFile(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, timeout: PROC_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) =>
      resolve(err && !stdout ? new Map() : parseProcWindows(String(stdout)))
    )
  })
}

async function procFacts(pids: number[]): Promise<Map<number, ProcWindowFact>> {
  const now = Date.now()
  const want = [...new Set(pids)].filter((p) => (procCache.get(p)?.at ?? 0) <= now - PROC_CACHE_MS)
  if (want.length) {
    const found = await lookProcs(want)
    for (const pid of want) procCache.set(pid, { at: now, fact: found.get(pid) ?? { pid, hwnd: 0, title: '' } })
  }
  for (const [pid, c] of procCache) if (c.at < now - 5 * PROC_CACHE_MS) procCache.delete(pid)
  const out = new Map<number, ProcWindowFact>()
  for (const pid of pids) {
    const f = procCache.get(pid)?.fact
    if (f) out.set(pid, testing && !testWindows.has(f.hwnd) ? { ...f, hwnd: 0 } : f)
  }
  return out
}

// ---- The window's requests ----

function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    return fn(event, ...args)
  })
  registeredChannels.add(channel)
}

handle('watch:list', (event): WatchTarget[] => {
  ui = event.sender
  return tracker.list()
})

// A target's window, ready to capture (or plainly why not).
handle('watch:source', async (event, targetId: string): Promise<WatchSource> => {
  const target = tracker.get(String(targetId))
  if (!target) return { ok: false, message: WATCH_WORDS.ended }
  const r = await sourceFor(target)
  if (r.ok) armWatchCapture(event.sender)
  return r
})

// The PC button's rows: which have a window to watch, and which plainly have none.
handle('watch:procs', async (_event, items: ProcLike[]): Promise<Record<number, ProcWatch>> => {
  const list = (Array.isArray(items) ? items : []).slice(0, 60).filter((i) => Number.isInteger(i?.pid) && i.pid > 0)
  const facts = await procFacts(list.map((i) => i.pid))
  const out: Record<number, ProcWatch> = {}
  for (const i of list) {
    const w = procWatch({ pid: i.pid, kind: String(i.kind), label: String(i.label ?? ''), detail: String(i.detail ?? '') }, facts)
    if (w) out[i.pid] = w
  }
  return out
})

handle('watch:procSource', async (event, pid: number, label: string): Promise<WatchSource> => {
  const facts = await procFacts([Number(pid)])
  const f = facts.get(Number(pid))
  if (!f || !f.hwnd || !allowedInTest(f.hwnd)) return { ok: false, message: `Can't find a window for ${String(label || 'it')} to watch. It may have closed.` }
  armWatchCapture(event.sender)
  return { ok: true, sourceId: sourceIdOf(f.hwnd), title: f.title || String(label || 'Its window') }
})

export const watchTargets = (): WatchTarget[] => tracker.list()

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1): scripts/watch-ui-check.mjs ----
// Hook events go through activity.ts like real ones; only windows the test itself
// opened (allowWindow) can ever be shown.
if (testing) {
  ;(globalThis as any).__vibedeckWatchTest = {
    allowWindow(hwnd: number): void {
      testWindows.add(Number(hwnd))
    },
    hook(projectId: string, input: any): void {
      const project = getState().projects.find((p) => p.id === projectId)
      if (!project) throw new Error('no such project')
      handleHook(project, input)
    },
    list: () => tracker.list()
  }
}
