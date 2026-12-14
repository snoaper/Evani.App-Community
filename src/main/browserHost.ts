// The browser host: the Browser tab's pages in a process of their own.
//
// Evani.App starts it (browserHostClient.ts) from the same electron.exe with
// this script and its own profile folder, so it has its own GPU process: a page
// that keeps the GPU busy (a game compiling its shaders) can only stall this
// process's drawing, never Evani.App's chat. The pages are the same locked-down
// views as ever (browserPages.ts), in the same session as before (the Browser
// tab's storage in Evani.App's profile, so your logins carry over); only one
// process ever opens it.
//
// Its window. One borderless window, drawn exactly over the Browser tab:
// Evani.App says where (screen pixels) and which project's page shows ('place').
// It's a tool window (no taskbar button, not in Alt+Tab), never minimised or
// resized by you, and sits just above Evani.App's window in the z-order
// (moveAbove: Evani.App's own popups and other apps stay above it). It is not
// owned by Evani.App's window on purpose: an owned window across processes ties
// both apps' input together, so one stuck process could hang the other.
//
// Talking to Evani.App: only the IPC channel it was started with (process.send /
// 'message'), every message checked with zod both ways (browserHostCore.ts).
// When Evani.App goes (the channel closes), the host quits at once.
//
// Test instances (headless): the window can't take focus or the mouse, and is
// never shown where it would touch a display.

import { app, BaseWindow, screen, session as sessions, type Session } from 'electron'
import os from 'node:os'
import path from 'node:path'
import { createPages, type Pages } from './browserPages'
import { cpuScale, pageLoadFrom, parseHostCommand, touchesDisplay, type HostCommand, type HostEvent, type Rect } from './browserHostCore'

app.setName('Evani.App Browser')

let win: BaseWindow | null = null
let pages: Pages | null = null
let owner = '' // Evani.App's window, as a media source id ("window:<hwnd>:0")
let partitionPath = ''
let headless = false
let pagesSession: Session | null = null
let shown: string | null = null // the project whose page is on screen
let shownView: Rect | null = null // where it goes in the window
let quitting = false
const early: HostCommand[] = [] // commands that came before the app was ready

const metrics = () =>
  app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, cpu: Math.round(m.cpu.percentCPUUsage * 10) / 10, mb: Math.round(m.memory.workingSetSize / 1024) }))

function send(event: HostEvent): void {
  try {
    process.send?.(event)
  } catch {
    // Evani.App went: 'disconnect' quits.
  }
}

const log = (text: string) => send({ type: 'log', text: text.slice(0, 4000) })

function quit(): void {
  if (quitting) return
  quitting = true
  // A Monitor that's on saves its packet first (at most 3 s).
  const saved = pages ? Promise.race([pages.stopMonitors(), new Promise((r) => setTimeout(r, 3000))]) : Promise.resolve()
  void saved.finally(() => {
    try {
      pages?.closeAll()
    } catch {
      // Going anyway.
    }
    app.exit(0)
  })
}

process.on('disconnect', quit)
process.on('uncaughtException', (e) => log(`uncaught: ${e?.stack ?? e}`))
process.on('unhandledRejection', (e) => log(`unhandled rejection: ${String((e as Error)?.stack ?? e)}`))

function createWindow(): BaseWindow {
  const w = new BaseWindow({
    show: false,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    type: 'toolbar', // a tool window: not in Alt+Tab
    title: 'Evani.App Browser',
    backgroundColor: '#ffffff',
    focusable: !headless,
    width: 400,
    height: 300
  })
  if (headless) w.setIgnoreMouseEvents(true)
  // Alt+F4 in the page closes Evani.App's window, as it did when the page was part of it.
  w.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    send({ type: 'closeWindow' })
  })
  return w
}

function ensurePages(): Pages {
  if (pages) return pages
  if (!win || win.isDestroyed()) win = createWindow()
  pages = createPages({
    window: () => win,
    session: () => (pagesSession ??= sessions.fromPath(partitionPath)),
    preload: path.join(__dirname, '../preload/browserGuest.js'),
    headless,
    state: (message) => send({ type: 'state', projectId: message.projectId, page: message.page }),
    ui: (message) => {
      const { projectId, ...event } = message
      send({ type: 'ui', projectId, event })
    },
    // Step back so Evani.App's window (just below this one) takes the keyboard.
    focusWindow: () => {
      if (win && !win.isDestroyed() && win.isFocused()) win.blur()
      send({ type: 'focusWindow' })
    },
    fullscreen: (projectId, on) => send({ type: 'fullscreen', projectId, on }),
    downloaded: (file) => send({ type: 'downloaded', file }),
    // Full screen is Evani.App's window's job: this window only follows it
    // (and so never jumps to cover a screen by itself).
    fixedWindow: true
  })
  return pages
}

// Where the window goes and which page shows in it.
function place(projectId: string | null, at: Rect | null, view: Rect | null): void {
  const p = ensurePages()
  shown = at && view ? projectId : null
  shownView = shown ? view : null
  for (const id of p.projects()) p.place(id, id === shown ? view : null)
  if (!win || win.isDestroyed()) return
  if (!at || !shown) {
    if (win.isVisible()) win.hide()
    return
  }
  if (headless && touchesDisplay(at, screen.getAllDisplays().map((d) => d.bounds))) {
    // A test instance's window must never be on a screen.
    if (win.isVisible()) win.hide()
    log(`refused to show the test window on a display at ${JSON.stringify(at)}`)
    return
  }
  const now = win.getBounds()
  if (now.x !== at.x || now.y !== at.y || now.width !== at.width || now.height !== at.height) win.setBounds(at)
  if (!win.isVisible()) {
    win.showInactive()
    raise()
  }
}

function raise(): void {
  if (!win || win.isDestroyed() || !win.isVisible() || !owner) return
  try {
    win.moveAbove(owner)
  } catch (e) {
    log(`moveAbove failed: ${(e as Error).message}`)
  }
}

async function handle(c: HostCommand): Promise<void> {
  if (c.type === 'init') {
    owner = c.owner
    partitionPath = c.partitionPath
    headless = c.headless
    return
  }
  if (c.type === 'quit') return quit()
  if (c.type === 'metrics') return send({ type: 'metrics', requestId: c.requestId, metrics: metrics() })
  // How heavy a page is: its own process and this host's GPU process.
  if (c.type === 'load') return send({ type: 'load', requestId: c.requestId, load: pageLoadFrom(metrics(), pages?.rendererPid(c.projectId) ?? null, cpuScale(process.platform, os.cpus().length)) })
  // The axe: the page's process ends now; Evani.App ends this whole host if
  // this answer doesn't come quickly.
  if (c.type === 'kill') {
    try {
      pages?.kill(c.projectId)
    } finally {
      send({ type: 'killed', requestId: c.requestId })
    }
    return
  }
  // "Free my mouse" or Evani.App minimised: every page lets go of the mouse.
  if (c.type === 'freeMouse') return void pages?.freeMouse(c.why)
  if (c.type === 'raise') return raise()
  if (c.type === 'place') return place(c.projectId, c.window, c.view)
  if (!partitionPath) return log(`'${c.type}' before 'init'`)
  const p = ensurePages()
  switch (c.type) {
    case 'navigate':
      try {
        p.navigate(c.projectId, c.url)
        // A page that wasn't there yet (e.g. after the host restarted): show it if it's the one on screen.
        if (c.projectId === shown) p.place(c.projectId, shownView)
      } catch (e) {
        send({ type: 'ui', projectId: c.projectId, event: { type: 'blocked', text: (e as Error).message } })
      }
      return
    case 'go':
      return p.go(c.projectId, c.action)
    case 'mode':
      return p.setMode(c.projectId, c.mode)
    case 'marks':
      return p.setMarks(c.projectId, c.ids)
    case 'reveal':
      return p.reveal(c.projectId, c.id)
    case 'viewport':
      return p.setViewport(c.projectId, c.viewport)
    case 'close':
      return p.close(c.projectId)
    case 'capture': {
      const capture = await p.capture(c.projectId).catch(() => null)
      return send({ type: 'captured', requestId: c.requestId, capture })
    }
    case 'agent': {
      // A browser_* tool request (browserAgent.ts): the answer is already cut to size there.
      const result = await p.agent(c.projectId, c.op).catch((e: Error) => ({ text: e?.message || 'It failed.', isError: true }))
      return send({ type: 'agentDone', requestId: c.requestId, result: { text: result.text.slice(0, 200_000), ...(result.isError ? { isError: true } : {}) } })
    }
    case 'monitor':
      await p.monitor(c.projectId, { on: c.on, deep: c.deep, root: c.root })
      return
  }
}

process.on('message', (raw) => {
  const command = parseHostCommand(raw)
  if (!command) return log('dropped a message that failed the check')
  if (!app.isReady() && command.type !== 'init' && command.type !== 'quit') {
    early.push(command)
    return
  }
  handle(command).catch((e) => log(`${command.type}: ${(e as Error)?.stack ?? e}`))
})

// Never a second window or a dock/taskbar presence of its own.
app.on('window-all-closed', () => {
  // Keep running: Evani.App decides when the host goes.
})

app.whenReady().then(() => {
  // Started by hand, without Evani.App: nothing to do.
  if (!process.send) return app.exit(0)
  for (const c of early.splice(0)) handle(c).catch((e) => log(`${c.type}: ${(e as Error)?.stack ?? e}`))
  send({ type: 'ready', pid: process.pid })
})
