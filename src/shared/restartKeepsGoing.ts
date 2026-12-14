// "Don't worry, your work keeps going": the panel at the top of the Restart & update window (RestartDialog.tsx) and
// the phone's sheet (remote/RestartPanel.tsx). It lists the helpers running on the helper host right now: Restart &
// update hands each one to the helper host (a temporary minder outside Evani.App) while it restarts and takes it back
// once it has opened again (docs/helpers-survive-restarts.md), so nothing pauses or waits for them (REPO-16).
//
// With no such helper running, the panel is hidden and the window looks as before. On a disruptive update
// (disruptiveUpdate.ts) the helpers pause like the rest, so the panel is hidden then too.
//
// Plain data: the main process, the window, the phone and the tests use it.

import type { WorkSummary } from './types'

// A helper that keeps running through the restart: what the panel shows of it.
export interface KeptHelper {
  id: string // its run id (never shown)
  projectId: string
  projectName: string
  task: string // its thread's title
  worker: string // e.g. "opus-high"
}

export const KEEPS_GOING_TITLE = 'Don’t worry, your work keeps going'
export const KEEPS_GOING_LINE =
  'While Evani.App restarts, these helpers are handed to a temporary minder and carry on working; they’re handed back once it opens again.'
export const KEEPS_GOING_STATE = 'keeps running'

// The helpers on the helper host, with their thread's title and project, in project order.
export function keptHelpers(
  hosted: { id: string; projectId: string }[],
  projects: { id: string; name: string }[],
  runsOf: (projectId: string) => { id: string; task?: string; worker?: string; endedAt?: number }[]
): KeptHelper[] {
  const out: KeptHelper[] = []
  for (const p of projects) {
    const mine = hosted.filter((h) => h.projectId === p.id)
    if (!mine.length) continue
    const runs = runsOf(p.id)
    for (const h of mine) {
      const run = runs.find((r) => r.id === h.id)
      if (run?.endedAt) continue
      out.push({ id: h.id, projectId: p.id, projectName: p.name, task: run?.task?.trim() || 'A helper', worker: run?.worker ?? '' })
    }
  }
  return out
}

// The work summary without the helpers that keep running (they don't pause and aren't waited for), with them listed
// on their own. `kept` empty: the summary as it was (and no list).
export function withKeptHelpers(s: WorkSummary, kept: KeptHelper[]): WorkSummary {
  if (!kept.length) return s
  const ids = new Set(kept.map((k) => `${k.projectId}\n${k.id}`))
  const projects = s.projects
    .map((p) => ({ ...p, agents: p.agents.filter((a) => !ids.has(`${p.projectId}\n${a.id}`)) }))
    .filter((p) => p.orchestratorBusy || p.agents.length || p.held)
  return {
    projects,
    busyOrchestrators: projects.filter((p) => p.orchestratorBusy).length,
    workingAgents: projects.reduce((n, p) => n + p.agents.length, 0),
    heldMessages: projects.reduce((n, p) => n + p.held, 0),
    keepsRunning: kept
  }
}

// How many helpers the restart window, the phone and the "Installing updates" card list; the rest are "+N more".
// A short list with no scroll box of its own: the restart window's capped scroll list was drawn as a layer of its own,
// which came apart (an empty box, its rows loose on the screen) as Evani.App closed for an update (2026-11-02).
export const KEPT_ROWS = 3
export function shownKept<T>(list: T[] | undefined, max = KEPT_ROWS): { rows: T[]; more: number } {
  const all = list ?? []
  // Never "+1 more": a fourth row fits where that line would go.
  const n = all.length <= max + 1 ? all.length : max
  return { rows: all.slice(0, n), more: all.length - n }
}
export const moreLine = (more: number): string => `+${more} more`

// ---- The "Installing updates" card (scripts/update-popup/, rust-shell/shell/src/update_card.rs) ----
// It runs while Evani.App is closed, so it can't ask the app: as the update starts, the app writes the helpers it
// leaves running to <data>/update/keeps-running.json, beside the updater's progress.json. The card reads it (only if
// written for this update: `at` shortly before the card started) and asks the helper host's own record of each one
// (<helper-host>/sessions/<id>/session.json: still running, or ended) whether it still runs.
export const KEEPS_RUNNING_FILE = 'keeps-running.json'
export const CARD_KEPT_TITLE = 'Still running while we update'
export const CARD_KEPT_STATE = 'Running'

export interface KeepsRunningFile {
  at: number // ms, when the app wrote it
  helpers: { task: string; project: string; session?: string }[]
}

// The file's contents: the same helpers, in the same order, as the restart window's list. `sessionOf`: the helper
// host's record file for a run (none: the card counts it as running).
export function keepsRunningFile(kept: KeptHelper[], sessionOf: (k: KeptHelper) => string | undefined, now: number): KeepsRunningFile {
  return {
    at: now,
    helpers: kept.map((k) => {
      const session = sessionOf(k)
      return { task: k.task, project: k.projectName, ...(session ? { session } : {}) }
    })
  }
}

// How Restart & update runs (src/main/pauseControl.ts beginUpdate). A normal one restarts straight away: the
// wait-until-finished mode is retired (it runs as the safe pause 'now', which only the main chat stops for) and the
// helper host's helpers keep running. A disruptive update (disruptiveUpdate.ts) keeps the old pause for every job,
// helpers included, and its wait if that was chosen.
export function restartRunFor(requested: 'idle' | 'now', disruptive: boolean): { mode: 'idle' | 'now'; keepHosted: boolean } {
  return disruptive ? { mode: requested, keepHosted: false } : { mode: 'now', keepHosted: true }
}
