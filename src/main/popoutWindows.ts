// Pop-out windows (src/shared/popoutWindows.ts): a project tab, or a project's chat, in a window of its own,
// opened from the tab's right-click "Open in new window". Each window runs the same page as the main window
// (the same preload, the same requests) at its own address (?popout=p1&project=…&tab=…), and keeps its own
// project: a project switch it asks for (projects:select / projects:switch) rebinds only that window, and the
// main window's selected project never changes because of it. The main window hears every change to the list
// (popout:changed) and shows the tab it came from as an empty, dotted placeholder until the window closes.
//
// index.ts makes the windows (makePopoutWindow: the preload, the secret masking, links) and tells this file
// what the main window is; everything the main window is sent, a pop-out is sent too (forwardToPopouts), apart
// from the requests only one window may act on (forwardsToPopouts).

import { BrowserWindow, screen, type WebContents } from 'electron'
import { alreadyOut, canPopOut, forwardsToPopouts, popoutBounds, popoutQuery, POPOUT_CHAT, projectsOnScreen, rebind, windowsOnProject, type PopoutInfo, type Rect } from '../shared/popoutWindows'

interface Host {
  mainWindow: () => BrowserWindow | null
  // Make the window (hidden until it has loaded) and load the page at this address.
  make: (bounds: Rect, query: Record<string, string>) => BrowserWindow
  projectExists: (id: string) => boolean
  mainSelected: () => string | null
  headless: boolean
}

let host: Host | null = null
let next = 1
let list: PopoutInfo[] = []
const windows = new Map<string, BrowserWindow>()

export function setPopoutHost(h: Host): void {
  host = h
}

export function listPopouts(): PopoutInfo[] {
  return list.map((p) => ({ ...p }))
}

function live(id: string): BrowserWindow | null {
  const w = windows.get(id)
  return w && !w.isDestroyed() ? w : null
}

// Every window hears the new list: the main window draws its placeholders from it, pop-outs their own top bar.
function changed(): void {
  const now = listPopouts()
  const main = host?.mainWindow()
  if (main && !main.isDestroyed()) main.webContents.send('popout:changed', now)
  for (const id of windows.keys()) live(id)?.webContents.send('popout:changed', now)
}

/** A pop-out's window while it is open (the Browser tab draws its pages in the one showing it: browser.ts). */
export function popoutWindow(id: string): BrowserWindow | null {
  return live(id)
}

/** The pop-out a request came from, or null: the main window (or something else). */
export function popoutOfSender(sender: WebContents | null | undefined): string | null {
  if (!sender) return null
  for (const [id, w] of windows) if (!w.isDestroyed() && w.webContents === sender) return id
  return null
}

export function isPopoutSender(sender: WebContents | null | undefined): boolean {
  return popoutOfSender(sender) !== null
}

/** Every project on screen in some window (the main window's, then the pop-outs'). */
export function shownProjects(): string[] {
  return projectsOnScreen(host?.mainSelected() ?? null, list)
}

/** Is this project on screen in any window? */
export function isProjectShown(projectId: string | null | undefined): boolean {
  return !!projectId && shownProjects().includes(projectId)
}

/** Open the tab (or the chat) of this project in a new window; one already out is brought forward instead. */
export function openPopout(projectId: unknown, tab: unknown): PopoutInfo {
  if (!host) throw new Error('Pop-out windows aren’t ready yet.')
  const pid = String(projectId ?? '')
  const t = String(tab ?? '')
  if (!host.projectExists(pid)) throw new Error('That project isn’t in the list any more.')
  if (t !== POPOUT_CHAT && !canPopOut(t)) throw new Error('This tab can’t open in its own window yet.')
  const there = alreadyOut(list, pid, t)
  if (there) {
    focusPopout(there.id)
    return { ...there }
  }
  const main = host.mainWindow()
  const mainBounds = main && !main.isDestroyed() ? main.getBounds() : { x: 80, y: 80, width: 1280, height: 800 }
  let work: Rect | null = null
  try {
    work = screen.getDisplayMatching(mainBounds).workArea
  } catch {
    work = null
  }
  const info: PopoutInfo = { id: `p${next++}`, projectId: pid, tab: t, originProjectId: pid }
  const win = host.make(popoutBounds(mainBounds, work, list.length), popoutQuery(info))
  windows.set(info.id, win)
  list = [...list, info]
  win.on('closed', () => {
    windows.delete(info.id)
    list = list.filter((p) => p.id !== info.id)
    changed()
  })
  changed()
  return { ...info }
}

/** "Bring to front": show it (restored if minimised) and give it the focus. A test copy's stays hidden. */
export function focusPopout(id: unknown): boolean {
  const w = live(String(id ?? ''))
  if (!w) return false
  if (host?.headless) return true
  if (w.isMinimized()) w.restore()
  w.show()
  w.focus()
  return true
}

/** The window's top bar chose another project: only that window changes. */
export function setPopoutProject(sender: WebContents | null | undefined, projectId: unknown): PopoutInfo | null {
  const id = popoutOfSender(sender)
  const pid = String(projectId ?? '')
  if (!id || !host?.projectExists(pid)) return null
  list = rebind(list, id, pid)
  changed()
  return list.find((p) => p.id === id) ?? null
}

/** A project left the list: the windows on it, or holding one of its tabs, close. */
export function closePopoutsFor(projectId: string): void {
  for (const id of windowsOnProject(list, projectId)) live(id)?.close()
}

/** What the main window is sent, the pop-outs are sent too (but not the few only one window may act on). */
export function forwardToPopouts(channel: string, args: unknown[]): void {
  if (!windows.size || !forwardsToPopouts(channel)) return
  for (const id of windows.keys()) {
    const w = live(id)
    if (!w) continue
    try {
      w.webContents.send(channel, ...args)
    } catch {
      /* the window is going: it hears nothing more */
    }
  }
}
