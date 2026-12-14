// "What's in this update": gathering the facts from git. Plain Node (no
// Electron), so tests/updateSummary.test.mjs runs it on a small temp repo.
// src/main/updateSummary.ts adds the running build, the call and the cache.
//
// As few git calls as possible, started side by side from the command thread
// (boundedRunCore.ts runBounded): on a busy PC every program start costs 0.5 s
// to 8 s and, started from the main thread, holds it up (2026-11-29: five calls,
// four one after another, took 7-13 s and the dialog gave up after 10). The
// plain list needs two calls (status with the branch, and the log since the
// running build); the summary's details two more (diff stat and one diff for
// the excerpt). `signal` stops every call still running (and what it started).

import fs from 'node:fs'
import path from 'node:path'
import { isBuildInput } from '../../scripts/buildFingerprint.mjs'
import { gitEnvironment, gitText } from './boundedRunCore'
import { LOG_FORMAT, MAX_COMMITS, parseCommits, parseStatusV2, type UpdateChanges } from '../shared/updateSummary'

// Each git call's own limit (the callers' limits are shorter: updateSummaryFlowCore.ts SUMMARY_LIMITS).
const GIT_CALL_MS = 15_000

function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  // GIT_OPTIONAL_LOCKS=0: a read never takes git's index lock, so it never waits on (or blocks) a merge landing.
  return gitText(cwd, args, {
    env: gitEnvironment(process.env, true),
    pre: ['-c', 'core.quotepath=off', '--literal-pathspecs'],
    timeoutMs: GIT_CALL_MS,
    maxBytes: 16 * 1024 * 1024,
    signal
  })
}

// A failed read counts as empty, unless the caller stopped it (then the whole gather stops).
const ok = <T>(p: Promise<T>, fallback: T, signal?: AbortSignal) =>
  p.catch((e) => {
    if (signal?.aborted) throw e
    return fallback
  })

export interface GatherOptions {
  // Only files changed after this time (ms): the running build was made then, so an older
  // unsaved file is already in it. Deleted files have no time and stay.
  since?: number | null
  // Files to leave out: the ones a finished task accounts for (src/shared/pendingWork.ts).
  skip?: (file: string) => boolean
  // Only what the plain list needs (commits and changed files): no diff summary or excerpt, which
  // only the summary call reads ("What's in this update" shows this straight away).
  light?: boolean
  // Aborting it stops every git call still running (and what it started); the gather rejects.
  signal?: AbortSignal
}

const NL = String.fromCharCode(10)
const splitLines = (text: string): string[] => text.split(/\r?\n/)
const EXCERPT_FILES = 12
const EXCERPT_LINES = 14
const EXCERPT_CHARS = 3000

// `git diff -U0` output for several files → each file's changed lines.
export function splitDiff(raw: string): Map<string, string[]> {
  const byFile = new Map<string, string[]>()
  let lines: string[] | null = null
  let inHeader = false
  let from = ''
  for (const l of splitLines(raw)) {
    if (l.startsWith('diff --git ')) {
      lines = null
      inHeader = true
      from = ''
      continue
    }
    if (inHeader) {
      if (l.startsWith('--- ')) from = l.slice(4).replace(/^a\//, '')
      else if (l.startsWith('+++ ')) {
        const to = l.slice(4)
        const file = to === '/dev/null' ? from : to.replace(/^b\//, '')
        lines = byFile.get(file) ?? []
        byFile.set(file, lines)
      } else if (l.startsWith('@@')) inHeader = false
      continue
    }
    if (lines && /^[+-]/.test(l)) lines.push(l)
  }
  return byFile
}

// A short look at what the changes do: the first changed lines of a few files (a new file: its
// first lines). Plain text for the summary call, never shown. One git call for all of them.
export async function diffExcerpt(appDir: string, files: string[], signal?: AbortSignal): Promise<string> {
  const some = files.slice(0, EXCERPT_FILES)
  if (!some.length) return ''
  const byFile = splitDiff(await ok(git(appDir, ['diff', 'HEAD', '-U0', '--no-color', '--', ...some], signal), '', signal))
  const parts: string[] = []
  for (const file of some) {
    let lines = byFile.get(file) ?? []
    if (!lines.length) {
      try {
        lines = splitLines(fs.readFileSync(path.join(appDir, file), 'utf8'))
          .filter((l) => l.trim())
          .map((l) => '+' + l)
      } catch {
        // Deleted, or not text.
      }
    }
    if (lines.length) parts.push([file, ...lines.slice(0, EXCERPT_LINES).map((l) => l.slice(0, 160))].join(NL))
  }
  const text = parts.join(NL + NL)
  return text.length > EXCERPT_CHARS ? text.slice(0, EXCERPT_CHARS - 1) + '…' : text
}

// git's words when the running build's commit isn't in this repo (a build from elsewhere, or history rewritten).
const UNKNOWN_COMMIT = /bad revision|unknown revision|ambiguous argument|bad object|invalid revision|not a valid object/i

// Commits between the running build and HEAD, plus the build files with
// changes not saved in git yet. `runningCommit` null (unknown, or not in this
// repo): no commits are listed, only the unsaved changes.
export async function gatherChanges(appDir: string, runningCommit: string | null, opts: GatherOptions = {}): Promise<UpdateChanges> {
  const signal = opts.signal
  signal?.throwIfAborted()
  // Side by side: the status (HEAD's commit and the changed files) and every commit since the running build
  // (the first MAX_COMMITS listed, the rest counted). An unknown commit makes the log fail: no commits then.
  const log = runningCommit
    ? git(appDir, ['log', '--no-merges', LOG_FORMAT, `${runningCommit}..HEAD`], signal).then(
        (raw) => ({ raw, known: true }),
        (e: Error) => {
          if (signal?.aborted) throw e
          return { raw: '', known: !UNKNOWN_COMMIT.test(e.message) }
        }
      )
    : Promise.resolve({ raw: '', known: false })
  const [status, logged] = await Promise.all([ok(git(appDir, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], signal), '', signal), log])
  const { head, files } = parseStatusV2(status)
  const known = logged.known ? runningCommit : null
  const all = known && head && known !== head ? parseCommits(logged.raw) : []
  const commits = all.slice(0, MAX_COMMITS)
  const moreCommits = all.length - commits.length
  const modifiedSince = (p: string): boolean => {
    if (!opts.since) return true
    try {
      return fs.statSync(path.join(appDir, p)).mtimeMs > opts.since
    } catch {
      return true // deleted
    }
  }
  const uncommitted = files.filter((p) => isBuildInput(p) && modifiedSince(p) && !opts.skip?.(p))
  const light: UpdateChanges = { runningCommit: known, head, commits, moreCommits, uncommitted, diffStat: '' }
  return opts.light ? light : addDetails(appDir, light, signal)
}

// What only the summary call reads: the diff stat and a short excerpt of the unsaved changes (two git calls, side by side).
export async function addDetails(appDir: string, changes: UpdateChanges, signal?: AbortSignal): Promise<UpdateChanges> {
  const { uncommitted } = changes
  if (!uncommitted.length) return changes
  const [stat, excerpt] = await Promise.all([ok(git(appDir, ['diff', 'HEAD', '--shortstat', '--', ...uncommitted.slice(0, 200)], signal), '', signal), diffExcerpt(appDir, uncommitted, signal)])
  return { ...changes, diffStat: stat.trim(), ...(excerpt ? { diffExcerpt: excerpt } : {}) }
}
