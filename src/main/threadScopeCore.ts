// Whose work a "ready to check" card is about: only the thread's own. No
// Electron or git here (threadReview.ts and visualReview.ts pass the facts in),
// so tests/visualReview.test.mjs runs it as it is.
//
//   when it worked   from its first write (a thread that was resumed has a
//                    later startedAt; its earlier commits still count)
//   its commits      commits made while it worked (from its first write until
//                    it finished) that contain files it wrote
//   the card         which pages changed in its commits or are still
//                    uncommitted, and the uncommitted ones another thread also
//                    changed ("mixed")
//   the comparison   per page: before its first commit -> its last commit, or
//                    the last commit -> the working copy for uncommitted pages

import fs from 'node:fs'
import path from 'node:path'
import type { AgentRun, ThreadReview } from '../shared/types'
import { isUserPage, pagesFor, type VisualCard } from '../shared/visualReview'

export const COMMIT_SLACK = 2000 // ms: commit times are whole seconds

// When the thread started on its work: its run's start, or its first write if
// that's earlier (a resumed thread's run starts again; its writes don't).
export function workStart(startedAt: number, writes: readonly { time: number }[] | null | undefined): number {
  let start = startedAt
  for (const w of writes ?? []) if (w.time > 0 && w.time < start) start = w.time
  return start
}

export interface CommitFacts {
  hash: string
  time: number // ms
  subject: string
  files: Map<string, string> // key (lower-case on Windows) -> repo-relative path
}

// The thread's own commits: made while it worked, containing files it wrote. Newest first.
export function ownCommitsOf(commits: readonly CommitFacts[], keys: Iterable<string>, start: number, end: number): CommitFacts[] {
  const wanted = [...keys]
  return commits.filter((c) => c.time >= start - COMMIT_SLACK && c.time <= end + COMMIT_SLACK && wanted.some((k) => c.files.has(k)))
}

// Its own commits for the before-and-after when none was made while it worked: the work was committed only after it
// finished (you saved it later from the Git tab, or a merge took it). Then the commits that took its last writes to files
// of its own (`holders`, by hash) stand in, newest first, as on the Threads tab's "Committed <hash>" line. Without this
// the card's "Compare before & after", raised while the edits were uncommitted, found nothing to show once they were
// committed ("This work has no pages to compare", the card-open-buttons root cause, 2026-11-15). Commits holding only
// files other threads touched too never stand in (`holders` has none of those).
export function laterOwnCommits<C extends { hash: string }>(inWindow: C[], commits: readonly C[], holders: ReadonlyMap<string, unknown>): C[] {
  if (inWindow.length || !holders.size) return inWindow
  return commits.filter((c) => holders.has(c.hash))
}

// What a ready card offers for a thread's work (null: the card stays as it was).
export function visualCardFor(o: {
  uncommitted: readonly string[] // its files, not committed (repo-relative)
  ownFiles?: readonly string[] // its files, in its own commits
  ownCommits?: readonly { short: string }[] // newest first
  others?: readonly { title: string; files: readonly string[] }[] // other threads' uncommitted files
  studioApp?: { id: string; name: string } | null // an app App Studio reviews, that the files are in
  isAppShell?: (rel: string) => boolean
}): VisualCard | null {
  const working = pagesFor(o.uncommitted, { isAppShell: o.isAppShell })
  const workingKeys = new Set(working.map((p) => p.toLowerCase()))
  const committed = pagesFor(o.ownFiles ?? [], { isAppShell: o.isAppShell }).filter((p) => !workingKeys.has(p.toLowerCase()))
  const commits = (o.ownCommits ?? []).map((c) => c.short)
  if (!working.length && !committed.length) {
    if (!o.studioApp || (!o.uncommitted.length && !o.ownFiles?.length)) return null
    return {
      review: 'studio',
      pages: 0,
      committed: 0,
      working: 0,
      scope: o.uncommitted.length ? 'working' : 'commit',
      ...(commits.length && !o.uncommitted.length ? { commits } : {})
    }
  }
  const others = (o.others ?? []).filter((t) => t.files.some((f) => workingKeys.has(f.replace(/\\/g, '/').toLowerCase()))).map((t) => t.title)
  return {
    review: 'pages',
    pages: working.length + committed.length,
    committed: committed.length,
    working: working.length,
    scope: working.length ? (others.length ? 'mixed' : 'working') : 'commit',
    ...(committed.length && commits.length ? { commits } : {}),
    ...(others.length ? { others: [...new Set(others)] } : {})
  }
}

// ---- The comparison's plan ----

export type SideRef = { kind: 'commit'; ref: string } | { kind: 'working' }

export interface PagePlan {
  path: string
  before: SideRef // a git ref ("abc123^", "HEAD") to read the page from
  after: SideRef
}

// Per page, which two versions to show. `ownCommits` newest first.
export function planPages(o: { working: readonly string[]; committed: readonly string[]; ownCommits: readonly { hash: string }[] }): PagePlan[] {
  const oldest = o.ownCommits[o.ownCommits.length - 1]
  const newest = o.ownCommits[0]
  const inWorking = new Set(o.working.map((p) => p.toLowerCase()))
  const plans: PagePlan[] = []
  for (const path of o.committed) {
    if (inWorking.has(path.toLowerCase()) || !oldest) continue
    plans.push({ path, before: { kind: 'commit', ref: `${oldest.hash}^` }, after: { kind: 'commit', ref: newest.hash } })
  }
  for (const path of o.working) plans.push({ path, before: { kind: 'commit', ref: 'HEAD' }, after: { kind: 'working' } })
  return plans
}

// The thread's web pages from its review (repo-relative), split by where they are.
export function threadPages(o: { uncommitted: readonly string[]; ownFiles?: readonly string[]; hasFile?: (rel: string) => boolean; isAppShell?: (rel: string) => boolean }): {
  working: string[]
  committed: string[]
} {
  const working = pagesFor(o.uncommitted, { hasFile: o.hasFile, isAppShell: o.isAppShell })
  const keys = new Set(working.map((p) => p.toLowerCase()))
  const committed = pagesFor(o.ownFiles ?? [], { hasFile: o.hasFile, isAppShell: o.isAppShell }).filter((p) => !keys.has(p.toLowerCase()))
  return { working, committed }
}

export const anyWebPage = (files: readonly string[]) => files.some(isUserPage)

// Other threads' changes that aren't committed (relative to `base`, the git root):
// finished ones from their review, working ones from the files Evani.App saw them write.
export function othersUncommitted(
  runs: readonly Pick<AgentRun, 'id' | 'task' | 'endedAt' | 'files'>[],
  reviews: Record<string, Pick<ThreadReview, 'state' | 'uncommitted'>>,
  except: string,
  base: string
): { title: string; files: string[] }[] {
  const out: { title: string; files: string[] }[] = []
  for (const run of runs) {
    if (run.id === except) continue
    const r = reviews[run.id]
    const files = run.endedAt
      ? r && r.state !== 'resolved'
        ? [...r.uncommitted]
        : []
      : (run.files ?? []).map((f) => path.relative(base, f).split(path.sep).join('/')).filter((f) => f && !f.startsWith('..') && !path.isAbsolute(f))
    if (files.length) out.push({ title: run.task, files })
  }
  return out
}

// A framework app's index.html (a package.json beside it): only its dev server can show it.
export const appShellCheck =
  (base: string) =>
  (rel: string): boolean =>
    /(^|\/)index\.html?$/i.test(rel) && fs.existsSync(path.join(base, path.dirname(rel), 'package.json'))
