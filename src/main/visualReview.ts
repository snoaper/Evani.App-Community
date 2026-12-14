// "Compare before & after" for a thread's web pages (src/shared/visualReview.ts):
// the main-process side. When you press it on a "ready to check" card:
//
//   1. whose work    the thread's own (threadScopeCore.ts): its commits (made
//                    while it worked) or its uncommitted edits, never another
//                    thread's
//   2. which pages   the web pages among its files; per page, which two
//                    versions (before its first commit -> its last commit, or
//                    the last commit -> the working copy)
//   3. the servers   visualServe.ts: each version of each site gets a tiny
//                    local, read-only server (127.0.0.1) reading straight from
//                    git or the working copy
//   4. App Studio    an app App Studio reviews (no plain pages, e.g. a Vite
//                    app): its before-and-after review, with the same scope
//
// The servers stop when you close the comparison (or after a couple of idle
// hours). Nothing in the project is changed.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { VisualOpenResult, VisualStatus } from '../shared/visualReview'
import { isUserFacingPath, NO_PAGES_TO_COMPARE } from '../shared/userPages'
import type { AgentRun, ThreadReview } from '../shared/types'
import { getActivity } from './activity'
import { openReview, studioAppForFiles } from './appStudioReview'
import { findProject } from './store'
import { getThreadReviews } from './threadReview'
import { appShellCheck, othersUncommitted, planPages, threadPages } from './threadScopeCore'
import { buildPages, commitOf, gitText, newHost, stopHost, type SiteHost } from './visualServe'

const IDLE_MS = 2 * 3600_000

interface Session {
  id: string
  projectId: string
  agentId: string
  host: SiteHost
  timer: NodeJS.Timeout
}

const sessions = new Map<string, Session>()

function stopSession(s: Session): void {
  clearTimeout(s.timer)
  stopHost(s.host)
  sessions.delete(s.id)
}

export function closeVisual(sessionId: string): void {
  const s = sessions.get(String(sessionId))
  if (s) stopSession(s)
}

export function closeAllVisual(): void {
  for (const s of [...sessions.values()]) stopSession(s)
}

// What the thread's "Compare before & after" would show now, without starting anything: its pages, an app App Studio
// reviews, or why there is nothing (the card greys its button out with that, when shown and again on click).
type Resolved =
  | { kind: 'none'; why: string }
  | { kind: 'studio'; appId: string; before: string; after: string }
  | { kind: 'pages'; root: string; run: AgentRun; runs: readonly AgentRun[]; reviews: Record<string, ThreadReview>; pages: { working: string[]; committed: string[] }; own: NonNullable<ThreadReview['ownCommits']> }

async function resolveVisual(projectId: string, agentId: string): Promise<Resolved> {
  const project = findProject(String(projectId))
  const runs = getActivity(project.id).runs
  const run = runs.find((r) => r.id === String(agentId))
  if (!run) return { kind: 'none', why: 'That thread isn’t in this project any more.' }
  const { reviews, gitRoot } = await getThreadReviews(project)
  const review: ThreadReview | undefined = reviews[run.id]
  if (!review) return { kind: 'none', why: 'The thread is still working, or its changes can’t be read yet.' }
  if (!gitRoot || review.noGit) return { kind: 'none', why: 'This project isn’t in git, so there’s no earlier version to compare with.' }
  const root = gitRoot
  const own = review.ownCommits ?? []
  const hasFile = (rel: string) => fs.existsSync(path.join(root, ...rel.split('/')))
  const pages = threadPages({ uncommitted: review.uncommitted, ownFiles: review.ownFiles, hasFile, isAppShell: appShellCheck(root) })
  if (pages.working.length || pages.committed.length) return { kind: 'pages', root, run, runs, reviews, pages, own }
  // No plain pages: an app App Studio reviews gets its own before-and-after, with the same scope.
  const files = (review.uncommitted.length ? review.uncommitted : (review.ownFiles ?? [])).filter(isUserFacingPath)
  const app = studioAppForFiles(project.id, project.path, root, files)
  if (!app) return { kind: 'none', why: NO_PAGES_TO_COMPARE }
  const committedOnly = !review.uncommitted.length && own.length > 0
  const before = committedOnly ? ((await commitOf(root, `${own[own.length - 1].hash}^`)) ?? 'head') : 'head'
  return { kind: 'studio', appId: app.id, before, after: committedOnly ? own[0].hash : 'working' }
}

// The card's check (when it is shown and again on click): is there something to compare? Nothing is started.
export async function visualStatus(projectId: string, agentId: string): Promise<VisualStatus> {
  const r = await resolveVisual(projectId, agentId)
  return r.kind === 'none' ? { ok: false, why: r.why } : { ok: true, review: r.kind }
}

export async function openVisual(projectId: string, agentId: string): Promise<VisualOpenResult> {
  const project = findProject(String(projectId))
  const resolved = await resolveVisual(project.id, agentId)
  if (resolved.kind === 'none') return resolved
  if (resolved.kind === 'studio') {
    await openReview(project.id, resolved.appId, { before: resolved.before, after: resolved.after })
    return { kind: 'studio', appId: resolved.appId }
  }
  const { root, run, runs, reviews, pages, own } = resolved

  // A fresh session (an older one for the same thread goes).
  for (const old of [...sessions.values()]) if (old.projectId === project.id && old.agentId === run.id) stopSession(old)
  const id = crypto.randomUUID()
  const session: Session = { id, projectId: project.id, agentId: run.id, host: newHost(root), timer: setTimeout(() => closeVisual(id), IDLE_MS) }
  session.timer.unref?.()
  sessions.set(id, session)
  try {
    const list = await buildPages(session.host, planPages({ working: pages.working, committed: pages.committed, ownCommits: own }), own)
    if (!list.length) {
      stopSession(session)
      return { kind: 'none', why: 'Its pages couldn’t be read from git or the project folder.' }
    }
    return { kind: 'pages', id, projectId: project.id, agentId: run.id, title: run.task, pages: list, notes: await notesFor(root, run.id, runs, reviews, pages, own) }
  } catch (e) {
    stopSession(session)
    throw e
  }
}

// Plain-words caveats: other threads' uncommitted edits in the same pages, and
// pages changed again since its commits (not shown).
async function notesFor(
  root: string,
  agentId: string,
  runs: readonly AgentRun[],
  reviews: Record<string, ThreadReview>,
  pages: { working: string[]; committed: string[] },
  own: readonly { hash: string }[]
): Promise<string[]> {
  const notes: string[] = []
  const working = new Set(pages.working.map((p) => p.toLowerCase()))
  for (const other of othersUncommitted(runs, reviews, agentId, root)) {
    const shared = other.files.filter((f) => working.has(f.toLowerCase()))
    if (!shared.length) continue
    notes.push(
      `“${other.title}” also changed ${shared.length === 1 ? shared[0] : `${shared.length} of these pages`} and hasn’t committed it, so the after side may show some of its edits too.`
    )
  }
  if (pages.committed.length && own.length) {
    const status = await gitText(root, ['status', '--porcelain', '-z', '--', ...pages.committed]).catch(() => '')
    const since = await gitText(root, ['log', '--format=%h', `${own[0].hash}..HEAD`, '--', ...pages.committed]).catch(() => '')
    if (status.trim() || since.trim()) {
      notes.push('Some of these pages have changed again since (other work). That isn’t shown here: this compares only this thread’s own commits.')
    }
  }
  return notes
}

// ---- The bridge ----

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerVisualReview(handle: Handle): void {
  handle('visual:open', (projectId: string, agentId: string) => openVisual(String(projectId), String(agentId)))
  handle('visual:status', (projectId: string, agentId: string) => visualStatus(String(projectId), String(agentId)))
  handle('visual:close', (sessionId: string) => closeVisual(String(sessionId)))
}
