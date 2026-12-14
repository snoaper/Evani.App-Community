// "Change path…" wired to the app (the rules: src/shared/projectPath.ts; the safe move itself:
// src/main/projectMoveCore.ts). What counts as running in a project: its chat replying, starting or
// tidying, any helper that hasn't ended, a background command its chat started, a web chat of it
// replying, its jobs in the computer queue, an account switch in progress. While any of that runs a move
// waits ("This project will move once its work finishes", listing them) and goes by itself once none
// does; nothing is ever stopped for it. Checked on a turn's end, the chat getting busy or free, a
// helper starting or ending, a slow tick while one waits, and once at start-up (a saved move carries on
// after a restart). Work starting during the copy stops the copy (it's removed) and the move waits again.
//
// The switch (all or nothing, newest undone first on a failure): idle sessions in the old folder are
// closed (they start again in the new one), the project's conversations are copied to the new folder's
// name for every Claude account, then the project's record changes (every path into the old folder,
// the old folder kept as "oldCopy"), then the worktrees are repaired (projectMoveCore). Then the
// folder is watched again at the new place and the chat reopened if it was open.

import path from 'node:path'
import fs from 'node:fs'
import { BrowserWindow, dialog } from 'electron'
import type { AppState, Project } from '../shared/types'
import type { PathMoveStatus, RelinkCheck } from '../shared/projectPath'
import { removeConfirmToken } from '../shared/projectPath'
import { isAssistant } from '../shared/assistant'
import {
  createPathMoves,
  isInside,
  linkProblem,
  mergeCopy,
  performMove,
  preflightMove,
  relinkCheck,
  removeOldProblem,
  removeTree,
  rewritePaths,
  runAllOrNothing,
  suggestDest,
  undoMergeCopy,
  type FailPoint,
  type Step
} from './projectMoveCore'
import { sameFolder } from './projectFolderCore'
import * as chat from './chat'
import { getActivity, onActivityChange } from './activity'
import { computerQueueView } from './computerQueue'
import { isSwitching } from './accounts'
import { knownAccounts, projectSlug, projectsDirFor } from './accountDirs'
import { updateSourceDir } from './shellSelfBuild'
import { findProject, getState, updateState } from './store'
import { pauseWatching, rewatchProject } from './files'
import { closeHtmlServerFor } from './artifactsControl'
import { headless } from './health'

const SETTLE_MS = 1500
const TICK_MS = 20_000

const log = (line: string) => console.log(`[change path] ${line}`)

function changed(): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('state:changed')
}

const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** What still runs in the project, in plain words (empty: it's free to move). */
export function runningIn(projectId: string): string[] {
  const out: string[] = []
  const s = chat.chatStatus(projectId)
  if (s.busy) out.push('The project’s chat is replying')
  else if (s.starting) out.push('The project’s chat is starting')
  if (s.compacting) out.push('The project’s chat is tidying its conversation')
  for (const r of getActivity(projectId).runs) if (!r.endedAt) out.push(`Helper: ${clip(r.task || r.worker || 'a helper')}`)
  const agents = new Set(chat.liveAgentTasks(projectId))
  const shells = chat.liveTasks(projectId).filter((t) => !agents.has(t)).length
  if (shells) out.push(shells === 1 ? 'A background command the chat started' : `${shells} background commands the chat started`)
  for (const w of chat.projectWebChats(projectId)) if (w.busy) out.push(`Web chat “${clip(w.title, 40)}” is replying`)
  try {
    const q = computerQueueView()
    for (const e of [...q.running, ...q.waiting]) if (e.projectId === projectId) out.push(`${e.state === 'running' ? 'Running' : 'Waiting'} in the computer queue: ${clip(e.label || e.thread)}`)
  } catch {
    // No queue yet (start-up): nothing in it.
  }
  if (isSwitching(projectId)) out.push('A switch to another account')
  return [...new Set(out)]
}

const projectsList = () => getState().projects.map((p) => ({ id: p.id, name: p.name, path: p.path, linkedPaths: p.linkedPaths }))

function guard(projectId: string): Project {
  const p = findProject(projectId)
  if (isAssistant(p)) throw new Error('EVANI AI’s folder can’t be changed.')
  if (p.quickChat) throw new Error('A chat’s folder can’t be changed.')
  return p
}

// ---- The switch, as all-or-nothing steps ----

// Close the project's idle sessions (its chat, its web chats) so they start again in the new folder.
// Returns whether its chat was open, to reopen it afterwards.
function closeIdleSessions(projectId: string): { chatWasOpen: boolean } {
  const s = chat.chatStatus(projectId)
  const chatWasOpen = s.connected
  if (s.connected && !s.busy) chat.stopChat(projectId)
  for (const w of chat.projectWebChats(projectId)) if (w.connected && !w.busy) chat.stopChat(w.id)
  return { chatWasOpen }
}

function referenceSteps(projectId: string, from: string, to: string, o: { keepOld: boolean }, opened: { chatWasOpen: boolean }): Step[] {
  let copies: string[] = []
  let before: Project | null = null
  return [
    {
      name: 'sessions',
      run: () => {
        Object.assign(opened, closeIdleSessions(projectId))
      },
      undo: () => {} // they start again by themselves (the reopen below, or your next message)
    },
    {
      name: 'conversations',
      run: async () => {
        for (const account of knownAccounts()) {
          const dir = projectsDirFor(account)
          const src = path.join(dir, projectSlug(from))
          const dst = path.join(dir, projectSlug(to))
          if (src.toLowerCase() === dst.toLowerCase()) continue
          copies = copies.concat(await mergeCopy(src, dst))
        }
      },
      undo: async () => {
        await undoMergeCopy(copies)
        copies = []
      }
    },
    {
      name: 'project record',
      run: () => {
        updateState((s) => {
          const i = s.projects.findIndex((p) => p.id === projectId)
          if (i < 0) throw new Error('The project is no longer in the list.')
          before = structuredClone(s.projects[i])
          const next = rewritePaths(s.projects[i], from, to)
          next.path = to
          delete next.pendingPathMove
          if (o.keepOld) next.oldCopy = { path: from, movedAt: Date.now() }
          s.projects[i] = next
        })
        chat.chatFolderChanged(projectId, to)
      },
      undo: () => {
        if (!before) return
        const was = before
        updateState((s) => {
          const i = s.projects.findIndex((p) => p.id === projectId)
          if (i >= 0) s.projects[i] = { ...was, ...(s.projects[i].pendingPathMove ? { pendingPathMove: s.projects[i].pendingPathMove } : {}) }
        })
        chat.chatFolderChanged(projectId, from)
      }
    }
  ]
}

async function reopenAt(projectId: string, folder: string, chatWasOpen: boolean): Promise<void> {
  rewatchProject(projectId, folder)
  changed()
  if (chatWasOpen) {
    const p = getState().projects.find((x) => x.id === projectId)
    if (p) await chat.openChat(p, undefined, { idle: true }).catch((e) => log(`reopen chat: ${(e as Error).message}`))
  }
}

// Tests only (headless, VIBEDECK_CHAT_TEST=1): a forced failure at one point of the next move.
let failNext: FailPoint | undefined

const moves = createPathMoves({
  preflight(id, to) {
    const p = getState().projects.find((x) => x.id === id)
    if (!p) return 'Unknown project'
    return preflightMove({ source: p.path, dest: to, projectId: id, projects: projectsList(), protectedFolder: updateSourceDir() })
  },
  project(id) {
    const p = getState().projects.find((x) => x.id === id)
    return p ? { id: p.id, name: p.name, path: p.path, ...(p.pendingPathMove ? { pending: p.pendingPathMove } : {}) } : undefined
  },
  pendingIds: () => getState().projects.filter((p) => p.pendingPathMove).map((p) => p.id),
  save(id, pending) {
    updateState((s) => {
      const p = s.projects.find((x) => x.id === id)
      if (!p) return
      if (pending) p.pendingPathMove = pending
      else delete p.pendingPathMove
    })
  },
  running: runningIn,
  async move(id, to, signal, onStage) {
    const p = findProject(id)
    const from = p.path
    const opened = { chatWasOpen: false }
    const failAt = failNext
    failNext = undefined
    return performMove({
      source: from,
      dest: to,
      projectId: id,
      projects: projectsList(),
      signal,
      onStage,
      running: () => runningIn(id),
      quiet: () => {
        pauseWatching(id)
        closeHtmlServerFor(from)
      },
      resume: (folder) => reopenAt(id, folder, opened.chatWasOpen),
      switchSteps: (dest) => referenceSteps(id, from, dest, { keepOld: true }, opened),
      reopen: (dest) => reopenAt(id, dest, opened.chatWasOpen),
      ...(failAt ? { failAt } : {}),
      log
    })
  },
  notice: (id, text, tone) => chat.postNotice(id, text, tone),
  changed,
  now: Date.now,
  log
})

let timer: NodeJS.Timeout | null = null
function checkSoon(): void {
  if (timer || !getState().projects.some((p) => p.pendingPathMove && !p.pendingPathMove.failed)) return
  timer = setTimeout(() => {
    timer = null
    void moves.checkAll().catch((e) => log(`check failed: ${(e as Error).message}`))
  }, SETTLE_MS)
  timer.unref?.()
}

// Work starting in the project being copied: stop the copy; it waits again.
function workMayHaveStarted(projectId: string): void {
  if (moves.activeId() === projectId && runningIn(projectId).length) moves.workStarted(projectId)
}

chat.onTurnEnd(() => checkSoon())
chat.onBusyChange((projectId, busy) => {
  if (busy) workMayHaveStarted(projectId)
  else checkSoon()
})
onActivityChange((projectId) => {
  workMayHaveStarted(projectId)
  if (getState().projects.find((p) => p.id === projectId)?.pendingPathMove) checkSoon()
})
if (!headless || process.env.VIBEDECK_CHAT_TEST === '1') {
  setInterval(() => checkSoon(), TICK_MS).unref()
  setTimeout(() => checkSoon(), 5000).unref() // a move saved before Evani.App closed carries on
}

// ---- Relink only, a second linked folder, the old copy ----

async function relink(projectId: string, newPath: string, acknowledged: boolean): Promise<AppState> {
  const p = guard(projectId)
  const busy = runningIn(projectId)
  if (busy.length) throw new Error(`Wait until the project’s work finishes, then relink it. Still running: ${busy.join('; ')}.`)
  const checked = await relinkCheck({ projectId, oldPath: p.path, newPath, projects: projectsList(), protectedFolder: updateSourceDir() })
  if (checked.problem) throw new Error(checked.problem)
  if (checked.verdict !== 'same' && !acknowledged) throw new Error('Please confirm this is the same project first.')
  const opened = { chatWasOpen: false }
  pauseWatching(projectId)
  closeHtmlServerFor(p.path)
  const steps = referenceSteps(projectId, p.path, newPath, { keepOld: false }, opened)
  try {
    await runAllOrNothing(steps, log)
  } catch (e) {
    await reopenAt(projectId, p.path, opened.chatWasOpen)
    throw e
  }
  await reopenAt(projectId, newPath, opened.chatWasOpen)
  chat.postNotice(projectId, `The project now uses ${newPath}. No files were copied, moved or changed.`, 'info')
  return getState()
}

function link(projectId: string, folder: string): AppState {
  const p = guard(projectId)
  const linked = (p.linkedPaths ?? []).map((l) => l.path)
  const problem = linkProblem({ projectId, mainPath: p.path, linked, newPath: folder, projects: projectsList() })
  if (problem) throw new Error(problem)
  const clean = path.resolve(folder)
  const state = updateState((s) => {
    const x = s.projects.find((q) => q.id === projectId)
    if (!x) return
    const already = (x.allowedPaths ?? []).some((a) => sameFolder(a, clean) || isInside(clean, a))
    x.linkedPaths = [...(x.linkedPaths ?? []), { path: clean, addedAt: Date.now(), ...(already ? {} : { allowed: true }) }]
    if (!already) x.allowedPaths = [...(x.allowedPaths ?? []), clean]
  })
  chat.postNotice(projectId, `${clean} is now linked to this project as a second folder. Helpers keep working in the main folder.`, 'info')
  changed()
  return state
}

function unlink(projectId: string, folder: string): AppState {
  guard(projectId)
  const state = updateState((s) => {
    const x = s.projects.find((q) => q.id === projectId)
    if (!x) return
    const hit = (x.linkedPaths ?? []).find((l) => sameFolder(l.path, folder))
    if (!hit) return
    x.linkedPaths = (x.linkedPaths ?? []).filter((l) => l !== hit)
    if (!x.linkedPaths.length) delete x.linkedPaths
    if (hit.allowed) x.allowedPaths = (x.allowedPaths ?? []).filter((a) => !sameFolder(a, hit.path))
  })
  changed()
  return state
}

async function removeOld(projectId: string, confirm: unknown): Promise<AppState> {
  const p = guard(projectId)
  const old = p.oldCopy?.path
  if (!old) throw new Error('There’s no old copy to remove.')
  const problem = removeOldProblem({ projectId, oldPath: old, currentPath: p.path, confirm, token: removeConfirmToken(old), projects: projectsList() })
  if (problem) throw new Error(problem)
  try {
    await removeTree(old)
  } catch (e) {
    throw new Error(`Some of the old copy couldn’t be removed (a file may be open in another program). The project itself is fine. Try again later. (${(e as Error).message})`)
  }
  const state = updateState((s) => {
    const x = s.projects.find((q) => q.id === projectId)
    if (x) delete x.oldCopy
  })
  chat.postNotice(projectId, `The old copy at ${old} was removed.`, 'info')
  changed()
  return state
}

function forgetOld(projectId: string): AppState {
  guard(projectId)
  return updateState((s) => {
    const x = s.projects.find((q) => q.id === projectId)
    if (x) delete x.oldCopy
  })
}

async function pick(projectId: string, mode: string): Promise<{ picked: string; dest: string; problem: string | null; check?: RelinkCheck } | null> {
  const p = guard(projectId)
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const title = mode === 'move' ? 'Where should the project move to?' : mode === 'relink' ? 'Where is the project’s folder now?' : 'Which folder should be linked?'
  const options = { title, defaultPath: path.dirname(p.path), properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] }
  const r = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  if (r.canceled || !r.filePaths[0]) return null
  return describePick(projectId, mode, r.filePaths[0])
}

// What a picked (or typed) folder means for each mode: where a move would go and whether it can.
async function describePick(projectId: string, mode: string, picked: string): Promise<{ picked: string; dest: string; problem: string | null; check?: RelinkCheck }> {
  const p = guard(projectId)
  if (mode === 'move') {
    const dest = suggestDest(picked, path.basename(p.path), fs.existsSync, (d) => {
      try {
        return fs.readdirSync(d).length === 0
      } catch {
        return false
      }
    })
    return { picked, dest, problem: preflightMove({ source: p.path, dest, projectId, projects: projectsList(), protectedFolder: updateSourceDir() }) }
  }
  if (mode === 'relink') {
    const check = await relinkCheck({ projectId, oldPath: p.path, newPath: picked, projects: projectsList(), protectedFolder: updateSourceDir() })
    return { picked, dest: picked, problem: check.problem ?? null, check }
  }
  return { picked, dest: picked, problem: linkProblem({ projectId, mainPath: p.path, linked: (p.linkedPaths ?? []).map((l) => l.path), newPath: picked, projects: projectsList() }) }
}

export function pathMoveStatus(projectId: string): PathMoveStatus {
  return moves.status(projectId)
}

// ---- Requests from the window ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerProjectPathHandlers(handle: Handle): void {
  handle('projectPath:status', (id: string) => pathMoveStatus(String(id)))
  handle('projectPath:pick', (id: string, mode: string) => pick(String(id), String(mode)))
  handle('projectPath:describe', (id: string, mode: string, folder: string) => describePick(String(id), String(mode), String(folder)))
  handle('projectPath:move', async (id: string, dest: string) => {
    guard(String(id))
    const s = await moves.request(String(id), path.resolve(String(dest)))
    changed()
    return s
  })
  handle('projectPath:cancel', (id: string) => {
    const done = moves.cancel(String(id))
    if (!done && moves.activeId() === String(id)) throw new Error('It’s switching over now and will finish in a moment.')
    changed()
    return pathMoveStatus(String(id))
  })
  handle('projectPath:retry', (id: string) => moves.retry(String(id)))
  handle('projectPath:relink', (id: string, folder: string, acknowledged: boolean) => relink(String(id), path.resolve(String(folder)), !!acknowledged))
  handle('projectPath:link', (id: string, folder: string) => link(String(id), String(folder)))
  handle('projectPath:unlink', (id: string, folder: string) => unlink(String(id), String(folder)))
  handle('projectPath:removeOld', (id: string, confirm: string) => removeOld(String(id), confirm))
  handle('projectPath:forgetOld', (id: string) => forgetOld(String(id)))
}

// ---- Test instances only (headless, VIBEDECK_CHAT_TEST=1) ----
if (headless && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as any).__vibedeckPathMoveTest = { checkAll: () => moves.checkAll(), failNext: (at: FailPoint) => (failNext = at), running: runningIn }
}
