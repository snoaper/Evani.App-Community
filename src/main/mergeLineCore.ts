// The merge line (docs/merge-line.md; MERGE-04): one line for every helper's green branch. A helper whose gate passed
// hands its branch in; ONE runner takes the head of the line, first in first out by the time each gate passed:
//
//   waiting -> rebasing   the helper's commits on the real tip of the main branch, in the line's own checkout, with the
//                         shared numbers given out (scripts/merge-line.mjs buildCandidate). A clash that is not only
//                         about a number: sent back, never merged.
//           -> gating     only what is provably stale runs again (scripts/mergeLineGate.mjs: content keys, never "main
//                         changed other files"). A fail, a hang (nothing finished for the stall limit) or the ceiling:
//                         sent back, naming the files. A check that keeps finishing tests is never cut short, and the
//                         time it waits for its turn in the computer queue counts against nothing (runQueuedPart).
//           -> merging    the merge gate once more on the line's own steps (mergeGateCore.ts, the last guard), a merge
//                         commit "Merge <branch>: …" on the tip, and `git merge --ff-only` in the project folder. Never
//                         update-ref: the main branch is never moved behind the checkout's back. The folder's branch
//                         and tip are read again right before the move, and the main branch is asked afterwards that
//                         it holds the commit. What only needs time (Restart & update building, another git command,
//                         the folder on another branch, its own unsaved changes) is waited for, never a fault.
//
// Only the head moves. A failing entry alone leaves the line and its thread is reopened with the reason; the next one
// starts on the unchanged tip. No "merge now", no "move to top", no batches, no speculative merges.
//
// Restart-safe: the git ref is the truth and line.json is intent. Each state is written before the step it announces
// (temp file, flushed, renamed over, the previous copy kept as line.json.bak); at start a half-done entry is settled by
// git alone (`merge-base --is-ancestor`), anything else goes back to waiting. One runner: runner.lock holds the PID, the
// process's start time and a token, its file time is the beat (10 s; stale after 35 s, the numbers of
// scripts/testResults.mjs), and it is read again just before the merge step.
//
// A fault of the line itself (its checkout can't be made, a script of its own crashed) is never an entry's fault: the
// line goes out of order for half an hour, every waiting branch is sent back saying so, and helpers merge themselves as
// before (MERGE-01) until it works again.
//
// Ideas only, no code copied (the research report, approaches 2, 5 and 6): a serial queue that tests the merged result,
// as Bors, Zuul and GitHub's merge queue do; an atomic write and a heartbeat lock, as write-file-atomic and
// proper-lockfile do. Electron-free and git-free: every outside step is a dep (tests/mergeLine.test.mjs).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { writeFileAtomic } from './atomicWriteCore'
import { failureFiles, type ToolEvent } from './doneGateCore'
import { mergeFacts, mergeGateDecision } from './mergeGateCore'
import { LINE_PROCESSING, lineOrder, type LineEntryState, type RunMergeLine } from '../shared/mergeLine'
import type { PartRecordView } from '../../scripts/mergeLinePart.mjs'

export const LINE_FILE_VERSION = 1
export const LOCK_BEAT_MS = 10_000
export const LOCK_STALE_MS = 35_000
/** How often one entry is rebased again because the main branch moved while it was checked. */
export const MAX_ATTEMPTS = 3
export const OUT_OF_ORDER_MS = 30 * 60_000
export const HOLD_RETRY_MS = 30_000
export const MOVES_KEPT = 500
/** Another git command holds the project folder's lock for a moment: asked again this often, this far apart, then held. */
export const GIT_BUSY_TRIES = 5
export const GIT_BUSY_WAIT_MS = 2_000
/** How long the line waits on unsaved changes in the project folder before the branch at its head goes back. */
export const FOLDER_HOLD_MS = 30 * 60_000
/** A git lock still there after this long: the orchestrator is told once (the line goes on waiting). */
export const BUSY_TELL_MS = 10 * 60_000
/** A plan that can't be worked out is the branch's own trouble; this many in a row is the line's. */
export const PLAN_FAULTS = 3

// ---- The line's file ----

export interface LineEntry {
  id: string
  seq: number // the order it was handed in
  projectId: string
  runId: string // the helper's thread
  branch: string
  head: string // the commit that was handed in
  into: string // the main branch it merges into
  worktree?: string
  summary?: string // what the merge commit says after "Merge <branch>: "
  gatePassedAt: number
  handedInAt: number
  state: LineEntryState
  attempts: number
  checks?: CheckAttempt[]
  jobId?: string
  startedAt?: number
  tip?: string // the main branch's tip its candidate stands on
  candidate?: string
  resolved?: boolean
  mergeCommit?: string // written before the merge step: `merge-base --is-ancestor` settles it after a restart
  plan?: { kind: string; why: string }
  // The whole plan of the check under way on `candidate` and `tip`, kept so a restarted line carries on with that very
  // check (its parts' records: scripts/mergeLinePart.mjs) instead of starting it again from zero (docs/merge-line.md
  // "Through a restart").
  check?: { plan: LinePlan; at: number }
  // Set at start (settle) on a check that was under way when the runner stopped: the next look carries it on, when its
  // candidate and tip still stand; anything else is a fresh check.
  resume?: boolean
}

/**
 * One move of the main branch made by the line: the chain of them proves nothing else moved it in between. `head`: the
 * commit that was handed in, so a branch whose merge went through is never put back in the line from its thread.
 */
export interface LineMove { from: string; to: string; at: number; head?: string }

export interface LineFile {
  v: number
  seq: number
  entries: LineEntry[]
  moves: LineMove[]
  outOfOrder?: { until: number; why: string }
}

export const emptyLine = (): LineFile => ({ v: LINE_FILE_VERSION, seq: 0, entries: [], moves: [] })
const lineFile = (dir: string) => path.join(dir, 'line.json')
const backupFile = (dir: string) => path.join(dir, 'line.json.bak')

function parseLine(text: string): LineFile | null {
  try {
    const j = JSON.parse(text)
    if (!j || j.v !== LINE_FILE_VERSION || !Array.isArray(j.entries)) return null
    return { v: LINE_FILE_VERSION, seq: Number(j.seq) || 0, entries: j.entries, moves: Array.isArray(j.moves) ? j.moves : [], ...(j.outOfOrder ? { outOfOrder: j.outOfOrder } : {}) }
  } catch {
    return null
  }
}

/** The line as it is on disk: its file, its backup when the file can't be read, or an empty line. */
export function readLineFile(dir: string): { line: LineFile; from: 'file' | 'backup' | 'none' } {
  for (const [file, from] of [[lineFile(dir), 'file'], [backupFile(dir), 'backup']] as const) {
    let text: string
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    const line = parseLine(text)
    if (line) return { line, from }
  }
  return { line: emptyLine(), from: 'none' }
}

export interface WriteDeps { rename?: (from: string, to: string) => Promise<void>; wait?: (ms: number) => Promise<void>; platform?: NodeJS.Platform }

/**
 * Saves the line: the copy on disk that still reads becomes line.json.bak, then the new one goes to a temporary file
 * beside it, is flushed to the disk and renamed over line.json (the rename tried again when Windows holds the file for a
 * moment: EPERM, EACCES, EBUSY). A crash at any point leaves a whole file: the old one or the new one, and the backup.
 */
export async function writeLineFile(dir: string, line: LineFile, deps: WriteDeps = {}): Promise<void> {
  const file = lineFile(dir)
  let before: string | null = null
  try { before = await fs.promises.readFile(file, 'utf8') } catch { /* the first save */ }
  if (before && parseLine(before)) await writeFileAtomic(backupFile(dir), before, deps)
  await writeFileAtomic(file, JSON.stringify(line, null, 1), deps)
}

// ---- One runner: the lock ----

export interface LineLockHolder { pid: number; started: number; host: string; token: string; at: number; beatAt: number }
export interface LockOptions { now?: number; pid?: number; started?: number; host?: string; alive?: (pid: number) => boolean; staleMs?: number }

const lockFile = (dir: string) => path.join(dir, 'runner.lock')
const PROCESS_STARTED = Math.round(Date.now() - process.uptime() * 1000)
export const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}

export function readLineLock(dir: string): LineLockHolder | null {
  try {
    const p = lockFile(dir)
    const holder = JSON.parse(fs.readFileSync(p, 'utf8'))
    return { ...holder, beatAt: fs.statSync(p).mtimeMs }
  } catch {
    return null
  }
}

/** A lock whose runner is gone: it stopped beating (a PID given to another program never beats), or its program ended. */
export function lineLockStale(holder: LineLockHolder | null, o: LockOptions = {}): boolean {
  if (!holder) return true
  if ((o.now ?? Date.now()) - holder.beatAt > (o.staleMs ?? LOCK_STALE_MS)) return true
  return holder.host === (o.host ?? os.hostname()) && !(o.alive ?? pidAlive)(holder.pid)
}

/** Takes the runner's lock (created only if absent), clearing a stale one first. */
export function takeLineLock(dir: string, o: LockOptions = {}): { ok: true; token: string } | { ok: false; holder: LineLockHolder | null } {
  const p = lockFile(dir)
  fs.mkdirSync(dir, { recursive: true })
  const now = o.now ?? Date.now()
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = crypto.randomBytes(8).toString('hex')
    try {
      const fd = fs.openSync(p, 'wx')
      try { fs.writeSync(fd, JSON.stringify({ pid: o.pid ?? process.pid, started: o.started ?? PROCESS_STARTED, host: o.host ?? os.hostname(), token, at: now })) } finally { fs.closeSync(fd) }
      // The file's time is the beat, on the caller's clock.
      try { fs.utimesSync(p, new Date(now), new Date(now)) } catch { /* its own time will do */ }
      return { ok: true, token }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return { ok: false, holder: null }
    }
    const holder = readLineLock(dir)
    if (holder && !lineLockStale(holder, o)) return { ok: false, holder }
    // Stale (or unreadable): moved aside under a name of our own, so only one taker wins, then one more try.
    const aside = `${p}.gone-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
    try { fs.renameSync(p, aside); fs.rmSync(aside, { force: true }) } catch { /* someone else moved it */ }
  }
  return { ok: false, holder: readLineLock(dir) }
}

export const lineLockOurs = (dir: string, token: string): boolean => readLineLock(dir)?.token === token

/** The beat: the lock's file time, only while it is still ours. */
export function beatLineLock(dir: string, token: string, now = Date.now()): boolean {
  if (!lineLockOurs(dir, token)) return false
  try { fs.utimesSync(lockFile(dir), new Date(now), new Date(now)); return true } catch { return false }
}

export function releaseLineLock(dir: string, token: string): void {
  try { if (lineLockOurs(dir, token)) fs.rmSync(lockFile(dir), { force: true }) } catch { /* not ours, or gone */ }
}

// ---- What the line asks of the outside ----

export interface GitResult { status: number; stdout: string; stderr: string }

export type CandidateResult =
  | { ok: true; candidate: string; base: string; resolved: boolean; renumbered?: { space: string; from: string; to: string }[]; nothing?: boolean }
  | { ok: false; kind: 'clash' | 'error'; why: string; files?: string[] }

export interface LinePart { part: 'full' | 'types' | 'tests'; kind: string; cls?: string; cores: number; files?: number; concurrency?: number }
export interface LinePlan {
  kind: 'same-tree' | 'keys-unchanged' | 'stale' | 'full'
  decision?: string
  why: string
  typecheck: boolean
  run: string[]
  smoke: string[]
  reused: string[]
  parts: LinePart[]
  light: boolean
  words?: string
  file?: string // where the plan was written for `merge-line.mjs run`
}
/** One part's result. `ms`: its own running time; `waitedMs`: how long it waited its turn in the computer queue first (never part of any limit). */
export interface PartResult { part: LinePart['part']; command: string; code: number | null; output: string; ms: number | null; waitedMs?: number; timedOut?: boolean; cancelled?: boolean; gone?: boolean }
export interface CheckAttempt {
  id: string
  candidateAttempt: number
  part: LinePart['part']
  purpose: 'gate' | 'diagnostic'
  decision?: string
  askedAt?: number
  startedAt?: number
  endedAt?: number
  ms: number | null
  admissionMs: number | null
  ownerPauseMs: number | null
  code: number | null
  outcome: 'waiting' | 'running' | 'passed' | 'failed' | 'cancelled' | 'timed-out' | 'interrupted' | 'error'
}

// Keep measurements in the entry already saved by the line. An existing detached process owns
// one attempt across restarts. Never charge reattachment time as another admission or run.
export function checkHistory(entry: LineEntry, part: LinePart['part'], save: () => Promise<void>, purpose: CheckAttempt['purpose'] = 'gate') {
  const rows = entry.checks ??= []
  const current = () => [...rows].reverse().find(a => a.candidateAttempt === entry.attempts && a.part === part && a.purpose === purpose)
  const checkpoint = () => save().catch(() => {}) // measurement only
  function begin(askedAt?: number, resumedAt?: number) {
    const last = current()
    if (last?.outcome === 'running' && resumedAt !== undefined) return last
    if (last && (last.outcome === 'waiting' || last.outcome === 'running')) last.outcome = 'interrupted'
    const row: CheckAttempt = {
      id: `${entry.id}:${rows.length + 1}`, candidateAttempt: entry.attempts, part, purpose,
      decision: decisionOf(entry), askedAt, startedAt: resumedAt,
      ms: null, admissionMs: null, ownerPauseMs: null, code: null, outcome: resumedAt === undefined ? 'waiting' : 'running'
    }
    rows.push(row)
    return row
  }
  function recover(rec: Extract<PartRecordView, { kind: 'done' | 'gone' }>) {
    const last = current()
    if (last && last.outcome !== 'running' && last.outcome !== 'waiting') return last
    const row = last ?? begin(undefined, rec.state?.startedAt)
    if (rec.kind === 'done') {
      row.ms = duration(rec.result.ms)
      row.endedAt = rec.result.at
      row.startedAt = rec.state?.startedAt ?? (row.ms == null ? undefined : rec.result.at - row.ms)
      row.code = rec.result.code
      row.outcome = resultOutcome(rec.result)
    } else row.outcome = 'interrupted'
    return row
  }
  return { begin, current, checkpoint, recover }
}
export type CheckHistory = ReturnType<typeof checkHistory>
const decisionOf = (entry: LineEntry) => {
  const label = entry.check?.plan.decision
  return label && ['conflict', 'outside', 'missing-pass', 'runtime', 'sensitive', 'file-set', 'coverage', 'same-tree', 'keys-unchanged', 'stale'].includes(label) ? label : undefined
}

// Two light parts can overlap. Use the union of measured intervals for elapsed execution.
// No estimate of a missing interval, even if an enclosing wall clock is available.
export function checkRunMs(checks: readonly CheckAttempt[]): number | null {
  if (!checks.length) return null
  let end = 0
  let elapsed = 0
  for (const a of [...checks].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))) {
    if (a.ms === 0) continue
    if (a.startedAt == null || a.ms == null) return null
    const until = a.startedAt + a.ms
    elapsed += Math.max(0, until - Math.max(end, a.startedAt))
    end = Math.max(end, until)
  }
  return elapsed
}
const duration = (v: number | null) => v != null && Number.isFinite(v) && v >= 0 ? v : null
const resultOutcome = (r: Pick<PartResult, 'code' | 'timedOut' | 'cancelled' | 'gone'>): CheckAttempt['outcome'] =>
  r.cancelled ? 'cancelled' : r.timedOut || r.code === 124 ? 'timed-out' : r.gone || r.code == null ? 'interrupted' : r.code === 0 ? 'passed' : 'failed'
export interface PlanAsk { tested: string; base: string; candidate: string; outside: boolean; resolved: boolean }

export interface LineDeps {
  jobId?: (entry: LineEntry) => string | undefined
  dir: string // the line's folder (line.json, runner.lock, log.jsonl)
  project: string // the project folder: the live checkout of the main branch
  work: string // the line's own checkout
  git: (cwd: string, args: string[]) => Promise<GitResult>
  ensureWork: (tip: string) => Promise<void> // the line's checkout exists (throws: a fault of the line)
  candidate: (entry: LineEntry, tip: string) => Promise<CandidateResult>
  plan: (entry: LineEntry, ask: PlanAsk) => Promise<LinePlan>
  runPart: (entry: LineEntry, plan: LinePlan, part: LinePart, history: CheckHistory) => Promise<PartResult>
  // After a restart: the line's checkout is still exactly at the entry's candidate (and git still knows that commit), so
  // its check may carry on there. Left out: never carried on (a fresh check, as before).
  resumable?: (entry: LineEntry) => Promise<boolean>
  // Ends every check part still running in the line's checkout from an earlier runner (before the checkout is moved for a
  // new candidate), except those of `keep` on its own candidate and tip.
  stopParts?: (keep?: LineEntry) => Promise<void>
  // The entry left the line: its parts' records go.
  dropRecords?: (entry: LineEntry) => void
  // The test files still red on the combined result, run alone on the main branch's tip: those red there too (by short
  // name), [] when they pass there, null when it could not be told. Only ever adds words to a branch that goes back.
  redOnTip?: (entry: LineEntry, tip: string, files: string[], history: CheckHistory) => Promise<string[] | null>
  roomForTwo?: () => boolean | Promise<boolean> // RAM, CPU and GPU all under 80%: two light parts may run together
  building?: () => boolean // Restart & update is building from the project folder: nothing merges meanwhile
  // The move into the project folder as one save for the safe point before Evani.App closes (commons/engine.ts savePoint,
  // REPO-16's brief wait): the function that ends it, or null while Evani.App is closing (then the line holds).
  moving?: () => (() => void) | null
  tell?: (entry: LineEntry, state: RunMergeLine) => void // the thread's own record
  sendBack?: (entry: LineEntry, reason: string, kind: 'entry' | 'line') => void | Promise<void> // its thread, reopened
  heldUp?: (entry: LineEntry, why: string, minutes: number) => void // the line waits on the project folder: someone is told, once
  now?: () => number
  log?: (line: string) => void
  every?: (ms: number, fn: () => void) => () => void
  sleep?: (ms: number) => Promise<void>
  lock?: LockOptions
  write?: WriteDeps
}

export interface HandIn { projectId: string; runId: string; branch: string; head: string; into: string; worktree?: string; summary?: string; gatePassedAt?: number }
export type HandInResult =
  | { ok: true; place: number; entry: LineEntry; already?: boolean }
  | { ok: false; kind: 'out-of-order' | 'busy' | 'locked' | 'error'; why: string }

// ---- Pure parts ----

/**
 * Git's own words for the line's checkout (src/main/mergeLine.ts ensureWork). Made detached at the tip, also over the
 * registration a vanished checkout left behind, even a locked one: `-f -f`, because once it is locked git refuses a
 * single `-f` ("missing but locked worktree") and the line could never make its checkout again. Then locked, so Disk
 * clean-up never takes it for a forgotten copy while a check runs in it.
 */
export const lineCheckoutAdd = (work: string, tip: string): string[] => ['worktree', 'add', '-f', '-f', '--detach', work, tip]
export const lineCheckoutLock = (work: string): string[] => ['worktree', 'lock', '--reason', 'the merge line of Evani.App works in it', work]

/** A project has a merge line exactly when its folder has the line's own script (MERGE-04). */
export const hasMergeLine = (projectPath: string | undefined | null): boolean => {
  try { return !!projectPath && fs.existsSync(path.join(projectPath, 'scripts', 'merge-line.mjs')) } catch { return false }
}

/**
 * Two light checks at the same time only when RAM, CPU and the graphics card are all under `limit` percent (the reading
 * behind resource_check). A reading that is not known is not room.
 */
export function roomForTwoOn(m: { ram: { totalBytes: number; freeBytes: number }; cpu: { percent: number | null }; gpu: { percent: number | null } } | null | undefined, limit = 80): boolean {
  if (!m || !(m.ram.totalBytes > 0)) return false
  const ram = (1 - m.ram.freeBytes / m.ram.totalBytes) * 100
  return ram < limit && m.cpu.percent !== null && m.cpu.percent < limit && m.gpu.percent !== null && m.gpu.percent < limit
}

/**
 * Did something other than the line move the main branch between `base` (where the branch left it) and `tip`? The
 * line's own moves form a chain; a missing link is a commit that never went through the line, and no stored pass is
 * trusted across it (the whole gate runs).
 */
export function movedOutside(moves: readonly LineMove[], base: string, tip: string): boolean {
  if (base === tip) return false
  const from = new Map(moves.map((m) => [m.to, m.from]))
  let at = tip
  for (let i = 0; i <= moves.length; i++) {
    const prev = from.get(at)
    if (!prev) return true
    if (prev === base) return false
    at = prev
  }
  return true
}

const oneLine = (s: string, n = 200): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

/** The merge commit's subject, as helpers have always written it (the Launch Pad and the throughput notes read it). */
export const mergeSubject = (branch: string, summary?: string): string => oneLine(`Merge ${branch}: ${oneLine(summary || 'merged by the merge line', 400).replace(/^Merge \S+: /, '')}`, 480)

/**
 * The first failing test's name and the first line of its message (node:test's "✖ <name> (<ms>)" and the error under
 * it), so a branch sent back for a red that passes everywhere else can still be told apart (9 Dec 2026: toolConformance
 * went red once on the combined result and nothing said which test or why). '' when the output has none.
 */
export function failingTest(output: string, file?: string): string {
  const lines = String(output ?? '').split(/\r?\n/)
  // With a file: only a test the output ties to that file ("test at <file>:…" just above it, or a stack frame of that file
  // in its own lines). 10 Dec 2026: a reason named scenesGuardServer with the assertion of a Start again test that had
  // failed once and passed on its re-run, so the branch's helper and the orchestrator chased the wrong test.
  const base = file ? (file.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase() : ''
  const names = (l: string): boolean => {
    const t = l.replace(/\\/g, '/').toLowerCase()
    return t.includes(`/${base}`) || t.includes(` ${base}`) || t.trimStart().startsWith(base)
  }
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*✖ (.+?)(?: \(\d+(?:\.\d+)?m?s\))?$/.exec(lines[i])
    if (!m || /^failing tests:?$/.test(m[1]) || /[\\/][^\\/\s]+\.test\.[cm]?[jt]sx?$/.test(m[1])) continue
    // Its own lines: up to the next test's mark or "test at" line, at most 11.
    const next = lines.findIndex((l, j) => j > i && /^\s*(?:[✖✔] |test at )/.test(l))
    const own = lines.slice(i + 1, Math.min(next < 0 ? lines.length : next, i + 12))
    if (base) {
      const above = lines[i - 1] ?? ''
      if (!(/^\s*test at /.test(above) && names(above)) && !own.some(names)) continue
    }
    const said = own.map((l) => l.trim()).find((l) => /Error\b|expected|timed out|^\w.*:/.test(l) && !/^at /.test(l)) ?? ''
    return oneLine(`"${m[1]}"${said ? `: ${said.replace(/^A​ssertionError/, 'AssertionError')}` : ''}`, 300)
  }
  return ''
}

/** The first thing a failing part's output points at, in a few words. */
export function firstFailure(output: string): string {
  const type = /^(.+?)\((\d+),\d+\): error TS\d+: (.+)$/m.exec(output)
  if (type) return oneLine(`a type error in ${type[1].replace(/\\/g, '/')} line ${type[2]} (${type[3]})`, 220)
  // A file still red after its re-run alone first (the one the reason is about), then the first test file named.
  const found = failureFiles(output)
  const tests = found.filter((f) => /\.test\.[cm]?[jt]sx?$/.test(f))
  const red = new Set(stillRedFiles(output).map((n) => n.toLowerCase()))
  const short = (f: string) => (f.replace(/\\/g, '/').split('/').pop() ?? '').replace(/\.test\.[cm]?[jt]sx?$/i, '').toLowerCase()
  const file = tests.find((f) => red.has(short(f))) ?? tests[0] ?? found[0]
  if (file) {
    const test = failingTest(output, file)
    return test ? `${file} (${test})` : file
  }
  const last = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1)
  return last ? oneLine(last, 160) : 'it gave no output'
}

const minutesWords = (ms: number): string => `${Math.max(1, Math.round(ms / 60_000))} min`

/**
 * A test run of the line stopped as hung or at its ceiling says so in its own lines (scripts/testBudget.mjs stoppedLines:
 * "[stall] stopped: …", "[stall] still running when stopped: …", "[stall] re-run just those: …"): the reason in plain
 * words, with the files still running, how long they ran and the narrower re-run. null: no such lines (not a stop of that kind).
 */
export function stoppedRunWords(output: string): string | null {
  const lines = String(output ?? '').split(/\r?\n/).map((l) => l.trim())
  const at = lines.map((l, i) => (/^\[(stall|ceiling)\] stopped: /.test(l) ? i : -1)).filter((i) => i >= 0).at(-1)
  if (at === undefined) return null
  const tag = /^\[(stall|ceiling)\]/.exec(lines[at])![1]
  const said = (prefix: string) => lines.slice(at).find((l) => l.startsWith(`[${tag}] ${prefix}`))?.slice(`[${tag}] ${prefix}`.length).trim().replace(/\.$/, '') ?? ''
  const why = lines[at].slice(`[${tag}] stopped: `.length).replace(/\.$/, '')
  const running = said('still running when stopped:')
  const redo = said('re-run just those:')
  const head = tag === 'stall' ? `its check on the combined result stopped because ${why}` : `its check on the combined result was stopped: ${why}`
  return oneLine(`${head}${running ? `. Still running: ${running}` : ''}${redo ? `. Run those alone (\`${redo}\`) to see which one hangs or is slow` : ''}`, 900)
}

/** Why an entry is sent back after its gate, in plain words. */
export function partFailureWords(r: PartResult): string {
  if (r.cancelled) return 'its check on the combined result was stopped in the computer queue before it finished'
  if (r.code === 124 || r.timedOut) {
    const stopped = stoppedRunWords(r.output)
    if (stopped) return stopped
    if (r.timedOut && r.ms != null) return `its check on the combined result was still running after ${minutesWords(r.ms)} of its own time (time waiting in the computer queue not counted) and was stopped`
    return 'its check ran out of time on the combined result'
  }
  return `its check failed on the combined result: ${firstFailure(r.output)}`
}

/** The test files a run still had red after their one re-run alone (scripts/flakyRetry.mjs redSummaryLines), by short name. */
export function stillRedFiles(output: string): string[] {
  const m = /\[flaky\] still red after one re-run alone: (.+)$/m.exec(String(output ?? ''))
  return m ? [...new Set(m[1].split(',').map((s) => s.trim()).filter(Boolean))] : []
}
/** At most this many red files are run again on the main branch alone to tell "red there too" (more: a broken branch). */
export const RED_ON_TIP_MAX = 5

/**
 * What the reason adds when the files still red on the combined result fail on the main branch alone too: not this
 * branch's doing. The line still never merges over a red test (MERGE-01 makes no exception), so the helper is told who
 * can unblock it.
 */
export function redOnMainWords(files: readonly string[]): string {
  const one = files.length === 1
  return `${files.join(', ')} ${one ? 'fails' : 'fail'} on the main branch too, without this branch (red on the main branch, not this branch): no change in your branch can make ${one ? 'it' : 'them'} pass, and nothing merges over a red test, so tell the orchestrator the main branch needs ${one ? 'it' : 'them'} fixed, and hand this branch in again once that fix is merged`
}

/**
 * The outer guard on one part's own running time (src/main/mergeLine.ts ends a part past it): the test run's own ceiling
 * (scripts/testBudget.mjs LINE_CEILING_MS, 150 min) plus room for the type-check before it, so the run's own stop, which
 * names the files, always comes first. The clock starts once the computer queue lets the part in (runQueuedPart).
 */
export const PART_LIMIT_MS = 180 * 60_000

/**
 * How long the computer queue keeps a part's place (computerQueue.ts queueMergeLine): the line releases it as the part
 * ends, so this is only the outer guard, past PART_LIMIT_MS (and the kill that follows it). Before 2026-11-29 a part had
 * the 4 minutes of a helper's shell step: its row left the queue while its tests ran on, so the queue showed no merge line
 * job and let other heavy work in on top of it (a 30-minute check took 90).
 */
export const LINE_QUEUE_HOLD_MS = PART_LIMIT_MS + 15 * 60_000

/**
 * One part of the line's check, as src/main/mergeLine.ts runs it: it waits its turn in the computer queue (`admit`; any
 * time at all on a busy PC), and only then does its own clock start: `run` gets the whole limit, and the result's `ms` is
 * its own running time, with the wait kept apart as `waitedMs` (the log's numbers). Stop on its queue row while it waits:
 * a cancelled part, never a failure of the branch's tests. `release` is always called.
 */
export async function runQueuedPart(o: {
  part: LinePart['part']
  command: string
  admit: () => Promise<'admitted' | 'cancelled'>
  run: (limitMs: number) => Promise<Omit<PartResult, 'part' | 'command'>>
  history?: CheckHistory
  resumedAt?: number
  ownerPausedMs?: () => number | undefined
  release: (why: string) => void
  limitMs?: number
  now?: () => number
}): Promise<PartResult> {
  const now = o.now ?? (() => Date.now())
  const asked = now()
  const resumed = o.resumedAt !== undefined
  const row = o.history?.begin(resumed ? undefined : asked, o.resumedAt)
  const paused = o.ownerPausedMs?.()
  if (row) void o.history?.checkpoint()
  let release = 'error'
  try {
    const admitted = await o.admit()
    const at = now()
    const waitedMs = resumed ? undefined : duration(at - asked) ?? undefined
    if (row && !resumed && waitedMs !== undefined) {
      const after = o.ownerPausedMs?.()
      const delta = paused == null || after == null ? null : duration(after - paused)
      if (delta != null && delta <= waitedMs) {
        row.ownerPauseMs = delta
        row.admissionMs = waitedMs - delta
      }
    }
    if (admitted === 'cancelled') {
      release = 'cancelled'
      if (row) Object.assign(row, { endedAt: at, outcome: 'cancelled', ms: resumed ? null : 0 })
      return { part: o.part, command: o.command, code: null, output: '', ms: resumed ? null : 0, waitedMs, cancelled: true }
    }
    release = 'finished'
    if (row && !resumed) {
      row.startedAt = at
      row.outcome = 'running'
      void o.history?.checkpoint()
    }
    const r = await o.run(o.limitMs ?? PART_LIMIT_MS)
    const code = r.cancelled && r.code === 0 ? null : r.code
    if (row) Object.assign(row, { endedAt: now(), ms: duration(r.ms), code, outcome: resultOutcome(r) })
    return { ...r, part: o.part, command: o.command, code, waitedMs: waitedMs ?? priorWait(row) }
  } catch (error) {
    if (row) {
      row.endedAt = now()
      row.outcome = 'error'
      if (row.startedAt !== undefined) row.ms = duration(row.endedAt - row.startedAt)
    }
    throw error
  } finally {
    o.release(release)
    if (row) await o.history?.checkpoint()
  }
}

// The old parts array is the final result per part. checks is the history, never added to parts.
const priorWait = (row?: CheckAttempt) => row?.askedAt != null && row.startedAt != null ? duration(row.startedAt - row.askedAt) ?? undefined : undefined
export function recordedTiming(row?: CheckAttempt) {
  const waitedMs = priorWait(row)
  return { ms: row?.ms ?? null, ...(waitedMs !== undefined ? { waitedMs } : {}) }
}

/** How often a part's record is read while the line waits for it; how long a part just started has to write its first record. */
export const PART_LOOK_MS = 2_000
export const PART_START_GRACE_MS = 60_000
/** A part whose process went away without a result is started again (carrying what passed) at most this often in all. */
export const PART_TRIES = 4

/**
 * Waits for one part that runs detached with a record of its own (scripts/mergeLinePart.mjs): one the line just started,
 * or one it took back after a restart. Its result is read from the record (written once, as it ends); a part whose
 * process went away without one is `gone` (the caller runs it again with what had passed, or treats a Stop as a stop).
 * Past `limitMs` from its own start it is ended (`end`) and comes back `timedOut`. `exited`: the process the line started
 * itself has ended (its exit code), so its record is read at once rather than at the next look.
 */
export async function waitForPart(o: {
  read: () => PartRecordView
  output: () => string
  startedAt: number
  limitMs: number
  end: () => void
  exited?: Promise<number | null>
  afterAttempt?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  lookMs?: number
  graceMs?: number
}): Promise<{ code: number | null; output: string; ms: number | null; timedOut?: boolean; gone?: boolean }> {
  const now = o.now ?? (() => Date.now())
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.() }))
  let exitCode: number | null | undefined
  let wake: (() => void) | null = null
  void o.exited?.then((c) => { exitCode = c ?? null; wake?.() }, () => { exitCode = null; wake?.() })
  for (;;) {
    const record = o.read()
    const attempt = record.kind === 'done' ? record.result.attempt : record.kind === 'none' ? undefined : record.state.attempt
    // A replacement may need time to write. The previous attempt can still be on disk during that window.
    const r = o.afterAttempt !== undefined && attempt !== undefined && attempt <= o.afterAttempt ? { kind: 'none' } as const : record
    if (r.kind === 'done') return { code: r.result.code, output: o.output(), ms: duration(r.result.ms) }
    const ran = now() - o.startedAt
    const ended = exitCode !== undefined
    const alive = r.kind === 'running' || (r.kind === 'gone' && r.stillAlive)
    if (ended) {
      if (alive || (r.kind === 'none' && typeof exitCode === 'number')) {
        return { code: exitCode || 1, output: `${o.output()}\n[line] its check left no final result (exit ${exitCode ?? 'unknown'})`.trim(), ms: ran }
      }
      return { code: null, output: o.output(), ms: ran, gone: true }
    }
    if (!o.exited && r.kind === 'gone' && !alive) return { code: null, output: o.output(), ms: ran, gone: true }
    const noRecord = r.kind === 'none' && ran > (o.graceMs ?? PART_START_GRACE_MS)
    if (noRecord || ran > o.limitMs) {
      // An unresponsive child can still be working. Stop this check without starting another copy.
      if (o.exited || r.kind === 'running') o.end()
      const why = noRecord ? 'its check did not write a start record' : 'its check ran out of time'
      return { code: null, output: `${o.output()}\n[line] ${why}`.trim(), ms: ran, timedOut: true }
    }
    await Promise.race([sleep(o.lookMs ?? PART_LOOK_MS), new Promise<void>((res) => { wake = res; if (exitCode !== undefined) res() })])
    wake = null
  }
}

/** `sameTree`: git itself said the candidate's files are exactly the handed-in commit's (the line asks; a plan's word is not enough). */
export interface GuardInput { project: string; work: string; plan: LinePlan; results: readonly PartResult[]; at?: number; sameTree?: boolean }

/** Another git command holds the folder's lock (an editor, the orchestrator's own git): a moment's wait, never a fault. */
export const gitBusy = (output: string): boolean => /index\.lock|another git process|unable to create '[^']*\.lock'|could not lock|cannot lock ref|unable to lock/i.test(output)
/** Git refused the move because the folder holds changes of its own to the same files. */
export const wouldOverwrite = (output: string): boolean => /would be overwritten|local changes|untracked working tree files/i.test(output)

/**
 * The line's own steps as the merge gate reads a helper's: the rebase is a change, each part it ran is a check with its
 * real output, and a recorded pass that provably stands for the candidate (its key is unchanged, or the candidate is the
 * very tree that passed) is named as standing.
 */
export function lineSteps(o: GuardInput): ToolEvent[] {
  const steps: ToolEvent[] = []
  const stands = (id: string, command: string, text: string) => steps.push({ id, name: 'Bash', input: { command }, result: { error: false, text } })
  if (o.plan.kind === 'same-tree') stands('line-gate-stands', 'npm run test:quick', 'stands: the candidate is exactly the tree whose gate passed when it was handed in')
  else {
    steps.push({ id: 'line-rebase', name: 'Edit', input: { file_path: path.join(o.work, '.git-branch-update') }, result: { error: false, text: 'rebased onto the main branch by the merge line' }, ...(o.at !== undefined ? { at: o.at } : {}) })
    if (o.plan.kind !== 'full' && !o.plan.typecheck) stands('line-types-stand', 'npm run typecheck', 'stands: the type-check’s recorded key is unchanged on the candidate')
  }
  // A failing part last: the gate judges the latest check.
  const ordered = [...o.results].sort((a, b) => Number(a.code !== 0) - Number(b.code !== 0))
  for (const r of ordered) steps.push({ id: `line-${r.part}`, name: 'Bash', input: { command: r.command }, result: { error: r.code !== 0, text: r.output.slice(-6000) || (r.code === 0 ? 'passed' : `exit code ${r.code ?? 'none'}`) } })
  return steps
}

/**
 * The last guard before the main branch moves: every part the plan named ran and passed, and the merge gate agrees. The
 * plan comes from the candidate's own scripts, so its two cheapest claims are checked here and not taken on its word:
 * "nothing to check again" only when git said the files are the very ones that passed (`sameTree`), and anything else
 * only with a test run of its own on the combined result (the core smoke set never stands on a stored pass).
 */
export function lineGuard(o: GuardInput): { allow: true } | { allow: false; reason: string } {
  const failed = o.results.find((r) => r.code !== 0)
  if (failed) return { allow: false, reason: partFailureWords(failed) }
  const missing = o.plan.parts.find((p) => !o.results.some((r) => r.part === p.part))
  if (missing) return { allow: false, reason: `its ${missing.part === 'types' ? 'type-check' : 'check'} did not run on the combined result` }
  if (o.plan.kind === 'same-tree') {
    if (!o.sameTree) return { allow: false, reason: 'its plan said nothing had to be checked again, but its files are not the ones that passed' }
  } else if (!o.results.some((r) => r.part === 'full' || r.part === 'tests')) return { allow: false, reason: 'no test ran on the combined result' }
  const d = mergeGateDecision({ merges: [{ dir: o.project, command: 'git merge --ff-only (the merge line)' }], intoMain: () => true, facts: mergeFacts(lineSteps(o), [o.work], o.work, null), typeCheck: true })
  return d.allow ? { allow: true } : { allow: false, reason: `the merge gate refused it (${d.why})` }
}

/** What the measurement log keeps for each entry that left the line (log.jsonl: the real "after"). */
export interface LineLogRow {
  at: number; id: string; runId: string; branch: string; head?: string; result: 'merged' | 'sent-back' | 'line-fault'
  gatePassedAt: number; handedInAt: number; startedAt?: number
  projectId?: string; jobId?: string; checks?: CheckAttempt[]; decision?: string; runMs?: number | null
  plan?: string; parts?: { part: string; ms: number | null; waitedMs?: number; code: number | null }[]; attempts: number; commit?: string; reason?: string
}
/** One part in the log: its own running time (`ms`) and, apart, its wait for a turn in the computer queue (`waitedMs`). */
const partRow = (r: PartResult) => ({ part: r.part, ms: r.ms, ...(r.waitedMs !== undefined ? { waitedMs: r.waitedMs } : {}), code: r.code })

// ---- The line ----

export interface MergeLine {
  /** Loads the line, takes the runner's lock and settles what a stopped runner left half done. */
  start(): Promise<void>
  handIn(o: HandIn): Promise<HandInResult>
  /** When its gate passed, learnt just after the hand-in (the hook never waits for it): a waiting branch takes its place by it. */
  gatePassed(runId: string, head: string, at: number): Promise<void>
  /** Entries known only from their threads (the file was cleared): back in the line. Returns how many were added. */
  restore(known: readonly HandIn[]): Promise<number>
  /** Works through the line until it is empty or held. One at a time; a call while it runs joins it. */
  pump(): Promise<void>
  view(): { entries: LineEntry[]; outOfOrder?: { until: number; why: string }; holding?: string }
  placeOf(runId: string): number | null
  working(): boolean
  /** Resolves once the runner has nothing under way (the tests wait on it). */
  idle(): Promise<void>
  stop(): void
}

type Outcome = 'merged' | 'sent-back' | 'hold' | 'lost' | 'fault' | 'again'

export function createMergeLine(deps: LineDeps): MergeLine {
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? (() => {})
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.() }))
  const every = deps.every ?? ((ms: number, fn: () => void) => { const t = setInterval(fn, ms); t.unref?.(); return () => clearInterval(t) })
  const git = deps.git
  const text = (r: GitResult) => `${r.stdout ?? ''}${r.stderr ?? ''}`.trim()
  const lastLine = (r: GitResult) => oneLine(text(r).split(/\r?\n/).at(-1) ?? '', 200) || 'git gave no reason'

  let line = emptyLine()
  let loaded = false
  let token: string | null = null
  let stopBeat: (() => void) | null = null
  let stopRetry: (() => void) | null = null
  let holding: string | undefined
  let stopped = false
  let running: Promise<void> | null = null
  let again = false
  let saving: Promise<void> = Promise.resolve()
  let planFaults = 0
  const told = new Map<string, string>()

  // Git in the project folder, asked again a few times while another git command holds its lock for a moment.
  const steady = async (args: string[]): Promise<GitResult> => {
    let r = await git(deps.project, args)
    for (let i = 0; i < GIT_BUSY_TRIES && r.status !== 0 && gitBusy(text(r)) && !stopped; i++) {
      await sleep(GIT_BUSY_WAIT_MS)
      r = await git(deps.project, args)
    }
    return r
  }
  const BUSY = 'another git command is running in the project folder'
  // A lock that does not go away (a leftover .git/index.lock) would hold the line without a word: after a while
  // someone who can look is told, once. The line still waits; it never breaks a lock itself.
  let busySince: number | null = null
  let busyTold = false
  const busyHold = (e: LineEntry): void => {
    holding = BUSY
    busySince ??= now()
    if (busyTold || now() - busySince < BUSY_TELL_MS) return
    busyTold = true
    const why = `another git command has held the project folder for ${Math.round(BUSY_TELL_MS / 60_000)} minutes`
    log(`${e.branch}: waiting, ${why}`)
    try { deps.heldUp?.(e, why, 0) } catch { /* the line waits all the same */ }
  }
  const busyOver = (): void => { busySince = null; busyTold = false }

  // Saves run one after another, each with the line as it is at that moment.
  const save = (): Promise<void> => {
    const next = saving.catch(() => {}).then(() => writeLineFile(deps.dir, line, deps.write))
    saving = next
    return next
  }

  const order = () => lineOrder(line.entries)
  // What is on disk, read once before the lock is ours (a look only: nothing is written without the lock).
  const load = (): void => { if (!loaded) { line = readLineFile(deps.dir).line; loaded = true } }

  function tellAll(): void {
    if (!deps.tell) return
    order().forEach((e, i) => {
      const state: RunMergeLine['state'] = LINE_PROCESSING.includes(e.state) ? 'merging' : 'waiting'
      const mark = `${state}:${state === 'waiting' ? i + 1 : ''}:${e.head}`
      if (told.get(e.id) === mark) return
      told.set(e.id, mark)
      try { deps.tell!(e, { state, ...(state === 'waiting' ? { place: i + 1 } : {}), branch: e.branch, head: e.head, gatePassedAt: e.gatePassedAt, at: now() }) } catch (err) { log(`couldn't note ${e.branch} on its thread (${err instanceof Error ? err.message : String(err)})`) }
    })
  }

  async function note(e: LineEntry, result: LineLogRow['result'], results: PartResult[], details: { reason?: string; commit?: string }) {
    // projectId/runId join the existing usage data once per run, even across multiple hand-ins.
    // Never log per-attempt command, output, error text, plan words or environment values.
    const row: LineLogRow = {
      at: now(), id: e.id, projectId: e.projectId, jobId: e.jobId, runId: e.runId, branch: e.branch, head: e.head,
      result, gatePassedAt: e.gatePassedAt, handedInAt: e.handedInAt, startedAt: e.startedAt, plan: e.plan?.kind,
      decision: decisionOf(e), runMs: checkRunMs(e.checks ?? []), parts: results.map(partRow), attempts: e.attempts, ...details,
      checks: e.checks?.map(a => a.outcome === 'running' || a.outcome === 'waiting' ? { ...a, outcome: 'interrupted' } : a)
    }
    try { await fs.promises.appendFile(path.join(deps.dir, 'log.jsonl'), `${JSON.stringify(row)}\n`) } catch { /* a measurement only */ }
  }

  function ensureLock(): boolean {
    if (token && lineLockOurs(deps.dir, token)) return true
    if (token) { log('the runner’s lock was taken over: this runner stops'); dropLock(false) }
    const got = takeLineLock(deps.dir, { ...deps.lock, now: now() })
    if (!got.ok) return false
    token = got.token
    stopBeat = every(LOCK_BEAT_MS, () => { if (token && !beatLineLock(deps.dir, token, now())) log('the runner’s lock could not be refreshed') })
    // Ours now: what is on disk is the line (another runner may have worked on it since we last looked).
    const read = readLineFile(deps.dir)
    if (read.from !== 'none' || !loaded) line = read.line
    if (read.from === 'backup') log('line.json could not be read: its backup was used')
    loaded = true
    return true
  }

  function dropLock(release = true): void {
    stopBeat?.()
    stopBeat = null
    if (token && release) releaseLineLock(deps.dir, token)
    token = null
  }

  const remove = (e: LineEntry) => {
    line.entries = line.entries.filter((x) => x.id !== e.id)
    told.delete(e.id)
    try { deps.dropRecords?.(e) } catch { /* swept with the folder */ }
  }

  async function back(e: LineEntry, reason: string, kind: 'entry' | 'line', results: PartResult[] = []): Promise<void> {
    remove(e)
    await save().catch((err) => log(`the line's list could not be saved (${err instanceof Error ? err.message : String(err)})`))
    log(`${e.branch} sent back: ${reason}`)
    await note(e, kind === 'line' ? 'line-fault' : 'sent-back', results, { reason })
    try { deps.tell?.(e, { state: 'sent-back', reason, branch: e.branch, head: e.head, gatePassedAt: e.gatePassedAt, at: now() }) } catch { /* its message still goes */ }
    try { await deps.sendBack?.(e, reason, kind) } catch (err) { log(`couldn't reopen ${e.branch}'s thread (${err instanceof Error ? err.message : String(err)})`) }
  }

  // A fault of the line itself: out of order for a while, and every branch goes back to its helper to merge as before.
  async function fault(why: string): Promise<void> {
    const reason = oneLine(why, 300)
    log(`out of order for ${Math.round(OUT_OF_ORDER_MS / 60_000)} min: ${reason}`)
    planFaults = 0 // counted afresh once it works again: one branch's broken plan is then that branch's trouble again
    line.outOfOrder = { until: now() + OUT_OF_ORDER_MS, why: reason }
    for (const e of order()) await back(e, reason, 'line')
    await save().catch(() => {})
  }

  function outOfOrder(): { until: number; why: string } | undefined {
    if (line.outOfOrder && now() >= line.outOfOrder.until) delete line.outOfOrder
    return line.outOfOrder
  }

  async function merged(e: LineEntry, commit: string, results: PartResult[], move: LineMove | null): Promise<void> {
    if (move && !line.moves.some((m) => m.to === move.to)) line.moves = [...line.moves, { ...move, head: e.head }].slice(-MOVES_KEPT)
    remove(e)
    // A save that fails here costs nothing: after a restart git says it is merged (settle), or its rebase comes out empty.
    await save().catch((err) => log(`the line's list could not be saved (${err instanceof Error ? err.message : String(err)})`))
    log(`${e.branch} merged (${commit.slice(0, 9)})`)
    await note(e, 'merged', results, { commit })
    try { deps.tell?.(e, { state: 'merged', commit, branch: e.branch, head: e.head, gatePassedAt: e.gatePassedAt, at: now() }) } catch { /* the branch is merged all the same */ }
  }

  // The parts of a plan: two light ones together when the PC has room, otherwise one after the other (a failing first
  // part ends it: the second would be wasted).
  async function runParts(e: LineEntry, plan: LinePlan): Promise<PartResult[]> {
    const parts = plan.parts
    if (parts.length === 2 && plan.light && parts.every((p) => p.cores <= 1) && (await deps.roomForTwo?.())) {
      log(`${e.branch}: two light checks at the same time`)
      // Do not discard a sibling's result or move the checkout under it on a launch error.
      const done = await Promise.allSettled(parts.map(async p => deps.runPart(e, plan, p, checkHistory(e, p.part, save))))
      return done.map(r => { if (r.status === 'rejected') throw r.reason; return r.value })
    }
    const out: PartResult[] = []
    for (const p of parts) {
      const r = await deps.runPart(e, plan, p, checkHistory(e, p.part, save))
      out.push(r)
      if (r.code !== 0) break
    }
    return out
  }

  // A red test (still red after its one retry alone) is run again alone on the main branch's tip: red there too is
  // "red on the main branch, not this branch". Never for a stop, a hang or a cancelled part; never more than a few files.
  async function redAlsoOnTip(e: LineEntry, tip: string, failed: PartResult): Promise<string[]> {
    if (!deps.redOnTip || failed.cancelled || failed.timedOut || failed.code === null || failed.code === 124) return []
    const files = stillRedFiles(failed.output)
    if (!files.length || files.length > RED_ON_TIP_MAX) return []
    try {
      const red = await deps.redOnTip(e, tip, files, checkHistory(e, 'tests', save, 'diagnostic'))
      const named = new Set(files.map((f) => f.toLowerCase()))
      return (red ?? []).filter((f) => named.has(f.toLowerCase()))
    } catch (err) {
      log(`${e.branch}: couldn't run ${files.join(', ')} on the main branch (${err instanceof Error ? err.message : String(err)})`)
      return []
    }
  }

  async function processEntry(e: LineEntry): Promise<Outcome> {
    // Nothing merges while Restart & update builds from the folder, or while the folder is off the main branch.
    if (deps.building?.()) { holding = 'Restart & update is building'; return 'hold' }
    // One call: the tip, then the branch's name (--abbrev-ref holds for every name after it, so the plain one goes first).
    const at = await steady(['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'])
    const [tip, branch] = at.status === 0 ? at.stdout.split(/\r?\n/).map((l) => l.trim()) : []
    if (!branch || !tip) {
      // Another git command still holds the folder's lock: wait for it, the line is not broken.
      if (gitBusy(text(at))) { busyHold(e); return 'hold' }
      await fault(`git could not read the main branch in the project folder (${lastLine(at)})`)
      return 'fault'
    }
    busyOver() // git answered: an earlier lock is over, so a later one is timed from its own start
    if (branch !== e.into) { holding = `the project folder is on ${branch === 'HEAD' ? 'no branch' : branch}, not ${e.into}`; return 'hold' }
    holding = undefined

    // A check that was under way when the runner stopped (a Restart & update): carried on, only on exactly its candidate
    // and the same tip; anything else is a fresh check below.
    if (e.resume) {
      const carried = await carryOn(e, tip)
      if (carried) return carried
    }

    e.state = 'rebasing'
    e.jobId ??= deps.jobId?.(e)
    delete e.plan
    e.startedAt ??= now()
    e.attempts++
    e.tip = tip
    delete e.candidate
    delete e.mergeCommit
    delete e.check
    await save()
    tellAll()

    let cand: CandidateResult
    try {
      // A part an earlier runner left running in the checkout is ended before the checkout moves under it.
      await deps.stopParts?.()
      await deps.ensureWork(tip)
      cand = await deps.candidate(e, tip)
    } catch (err) {
      await fault(`its own checkout or script failed (${err instanceof Error ? err.message : String(err)})`)
      return 'fault'
    }
    if (!cand.ok) {
      if (cand.kind === 'clash') { await back(e, cand.why, 'entry'); return 'sent-back' }
      // "git does not know the commit": the branch's own trouble when the project folder doesn't know it either.
      const known = await git(deps.project, ['cat-file', '-e', `${e.head}^{commit}`])
      if (known.status !== 0) { await back(e, 'the commit that was handed in is no longer known to git (was its branch rewritten or removed?)', 'entry'); return 'sent-back' }
      await fault(cand.why)
      return 'fault'
    }
    if (cand.nothing || cand.candidate === tip) {
      // Everything it holds is in the main branch already (merged by hand meanwhile, or an empty change).
      await merged(e, tip, [], null)
      return 'merged'
    }
    e.candidate = cand.candidate
    e.resolved = cand.resolved
    e.state = 'gating'
    await save()

    // The plan is worked out by the candidate's own scripts: one that can't be is that branch's trouble, and the line
    // goes on with the next (several in a row, whatever the branch, is the line's own fault).
    let plan: LinePlan
    try {
      plan = await deps.plan(e, { tested: e.head, base: tip, candidate: cand.candidate, outside: movedOutside(line.moves, cand.base, tip), resolved: cand.resolved })
    } catch (err) {
      const why = oneLine(err instanceof Error ? err.message : String(err), 240)
      if (++planFaults >= PLAN_FAULTS) { await fault(`the check could not be planned for ${PLAN_FAULTS} branches in a row (${why})`); return 'fault' }
      await back(e, `its check could not be planned on the combined result (${why})`, 'entry')
      return 'sent-back'
    }
    planFaults = 0
    e.plan = { kind: plan.kind, why: plan.why }
    e.check = { plan, at: now() }
    await save()
    log(`${e.branch}: ${plan.words ?? `${plan.kind} (${plan.why})`}`)
    return checkAndMerge(e, tip, { candidate: cand.candidate, resolved: cand.resolved }, plan)
  }

  // After a restart: the check that was under way goes on where it was (its parts' records say what finished, what still
  // runs and what passed), when its candidate and the main tip it stands on are still exactly the ones it was checking.
  // null: a fresh check (nothing kept, a moved tip, a checkout no longer at the candidate).
  async function carryOn(e: LineEntry, tip: string): Promise<Outcome | null> {
    delete e.resume
    const why = !e.candidate || !e.tip || !e.check ? 'nothing of its check was kept'
      : e.tip !== tip ? `the main branch moved while it was checked (${e.tip.slice(0, 9)} → ${tip.slice(0, 9)})`
        : !(await deps.resumable?.(e).catch(() => false)) ? "the line's checkout is no longer at its candidate"
          : null
    if (why || !e.candidate || !e.check) {
      log(`${e.branch}: checked again from the start after the restart: ${why}`)
      delete e.check
      return null
    }
    log(`${e.branch}: carrying on with its check after the restart (${e.candidate.slice(0, 9)} on ${tip.slice(0, 9)})`)
    e.state = 'gating'
    delete e.mergeCommit
    await save()
    tellAll()
    return checkAndMerge(e, tip, { candidate: e.candidate, resolved: !!e.resolved }, e.check.plan)
  }

  // The check of a candidate and, when every part passed, its merge.
  async function checkAndMerge(e: LineEntry, tip: string, cand: { candidate: string; resolved: boolean }, plan: LinePlan): Promise<Outcome> {
    // "Nothing to check again" is git's to say, not the plan's: the candidate's files must be the handed-in commit's.
    let sameTree = false
    if (plan.kind === 'same-tree') {
      const trees = await steady(['rev-parse', `${cand.candidate}^{tree}`, `${e.head}^{tree}`])
      const [mine, tested] = trees.status === 0 ? trees.stdout.split(/\r?\n/).map((l) => l.trim()) : []
      sameTree = !!mine && mine === tested
    }
    let results: PartResult[]
    try {
      results = await runParts(e, plan)
    } catch (err) {
      await fault(`its check could not be started (${err instanceof Error ? err.message : String(err)})`)
      return 'fault'
    }
    const failed = results.find((r) => r.code !== 0)
    if (failed) {
      let reason = partFailureWords(failed)
      const red = await redAlsoOnTip(e, tip, failed)
      if (red.length) reason = `${reason}. ${redOnMainWords(red)}`
      await back(e, reason, 'entry', results)
      return 'sent-back'
    }
    const guard = lineGuard({ project: deps.project, work: deps.work, plan, results, at: e.startedAt, sameTree })
    if (!guard.allow) { await back(e, guard.reason, 'entry', results); return 'sent-back' }

    const redo = async (): Promise<Outcome> => {
      holding = undefined
      if (e.attempts >= MAX_ATTEMPTS) { await back(e, `the main branch was moved ${MAX_ATTEMPTS} times by other work while it was being checked; hand it in again as it is`, 'entry', results); return 'sent-back' }
      log(`${e.branch}: the main branch moved while it was checked; again on the new tip`)
      return 'again'
    }

    // The merge step. Minutes have passed since the folder was looked at, so everything is read again right before the
    // move, in one call: Restart & update is not building, the folder is still on the main branch (a folder switched to
    // another branch at the same commit would have that branch moved instead), its tip is the one the candidate stands
    // on, and the runner's lock is still ours (a sleep can make it look dead to another runner). Whatever only needs
    // time (a build, another git command, the folder's own unsaved changes) is waited for here, with the checks kept.
    let commit = ''
    let unsavedSince: number | null = null
    for (;;) {
      if (stopped) { holding = undefined; return 'lost' }
      if (deps.building?.()) { holding = 'Restart & update is building'; await sleep(HOLD_RETRY_MS); continue }
      const here = await steady(['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'])
      const [tipNow, branchNow] = here.status === 0 ? here.stdout.split(/\r?\n/).map((l) => l.trim()) : []
      if (!tipNow || !branchNow) {
        if (gitBusy(text(here))) { busyHold(e); await sleep(HOLD_RETRY_MS); continue }
        await fault(`git could not read the main branch in the project folder (${lastLine(here)})`)
        return 'fault'
      }
      if (branchNow !== e.into) { holding = `the project folder is on ${branchNow === 'HEAD' ? 'no branch' : branchNow}, not ${e.into}`; await sleep(HOLD_RETRY_MS); continue }
      if (tipNow !== tip) return redo()
      if (!token || !lineLockOurs(deps.dir, token)) { holding = undefined; log(`${e.branch}: the runner’s lock is no longer ours, nothing merged`); return 'lost' }

      if (!commit) {
        const subject = mergeSubject(e.branch, e.summary ?? (await git(deps.project, ['log', '-1', '--format=%s', e.head])).stdout.trim())
        const tree = ['commit-tree', `${cand.candidate}^{tree}`, '-p', tip, '-p', cand.candidate, '-m', subject]
        let made = await git(deps.project, tree)
        if (made.status !== 0 && /tell me who you are|empty ident|user\.email|user\.name/i.test(text(made))) made = await git(deps.project, ['-c', 'user.name=Evani.App merge line', '-c', 'user.email=merge-line@evani.app', ...tree])
        commit = made.status === 0 ? made.stdout.trim() : ''
        if (!commit) { await fault(`the merge commit could not be made (${lastLine(made)})`); return 'fault' }
        e.state = 'merging'
        e.mergeCommit = commit
        await save()
        continue // the folder is read once more, with nothing in between it and the move
      }

      // A close waits for this one short git step (bounded), and none begins once Evani.App is closing.
      const ends = deps.moving ? deps.moving() : () => {}
      if (ends === null) { holding = 'Evani.App is closing'; await sleep(HOLD_RETRY_MS); continue }
      let ff: Awaited<ReturnType<typeof steady>>
      try { ff = await steady(['merge', '--ff-only', commit]) } finally { ends() }
      if (ff.status === 0) { busyOver(); break }
      const out = text(ff)
      if (wouldOverwrite(out)) {
        // Unsaved changes of the folder's own (the owner's, the orchestrator's): nothing the helper can fix. The line
        // waits for them to be saved or put aside, says so once, and only after a long wait gives the branch back.
        const files = out.split(/\r?\n/).filter((l) => /^\s+\S/.test(l)).map((l) => l.trim()).slice(0, 6)
        const why = `the project folder has unsaved changes${files.length ? ` to ${files.join(', ')}` : ''} that this merge would overwrite`
        if (unsavedSince === null) {
          unsavedSince = now()
          log(`${e.branch}: waiting, ${why}`)
          try { deps.heldUp?.(e, why, Math.round(FOLDER_HOLD_MS / 60_000)) } catch { /* the line waits all the same */ }
        }
        if (now() - unsavedSince >= FOLDER_HOLD_MS) {
          holding = undefined
          await back(e, `${why}, and they were still there after ${Math.round(FOLDER_HOLD_MS / 60_000)} minutes; nothing is wrong with the branch itself: hand it in again once they are saved`, 'entry', results)
          return 'sent-back'
        }
        holding = why
        await sleep(HOLD_RETRY_MS)
        continue
      }
      if (gitBusy(out)) { busyHold(e); await sleep(HOLD_RETRY_MS); continue }
      if ((await steady(['rev-parse', 'HEAD'])).stdout.trim() !== tip) return redo()
      holding = undefined
      await fault(`git could not move the main branch (${lastLine(ff)})`)
      return 'fault'
    }
    holding = undefined
    // Moved: and it is the main branch that holds the commit now (asked of the branch itself, not of the folder).
    // Git's "no" is status 1. Anything else is git not answering: asked again, and then the folder itself is asked (on
    // the main branch, at this commit), so a branch that is merged is never sent back to be merged by hand.
    const ask = ['merge-base', '--is-ancestor', commit, `refs/heads/${e.into}`]
    let landed = await steady(ask)
    for (let i = 0; i < GIT_BUSY_TRIES && landed.status !== 0 && landed.status !== 1 && !stopped; i++) { await sleep(GIT_BUSY_WAIT_MS); landed = await steady(ask) }
    if (landed.status !== 0 && landed.status !== 1) {
      const here = await steady(['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'])
      const [tipNow, branchNow] = here.status === 0 ? here.stdout.split(/\r?\n/).map((l) => l.trim()) : []
      landed = tipNow === commit && branchNow === e.into ? { status: 0, stdout: '', stderr: '' } : { ...landed, status: 1 }
    }
    if (landed.status !== 0) {
      await fault(`the merge of ${e.branch} did not land on ${e.into}: the project folder changed branch at that very moment, and the merge commit ${commit.slice(0, 9)} is on the branch it was on. Nothing was moved back; ${e.into} is as it was`)
      return 'fault'
    }
    await merged(e, commit, results, { from: tip, to: commit, at: now() })
    return 'merged'
  }

  async function loop(): Promise<void> {
    for (;;) {
      if (stopped) return
      if (!ensureLock()) { holding = 'another Evani.App is running the merge line'; retryLater(); return }
      const down = outOfOrder()
      if (down) for (const e of order()) await back(e, down.why, 'line')
      const head = order()[0]
      if (!head) { holding = undefined; dropLock(); return }
      const outcome = await processEntry(head)
      if (outcome === 'hold') { tellAll(); retryLater(); return }
      // Lost the lock to another runner (or stopped): looked at again later, so a line whose other runner went away
      // is not left waiting for the next hand-in.
      if (outcome === 'lost') { retryLater(); return }
      tellAll()
    }
  }

  function retryLater(): void {
    if (stopRetry || stopped) return
    let cancel: (() => void) | null = null
    cancel = every(HOLD_RETRY_MS, () => { cancel?.(); stopRetry = null; void pump() })
    stopRetry = cancel
  }

  function pump(): Promise<void> {
    if (running) { again = true; return running }
    const run = loop()
      .catch(async (err) => { try { await fault(`the line itself failed (${err instanceof Error ? err.message : String(err)})`) } catch { /* out of order all the same */ } })
      .finally(() => {
        running = null
        if (again && !stopped) { again = false; void pump() }
      })
    running = run
    return run
  }

  // What a stopped runner left half done, settled by git alone.
  async function settle(): Promise<void> {
    let changed = false
    for (const e of [...line.entries]) {
      if (!LINE_PROCESSING.includes(e.state)) continue
      changed = true
      if (e.state === 'merging' && e.mergeCommit) {
        const r = await git(deps.project, ['merge-base', '--is-ancestor', e.mergeCommit, e.into])
        if (r.status === 0) {
          log(`${e.branch}: its merge had gone through before the restart`)
          await merged(e, e.mergeCommit, [], e.tip ? { from: e.tip, to: e.mergeCommit, at: now() } : null)
          continue
        }
      }
      // A check under way (or passed and about to merge) when the runner stopped: kept, so the next look carries it on
      // from its parts' records (carryOn) instead of from zero. Its merge is never taken as done: the merge step runs
      // again, reading the folder afresh, and only after every part of its plan passed on exactly this candidate and tip.
      if ((e.state === 'gating' || e.state === 'merging') && e.candidate && e.tip && e.check) {
        e.state = 'gating'
        e.resume = true
        delete e.mergeCommit
        continue
      }
      e.state = 'waiting'
      e.attempts = 0
      delete e.candidate
      delete e.mergeCommit
      delete e.check
      delete e.resume
    }
    if (changed) await save()
  }

  return {
    async start() {
      load()
      if (!line.entries.length) return
      if (!ensureLock()) { holding = 'another Evani.App is running the merge line'; return }
      await settle()
      tellAll()
      if (!line.entries.length) dropLock()
    },

    async handIn(o) {
      load()
      if (outOfOrder()) return { ok: false, kind: 'out-of-order', why: line.outOfOrder!.why }
      if (!ensureLock()) return { ok: false, kind: 'locked', why: 'another Evani.App is running the merge line' }
      // The line as the lock's last holder left it may say so too.
      const down = outOfOrder()
      if (down) { if (!line.entries.length) dropLock(); return { ok: false, kind: 'out-of-order', why: down.why } }
      const same = line.entries.find((x) => x.branch === o.branch && x.projectId === o.projectId)
      if (same) {
        const busy = LINE_PROCESSING.includes(same.state)
        if (same.head === o.head) return { ok: true, place: order().findIndex((x) => x.id === same.id) + 1, entry: same, already: true }
        if (busy) return { ok: false, kind: 'busy', why: `an earlier hand-in of ${o.branch} is being merged right now` }
        // A newer commit of a waiting branch: it waits by its new gate's time.
        Object.assign(same, { head: o.head, runId: o.runId, into: o.into, gatePassedAt: o.gatePassedAt ?? now(), handedInAt: now(), attempts: 0, ...(o.worktree ? { worktree: o.worktree } : {}), ...(o.summary ? { summary: o.summary } : {}) })
      } else {
        const t = now()
        line.seq++
        line.entries.push({ id: crypto.randomBytes(6).toString('hex'), seq: line.seq, projectId: o.projectId, runId: o.runId, branch: o.branch, head: o.head, into: o.into, ...(o.worktree ? { worktree: o.worktree } : {}), ...(o.summary ? { summary: o.summary } : {}), gatePassedAt: o.gatePassedAt ?? t, handedInAt: t, state: 'waiting', attempts: 0 })
      }
      try { await save() } catch (err) {
        line.entries = line.entries.filter((x) => !(x.branch === o.branch && x.projectId === o.projectId && x.head === o.head))
        return { ok: false, kind: 'error', why: `the line's list could not be saved (${err instanceof Error ? err.message : String(err)})` }
      }
      const entry = line.entries.find((x) => x.branch === o.branch && x.projectId === o.projectId)!
      tellAll()
      return { ok: true, place: order().findIndex((x) => x.id === entry.id) + 1, entry }
    },

    async gatePassed(runId, head, at) {
      // Only a branch still waiting, only earlier than the hand-in's own time, only while the line is ours to write.
      const e = token ? line.entries.find((x) => x.runId === runId && x.head === head && x.state === 'waiting') : undefined
      if (!e || !(at > 0) || at >= e.gatePassedAt) return
      e.gatePassedAt = at
      await save().catch((err) => log(`the line's list could not be saved (${err instanceof Error ? err.message : String(err)})`))
      tellAll()
    },

    async restore(known) {
      load()
      if (!known.length || outOfOrder() || !ensureLock()) return 0
      let added = 0
      for (const o of known) {
        if (line.entries.some((x) => x.runId === o.runId || (x.branch === o.branch && x.projectId === o.projectId))) continue
        // Its merge went through and only its thread never heard (the app stopped between the two): told now, never
        // merged a second time (a renumbered or resolved branch would go in twice).
        const went = line.moves.find((m) => !!m.head && m.head === o.head)
        if (went) {
          log(`${o.branch}: already merged (${went.to.slice(0, 9)}); its thread is told`)
          try { deps.tell?.({ id: `merged-${went.to.slice(0, 12)}`, seq: 0, projectId: o.projectId, runId: o.runId, branch: o.branch, head: o.head, into: o.into, gatePassedAt: o.gatePassedAt ?? went.at, handedInAt: went.at, state: 'merging', attempts: 0 }, { state: 'merged', commit: went.to, branch: o.branch, head: o.head, gatePassedAt: o.gatePassedAt ?? went.at, at: now() }) } catch { /* its record stays as it was */ }
          continue
        }
        const t = now()
        line.seq++
        line.entries.push({ id: crypto.randomBytes(6).toString('hex'), seq: line.seq, projectId: o.projectId, runId: o.runId, branch: o.branch, head: o.head, into: o.into, ...(o.worktree ? { worktree: o.worktree } : {}), ...(o.summary ? { summary: o.summary } : {}), gatePassedAt: o.gatePassedAt ?? t, handedInAt: t, state: 'waiting', attempts: 0 })
        added++
      }
      if (added) { await save(); tellAll(); log(`${added} branch${added === 1 ? '' : 'es'} put back in the line from ${added === 1 ? 'its thread' : 'their threads'}`) }
      return added
    },

    pump,
    view: () => (load(), { entries: order(), ...(outOfOrder() ? { outOfOrder: line.outOfOrder } : {}), ...(holding ? { holding } : {}) }),
    placeOf: (runId) => { load(); const i = order().findIndex((x) => x.runId === runId); return i < 0 ? null : i + 1 },
    working: () => (load(), !outOfOrder()),
    async idle() { while (running) await running },
    stop() {
      stopped = true
      stopRetry?.()
      stopRetry = null
      dropLock()
    }
  }
}
