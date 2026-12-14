// Pop-out windows (a tab's right-click "Open in new window"): one project tab, or the project's chat, in a
// window of its own. Each window has its own project (chosen in its top bar), so the main window and any
// number of pop-outs can be on different projects at once without mixing. Electron-free: the main process
// (src/main/popoutWindows.ts) keeps the list, the windows read it (src/renderer/src/popoutStore.ts).
//
// The tab it came from stays in the main window as an empty, dotted placeholder with "Bring to front",
// keyed by where it came from (originProjectId + tab), until that window closes. Out of scope for now:
// putting a window back into the main window (re-docking) and keeping windows across restarts.

/** What the chat column is called when it is the thing popped out. */
export const POPOUT_CHAT = 'chat'

export interface PopoutInfo {
  id: string // 'p1', 'p2'...: the window's own id, also in its address (?popout=p1)
  projectId: string // the project the window shows now (its top bar can change it)
  tab: string // a project tab id ('threads', 'files', 'custom:<id>') or POPOUT_CHAT
  originProjectId: string // the project it was popped out of: whose tab shows the placeholder
}

// Tabs whose page is a native web view drawn by the main window itself (src/main/{evaniSite,evaniDev,xWeb,
// appStudioPanes}.ts): their code places the page in the main window only, so they stay. The Browser tab is not
// one of them any more (owner, 22 Nov 2026: "why can't the browser open this must open"): its pages go to the
// window that shows them, moved there live with their sign-ins and history (src/main/browserWindowsCore.ts; the
// shell's views.cjs "move" and guests.rs rescue), and come back to the main window when that window closes.
export const STAYS_IN_MAIN_WINDOW: ReadonlySet<string> = new Set(['website', 'evanidev', 'x', 'studio'])

export function canPopOut(tab: string): boolean {
  return !!tab && tab !== 'every' && !STAYS_IN_MAIN_WINDOW.has(tab)
}

/** Why a tab can't go to its own window, for the menu's tooltip; '' when it can. */
export function whyNotPopOut(tab: string): string {
  if (canPopOut(tab)) return ''
  if (tab === 'every') return 'This list belongs to EVANI AI’s view.'
  return 'This tab shows a web page that only the main window can draw for now.'
}

// ---- Where a new window opens: offset from the main window, at a default size, inside the screen ----

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export const POPOUT_SIZE = { width: 1100, height: 760 }
export const POPOUT_MIN = { width: 640, height: 480 }
export const POPOUT_OFFSET = 48

/**
 * The new window's bounds: the main window's top-left moved down and right (once more per window already
 * open, so they don't stack exactly), at the default size, kept inside the work area of the main window's
 * screen. No work area: just offset and default size.
 */
export function popoutBounds(main: Rect, workArea: Rect | null, alreadyOpen = 0): Rect {
  const step = POPOUT_OFFSET * (1 + (Math.max(0, alreadyOpen) % 6))
  let width = POPOUT_SIZE.width
  let height = POPOUT_SIZE.height
  let x = Math.round(main.x + step)
  let y = Math.round(main.y + step)
  if (workArea) {
    width = Math.max(POPOUT_MIN.width, Math.min(width, workArea.width))
    height = Math.max(POPOUT_MIN.height, Math.min(height, workArea.height))
    if (x + width > workArea.x + workArea.width) x = workArea.x + workArea.width - width
    if (y + height > workArea.y + workArea.height) y = workArea.y + workArea.height - height
    x = Math.max(workArea.x, x)
    y = Math.max(workArea.y, y)
  }
  return { x, y, width, height }
}

// ---- The window's address: which window it is, its project and its tab ----

export function popoutQuery(info: Pick<PopoutInfo, 'id' | 'projectId' | 'tab'>): Record<string, string> {
  return { popout: info.id, project: info.projectId, tab: info.tab }
}

/** The page's own address says it is a pop-out (?popout=p1&project=…&tab=…); null: the main window. */
export function parsePopoutQuery(search: string): Pick<PopoutInfo, 'id' | 'projectId' | 'tab'> | null {
  const q = new URLSearchParams(search)
  const id = q.get('popout') ?? ''
  const projectId = q.get('project') ?? ''
  const tab = q.get('tab') ?? ''
  if (!/^p\d{1,6}$/.test(id) || !projectId || !tab) return null
  return { id, projectId, tab }
}

// ---- The list (main process), as pure steps ----

/** The pop-out that left this tab of this project as a placeholder in the main window, if any. */
export function placeholderFor(list: readonly PopoutInfo[], projectId: string | null | undefined, tab: string): PopoutInfo | null {
  if (!projectId) return null
  return list.find((p) => p.originProjectId === projectId && p.tab === tab) ?? null
}

/** The window already holding this project's tab, so a second "Open in new window" brings it forward instead. */
export function alreadyOut(list: readonly PopoutInfo[], projectId: string, tab: string): PopoutInfo | null {
  return placeholderFor(list, projectId, tab)
}

/** Rebind one window to another project; every other window is left exactly as it was. */
export function rebind(list: readonly PopoutInfo[], id: string, projectId: string): PopoutInfo[] {
  return list.map((p) => (p.id === id && p.projectId !== projectId ? { ...p, projectId } : p))
}

/** A project removed: the windows on it close (their placeholders go with them). */
export function windowsOnProject(list: readonly PopoutInfo[], projectId: string): string[] {
  return list.filter((p) => p.projectId === projectId || p.originProjectId === projectId).map((p) => p.id)
}

/**
 * The project a request belongs to: a pop-out's own, or the main window's selected one. This is what makes
 * the active project per window: the main process asks this with the window that sent the request.
 */
export function projectForWindow(list: readonly PopoutInfo[], popoutId: string | null, mainSelected: string | null): string | null {
  if (popoutId) {
    const p = list.find((x) => x.id === popoutId)
    if (p) return p.projectId
  }
  return mainSelected
}

/** Every project on screen in some window: the main window's first, then the pop-outs', once each. */
export function projectsOnScreen(mainSelected: string | null, list: readonly PopoutInfo[]): string[] {
  const out: string[] = []
  for (const id of [mainSelected, ...list.map((p) => p.projectId)]) if (id && !out.includes(id)) out.push(id)
  return out
}

// ---- Events: what the main window hears, a pop-out hears too, except a few that only one window may act on ----

// Requests that the main window answers once (doing it twice would act twice): EVANI AI's and voice's actions,
// custom tabs' action runs and background copies (customTabActionHost.ts, customTabKeepAlive.ts), Motion's
// hidden host (motion:request), the restart, pause and live-update prompts and reload, links from the website,
// the smoke test's probe. Never to a pop-out (none of their listeners are in one anyway).
const MAIN_ONLY_EVENTS: ReadonlySet<string> = new Set([
  'assistant:action',
  'voice:agentAction',
  'voice:agentProgress',
  'voice:pushToTalk',
  'customTabs:runAction',
  'customTabs:cancelAction',
  'customTabs:relaunchCopy',
  'customTabs:abilityAsk',
  'customTabs:abilityAskClosed',
  'motion:request',
  'update:confirm',
  'app:openRestart',
  'app:openPauseAndQuit',
  'app:liveReloadSave',
  'app:smokeProbe',
  'evaniLink:open',
  'mcpInstall:changed',
  // The list itself goes to every window straight from src/main/popoutWindows.ts (once each).
  'popout:changed'
])

export function forwardsToPopouts(channel: string): boolean {
  return !MAIN_ONLY_EVENTS.has(channel)
}
