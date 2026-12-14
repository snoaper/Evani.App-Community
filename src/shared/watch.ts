// Watching an agent at work: while a thread drives Chrome (Claude in Chrome),
// Blender (its MCP) or a desktop app (desktop control), an "Open" beside its
// line in the chat (and its row in Threads) shows a live, watch-only view of
// that window (src/main/watch.ts, watchCore.ts; the panel: WatchPanel.tsx).
// Rows in the PC button's list with a window get "Open" too.
//
// Shared by the main process and the window: types, plain words and which
// lines get the button (pure, so tests load it).

import { workerIdOf, type ToolLike } from './artifacts'

export type WatchKind = 'chrome' | 'blender' | 'desktop'

// One thing an agent is driving right now.
export interface WatchTarget {
  id: string // `${projectId}|${agentId}|${kind}`
  projectId: string
  projectName: string
  agentId: string // 'orchestrator' or the worker's agent id
  thread: string // 'Orchestrator' or the thread's task
  kind: WatchKind
  windowId?: number // desktop control: the window it acts on (a Windows window handle)
  lastToolUseId?: string // the latest call: its chat line gets the button
  startedAt: number
  lastAt: number
}

// What to show in a panel: a window to capture, or why there's none.
export type WatchSource = { ok: true; sourceId: string; title: string } | { ok: false; message: string }

// A program in the PC button's list: its window (if it has one you can watch), or a plain reason it has none.
export type ProcWatch = { kind: 'window'; hwnd: number; title: string } | { kind: 'none'; message: string }

// A target with no call for this long is over (and at once when its turn or thread ends).
export const WATCH_IDLE_MS = 90_000
// Frames a second while watching, and the largest picture (scaled down from the window).
export const WATCH_FPS = 3
export const WATCH_MAX = { width: 1280, height: 800 }

export const WATCH_WORDS = {
  only: "Watching only, you can't click in here",
  ended: 'Session ended. The agent has stopped using it, so watching has stopped.',
  closed: 'The window closed, so watching has stopped.',
  finding: 'Finding the window…',
  failed: "Couldn't show the window.",
  noWindowTestBrowser: 'This test browser has no window to watch.'
}

// "Chrome", "Blender", or the app's own name.
export function watchName(kind: WatchKind): string {
  return kind === 'chrome' ? 'Chrome' : kind === 'blender' ? 'Blender' : 'the app'
}

export function notFoundWords(kind: WatchKind): string {
  if (kind === 'chrome') return "Can't find the Chrome window to watch. It may be closed or minimised."
  if (kind === 'blender') return "Can't find Blender's window to watch. It may be closed or minimised."
  return "Can't find the app's window to watch. It may have closed."
}

// Whether there's a window to show yet (desktop control: once it has picked one).
export function watchable(t: WatchTarget): boolean {
  return t.kind !== 'desktop' || (Number.isInteger(t.windowId) && (t.windowId ?? 0) > 0)
}

// The targets whose button goes on one row of steps in the chat: the
// orchestrator's own, on the row holding its latest call; a worker's, on the
// row whose Agent call started that worker. Newest first.
export function watchForSteps(targets: readonly WatchTarget[], projectId: string, tools: readonly (ToolLike & { id: string })[]): WatchTarget[] {
  const ids = new Set(tools.map((t) => t.id))
  const workers = new Set(tools.map(workerIdOf).filter((x): x is string => !!x))
  return targets.filter(
    (t) => t.projectId === projectId && watchable(t) && (t.agentId === 'orchestrator' ? !!t.lastToolUseId && ids.has(t.lastToolUseId) : workers.has(t.agentId))
  )
}

// One thread's targets (its row in Threads).
export function watchForAgent(targets: readonly WatchTarget[], projectId: string, agentId: string): WatchTarget[] {
  return targets.filter((t) => t.projectId === projectId && t.agentId === agentId && watchable(t))
}
