// Whether a helper's work is merged, by Evani.App's own look at git (workerEndCore.ts mergedProof): a commit its final
// report names is in the project folder's current branch, and was made since the day before it started (an old commit it
// only quotes doesn't count). Electron-free.
//
// The app asks through createMergedCheck (asyncGit underneath): git runs off the main thread, at most MAX_GIT_AT_ONCE
// processes at once, and answers git gave that can't change are remembered. Freeze fix, 2026-11-08: the synchronous
// version below ran up to 13 blocking git calls per finished thread on every Threads review (each allowed 3 s), and a
// hanging git held the main process for 64.8 s (health log, mergedCommitHash → mergedLineFor → syncReady).
// The synchronous helpers stay for tests and one-off tools; nothing in the main process should call syncGit on a timer.
import { execFile, execFileSync } from 'node:child_process'
import { commitHashesIn } from './workerEndCore'

export type GitRun = (args: string[]) => { code: number; out: string }
const DAY_MS = 24 * 3600_000

export function mergedCommitIn(git: GitRun, report: string, startedAt: number): boolean {
  return mergedCommitHash(git, report, startedAt) !== null
}

// The commit that proves it (as the report names it), or null: the ready card's "Merged into …" line (doneCheck.ts).
export function mergedCommitHash(git: GitRun, report: string, startedAt: number): string | null {
  for (const hash of commitHashesIn(report)) {
    const at = git(['log', '-1', '--format=%ct', hash, '--'])
    const time = Number(at.out.trim()) * 1000
    if (at.code !== 0 || !Number.isFinite(time) || time < startedAt - DAY_MS) continue
    if (git(['merge-base', '--is-ancestor', hash, 'HEAD']).code === 0) return hash
  }
  return null
}

// The branch checked out in `folder` (null: detached, or not a git folder).
export function currentBranch(git: GitRun): string | null {
  const r = git(['rev-parse', '--abbrev-ref', 'HEAD'])
  const b = r.code === 0 ? r.out.trim() : ''
  return b && b !== 'HEAD' ? b : null
}

// A bounded synchronous git in `folder` (tests and one-off tools only: it blocks the calling thread).
export const syncGit = (folder: string): GitRun => (args) => {
  try {
    const out = execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    return { code: 0, out }
  } catch (e) {
    const status = (e as { status?: unknown }).status
    return { code: typeof status === 'number' ? status : 1, out: '' }
  }
}

// ---- Off the main thread ----

// `final`: git itself ran and gave this exit code. Not final: it timed out, couldn't start or was killed, so the
// answer is unknown (never remembered, never taken as proof either way).
export interface GitAnswer {
  code: number
  out: string
  final: boolean
}
export type GitRunAsync = (args: string[]) => Promise<GitAnswer>

export const GIT_TIMEOUT_MS = 3000
// Off the main thread a slow git blocks nothing but its own slot, so it gets longer: the kill timer runs on the main
// event loop, and after a stall elsewhere a 3 s one fires late and kills git calls that had already finished.
export const ASYNC_GIT_TIMEOUT_MS = 10_000
export const MAX_GIT_AT_ONCE = 2

// At most `max` jobs at once; the rest wait in order. `peak` and `waiting` are for tests and the lag check.
export interface Limiter {
  <T>(job: () => Promise<T>): Promise<T>
  readonly active: number
  readonly waiting: number
  readonly peak: number
}
export function createLimiter(max: number): Limiter {
  let active = 0
  let peak = 0
  const queue: (() => void)[] = []
  const next = () => {
    if (active >= max) return
    const go = queue.shift()
    if (go) go()
  }
  const limit = (<T>(job: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      queue.push(() => {
        active++
        peak = Math.max(peak, active)
        let p: Promise<T>
        try {
          p = job()
        } catch (e) {
          p = Promise.reject(e)
        }
        p.then(resolve, reject).finally(() => {
          active--
          next()
        })
      })
      next()
    })) as Limiter
  Object.defineProperties(limit, {
    active: { get: () => active },
    waiting: { get: () => queue.length },
    peak: { get: () => peak }
  })
  return limit
}

// The one limit every merged check in this process shares (attention.ts, workerResume.ts, addinHooks.ts).
export const gitLimit = createLimiter(MAX_GIT_AT_ONCE)

// A read-only git in `folder` that never blocks the event loop: run under `limit`, killed after ASYNC_GIT_TIMEOUT_MS.
export const asyncGit = (folder: string, limit: Limiter = gitLimit): GitRunAsync => (args) =>
  limit(
    () =>
      new Promise<GitAnswer>((resolve) => {
        try {
          execFile('git', ['-C', folder, ...args], { encoding: 'utf8', timeout: ASYNC_GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => {
            if (!err) return resolve({ code: 0, out: String(stdout), final: true })
            const e = err as { code?: unknown; killed?: boolean; signal?: unknown }
            // Exited by itself with a status (1: "not an ancestor", 128: unknown commit): git's own answer.
            if (typeof e.code === 'number' && !e.killed && !e.signal) return resolve({ code: e.code, out: String(stdout ?? ''), final: true })
            resolve({ code: typeof e.code === 'number' ? e.code : 1, out: '', final: false })
          })
        } catch {
          resolve({ code: 1, out: '', final: false })
        }
      })
  )

// The checked-out commit and branch of a folder, in one git call (null: not a git folder, no commit yet, or git didn't answer).
export async function headOf(git: GitRunAsync): Promise<{ sha: string; branch: string | null } | null> {
  const r = await git(['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'])
  if (!r.final || r.code !== 0) return null
  const [sha, branch] = r.out.split(/\r?\n/).map((s) => s.trim())
  if (!/^[0-9a-f]{40,64}$/i.test(sha ?? '')) return null
  return { sha, branch: branch && branch !== 'HEAD' ? branch : null }
}

// The branch checked out in `folder`, off the main thread (null: detached, not a git folder, or git didn't answer).
export async function currentBranchAsync(git: GitRunAsync): Promise<string | null> {
  const r = await git(['rev-parse', '--abbrev-ref', 'HEAD'])
  const b = r.final && r.code === 0 ? r.out.trim() : ''
  return b && b !== 'HEAD' ? b : null
}

export interface MergedProof {
  hash: string // as the report names it
  branch: string | null // the branch it is merged into (null: a detached checkout)
}

const CACHE_CAP = 5000
export const MAX_CHECKS_AT_ONCE = 2

// The merged check with its memory. What it remembers can't go stale:
//  - a commit's time (git never changes it);
//  - "is <commit> in <HEAD sha>" (the commit graph never changes; a new HEAD is a new question);
//  - "git doesn't know <commit>" at a HEAD sha (everything in a HEAD's history is known, so it isn't in it).
// HEAD itself is asked afresh on every check (calls at the same moment for the same folder share one answer), so a
// merge, reset or checkout is seen on the next check. A git that times out or won't start is an unknown: the check
// stops there and says null ("not proven"), never "merged", and nothing about it is remembered.
export function createMergedCheck(o: { git?: (folder: string) => GitRunAsync } = {}) {
  const gitFor = o.git ?? ((folder: string) => asyncGit(folder))
  const times = new Map<string, number>()
  const verdicts = new Map<string, boolean>()
  const heads = new Map<string, Promise<{ sha: string; branch: string | null } | null>>()
  const remember = <V>(m: Map<string, V>, k: string, v: V) => {
    if (m.size >= CACHE_CAP) m.clear()
    m.set(k, v)
  }
  const headNow = (folder: string, git: GitRunAsync) => {
    const k = folder.toLowerCase()
    let p = heads.get(k)
    if (!p) {
      p = headOf(git).finally(() => heads.delete(k))
      heads.set(k, p)
    }
    return p
  }

  // Whole checks run MAX_CHECKS_AT_ONCE at a time, so with many finished threads each card's check finishes in turn
  // instead of every check's git calls taking turns and all of them finishing at the end.
  const checks = createLimiter(MAX_CHECKS_AT_ONCE)
  function proof(folder: string, report: string, startedAt: number): Promise<MergedProof | null> {
    if (!commitHashesIn(report).length) return Promise.resolve(null) // no git at all
    return checks(() => proofNow(folder, report, startedAt))
  }

  async function proofNow(folder: string, report: string, startedAt: number): Promise<MergedProof | null> {
    const hashes = commitHashesIn(report)
    const git = gitFor(folder)
    const head = await headNow(folder, git)
    if (!head) return null
    const f = folder.toLowerCase()
    for (const hash of hashes) {
      const at = `${f}\0${hash}`
      const inHead = `${f}\0${head.sha}\0${hash}`
      let time = times.get(at)
      if (time === undefined) {
        if (verdicts.get(inHead) === false) continue // unknown to git at this HEAD
        const r = await git(['log', '-1', '--format=%ct', hash, '--'])
        if (!r.final) return null // git didn't answer: unproven, and nothing more asked of it now
        const t = Number(r.out.trim()) * 1000
        if (r.code !== 0 || !Number.isFinite(t)) {
          remember(verdicts, inHead, false)
          continue
        }
        time = t
        remember(times, at, t)
      }
      if (time < startedAt - DAY_MS) continue
      let yes = verdicts.get(inHead)
      if (yes === undefined) {
        // Against the HEAD sha read above (not "HEAD"), so the answer matches what it is remembered under.
        const r = await git(['merge-base', '--is-ancestor', hash, head.sha])
        if (!r.final || (r.code !== 0 && r.code !== 1)) return null
        yes = r.code === 0
        remember(verdicts, inHead, yes)
      }
      if (yes) return { hash, branch: head.branch }
    }
    return null
  }

  return {
    proof,
    // For tests: how much is remembered.
    sizes: () => ({ times: times.size, verdicts: verdicts.size, headsInFlight: heads.size })
  }
}

// The process's one merged check (shared memory, shared git limit).
export const mergedCheck = createMergedCheck()
