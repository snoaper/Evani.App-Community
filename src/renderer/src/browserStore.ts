// The Browser tab's state in the window, per project: each project has its own
// pages (src/main/browser.ts), one per tab of its Browser tab, each with its own
// address, history, mark-up mode and marks. Kept outside React, like chatStore,
// so your marks survive switching tabs and projects (the project side is
// rebuilt for each project).
//
// Page-level state and calls take a page key, "<projectId>~<tabId>"
// (src/shared/browserTabs.ts); a bare project id means its active tab. The
// screen size (viewport) is the project's, for all its tabs: kept under the
// project id. Each project's strip (its tabs and which is shown) comes from main.
//
// For other parts of the window:
//   openInBrowserTab(url, projectId?)  open a page in the Browser tab (e.g. a
//                          localhost link in the chat, or the Viewer's Live
//                          scene); without a project: the one on screen
//   lastBrowserUrl(projectId)  the page the project's tab last showed (kept
//                          across restarts, offered on its start screen)

import { useSyncExternalStore } from 'react'
import {
  EMPTY_PAGE,
  buildMarkupMessage,
  monitorComposeLine,
  type BrowserMark,
  type BrowserPageState,
  type BrowserUiMessage,
  type MarkupMode,
  type MonitorStatus,
  type Offscreen
} from '../../shared/browser'
import type { ImageAttachment } from '../../shared/types'
import { FIT_VIEWPORT, parseViewport, viewedAsLine, type BrowserViewport } from '../../shared/browserViewport'
import { emptyTabs, pageKey, splitPageKey, type BrowserTabsMessage } from '../../shared/browserTabs'
import { api, errorText } from './util'
import { compositeShot } from './browserComposite'

export interface BrowserNotice {
  tone: 'info' | 'warn' | 'error'
  text: string
  file?: string // a finished download: "Show in folder"
  chatProjectId?: string // sent: "Show in chat"
}

export type PendingLeave = { kind: 'url'; url: string } | { kind: 'go'; action: 'back' | 'forward' | 'reload' } | { kind: 'close'; tabId: string }

// One page of a project's Browser tab (one of its tabs).
export interface BrowserTabState {
  page: BrowserPageState
  mode: MarkupMode
  marks: BrowserMark[]
  editing: string | null // the mark whose note box is open
  notice: BrowserNotice | null
  leave: PendingLeave | null // waiting for "Leave this page?"
  sending: boolean
  focusAddress: number // goes up when the address bar should take the keyboard
  viewport: BrowserViewport // the screen size: fit to the panel, a phone or tablet, or custom (the project's entry holds it)
  monitor: MonitorStatus | null // Monitor: on (live figures), saving, saved (the note) or failed
}

const EMPTY_TAB: BrowserTabState = { page: { ...EMPTY_PAGE }, mode: 'off', marks: [], editing: null, notice: null, leave: null, sending: false, focusAddress: 0, viewport: FIT_VIEWPORT, monitor: null }

let tabs: Record<string, BrowserTabState> = {} // by page key (and by project id: its viewport)
let strips: Record<string, BrowserTabsMessage> = {} // each project's tabs, as main last said
const blankStrips = new Map<string, BrowserTabsMessage>() // one stable "one blank tab" per project, until main says
// A page asked for from elsewhere; the Browser tab on screen (of that project, if given) opens it.
let pending: { url: string; projectId?: string } | null = null
const listeners = new Set<() => void>()

const emit = () => listeners.forEach((l) => l())

export const browserTab = (projectId: string): BrowserTabState => tabs[projectId] ?? EMPTY_TAB

function set(projectId: string, changes: Partial<BrowserTabState>): void {
  tabs = { ...tabs, [projectId]: { ...browserTab(projectId), ...changes } }
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useBrowser(projectId: string): BrowserTabState {
  return useSyncExternalStore(subscribe, () => browserTab(projectId))
}

// ---- Each project's tabs ----

const projectOf = (id: string): string => splitPageKey(id)?.projectId ?? id

export function browserTabsOf(projectId: string): BrowserTabsMessage {
  const known = strips[projectId]
  if (known) return known
  let blank = blankStrips.get(projectId)
  if (!blank) blankStrips.set(projectId, (blank = emptyTabs(projectId)))
  return blank
}

export function useBrowserTabs(projectId: string): BrowserTabsMessage {
  return useSyncExternalStore(subscribe, () => browserTabsOf(projectId))
}

// The page key of the project's active tab.
export const activeKeyOf = (projectId: string): string => pageKey(projectId, browserTabsOf(projectId).active)

function applyTabs(message: BrowserTabsMessage): void {
  const pid = message.projectId
  strips = { ...strips, [pid]: message }
  const open = new Set(message.tabs.map((t) => pageKey(pid, t.id)))
  const next = { ...tabs }
  // Closed tabs' marks and notes go with them.
  for (const k of Object.keys(next)) {
    const parts = splitPageKey(k)
    if (parts?.projectId === pid && parts.tabId && !open.has(k)) delete next[k]
  }
  for (const t of message.tabs) {
    const k = pageKey(pid, t.id)
    next[k] = { ...(next[k] ?? EMPTY_TAB), page: t.page }
  }
  tabs = next
  emit()
}

// "+" and Ctrl+T: a new blank tab (or one opening `url`), shown at once.
export function newTab(projectId: string, url?: string): void {
  void api.browserTabNew(projectId, url).catch((e) => notice(activeKeyOf(projectId), 'warn', errorText(e)))
}

export function selectTab(projectId: string, tabId: string): void {
  if (browserTabsOf(projectId).active === tabId) return
  void api.browserTabSelect(projectId, tabId).catch(() => {})
}

// Ctrl+Tab (1) and Ctrl+Shift+Tab (-1).
export function cycleTabs(projectId: string, dir: 1 | -1): void {
  void api.browserTabCycle(projectId, dir).catch(() => {})
}

// × and Ctrl+W: its page is closed. A tab with notes on it asks first (shown, with the usual banner).
export function closeTab(id: string): void {
  const parts = splitPageKey(id)
  if (!parts) return
  const pid = parts.projectId
  const tabId = parts.tabId ?? browserTabsOf(pid).active
  const key = pageKey(pid, tabId)
  if (browserTab(key).marks.length) {
    if (browserTabsOf(pid).active !== tabId) selectTab(pid, tabId)
    return set(key, { leave: { kind: 'close', tabId } })
  }
  void api.browserTabClose(pid, tabId).catch(() => {})
}

export function usePendingUrl(): { url: string; projectId?: string } | null {
  return useSyncExternalStore(subscribe, () => pending)
}

const notice = (projectId: string, tone: BrowserNotice['tone'], text: string, extra: Partial<BrowserNotice> = {}) =>
  set(projectId, { notice: { tone, text, ...extra } })
export const dismissNotice = (projectId: string) => set(projectId, { notice: null })

// ---- The page each project last showed ----

const LAST_KEY = (projectId: string) => `browser.lastUrl.${projectId}`
export function lastBrowserUrl(projectId: string): string | null {
  try {
    return localStorage.getItem(LAST_KEY(projectId))
  } catch {
    return null
  }
}
function rememberUrl(projectId: string, url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  try {
    localStorage.setItem(LAST_KEY(projectId), url)
  } catch {
    // Storage full or off: nothing to offer next time.
  }
}

// ---- Each project's screen size (kept across restarts) ----

const VIEWPORT_KEY = (projectId: string) => `browser.viewport.${projectId}`

// The project's tab is on screen: its saved size, told to the main process.
export function loadViewport(projectId: string): void {
  let saved: unknown = null
  try {
    saved = JSON.parse(localStorage.getItem(VIEWPORT_KEY(projectId)) ?? 'null')
  } catch {
    // Unreadable: fit to the panel.
  }
  const viewport = parseViewport(saved)
  set(projectId, { viewport })
  void api.browserViewport(projectId, viewport).catch(() => {})
}

export function setViewport(projectId: string, next: BrowserViewport): void {
  const viewport = parseViewport(next)
  set(projectId, { viewport })
  try {
    localStorage.setItem(VIEWPORT_KEY(projectId), JSON.stringify(viewport))
  } catch {
    // Not kept for next time.
  }
  void api.browserViewport(projectId, viewport).catch(() => {})
}

// ---- From the main process ----

function onEvent(event: BrowserUiMessage): void {
  const project = event.projectId
  // The tab it's about (older events name only the project: its active tab).
  const pid = event.tabId ? pageKey(project, event.tabId) : activeKeyOf(project)
  const tab = browserTab(pid)
  switch (event.type) {
    case 'mark': {
      const mark: BrowserMark = { ...event.mark, comment: '', url: tab.page.url, projectId: project, at: Date.now() }
      set(pid, { marks: [...tab.marks, mark], editing: mark.id, notice: null })
      syncMarks(pid)
      return
    }
    case 'escape':
      set(pid, { mode: 'off' })
      return
    case 'leave':
      set(pid, { leave: { kind: 'url', url: event.url } })
      return
    case 'cleared':
      if (tab.marks.length) set(pid, { marks: [], editing: null })
      notice(pid, 'warn', 'The page changed, so your marks on it were cleared.')
      return
    case 'blocked':
      notice(pid, 'warn', event.text)
      return
    case 'download':
      if (!event.done) notice(pid, 'info', `Downloading ${event.name} to your Downloads folder…`)
      else if (event.ok) notice(pid, 'info', `Downloaded ${event.name} to your Downloads folder.`, { file: event.file })
      else notice(pid, 'error', `The download of ${event.name} didn’t finish.`)
      return
    case 'monitor': {
      const status = event.status
      // A failure to start says why; a saved packet keeps its name for the note.
      if (status.state === 'failed') {
        set(pid, { monitor: null })
        notice(pid, 'warn', status.text || 'Monitor couldn’t start.')
      } else if (status.state === 'saved') set(pid, { monitor: { ...status, name: status.name ?? tab.monitor?.name, folder: status.folder ?? tab.monitor?.folder } })
      else set(pid, { monitor: status })
      return
    }
    case 'key':
      if (event.action === 'focusAddress') set(pid, { focusAddress: tab.focusAddress + 1 })
      else if (event.action === 'kill') killPage(pid)
      else if (event.action === 'newTab') newTab(project)
      else if (event.action === 'closeTab') closeTab(pid)
      else if (event.action === 'nextTab') cycleTabs(project, 1)
      else if (event.action === 'prevTab') cycleTabs(project, -1)
      else go(pid, event.action)
      return
    case 'viewport':
      // A helper picked the size (browser_emulate): the picker shows it and it's kept for next time.
      setViewport(project, event.viewport)
      return
  }
}

api.onBrowserState(({ projectId, tabId, page }) => {
  const key = tabId ? pageKey(projectId, tabId) : activeKeyOf(projectId)
  set(key, { page })
  // The strip's title and favicon follow.
  const strip = strips[projectId]
  const id = splitPageKey(key)?.tabId
  if (strip && strip.tabs.some((t) => t.id === id)) {
    strips = { ...strips, [projectId]: { ...strip, tabs: strip.tabs.map((t) => (t.id === id ? { ...t, page } : t)) } }
    emit()
  }
  rememberUrl(projectId, page.url)
})
api.onBrowserEvent(onEvent)
api.onBrowserTabs(applyTabs)

// The tab of a project shown for the first time (or again after the window
// reloaded): its tabs and what each page is now.
export function loadBrowserState(projectId: string): void {
  api
    .browserTabs(projectId)
    .then((message) => {
      if (message) applyTabs(message)
    })
    .catch(() => {})
}

// In `npm run dev`, editing this file reloads the window, so the listeners
// above are never registered twice.
import.meta.hot?.accept(() => location.reload())

// ---- Mark-up ----

export function setMode(projectId: string, mode: MarkupMode): void {
  set(projectId, { mode, ...(mode === 'off' ? {} : { notice: null }) })
  void api.browserMode(projectId, mode).catch(() => {})
}

function syncMarks(projectId: string): void {
  void api.browserMarks(projectId, browserTab(projectId).marks.map((m) => m.id)).catch(() => {})
}

export function editMark(projectId: string, id: string | null): void {
  set(projectId, { editing: id })
}

export function setComment(projectId: string, id: string, comment: string): void {
  set(projectId, { marks: browserTab(projectId).marks.map((m) => (m.id === id ? { ...m, comment } : m)) })
}

export function removeMark(projectId: string, id: string): void {
  const tab = browserTab(projectId)
  set(projectId, { marks: tab.marks.filter((m) => m.id !== id), editing: tab.editing === id ? null : tab.editing })
  syncMarks(projectId)
}

export function clearMarks(projectId: string): void {
  set(projectId, { marks: [], editing: null })
  syncMarks(projectId)
}

export function revealMark(projectId: string, id: string): void {
  void api.browserReveal(projectId, id).catch(() => {})
}

// ---- Going places (asks first when you have marks) ----

export function navigate(projectId: string, input: string): void {
  if (browserTab(projectId).marks.length) return set(projectId, { leave: { kind: 'url', url: input } })
  set(projectId, { notice: null })
  api.browserNavigate(projectId, input).catch((e) => notice(projectId, 'error', errorText(e)))
}

export function go(projectId: string, action: 'back' | 'forward' | 'reload' | 'stop'): void {
  if (action !== 'stop' && browserTab(projectId).marks.length) return set(projectId, { leave: { kind: 'go', action } })
  void api.browserGo(projectId, action).catch(() => {})
}

// The axe (Kill page): the page stops now and its memory and graphics are
// freed. Never asks first (it's for when the page is eating the computer);
// your notes stay. The main process answers at once, whatever the page is doing.
export function killPage(projectId: string): void {
  const tab = browserTab(projectId)
  if (!tab.page.url || tab.page.killed) return
  if (tab.mode !== 'off') setMode(projectId, 'off')
  set(projectId, { leave: null, page: { ...tab.page, loading: false } })
  void api.browserKill(projectId).catch(() => {})
}

function perform(projectId: string, leave: PendingLeave): void {
  if (leave.kind === 'url') navigate(projectId, leave.url)
  else if (leave.kind === 'close') void api.browserTabClose(projectOf(projectId), leave.tabId).catch(() => {})
  else go(projectId, leave.action)
}

export function confirmLeave(projectId: string): void {
  const leave = browserTab(projectId).leave
  set(projectId, { leave: null })
  clearMarks(projectId)
  if (leave) perform(projectId, leave)
}

export const cancelLeave = (projectId: string) => set(projectId, { leave: null })

// Send the marks first, then go where you were going.
export async function sendThenLeave(projectId: string, projectName?: string, extra: ImageAttachment[] = []): Promise<boolean> {
  const leave = browserTab(projectId).leave
  set(projectId, { leave: null })
  const sent = await sendMarks(projectId, projectName, extra)
  if (sent && leave) perform(projectId, leave)
  return sent
}

export function openInBrowserTab(url: string, projectId?: string): void {
  queueBrowserUrl(url, projectId)
  window.dispatchEvent(new CustomEvent('vibedeck:open-tab', { detail: { projectId, tab: 'browser' } }))
}

// The page the Browser tab of `projectId` opens when it is next on screen (CardLinks.tsx then opens the tab
// itself and is told whether it did: projectTabOpen.ts).
export function queueBrowserUrl(url: string, projectId?: string): void {
  pending = { url, ...(projectId ? { projectId } : {}) }
  emit()
}

// A page asked for whose tab couldn't open (switched off, project not on screen): not left to pop up later.
export function dropBrowserUrl(url: string): void {
  if (pending?.url !== url) return
  pending = null
  emit()
}

// An address from elsewhere (Open in Browser in the chat): into the active tab
// if it's blank, else a new tab (src/main/browser.ts openFromElsewhere).
export function openFromElsewhere(projectId: string, url: string): void {
  void api.browserOpenFromElsewhere(projectId, url).catch((e) => notice(activeKeyOf(projectId), 'error', errorText(e)))
}

// The Browser tab of `projectId` is on screen: the page asked for, if it's for it.
export function takePendingUrl(projectId: string): string | null {
  if (!pending || (pending.projectId && pending.projectId !== projectId)) return null
  const { url } = pending
  pending = null
  emit()
  return url
}

// ---- Monitor (src/main/monitor.ts) ----
// Watches the page cheaply and writes a report into the project's
// .vibedeck/monitor folder for its orchestrator.

const monitorOn = (m: MonitorStatus | null) => !!m && (m.state === 'starting' || m.state === 'on')

export function toggleMonitor(projectId: string): void {
  const m = browserTab(projectId).monitor
  if (m?.state === 'saving') return
  if (monitorOn(m)) {
    set(projectId, { monitor: { ...m!, state: 'saving' } })
    void api.browserMonitor(projectId, false, false).catch(() => {})
  } else {
    set(projectId, { monitor: { state: 'starting' }, notice: null })
    void api.browserMonitor(projectId, true, false).catch((e) => {
      set(projectId, { monitor: null })
      notice(projectId, 'error', `Monitor couldn’t start: ${errorText(e)}`)
    })
  }
}

// Deep record: a short, detailed recording (at most 30 s) for hard problems.
// Starts Monitor too if it's off.
export function deepRecord(projectId: string): void {
  const m = browserTab(projectId).monitor
  if (m?.state === 'saving' || m?.deep === 'recording' || m?.deep === 'saving') return
  if (!monitorOn(m)) set(projectId, { monitor: { state: 'starting', deep: 'recording' }, notice: null })
  void api.browserMonitor(projectId, true, true).catch(() => {})
}

export const dismissMonitor = (projectId: string) => set(projectId, { monitor: null })

export function openMonitorFolder(projectId: string): void {
  const name = browserTab(projectId).monitor?.name
  if (!name) return
  void api
    .browserMonitorOpen(projectId, name)
    .then((ok) => {
      if (!ok) notice(projectId, 'warn', 'That report’s folder isn’t there any more.')
    })
    .catch(() => {})
}

// A short line in the chat's message box pointing the orchestrator at the report.
export function tellOrchestrator(projectId: string): void {
  const name = browserTab(projectId).monitor?.name
  if (!name) return
  window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId: projectOf(projectId), text: monitorComposeLine(name) } }))
  set(projectId, { monitor: null })
}

// ---- Sending ----

// The project's marks, a screenshot with their numbers on it, and a plain
// message, to its orchestrator: now if it's free, else queued for when its turn
// ends. Never through the prompt engineer.
// `extra`: pictures attached in the Send bar, sent after the screenshot.
export async function sendMarks(projectId: string, projectName = 'the project', extra: ImageAttachment[] = []): Promise<boolean> {
  const tab = browserTab(projectId)
  const marks = tab.marks
  if (!marks.length || tab.sending) return false
  set(projectId, { sending: true, notice: null, editing: null })
  try {
    const shot = await api.browserCapture(projectId).catch(() => null)
    let image: ImageAttachment | null = null
    let offscreen: Record<string, Offscreen | null> = {}
    if (shot?.png) {
      try {
        const out = await compositeShot(shot, marks)
        image = { mediaType: out.mediaType, data: out.data }
        offscreen = out.offscreen
      } catch {
        image = { mediaType: 'image/png', data: shot.png }
      }
    }
    const page = browserTab(projectId).page
    const viewedAs = viewedAsLine(browserTab(projectOf(projectId)).viewport, shot?.geometry?.viewport)
    const text = buildMarkupMessage({ url: page.url, title: page.title }, marks, { screenshot: !!image, offscreen, viewedAs, attached: extra.length })
    const result = await api.browserSend(projectId, text, image, extra)
    const sent = new Set(marks.map((m) => m.id))
    set(projectId, {
      marks: browserTab(projectId).marks.filter((m) => !sent.has(m.id)),
      sending: false,
      mode: 'off',
      notice: {
        tone: 'info',
        text: result.queued
          ? `Queued for ${projectName}'s orchestrator: it gets your notes when its current turn ends.`
          : `Sent to ${projectName}'s orchestrator.`,
        chatProjectId: projectOf(projectId)
      }
    })
    void api.browserMode(projectId, 'off').catch(() => {})
    syncMarks(projectId)
    return true
  } catch (e) {
    set(projectId, { sending: false, notice: { tone: 'error', text: `Couldn’t send your notes: ${errorText(e)}` } })
    return false
  }
}
