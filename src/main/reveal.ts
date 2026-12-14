// Unhide a hidden test browser (src/shared/reveal.ts says what it is; the pure
// parts are revealCore.ts). Asked for only while the PC list or the Browser tab
// shows a project's test browser; nothing here polls.
//
//   reveal:look       which of these test browsers are hidden, and how each can be shown
//   reveal:askInfo    no window at all: who to ask to show it, and whether they are mid-turn
//   reveal:show       a hidden window: shown on the main screen without activating it
//   reveal:hide       put it back exactly as it was (or stop its live view)
//   reveal:liveStart  a headless one with a debugging port: a watch-only live view of
//   reveal:liveStop   its page (CDP Page.startScreencast; frames go to the window as
//                     reveal:frame). Never Input.*, never navigates, never changes it.
//   reveal:liveSize   the panel was sized: pictures at about its size
//   reveal:changed    (to the window) what's shown changed
//
// Only test browsers a project started (the process manager's browser rows, with
// a test browser's command line), never your own browser. Test instances
// (headless) may only touch the processes their test allowed.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ipcMain, type WebContents } from 'electron'
import { isJpegBase64, REVEAL_WORDS, sanitizeLiveBox, type LiveBox, type RevealFrame, type RevealInfo, type RevealResult } from '../shared/reveal'
import { WATCH_FPS, WATCH_MAX } from '../shared/watch'
import { fromOwnWindow, headless, NOT_OWN_WINDOW, registeredChannels } from './health'
import { isWorking, pickRecipient, type AskInfo, type AskRun } from '../shared/unhideAsk'
import { getActivity } from './activity'
import { procView } from './procManager'
import { orchestratorBusy } from './queueControl'
import { findProject } from './store'
import { isAutomationBrowser } from './procOutsideCore'
import {
  browserFlags,
  browserSocket,
  classify,
  followPage,
  hiddenWindows,
  lookScript,
  pageSocket,
  pagesOf,
  parseActivePort,
  parseLook,
  restoreScript,
  revealPlace,
  REVEAL_CSHARP,
  shotClip,
  showScript,
  type Look,
  type PageInfo,
  type RestoreStep,
  type WinFact
} from './revealCore'

const LOOK_CACHE_MS = 5000
const PS_TIMEOUT_MS = 15_000

// Test instances: only their own processes, shown tiny.
const testPids = new Set<number>()
let testSize: { width: number; height: number } | null = null

const powershell = () => path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

function runPs(script: string): Promise<string> {
  if (!script || process.platform !== 'win32') return Promise.resolve('')
  return new Promise((resolve) => {
    execFile(
      powershell(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: PS_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, VD_REVEAL_CS: REVEAL_CSHARP } },
      (err, stdout) => resolve(err && !stdout ? '' : String(stdout))
    )
  })
}

// ---- Which processes may be touched ----

// The process manager's browser rows (test browsers a project started), by pid, with their label.
function browserRows(): Map<number, string> {
  const out = new Map<number, string>()
  if (headless) {
    for (const pid of testPids) out.set(pid, 'Test browser')
    return out
  }
  const view = procView()
  for (const item of [...view.projects.flatMap((p) => p.items), ...(view.others ?? [])]) if (item.kind === 'browser' && item.pid > 0) out.set(item.pid, item.label)
  return out
}

// A test browser by its own command line too (never your everyday browser).
function testBrowser(pid: number, cmd: string): boolean {
  if (headless) return testPids.has(pid)
  return !!cmd && !/--type=/.test(cmd) && isAutomationBrowser(cmd)
}

// ---- Looking ----

let cache: { at: number; key: string; look: Look } | null = null

// The lists' look is kept a few seconds; an action looks afresh (just its own browser) without replacing it.
// A process's command line never changes: once read, only whether it still runs is asked (much quicker).
const cmdOf = new Map<number, { cmd: string; start: string }>()

async function look(pids: number[], fresh = false): Promise<Look> {
  const key = [...pids].sort((a, b) => a - b).join(',')
  if (!fresh && cache && cache.key === key && cache.at > Date.now() - LOOK_CACHE_MS) return cache.look
  const l = parseLook(await runPs(lookScript(pids, [...cmdOf.keys()])))
  for (const pid of pids) {
    const c = l.cmds.get(pid)
    const start = l.starts.get(pid) ?? ''
    const was = cmdOf.get(pid)
    if (c === '*') {
      // Another process with a reused id: nothing is known about it until it's read afresh next time.
      if (was && was.start === start) l.cmds.set(pid, was.cmd)
      else {
        l.cmds.set(pid, '')
        cmdOf.delete(pid)
      }
    } else if (c !== undefined) cmdOf.set(pid, { cmd: c, start })
    else cmdOf.delete(pid)
  }
  if (!fresh) cache = { at: Date.now(), key, look: l }
  return l
}

// Put back: the kept look says so too (no fresh look needed to offer Unhide again).
function rememberRestored(steps: readonly RestoreStep[]): void {
  for (const w of cache?.look.windows ?? []) {
    const s = steps.find((x) => x.hwnd === w.hwnd)
    if (s) Object.assign(w, { rect: s.rect, visible: s.visible, iconic: s.iconic })
  }
}

// Its debugging port: from its command line, or (port 0) the DevToolsActivePort Chrome wrote in its profile.
function portOf(cmd: string): number | null {
  const f = browserFlags(cmd)
  if (f.port && f.port > 0) return f.port
  if (f.port === 0 && f.userDataDir) {
    try {
      return parseActivePort(fs.readFileSync(path.join(f.userDataDir, 'DevToolsActivePort'), 'utf8'))
    } catch {
      return null
    }
  }
  return null
}

async function fetchJson(url: string, ms = 2500): Promise<unknown> {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), ms)
  try {
    const r = await fetch(url, { signal: ctl.signal })
    return r.ok ? await r.json() : null
  } finally {
    clearTimeout(t)
  }
}

// Shown windows: where each was and how, to put it back exactly.
const shownWindows = new Map<number, RestoreStep[]>()
const lives = new Map<number, Live>()

function infoOf(pid: number, label: string, l: Look): RevealInfo | null {
  const cmd = l.cmds.get(pid)
  if (cmd === undefined) {
    shownWindows.delete(pid)
    return null
  }
  if (!testBrowser(pid, cmd)) return null
  if (shownWindows.has(pid)) {
    // Still there? (The test may have closed it.)
    const alive = shownWindows.get(pid)!.some((s) => l.windows.some((w) => w.hwnd === s.hwnd))
    if (alive) return { pid, how: 'window', shown: true, label, message: REVEAL_WORDS.hideTip }
    shownWindows.delete(pid)
  }
  const how = classify(pid, l, portOf(cmd))
  if (!how) return null
  const message = how === 'window' ? REVEAL_WORDS.windowTip : how === 'live' ? REVEAL_WORDS.liveTip : REVEAL_WORDS.noWindowTip
  return { pid, how, shown: how === 'live' && lives.has(pid), label, message }
}

// ---- Telling the window ----

const uis = new Set<WebContents>()
function changed(): void {
  for (const ui of uis) if (!ui.isDestroyed()) ui.send('reveal:changed')
}

// ---- Showing a window ----

async function show(pid: number): Promise<RevealResult> {
  const l = await look([pid], true)
  const cmd = l.cmds.get(pid)
  if (cmd === undefined) return { ok: false, message: REVEAL_WORDS.gone }
  if (!testBrowser(pid, cmd)) return { ok: false, message: REVEAL_WORDS.notAllowed }
  if (browserFlags(cmd).headless) return { ok: false, message: REVEAL_WORDS.noWindowNow }
  const wins: WinFact[] = hiddenWindows(pid, l)
  if (!wins.length) return { ok: false, message: REVEAL_WORDS.failed }
  const area = l.workArea ?? l.monitors[0]
  if (!area) return { ok: false, message: REVEAL_WORDS.failed }
  const before: RestoreStep[] = wins.map((w) => ({ hwnd: w.hwnd, pid, rect: w.rect, visible: w.visible, iconic: w.iconic }))
  const out = await runPs(showScript(wins.map((w, i) => ({ hwnd: w.hwnd, pid, to: revealPlace(w.rect, area, i, testSize ?? undefined) }))))
  if (!/shown/.test(out)) {
    // Put back whatever moved.
    await runPs(restoreScript(before))
    return { ok: false, message: REVEAL_WORDS.failed }
  }
  shownWindows.set(pid, before)
  changed()
  return { ok: true }
}

async function hide(pid: number): Promise<RevealResult> {
  if (lives.has(pid)) {
    stopLive(pid)
    return { ok: true }
  }
  const before = shownWindows.get(pid)
  if (!before) return { ok: true }
  shownWindows.delete(pid)
  await runPs(restoreScript(before))
  rememberRestored(before)
  changed()
  return { ok: true }
}

// ---- A live view (headless with a debugging port) ----
//
// Two sockets on the browser's debugging port: the browser's own one, only to
// hear which tabs open, change and close (Target.setDiscoverTargets), and one on
// the tab it watches (screencast frames). It follows the newest tab showing a
// real page (revealCore's followPage): tests often open their page in a new tab
// and leave a blank one behind, or close a tab and open the next.

type LiveMethod =
  | 'Page.startScreencast'
  | 'Page.stopScreencast'
  | 'Page.screencastFrameAck'
  | 'Page.captureScreenshot'
  | 'Page.getLayoutMetrics'
  | 'Target.setDiscoverTargets'
  | 'Target.getTargetInfo'

interface Live {
  pid: number
  port: number
  sender: WebContents
  browser: WebSocket | null // null: no browser socket (it watches one tab, as before)
  page: WebSocket | null
  pageId: string | null
  pages: Map<string, PageInfo>
  seq: number
  title: string
  acks: Set<NodeJS.Timeout>
  fails: Map<string, number> // tabs whose socket wouldn't stay open
  retry: NodeJS.Timeout | null
  box: LiveBox // the biggest picture wanted: about what the panel shows (liveFrameBox)
  recast: (() => void) | null // starts the screencast over at the current box
  infoAsk: number // its tab's title, asked for now and then (a title change sends no event)
  infoAt: number
}

const LIVE_UNREACHABLE = "Couldn't reach its page to show it. It may have closed."

function sendFrame(sender: WebContents, f: RevealFrame): void {
  if (!sender.isDestroyed()) sender.send('reveal:frame', f)
}

let liveIds = 100
// Only these, ever (never Input.*, never navigating or changing the page).
function cdp(ws: WebSocket | null, method: LiveMethod, params: object = {}): number {
  const id = ++liveIds
  try {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, method, params }))
  } catch {
    // It closed meanwhile: its close handler deals with it.
  }
  return id
}

function closeSocket(ws: WebSocket | null, stopCast: boolean): void {
  if (!ws) return
  if (stopCast) cdp(ws, 'Page.stopScreencast')
  ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
  try {
    ws.close()
  } catch {
    // Already closed.
  }
}

function dropPage(live: Live): void {
  for (const t of live.acks) clearTimeout(t)
  live.acks.clear()
  closeSocket(live.page, true)
  live.page = null
  live.recast = null
  live.pageId = null
}

// Stop a live view. `ended`: tell its window (the browser closed). A live view
// that a newer one already replaced is left alone (its window is the new one's).
function stopLive(pid: number, live = lives.get(pid), ended = false): void {
  if (!live || lives.get(pid) !== live) return
  lives.delete(pid)
  if (live.retry) clearTimeout(live.retry)
  live.retry = null
  dropPage(live)
  closeSocket(live.browser, false)
  live.browser = null
  if (ended) sendFrame(live.sender, { pid, ended: true })
  changed()
}

const pageTitle = (p: PageInfo | undefined) => (p ? p.title || p.url || 'its page' : 'its page')

// Watch the tab followPage picks (if it isn't already).
function follow(live: Live): void {
  if (lives.get(live.pid) !== live) return
  const id = followPage(
    live.pageId,
    [...live.pages.values()].filter((p) => (live.fails.get(p.id) ?? 0) < 3)
  )
  if (id && id === live.pageId) {
    live.title = pageTitle(live.pages.get(id))
    return
  }
  dropPage(live)
  const url = id ? pageSocket(id, live.port) : null
  if (!id || !url) {
    sendFrame(live.sender, { pid: live.pid, waiting: true })
    return
  }
  live.pageId = id
  live.title = pageTitle(live.pages.get(id))
  watchPage(live, id, url)
}

function watchPage(live: Live, id: string, url: string, onOpen?: () => void, onFail?: () => void): void {
  const ws = new WebSocket(url)
  live.page = ws
  const current = () => lives.get(live.pid) === live && live.page === ws
  let metricsId = -1
  let shotId = -1
  ws.onopen = () => {
    if (!current()) return
    live.fails.delete(id)
    const cast = () => {
      cdp(ws, 'Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: live.box.width, maxHeight: live.box.height, everyNthFrame: 1 })
      // One picture to begin with (a page that isn't animating sends no frames), scaled down like the frames.
      metricsId = cdp(ws, 'Page.getLayoutMetrics')
    }
    cast()
    // The panel was sized: the same view again at the new picture size (pending acks belong to the old one).
    live.recast = () => {
      for (const t of live.acks) clearTimeout(t)
      live.acks.clear()
      cdp(ws, 'Page.stopScreencast')
      cast()
    }
    onOpen?.()
  }
  ws.onmessage = (e) => {
    if (!current()) return
    let m: any
    try {
      m = JSON.parse(String(e.data))
    } catch {
      return
    }
    // Only a real JPEG goes to the window; anything else is just counted there.
    const frame = (data: unknown) =>
      sendFrame(live.sender, isJpegBase64(data) ? { pid: live.pid, data, title: live.title } : { pid: live.pid, bad: true, title: live.title })
    if (m.method === 'Page.screencastFrame' && m.params) {
      frame(m.params.data)
      // Acking paces it: the next frame comes only after this, a few a second.
      const sessionId = m.params.sessionId
      const t = setTimeout(() => {
        live.acks.delete(t)
        if (current()) cdp(ws, 'Page.screencastFrameAck', { sessionId })
      }, Math.round(1000 / WATCH_FPS))
      live.acks.add(t)
      if (live.browser && Date.now() - live.infoAt > 2000) {
        live.infoAt = Date.now()
        live.infoAsk = cdp(live.browser, 'Target.getTargetInfo', { targetId: id })
      }
    } else if (m.id === metricsId) {
      const clip = shotClip(m.result, live.box)
      if (clip) shotId = cdp(ws, 'Page.captureScreenshot', { format: 'jpeg', quality: 60, clip })
    } else if (m.id === shotId && m.result?.data) {
      frame(m.result.data)
    }
  }
  ws.onerror = () => {
    // onclose follows.
  }
  ws.onclose = () => {
    if (!current()) return
    for (const t of live.acks) clearTimeout(t)
    live.acks.clear()
    live.page = null
    live.pageId = null
    if (onFail) return onFail()
    // No browser socket: its one tab closed, so the live view ends.
    if (!live.browser) return stopLive(live.pid, live, true)
    // The tab closed (its targetDestroyed says so) or its socket dropped: pick again shortly.
    live.fails.set(id, (live.fails.get(id) ?? 0) + 1)
    sendFrame(live.sender, { pid: live.pid, waiting: true })
    if (live.retry) clearTimeout(live.retry)
    live.retry = setTimeout(() => {
      live.retry = null
      follow(live)
    }, 400)
  }
}

function watchBrowser(live: Live, url: string, onOpen: () => void, onFail: () => void): void {
  const ws = new WebSocket(url)
  live.browser = ws
  let opened = false
  ws.onopen = () => {
    if (lives.get(live.pid) !== live) return
    opened = true
    cdp(ws, 'Target.setDiscoverTargets', { discover: true })
    onOpen()
  }
  ws.onmessage = (e) => {
    if (lives.get(live.pid) !== live) return
    let m: any
    try {
      m = JSON.parse(String(e.data))
    } catch {
      return
    }
    const info = m.id === live.infoAsk ? m.result?.targetInfo : m.params?.targetInfo
    const tabNews = m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged' || (m.id === live.infoAsk && live.pages.has(info?.targetId))
    if (tabNews && info?.type === 'page' && typeof info.targetId === 'string') {
      const was = live.pages.get(info.targetId)
      live.pages.set(info.targetId, { id: info.targetId, url: String(info.url ?? ''), title: String(info.title ?? ''), seq: was?.seq ?? ++live.seq })
      follow(live)
    } else if (m.method === 'Target.targetDestroyed' && typeof m.params?.targetId === 'string') {
      live.pages.delete(m.params.targetId)
      live.fails.delete(m.params.targetId)
      follow(live)
    }
  }
  ws.onerror = () => {
    // onclose follows.
  }
  ws.onclose = () => {
    if (lives.get(live.pid) !== live || live.browser !== ws) return
    live.browser = null
    // The browser closed; or it never let us in, and then it watches its one tab.
    if (opened) stopLive(live.pid, live, true)
    else onFail()
  }
}

async function startLive(sender: WebContents, pid: number, box?: LiveBox | null): Promise<{ ok: true; title: string } | { ok: false; message: string }> {
  stopLive(pid)
  const l = await look([pid], true)
  const cmd = l.cmds.get(pid)
  if (cmd === undefined) return { ok: false, message: REVEAL_WORDS.gone }
  if (!testBrowser(pid, cmd)) return { ok: false, message: REVEAL_WORDS.notAllowed }
  const port = portOf(cmd)
  if (!port) return { ok: false, message: REVEAL_WORDS.noWindowNow }
  const [version, list] = await Promise.all([
    fetchJson(`http://127.0.0.1:${port}/json/version`).catch(() => null),
    fetchJson(`http://127.0.0.1:${port}/json/list`).catch(() => null)
  ])
  const browserUrl = browserSocket(version, port)
  const pages = pagesOf(list, port)
  if (!browserUrl && !pages.length) return { ok: false, message: LIVE_UNREACHABLE }
  stopLive(pid) // another start may have finished while this one looked
  const live: Live = {
    pid,
    port,
    sender,
    browser: null,
    page: null,
    pageId: null,
    pages: new Map(pages.map((p) => [p.id, p])),
    seq: pages.length,
    title: 'its page',
    acks: new Set(),
    fails: new Map(),
    retry: null,
    box: box ?? { ...WATCH_MAX },
    recast: null,
    infoAsk: -1,
    infoAt: 0
  }
  lives.set(pid, live)
  return new Promise((resolve) => {
    let settled = false
    const done = (r: { ok: true; title: string } | { ok: false; message: string }) => {
      if (settled) return
      settled = true
      if (r.ok) changed()
      else stopLive(pid, live)
      resolve(r)
    }
    // No browser socket: watch the one tab it lists (as before), ending when it closes.
    const pageOnly = () => {
      const id = followPage(null, [...live.pages.values()])
      const url = id ? pageSocket(id, port) : null
      if (!id || !url || lives.get(pid) !== live) return done({ ok: false, message: LIVE_UNREACHABLE })
      live.pageId = id
      live.title = pageTitle(live.pages.get(id))
      watchPage(
        live,
        id,
        url,
        () => done({ ok: true, title: live.title }),
        () => (settled ? stopLive(pid, live, true) : done({ ok: false, message: LIVE_UNREACHABLE }))
      )
    }
    if (!browserUrl) return pageOnly()
    watchBrowser(
      live,
      browserUrl,
      () => {
        follow(live)
        done({ ok: true, title: live.title })
      },
      pageOnly
    )
  })
}

// ---- The window's requests ----

function handle(channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!fromOwnWindow(event.sender)) throw new Error(NOT_OWN_WINDOW)
    if (!uis.has(event.sender)) {
      const ui = event.sender
      uis.add(ui)
      // The window went: forget it, and its live views stop.
      ui.once('destroyed', () => {
        uis.delete(ui)
        for (const [pid, live] of lives) if (live.sender === ui) stopLive(pid)
      })
    }
    return fn(event, ...args)
  })
  registeredChannels.add(channel)
}

const allowed = (pid: unknown): number | null => {
  const n = Number(pid)
  return Number.isInteger(n) && n > 0 && browserRows().has(n) ? n : null
}

handle('reveal:look', async (_event, pids: unknown): Promise<Record<number, RevealInfo>> => {
  const rows = browserRows()
  const list = (Array.isArray(pids) ? pids : []).map(Number).filter((p) => Number.isInteger(p) && p > 0 && rows.has(p)).slice(0, 20)
  if (!list.length) return {}
  const l = await look(list)
  const out: Record<number, RevealInfo> = {}
  for (const pid of list) {
    const info = infoOf(pid, rows.get(pid) || 'Test browser', l)
    if (info) out[pid] = info
  }
  return out
})

// Unhide on a browser with no window at all asks whoever runs it instead (shared/unhideAsk.ts):
// who that is, and whether they are mid-turn (the window then confirms before sending).
handle('reveal:askInfo', (_event, projectId: unknown, startedAt: unknown): AskInfo | null => {
  let project
  try {
    project = findProject(String(projectId ?? ''))
  } catch {
    return null
  }
  const runs: AskRun[] = getActivity(project.id).runs.map((r) => ({ id: r.id, task: r.task, startedAt: r.startedAt, endedAt: r.endedAt, paused: r.paused, reachable: !r.sessionId && r.worker !== 'app-studio' }))
  const recipient = pickRecipient(runs, Number(startedAt) || 0)
  const workersWorking = runs.filter((r) => r.reachable && isWorking(r)).length
  const busy = recipient.kind === 'thread' ? true : orchestratorBusy(project.id)
  return { projectId: project.id, projectName: project.name, recipient, busy, workersWorking }
})

handle('reveal:show', async (_event, pid: unknown): Promise<RevealResult> => {
  const p = allowed(pid)
  return p ? show(p) : { ok: false, message: REVEAL_WORDS.notAllowed }
})

handle('reveal:hide', async (_event, pid: unknown): Promise<RevealResult> => {
  const n = Number(pid)
  return Number.isInteger(n) && n > 0 ? hide(n) : { ok: true }
})

handle('reveal:liveStart', async (event, pid: unknown, box: unknown) => {
  const p = allowed(pid)
  return p ? startLive(event.sender, p, sanitizeLiveBox(box)) : { ok: false, message: REVEAL_WORDS.notAllowed }
})

// The panel was sized: pictures at about its size (only when that changed).
handle('reveal:liveSize', (event, pid: unknown, box: unknown) => {
  const live = lives.get(Number(pid))
  const b = sanitizeLiveBox(box)
  if (!live || live.sender !== event.sender || !b || (b.width === live.box.width && b.height === live.box.height)) return
  live.box = b
  live.recast?.()
})

handle('reveal:liveStop', (_event, pid: unknown) => {
  stopLive(Number(pid))
})

// ---- Test instances only (headless): scripts/unhide-ui-check.mjs ----
if (headless) {
  ;(globalThis as any).__vibedeckRevealTest = {
    allowPid(pid: number): void {
      testPids.add(Number(pid))
    },
    size(width: number, height: number): void {
      testSize = { width: Math.round(width), height: Math.round(height) }
    },
    shown: () => [...shownWindows.keys()],
    lives: () => [...lives.keys()]
  }
}
