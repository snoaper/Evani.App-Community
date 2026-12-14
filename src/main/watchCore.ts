// Watching an agent at work (src/shared/watch.ts says what it is; watch.ts
// wires it to Electron). The pure parts, so tests load them without Electron:
//
//   targetOfTool       which tool calls mean "driving something you could watch"
//   createWatchTracker who is driving what, per project and thread; a target
//                      ends when its turn or thread ends, or after WATCH_IDLE_MS
//                      with no call (one timer for the next expiry, no polling)
//   pickWindow         which window to show, from the windows Electron lists
//                      (their title and id, no pictures): desktop control names
//                      its window exactly; Blender and Chrome go by title
//   parseProcWindows,  the PC button's rows: each program's main window from one
//   procWatch          look at its process (or plainly why there's none)
//
// Nothing here ever focuses, raises, clicks or resizes a window: it only says which one.

import { WATCH_IDLE_MS, WATCH_WORDS, type ProcWatch, type WatchKind, type WatchTarget } from '../shared/watch'

export const CHROME_PREFIX = 'mcp__claude-in-chrome__'
export const DESKTOP_PREFIX = 'mcp__desktop__'
// Blender's MCP (and servers named like it, e.g. blender-mcp). Its _for_cli tools
// run a separate Blender with no window; its docs tools don't touch Blender at all.
const BLENDER = /^mcp__blender[\w-]*__/i
const BLENDER_NO_WINDOW = /(_for_cli|^search_api_docs|^search_manual_docs|^get_python_api_docs)$/

// What a tool call drives, if it's something with a window to watch.
export function targetOfTool(toolName: unknown, input: unknown): { kind: WatchKind; windowId?: number } | null {
  const name = typeof toolName === 'string' ? toolName : ''
  if (name.startsWith(CHROME_PREFIX)) return { kind: 'chrome' }
  if (BLENDER.test(name)) {
    const tool = name.replace(BLENDER, '')
    if (BLENDER_NO_WINDOW.test(tool)) return null
    return { kind: 'blender' }
  }
  if (name.startsWith(DESKTOP_PREFIX)) {
    const id = Number((input as { window_id?: unknown } | null)?.window_id)
    return Number.isInteger(id) && id > 0 ? { kind: 'desktop', windowId: id } : { kind: 'desktop' }
  }
  return null
}

export interface WatchCall {
  projectId: string
  projectName: string
  agentId: string
  thread: string
  toolName: string
  toolUseId?: string
  input: unknown
}

export function createWatchTracker(o: { now?: () => number; idleMs?: number } = {}) {
  const now = o.now ?? Date.now
  const idleMs = o.idleMs ?? WATCH_IDLE_MS
  const targets = new Map<string, WatchTarget>()
  const idOf = (projectId: string, agentId: string, kind: WatchKind) => `${projectId}|${agentId}|${kind}`
  return {
    // A tool call started. True when what's shown changed.
    call(c: WatchCall): boolean {
      const t = targetOfTool(c.toolName, c.input)
      if (!t) return false
      const id = idOf(c.projectId, c.agentId, t.kind)
      const at = now()
      const was = targets.get(id)
      const windowId = t.windowId ?? was?.windowId
      const next: WatchTarget = {
        id,
        projectId: c.projectId,
        projectName: c.projectName,
        agentId: c.agentId,
        thread: c.thread,
        kind: t.kind,
        ...(windowId ? { windowId } : {}),
        ...(c.toolUseId ? { lastToolUseId: c.toolUseId } : was?.lastToolUseId ? { lastToolUseId: was.lastToolUseId } : {}),
        startedAt: was?.startedAt ?? at,
        lastAt: at
      }
      targets.delete(id) // newest last in the map, so the list is easy to sort
      targets.set(id, next)
      return !was || was.windowId !== next.windowId || was.lastToolUseId !== next.lastToolUseId || was.thread !== next.thread
    },
    // A thread (or the orchestrator's turn) ended: its targets are over.
    endAgent(projectId: string, agentId: string): boolean {
      let any = false
      for (const [id, t] of targets) if (t.projectId === projectId && t.agentId === agentId) any = targets.delete(id) || any
      return any
    },
    endProject(projectId: string): boolean {
      let any = false
      for (const [id, t] of targets) if (t.projectId === projectId) any = targets.delete(id) || any
      return any
    },
    // Drop the ones idle too long. True when any went.
    sweep(): boolean {
      const cut = now() - idleMs
      let any = false
      for (const [id, t] of targets) if (t.lastAt <= cut) any = targets.delete(id) || any
      return any
    },
    // Milliseconds until the next one goes idle (null: none to wait for).
    nextExpiry(): number | null {
      if (!targets.size) return null
      const soonest = Math.min(...[...targets.values()].map((t) => t.lastAt))
      return Math.max(0, soonest + idleMs - now())
    },
    // Newest first.
    list(): WatchTarget[] {
      return [...targets.values()].sort((a, b) => b.lastAt - a.lastAt).map((t) => ({ ...t }))
    },
    get(id: string): WatchTarget | undefined {
      const t = targets.get(id)
      return t ? { ...t } : undefined
    },
    // Workers' targets whose thread has ended (a thread you stopped sends no SubagentStop).
    endedWorkers(projectId: string, isRunning: (agentId: string) => boolean): boolean {
      let any = false
      for (const [id, t] of targets) if (t.projectId === projectId && t.agentId !== 'orchestrator' && !isRunning(t.agentId)) any = targets.delete(id) || any
      return any
    }
  }
}
export type WatchTracker = ReturnType<typeof createWatchTracker>

// ---- Which window ----

export interface WindowSource {
  id: string // Electron's media source id: "window:<handle>:0"
  name: string // the window's title
}

// The window handle in a source id ("window:1234:0" -> 1234).
export function handleOfSource(id: string): number | null {
  const m = /^window:(\d+):/.exec(id)
  return m ? Number(m[1]) : null
}

export const sourceIdOf = (hwnd: number): string => `window:${hwnd}:0`

// Chrome's own windows: "<tab title> - Google Chrome" (sometimes with " - <profile>" after).
// Test copies (Chrome for Testing, Chromium) are other projects' test browsers, never "your Chrome".
const CHROME_TITLE = / - Google Chrome( - [^-]{1,60})?$/
const NOT_YOUR_CHROME = /Google Chrome for Testing|Chromium/
// Blender's main window: "Blender", "Blender [C:\file.blend]", "file.blend - Blender 4.2"; not its console (…\blender.exe).
const BLENDER_TITLE = /(^|\s)Blender( \d+(\.\d+)*)?( \[[^\]]*\])?\s*\*?$/
const BROWSER_SUFFIX = / - (Google Chrome|Mozilla Firefox|Microsoft\u200b? Edge|Brave|Opera)\b/

export interface PickHints {
  windowId?: number // desktop control's window
  tabTitles?: string[] // the agent's Chrome tabs' titles, most recent first
  only?: (s: WindowSource) => boolean // test instances: only their own test windows
}

export function pickWindow(kind: WatchKind, sources: readonly WindowSource[], hints: PickHints = {}): WindowSource | null {
  const list = hints.only ? sources.filter(hints.only) : sources
  if (kind === 'desktop') {
    if (!hints.windowId) return null
    return list.find((s) => handleOfSource(s.id) === hints.windowId) ?? null
  }
  if (kind === 'blender') return list.find((s) => BLENDER_TITLE.test(s.name.trim()) && !BROWSER_SUFFIX.test(s.name) && !/\.exe$/i.test(s.name.trim())) ?? null
  const chrome = list.filter((s) => CHROME_TITLE.test(s.name) && !NOT_YOUR_CHROME.test(s.name))
  // The window showing one of the agent's tabs (the latest first), else the front-most Chrome window.
  for (const title of hints.tabTitles ?? []) {
    const t = title.trim()
    if (!t) continue
    const hit = chrome.find((s) => s.name.startsWith(`${t} - Google Chrome`))
    if (hit) return hit
  }
  return chrome[0] ?? null
}

// ---- The PC button's rows ----

export interface ProcWindowFact {
  pid: number
  hwnd: number // 0: no main window
  title: string
}

// One line per process from the look: "<pid>\t<window handle>\t<title>".
export function parseProcWindows(text: string): Map<number, ProcWindowFact> {
  const out = new Map<number, ProcWindowFact>()
  for (const line of String(text).split(/\r?\n/)) {
    const [p, h, ...rest] = line.split('\t')
    const pid = Number(p)
    const hwnd = Number(h)
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(hwnd) || hwnd < 0) continue
    out.set(pid, { pid, hwnd: Math.trunc(hwnd), title: rest.join('\t').trim() })
  }
  return out
}

// The PowerShell for that look (pids only: digits joined by commas, nothing else gets in).
export function procWindowsScript(pids: readonly number[]): string {
  const list = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))].slice(0, 60)
  if (!list.length) return ''
  return `Get-Process -Id ${list.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)\`t$([int64]$_.MainWindowHandle)\`t$($_.MainWindowTitle)" }`
}

export interface ProcLike {
  pid: number
  kind: string
  label: string
  detail: string
}

const HEADLESS = /--headless|\bheadless\b/i

// A row's window to watch, or plainly why it has none (a headless test browser);
// null for the rest (a build daemon has no window, and nothing needs saying).
export function procWatch(item: ProcLike, facts: ReadonlyMap<number, ProcWindowFact>): ProcWatch | null {
  const f = facts.get(item.pid)
  if (f && f.hwnd > 0) return { kind: 'window', hwnd: f.hwnd, title: f.title || item.label }
  if (item.kind === 'browser' && (HEADLESS.test(item.label) || HEADLESS.test(item.detail))) return { kind: 'none', message: WATCH_WORDS.noWindowTestBrowser }
  return null
}
