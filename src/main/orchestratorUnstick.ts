// gate_recheck wired to the app (ORCH-29; the rules and words: orchestratorUnstickCore.ts). Evani.App itself re-runs
// the project's own check in a worker's folder, at below-normal priority and in the computer queue (the worker’s priority, its own
// row, Stop ends it), and records the result for the shared review's local-check gate on exactly the files it covered
// (promptStagesRuntimeCore.ts recordRecheck). The orchestrator never names the command (ORCH-01 stands), and nothing here
// passes, skips or starts a review. Every run is logged on the thread (threadRepair.ts noteAction). thread_fix_state
// lives with the other thread tools (threadRepair.ts), whose facts it shares.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { priorityFor } from '../shared/computerQueue'
import { gitEnvironment, gitText } from './boundedRunCore'
import { randomUUID } from 'node:crypto'
import type { AgentRun } from '../shared/types'
import { groupThreads } from '../shared/threadChain'
import { getActivity, updateExternalRun } from './activity'
import { findProject } from './store'
import { promptStagesRuntime } from './promptStagesBridge'
import { worktreeFileHome, worktreeFileOrigin } from './promptStageFiles'
import { scratchIn } from './doneGateCore'
import { endAppCheck, queueAppCheck, setAppCheckStopper, APP_CHECK_PREFIX } from './computerQueue'
import { runLowPath } from './runLow'
import { findOnPath } from './claude'
import { killTree } from './killTree'
import { queue as messages } from './queueControl'
import { notifyVerificationFinished } from './agentHubTool'
import {
  RECHECK_OUTPUT_KEEP, RECHECK_TIMEOUT_MS, branchCarry, branchSnapshot, committedBasis, committedChanges, notOnBranchText, nothingToCheckText,
  nestedBinding, projectCheckFor, recheckFolder, recheckOutcome, recheckPassed, recheckWorktrees, verifyRecheckCheckout, worktreesFrom,
  type BranchSnapshot, type GitRun, type ProjectCheck, type RecheckPhase, type RecheckRun
} from './orchestratorUnstickCore'
import type { RepairAnswer } from './threadRepairTool'

const log = (line: string) => console.log(`[gate recheck] ${line}`)
// How long the tool call itself waits; a longer run carries on, and its result reaches the orchestrator as a message.
const CALL_WAIT_MS = 4 * 60_000

const running = new Map<string, Promise<RepairAnswer>>() // by run id: one re-check at a time
const children = new Map<string, ChildProcess>() // by queue id: what Stop on its row ends

setAppCheckStopper((id) => {
  const c = children.get(id)
  if (c?.pid) void killTree(c.pid)
})

const look = (folder: string) => ({
  exists: (rel: string) => { try { return fs.existsSync(path.join(folder, rel)) } catch { return false } },
  read: (rel: string) => { try { const f = path.join(folder, rel); return fs.statSync(f).size <= 2_000_000 ? fs.readFileSync(f, 'utf8') : undefined } catch { return undefined } }
})

// Through git.ts's bounded runner with its clean environment (an inherited GIT_DIR can't redirect it: gitRunners.test.mjs).
function worktrees(projectPath: string, phase: RecheckPhase): Promise<string> {
  return recheckWorktrees(phase, args => gitText(projectPath, args, { env: gitEnvironment(process.env, true), timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024 }))
}

function matchesCheckout(project: string, folder: string, expected: { head: string; branch: string; files: string[] }, phase: RecheckPhase): Promise<boolean> {
  return verifyRecheckCheckout(phase, project, folder, expected, dir => fs.promises.realpath(dir),
    (dir, args) => gitText(dir, args, { env: gitEnvironment(process.env, true), timeoutMs: 15_000 }))
}

// The worker whose gate it is: the one named, or (named by another worker of its thread) the latest one with changed files.
function workerOf(projectId: string, id: string): { run: AgentRun; head: AgentRun; segments: AgentRun[] } | null {
  const runs = getActivity(projectId).runs
  const g = groupThreads([...runs]).find((x) => x.segments.some((s) => s.id === String(id ?? '').trim()))
  if (!g) return null
  const named = g.segments.find((s) => s.id === id)!
  const run = named.files?.length ? named : [...g.segments].reverse().find((s) => s.files?.length) ?? named
  return { run, head: g.segments[0], segments: g.segments }
}

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_ENV_ELECTRON_VITE', 'ELECTRON_CLI_ARGS', 'VIBEDECK_HEALTH_FILE']) delete env[k]
  return env
}

// Runs the check at below-normal priority (run-low.mjs, SAFE-03), hidden, with its output's tail kept.
function runCheck(queueId: string, check: ProjectCheck, folder: string): Promise<RecheckRun> {
  const started = Date.now()
  return new Promise((resolve) => {
    let out = ''
    const keep = (b: Buffer) => { out += b.toString('utf8'); if (out.length > RECHECK_OUTPUT_KEEP * 2) out = out.slice(-RECHECK_OUTPUT_KEEP) }
    const node = findOnPath('node') ?? (!process.versions.electron ? process.execPath : null)
    let child: ChildProcess
    try {
      child = node
        ? spawn(node, [runLowPath(), ...check.argv], { cwd: folder, env: cleanEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn(check.command, { cwd: folder, env: cleanEnv(), windowsHide: true, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ exitCode: null, output: '', ms: 0, error: e instanceof Error ? e.message : String(e) })
      return
    }
    if (!node && child.pid) try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* runs all the same */ }
    children.set(queueId, child)
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; if (child.pid) void killTree(child.pid) }, RECHECK_TIMEOUT_MS)
    timer.unref?.()
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    let done = false
    const finish = (r: RecheckRun) => { if (done) return; done = true; clearTimeout(timer); children.delete(queueId); resolve(r) }
    child.on('error', (e) => finish({ exitCode: null, output: out.slice(-RECHECK_OUTPUT_KEEP), ms: Date.now() - started, error: e.message }))
    child.on('close', (code) => finish({ exitCode: code, output: out.slice(-RECHECK_OUTPUT_KEEP), ms: Date.now() - started, ...(timedOut ? { timedOut: true } : {}) }))
  })
}

async function recheck(projectId: string, id: string, reason: string, note: (runId: string, text: string) => void): Promise<RepairAnswer> {
  const project = findProject(projectId)
  if (!project?.path) return { text: 'Not re-checked: this project has no folder.', isError: true }
  const w = workerOf(projectId, id)
  if (!w) return { text: `Not re-checked ${id}: there's no thread with that id in this project.`, isError: true }
  const { run, head, segments } = w
  const listing = await worktrees(project.path, 'before queueing')
  const live = worktreesFrom(listing)
  // A file of a worktree removed since (its work merged): its merged copy in the project folder (worktreeHomesCore.ts).
  const where = recheckFolder(run, project.path, live, (f) => (fs.existsSync(f) ? undefined : worktreeFileHome(projectId, f)))
  if ('why' in where) return { text: `Not re-checked "${run.task}" (${run.id}): ${where.why}.`, isError: true }
  const relative = path.relative(project.path, where.folder)
  const nested = !!relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
  const refused = { text: `Not re-checked ${run.id}: Evani.App could not confirm one registered working copy, revision and job for these files. No pass was recorded.`, isError: true }
  const binding = nested ? nestedBinding(listing, where.folder, run, segments, getActivity(projectId).runs) : undefined
  if (nested && (!binding || !await matchesCheckout(project.path, where.folder, binding, 'before queueing'))) return refused
  if (!nested && !relative && run.files?.length && run.files.every(f => scratchIn(f, project.path))) return refused
  const stillBound = async (phase: RecheckPhase) => {
    if (!binding) return true
    const current = await worktrees(project.path, phase)
    const worker = workerOf(projectId, run.id)
    if (!worker || worker.run.id !== run.id) return false
    const selected = recheckFolder(worker.run, project.path, worktreesFrom(current))
    if (!('folder' in selected) || selected.folder !== where.folder) return false
    const now = nestedBinding(current, where.folder, worker.run, worker.segments, getActivity(projectId).runs)
    return now?.head === binding.head && now.branch === binding.branch && now.owner === binding.owner &&
      now.files.length === binding.files.length && now.files.every((f, i) => f === binding.files[i]) &&
      await matchesCheckout(project.path, where.folder, binding, phase)
  }
  const check = projectCheckFor(look(where.folder))
  if (!check) return { text: `Not re-checked "${run.task}" (${run.id}): Evani.App found no documented check in ${where.folder} (a test:quick or test script, cargo xtask, Cargo.toml, go.mod or pytest), and it only ever runs the project's own check. Have its worker run its check instead.`, isError: true }
  const runtime = promptStagesRuntime()
  // Only the files in the folder the check runs in count (another worker's merge into the project folder is not this
  // worker's change).
  const before = runtime?.sources(projectId, run.id, where.folder)
  if (before && !before.some((a) => !!a.digest)) return { text: nothingToCheckText({ title: run.task || run.id, id: run.id, folder: where.folder }), isError: true }
  // A finished thread whose side copy was merged and removed: its work is what the branch holds (committedBasis). Its
  // carrying commits first (none: nothing to check), then its files' committed content before and after the run.
  const basis = path.resolve(where.folder) === path.resolve(project.path)
    ? committedBasis({ files: run.files ?? [], projectPath: project.path, worktrees: live, finished: segments.every((s) => !!s.endedAt), origin: (f) => (fs.existsSync(f) ? undefined : worktreeFileOrigin(projectId, f)), scratch: (f) => scratchIn(f, project.path) })
    : null
  const git: GitRun = (args) => gitText(project.path, args, { env: gitEnvironment(process.env, true), timeoutMs: 30_000, maxBytes: 16 * 1024 * 1024 })
  let branch: { snapshot: BranchSnapshot; commits: string[] } | null = null
  if (basis) {
    const title = run.task || run.id
    let snapshot: BranchSnapshot, commits: string[]
    try {
      snapshot = await branchSnapshot(git, basis.files)
      const from = Math.min(...segments.map((s) => s.startedAt).filter(Number.isFinite))
      const to = Math.max(...segments.map((s) => s.endedAt ?? s.startedAt).filter(Number.isFinite))
      commits = await branchCarry(git, { files: basis.files, roots: basis.roots, from, to, head: snapshot.head })
    } catch (e) {
      return { text: `Not re-checked "${title}" (${run.id}): its side copy was removed, and Evani.App couldn't read the project's branch to find its merged work (${e instanceof Error ? e.message : String(e)}).`, isError: true }
    }
    if (!commits.length || !snapshot.blobs.size) return { text: notOnBranchText({ title, id: run.id, roots: basis.roots, branch: snapshot.branch, missing: !!commits.length }), isError: true }
    branch = { snapshot, commits }
  }
  // Removed worktrees use committed content, so their working copies cannot establish a match.
  if (!branch && before && runtime?.recheckCurrent(projectId, run.id, check.command, before)) {
    const text = `The earlier \`${check.command}\` pass still covers ${run.id}'s unchanged files. No check was queued. The worker can retry request_review.`
    note(head.id, text)
    return { text, isError: false }
  }
  const queueId = APP_CHECK_PREFIX + randomUUID()
  log(`${projectId}/${run.id}: ${check.command} in ${where.folder} (${reason})`)
  const admitted = await queueAppCheck({ id: queueId, projectId, projectName: project.name, title: run.task || run.id, command: check.command, priority: priorityFor(run) })
  if (admitted === 'cancelled') {
    endAppCheck(queueId, 'cancelled')
    note(head.id, `Evani.App's re-run of \`${check.command}\` (asked by the orchestrator: ${reason}) was stopped in the computer queue before it started; nothing changed.`)
    return { text: `Not re-checked "${run.task}" (${run.id}): its run was stopped in the computer queue before it started. Nothing changed.`, isError: true }
  }
  let result: RecheckRun
  try {
    if (!await stillBound('before the check')) return refused
    result = await runCheck(queueId, check, where.folder)
  } finally {
    endAppCheck(queueId, 'finished')
  }
  if (!await stillBound('after the check')) return refused
  const ok = recheckPassed(result)
  const at = Date.now()
  // The branch basis: its own files' committed content, compared before and after (someone committing to them meanwhile
  // is a real change; edits to their working copies are not its own).
  let moved: string[] = []
  if (branch && basis) {
    try {
      moved = committedChanges(basis.files, branch.snapshot.blobs, (await branchSnapshot(git, basis.files)).blobs)
    } catch (e) {
      log(`${run.id}: couldn't read the branch again (${e instanceof Error ? e.message : String(e)})`)
      moved = basis.files.map((f) => f.rel) // unread is unproven: it counts for nothing
    }
  }
  const output = { command: check.command, ok, output: result.output.slice(-8000) }
  const gate: { gate: 'recorded' | 'changed' | 'nothing' | 'none'; changed?: string[]; skipped?: string[] } = moved.length
    ? { gate: 'changed', changed: moved }
    : runtime && before ? runtime.recordRecheck(projectId, run.id, output, before, at, where.folder, branch ? 'branch' : 'files') : { gate: 'none' }
  // A pass on these files is also its own check record's (its card and the done gate read it). A fail changes no record:
  // it is named to the orchestrator and logged, and the worker's own next run decides as before.
  if (ok && (gate.gate === 'recorded' || gate.gate === 'none')) updateExternalRun(projectId, run.id, { check: { state: 'passed', failed: run.check?.failed ?? 0 } })
  let told = false
  if (ok && gate.gate === 'recorded' && !run.endedAt) {
    try {
      await messages.sendToThread(projectId, run.id, `[Evani.App re-ran your check] \`${check.command}\` passed on your current files, so the earlier failure no longer blocks your review. Call request_review again now; don't change files first.`, 'steer')
      told = true
    } catch (e) {
      log(`${run.id}: couldn't tell its worker (${e instanceof Error ? e.message : String(e)})`)
    }
  }
  const o = recheckOutcome({ title: run.task || run.id, id: run.id, check, folder: where.folder, reason, run: result, gate: gate.gate, changed: gate.changed, skipped: gate.skipped, ...(branch ? { basis: { branch: branch.snapshot.branch, commits: branch.commits } } : {}), told })
  note(head.id, o.log)
  log(`${projectId}/${run.id}: ${o.passed ? "passed" : "failed"} (${gate.gate}${gate.changed?.length ? `: ${gate.changed.slice(0, 5).join(", ")}` : ""})`)
  return { text: o.text, isError: !o.passed }
}

/** gate_recheck: one run per worker at a time; a long run carries on past the call and reports back as a message. */
export async function gateRecheck(projectId: string, id: string, reason: string, note: (runId: string, text: string) => void): Promise<RepairAnswer> {
  const key = `${projectId}:${String(id ?? '').trim()}`
  const w = workerOf(projectId, String(id ?? '').trim())
  const busyKey = w ? `${projectId}:${w.run.id}` : key
  if (running.has(busyKey)) return { text: `Not re-checked ${id}: Evani.App is already re-running its check; its result will be logged on the thread and sent to you.`, isError: true }
  let returned = false
  const work = recheck(projectId, String(id ?? '').trim(), reason.trim(), note)
    .catch((e): RepairAnswer => ({ text: `Could not re-check ${id}: ${e instanceof Error ? e.message : String(e)}`, isError: true }))
    .then((a) => {
      running.delete(busyKey)
      if (w) notifyVerificationFinished(projectId, w.run.id, !a.isError)
      if (returned) try { messages.send(projectId, `[Evani.App: gate_recheck finished] ${a.text}`, [], 'queue', { as: { auto: true } }) } catch { /* it is on the thread's log */ }
      return a
    })
  running.set(busyKey, work)
  let clock: NodeJS.Timeout | undefined
  const timer = new Promise<null>((r) => { clock = setTimeout(() => r(null), CALL_WAIT_MS); clock.unref?.() })
  const first = await Promise.race([work, timer]).finally(() => clearTimeout(clock))
  if (first) return first
  returned = true
  return { text: `Evani.App is still re-running ${w ? `"${w.run.task}" (${w.run.id})` : id}'s check in the computer queue. Its result will be logged on the thread and sent to you as a message; don't call it again meanwhile.`, isError: false }
}
