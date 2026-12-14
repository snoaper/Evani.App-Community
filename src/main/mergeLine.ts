// The merge line wired to the app (MERGE-04; the rules and the state machine: mergeLineCore.ts; docs/merge-line.md).
// Evani.App itself runs the line for a project that has `scripts/merge-line.mjs`: a helper's green branch is taken in
// by the merge hook (addinHooks.ts mergeStep, which the merge gate still judges first), and one runner per project
// rebases, checks and merges the head of the line. Every outside step is here:
//   - git through the bounded runner, off the main thread;
//   - the candidate, the plan and each part of the gate are the line's own script (scripts/merge-line.mjs), run hidden at
//     below-normal priority (run-low.mjs, SAFE-03); a part of the gate waits its turn in the computer queue with the
//     queue's own labels and cost, and Stop on its row ends it;
//   - the thread's own record (AgentRun.mergeLine) carries each state, so the Threads tab shows it and the line can be
//     rebuilt from the threads when its list is lost;
//   - a branch sent back reopens its own thread with the reason.
// It never pushes, publishes or restarts anything, and it is never started in a headless test copy of the app.

import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Project } from '../shared/types'
import { MERGE_LINE_FOLDER, devWorkRoot, linkPackages } from '../../scripts/devWork.mjs'
import { getActivity, updateExternalRun } from './activity'
import { getState } from './store'
import { gitEnvironment, runBounded } from './boundedRunCore'
import { MERGE_LINE_PREFIX, endMergeLine, queue, queueMergeLine, setMergeLineStopper } from './computerQueue'
import { priorityFor } from '../shared/computerQueue'
import { runLowPath } from './runLow'
import { findOnPath } from './claude'
import { killTree } from './killTree'
import { queue as messages } from './queueControl'
import { resourceDesk } from './resourceTool'
import { stagingNow } from './updateStage'
import { savePoint } from './commons/engine'
import { toolGate } from './toolGate'
import { headless } from './health'
import { setMergeLineHandIn, type MergeLineAsk } from './addinHooks'
import { entryRecordsDir, partOutput, partRecordDir, readPartRecord, type PartExpect, type PartState } from '../../scripts/mergeLinePart.mjs'
import { LINE_QUEUE_HOLD_MS, PART_LIMIT_MS, PART_TRIES, createMergeLine, waitForPart, hasMergeLine, lineCheckoutAdd, lineCheckoutLock, roomForTwoOn, runQueuedPart, recordedTiming, stillRedFiles as stillRedOf, type CheckHistory, type CandidateResult, type LineEntry, type LinePart, type HandIn, type HandInResult, type LinePlan, type MergeLine, type PartResult } from './mergeLineCore'
import { lineFaultWords, lineWaitsWords, sentBackWords } from '../shared/mergeLine'
import { deliveryOf, wakeSentBack, type WakeDeps } from './mergeLineWakeCore'
import { stopRefusal } from '../shared/stopHold'
import { replacedBy } from '../shared/carriedOn'
import { isShredding, SHREDDING_WHY } from './shredGate'
import { mergeLineLeftRunning, setMergeCheckNow } from './mergeLineLeaveCore'

const log = (line: string) => console.log(`[merge line] ${line}`)
const SCRIPT_TIMEOUT_MS = 10 * 60_000 // the candidate, the plan
const OUTPUT_KEEP = 64 * 1024

const lineFolder = (projectPath: string): string => path.join(devWorkRoot(projectPath), MERGE_LINE_FOLDER)
const nodeExe = (): string | null => findOnPath('node') ?? (!process.versions.electron ? process.execPath : null)
const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_ENV_ELECTRON_VITE', 'ELECTRON_CLI_ARGS', 'VIBEDECK_HEALTH_FILE', 'EVANI_MERGE_LINE_DIR']) delete env[k]
  return env
}
const oneLine = (s: unknown, n = 300): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

const children = new Map<string, ChildProcess>() // by queue id: what Stop on its row ends
const liveParts = new Map<string, number>() // by queue id: a check part running detached (its process id)
const stoppedRows = new Set<string>()
setMergeLineStopper((id) => {
  stoppedRows.add(id)
  const pid = children.get(id)?.pid ?? liveParts.get(id)
  if (pid) void killTree(pid)
})

// Restart & update: the check parts running now keep running through it (pauseControl.ts, beside the built-in Evani.Link),
// and the restarted line takes them back from their records. A real Quit ends them instead (mergeLineOnQuit): the next
// start runs again only what had not passed.
export function mergeLineOnQuit(): void {
  if (mergeLineLeftRunning()) return
  for (const pid of liveParts.values()) void killTree(pid)
}

/**
 * One of the line's own check parts, started outside Evani.App's own process group (a detached start, which the Rust shell
 * starts with CREATE_BREAKAWAY_FROM_JOB and no console window: rust-shell/bridge/shim/native.cjs), so a Restart & update
 * does not end it. Nothing reaches a pipe: it writes its output, beat and result to its record (scripts/mergeLinePart.mjs).
 */
function startDetached(cwd: string, args: string[]): { child: ChildProcess; exited: Promise<number | null> } {
  const node = nodeExe()
  if (!node) throw new Error('Node was not found on this PC')
  const child = spawn(node, [runLowPath(), node, ...args], { cwd, env: cleanEnv(), windowsHide: true, detached: true, stdio: 'ignore', evaniNoConsoleWindow: true } as SpawnOptions)
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code))
    child.once('error', () => resolve(null))
  })
  try { child.unref() } catch { /* a look-alike without unref */ }
  return { child, exited }
}

const readState = (file: string): PartState | null => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
const listDir = (d: string): string[] => { try { return fs.readdirSync(d) } catch { return [] } }

/** Every part record under the line's folder: its folder and its state (when it has one). */
function partRecords(dir: string): { dir: string; entryId: string; state: PartState | null }[] {
  const out: { dir: string; entryId: string; state: PartState | null }[] = []
  const checks = path.join(dir, 'checks')
  for (const entryId of listDir(checks)) for (const at of listDir(path.join(checks, entryId))) for (const part of listDir(path.join(checks, entryId, at))) {
    const d = path.join(checks, entryId, at, part)
    out.push({ dir: d, entryId, state: readState(path.join(d, 'state.json')) })
  }
  return out
}

interface Ran { code: number | null; stdout: string; output: string; ms: number; timedOut?: boolean }

// One of the line's own scripts, hidden, at below-normal priority, with the end of what it printed kept.
function runNode(cwd: string, args: string[], o: { timeoutMs: number; queueId?: string }): Promise<Ran> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const node = nodeExe()
    if (!node) { reject(new Error('Node was not found on this PC')); return }
    let stdout = ''
    let output = ''
    const keep = (b: Buffer, out: boolean) => {
      const t = b.toString('utf8')
      if (out) { stdout += t; if (stdout.length > OUTPUT_KEEP * 2) stdout = stdout.slice(-OUTPUT_KEEP) }
      output += t
      if (output.length > OUTPUT_KEEP * 2) output = output.slice(-OUTPUT_KEEP)
    }
    let child: ChildProcess
    try {
      child = spawn(node, [runLowPath(), node, ...args], { cwd, env: cleanEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)))
      return
    }
    if (o.queueId) children.set(o.queueId, child)
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; if (child.pid) void killTree(child.pid) }, o.timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (b: Buffer) => keep(b, true))
    child.stderr?.on('data', (b: Buffer) => keep(b, false))
    let done = false
    const finish = (code: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (o.queueId) children.delete(o.queueId)
      resolve({ code, stdout: stdout.slice(-OUTPUT_KEEP), output: output.slice(-OUTPUT_KEEP), ms: Date.now() - started, ...(timedOut ? { timedOut: true } : {}) })
    }
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); if (o.queueId) children.delete(o.queueId); reject(e) } })
    child.on('close', (code) => finish(code))
  })
}

// The last line of a script's own output that is JSON (its answer; its notes go to the error stream).
function lastJson(stdout: string): any {
  for (const l of stdout.split(/\r?\n/).reverse()) {
    const t = l.trim()
    if (!t.startsWith('{')) continue
    try { return JSON.parse(t) } catch { /* an earlier line */ }
  }
  return null
}

const git = async (cwd: string, args: string[]) => {
  const r = await runBounded('git', args, { cwd, env: gitEnvironment(process.env), timeoutMs: 120_000 })
  return { status: r.code ?? 1, stdout: r.stdout, stderr: r.stderr || r.error || (r.timedOut ? 'git took too long' : '') }
}

// The line's own checkout: a detached worktree in Evani.App's work folder, with the project's packages linked in.
async function ensureWork(projectPath: string, work: string, tip: string): Promise<void> {
  if (!fs.existsSync(path.join(work, '.git'))) {
    // A leftover folder that is no checkout (a clean-up took half of it): kept aside, never deleted here.
    if (fs.existsSync(work)) fs.renameSync(work, `${work}.old-${Date.now()}`)
    fs.mkdirSync(path.dirname(work), { recursive: true })
    const r = await runBounded('git', lineCheckoutAdd(work, tip), { cwd: projectPath, env: gitEnvironment(process.env), timeoutMs: SCRIPT_TIMEOUT_MS })
    if (r.code !== 0) throw new Error(`the line's own checkout could not be made (${oneLine(r.stderr || r.error || 'git gave no reason')})`)
    // Locked in git's own way, so Disk clean-up never takes it as a forgotten copy while a check runs in it
    // (diskCopiesCore.ts keeps a checkout git has locked). A lock that can't be set only loses that protection.
    await runBounded('git', lineCheckoutLock(work), { cwd: projectPath, env: gitEnvironment(process.env), timeoutMs: 60_000 }).catch(() => null)
  }
  linkPackages(work, projectPath)
}

// ---- A sent-back branch's helper, picked up again (mergeLineWakeCore.ts) ----

const wokenFor = new Set<string>() // the line's entry ids whose send-back was handled (at most once each)
const wakeDeps: WakeDeps = {
  facts: async (projectId, runId) => {
    const runs = getActivity(projectId).runs
    const run = runs.find((r) => r.id === runId)
    if (!run) return { exists: false }
    const td = await import('./threadDirect')
    const claude = !run.modelProvider && !run.codexThreadId && !/^codex\b/i.test(run.model ?? '')
    const working = td.helperWorkingNow(projectId, run)
    const end = claude && !working ? await td.claudeEndFacts(projectId, run) : { hold: null, alive: null }
    const carrier = replacedBy(run, runs)
    return {
      exists: true,
      archived: !!run.archived,
      paused: !!run.paused,
      stopped: stopRefusal(run),
      ...(carrier ? { carriedBy: carrier.id } : {}),
      working,
      claude,
      hold: end.hold,
      alive: end.alive
    }
  },
  release: async (runId) => (await import('./threadDirect')).releaseClaudeEnd(runId),
  deliver: async (n) => {
    const id = randomUUID()
    const q = await messages.sendToThread(n.projectId, n.runId, n.text, 'steer', [], false, undefined, { id })
    return deliveryOf(q.threads.find((m) => m.id === id))
  },
  help: (projectId, text) => { messages.send(projectId, text, [], 'queue', { as: { auto: true } }) },
  log
}

interface Running { line: MergeLine; started: Promise<void> }
const lines = new Map<string, Running>()

function lineOf(project: Project): Running {
  const have = lines.get(project.id)
  if (have) return have
  const dir = lineFolder(project.path)
  const work = path.join(dir, 'work')
  const script = path.join(project.path, 'scripts', 'merge-line.mjs')
  // One part of the line's work, through the computer queue: it waits its turn first, and its own clock (PART_LIMIT_MS,
  // and the test run's stall watch and ceiling inside it) starts only once it is let in (runQueuedPart).
  const ownerPausedMs = () => queue.ownerPausedMs()
  const queuedPart = (e: LineEntry, part: LinePart, command: string, planFile: string, title: string, history: CheckHistory): Promise<PartResult> => {
    const id = MERGE_LINE_PREFIX + randomUUID()
    const run = getActivity(e.projectId ?? project.id).runs.find((r) => r.id === e.runId)
    return runQueuedPart({
      history, ownerPausedMs,
      part: part.part,
      command,
      admit: () => queueMergeLine({ id, projectId: project.id, projectName: project.name, title, command, kind: part.part === 'types' ? 'typecheck' : 'tests', cores: part.cores, priority: priorityFor(run), holdMs: LINE_QUEUE_HOLD_MS }),
      run: async (limitMs) => {
        const r = await runNode(work, [path.join('scripts', 'merge-line.mjs'), 'run', '--part', part.part, '--plan', planFile], { timeoutMs: limitMs, queueId: id })
        return { ...r, ...(stoppedRows.delete(id) ? { cancelled: true } : {}) }
      },
      release: (why) => endMergeLine(id, why),
      limitMs: PART_LIMIT_MS
    })
  }
  // A detached part, waited for through its record: the one just started (`exited`) or one taken back after a restart.
  const watch = async (id: string, rdir: string, expect: PartExpect, startedAt: number, limitMs: number, running: { pid: number } | { child: ChildProcess; exited: Promise<number | null>; afterAttempt: number }) => {
    const child = 'child' in running ? running.child : undefined
    const remember = () => {
      if (!child?.pid) return
      liveParts.set(id, child.pid)
      if (stoppedRows.has(id)) void killTree(child.pid)
    }
    remember()
    child?.once('spawn', remember) // the Rust shell supplies the PID asynchronously
    try {
      const read = () => {
        const rec = readPartRecord(rdir, expect)
        if ('pid' in running) {
          if (rec.kind === 'running') liveParts.set(id, rec.state.pid)
          else liveParts.delete(id)
        }
        return rec
      }
      const end = () => {
        const pid = liveParts.get(id)
        if (pid) void killTree(pid)
        else child?.once('spawn', () => { if (child.pid) void killTree(child.pid) })
      }
      const r = await waitForPart({ read, output: () => partOutput(rdir, OUTPUT_KEEP), startedAt, limitMs, end, ...('child' in running ? { exited: running.exited, afterAttempt: running.afterAttempt } : {}) })
      return { ...r, ...(stoppedRows.delete(id) ? { cancelled: true } : {}) }
    } finally {
      child?.off('spawn', remember)
      liveParts.delete(id)
    }
  }
  // One part of a candidate's check, kept in its own record for exactly that candidate and tip (scripts/mergeLinePart.mjs):
  // a result already there is taken as it is (the part finished while Evani.App was closed), a part that still runs is
  // taken back with its place in the computer queue, and a part that is gone runs again with what had already passed.
  const recordedPart = async (e: LineEntry, plan: LinePlan, part: LinePart, command: string, history: CheckHistory): Promise<PartResult> => {
    const expect: PartExpect = { candidate: e.candidate!, tip: e.tip!, part: part.part }
    const rdir = partRecordDir(dir, { entryId: e.id, ...expect })
    const run = getActivity(e.projectId ?? project.id).runs.find((r) => r.id === e.runId)
    let attempts = 0
    for (;;) {
      const rec = readPartRecord(rdir, expect)
      if (rec.kind === 'done') {
        log(`${project.name}: ${e.branch}: its ${part.part} check had ended (exit ${rec.result.code}); taken from its record`)
        return { part: part.part, command, code: rec.result.code, output: partOutput(rdir, OUTPUT_KEEP), ...recordedTiming(history.recover(rec)) }
      }
      const id = MERGE_LINE_PREFIX + randomUUID()
      const admit = (running: boolean) => () => queueMergeLine({ id, projectId: project.id, projectName: project.name, title: e.branch, command, kind: part.part === 'types' ? 'typecheck' : 'tests', cores: part.cores, priority: priorityFor(run), holdMs: LINE_QUEUE_HOLD_MS, ...(running ? { running: true } : {}) })
      let r: PartResult
      if (rec.kind === 'running' || (rec.kind === 'gone' && rec.stillAlive)) {
        log(`${project.name}: ${e.branch}: its ${part.part} check still runs (${Math.round((Date.now() - rec.state.startedAt) / 60_000)} min in); taken back after the restart`)
        const state = rec.state
        r = await runQueuedPart({ history, ownerPausedMs, resumedAt: state.startedAt, part: part.part, command, admit: admit(true), run: (limitMs) => watch(id, rdir, expect, state.startedAt, limitMs, { pid: state.pid }), release: (why) => endMergeLine(id, why), limitMs: PART_LIMIT_MS })
      } else {
        const afterAttempt = rec.kind === 'gone' ? rec.state.attempt : 0
        if (rec.kind === 'gone') history.recover(rec)
        attempts = Math.max(attempts, afterAttempt)
        if (attempts >= PART_TRIES) {
          return { part: part.part, command, code: 1, output: `${partOutput(rdir, OUTPUT_KEEP)}\n[line] its check stopped ${attempts} times without a result`.trim(), ...recordedTiming(history.current()) }
        }
        if (rec.kind === 'gone') log(`${project.name}: ${e.branch}: its ${part.part} check stopped without a result; run again, with what had passed`)
        const planFile = plan.file || path.join(dir, 'plans', `plan-${e.id}.json`)
        if (!fs.existsSync(planFile)) {
          const { file: _file, ...saved } = plan
          fs.mkdirSync(path.dirname(planFile), { recursive: true })
          fs.writeFileSync(planFile, JSON.stringify(saved))
        }
        r = await runQueuedPart({
          history, ownerPausedMs,
          part: part.part,
          command,
          admit: admit(false),
          run: async (limitMs) => {
            attempts++
            const startedAt = Date.now()
            const s = startDetached(work, [path.join('scripts', 'merge-line.mjs'), 'run', '--part', part.part, '--plan', planFile, '--record', rdir, '--candidate', expect.candidate])
            return watch(id, rdir, expect, startedAt, limitMs, { ...s, afterAttempt })
          },
          release: (why) => endMergeLine(id, why),
          limitMs: PART_LIMIT_MS
        })
      }
      // Gone without a Stop or a time-out (its process was ended from outside, or never wrote its record): again.
      if (!r.gone || r.cancelled || r.timedOut) return r
    }
  }
  const line = createMergeLine({
    dir,
    project: project.path,
    work,
    git,
    log: (l) => log(`${project.name}: ${l}`),
    ensureWork: (tip) => ensureWork(project.path, work, tip),
    // After a restart: the check carries on only in a checkout that is still exactly at its candidate.
    resumable: async (e) => {
      if (!e.candidate || !fs.existsSync(path.join(work, '.git'))) return false
      const head = await git(work, ['rev-parse', 'HEAD'])
      return head.status === 0 && head.stdout.trim() === e.candidate
    },
    // Before the checkout moves for a new candidate: a part an earlier runner left running in it is ended (by its own
    // process id, only while its record still beats).
    stopParts: async () => {
      for (const p of partRecords(dir)) {
        if (!p.state) continue
        const rec = readPartRecord(p.dir, p.state)
        if (rec.kind !== 'running') continue
        log(`${project.name}: a check part left running by an earlier runner is ended before the checkout moves (pid ${rec.state.pid})`)
        await killTree(rec.state.pid)
      }
    },
    dropRecords: (e) => { void fs.promises.rm(entryRecordsDir(dir, e.id), { recursive: true, force: true }).catch(() => undefined) },
    // The project folder's own script builds the candidate (the line's checkout is what it moves about).
    candidate: async (e, tip) => {
      const r = await runNode(project.path, [script, 'rebase', '--work', work, '--head', e.head, '--tip', tip], { timeoutMs: SCRIPT_TIMEOUT_MS })
      const answer = lastJson(r.stdout)
      if (!answer || typeof answer.ok !== 'boolean') throw new Error(`the candidate script gave no answer (${r.timedOut ? 'it ran out of time' : `exit ${r.code}`}: ${oneLine(r.output.slice(-600))})`)
      return answer as CandidateResult
    },
    // The plan and the parts run in the line's checkout, with the candidate's own scripts and tests.
    plan: async (e, ask) => {
      const file = path.join(dir, 'plans', `plan-${e.id}.json`)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const r = await runNode(work, [path.join('scripts', 'merge-line.mjs'), 'plan', '--tested', ask.tested, '--base', ask.base, '--dir', dir, '--out', file, ...(ask.outside ? ['--outside'] : []), ...(ask.resolved ? ['--resolved'] : [])], { timeoutMs: SCRIPT_TIMEOUT_MS })
      const plan = lastJson(r.stdout)
      if (r.code !== 0 || !plan?.kind || !Array.isArray(plan.parts)) throw new Error(`the plan could not be worked out (${r.timedOut ? 'it ran out of time' : `exit ${r.code}`}: ${oneLine(r.output.slice(-600))})`)
      return { ...plan, file } as LinePlan
    },
    jobId: (e) => getActivity(e.projectId).runs.find(r => r.id === e.runId)?.start?.jobId,
    runPart: async (e, plan, part, history): Promise<PartResult> => {
      const command = part.part === 'full' ? 'npm run test:quick -- --no-share' : part.part === 'types' ? 'npm run typecheck' : 'npm test -- --files-from merge-line-files.txt'
      try {
        // Every check of a candidate keeps a record that outlives a restart; only an entry without one (none in practice) runs as a child.
        return e.candidate && e.tip ? await recordedPart(e, plan, part, command, history) : await queuedPart(e, part, command, plan.file ?? '', e.branch, history)
      } finally {
        try { if (plan.file && !plan.parts.some((p) => p.part !== part.part)) fs.rmSync(plan.file, { force: true }) } catch { /* swept with the folder */ }
      }
    },
    // The files still red on the combined result, alone on the main branch's tip, in the line's own checkout (the branch
    // is going back anyway; the next candidate moves the checkout again). Only ever adds words to its notice.
    redOnTip: async (e, tip, names, history) => {
      let listed: string[] = []
      try { listed = fs.readdirSync(path.join(work, 'tests')) } catch { return null }
      const files = names.map((n) => listed.find((f) => f.toLowerCase() === `${n.toLowerCase()}.test.mjs`)).filter((f): f is string => !!f).map((f) => `tests/${f}`)
      if (!files.length || files.length !== names.length) return null
      const co = await git(work, ['checkout', '-f', '--detach', tip])
      if (co.status !== 0) return null
      const file = path.join(dir, 'plans', `tip-${e.id}.json`)
      const part: LinePart = { part: 'tests', kind: 'tests', cls: 'small-test', cores: 1, files: files.length, concurrency: 1 }
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify({ kind: 'stale', why: 'red on the main branch too?', typecheck: false, run: files, smoke: [], reused: [], parts: [part], light: true }))
        const r = await queuedPart(e, part, `npm test -- --only ${names.join(',')} (on the main branch)`, file, `${e.branch} (its red tests on the main branch)`, history)
        if (r.code === 0) return []
        if (r.code !== 1) return null
        const red = new Set(stillRedOf(r.output).map((n) => n.toLowerCase()))
        return names.filter((n) => red.has(n.toLowerCase()))
      } finally {
        try { fs.rmSync(file, { force: true }) } catch { /* swept with the folder */ }
      }
    },
    roomForTwo: async () => {
      try { return roomForTwoOn(await resourceDesk()?.machine?.()) } catch { return false }
    },
    // Nothing merges while Restart & update builds from the folder, or while Evani.App is pausing work.
    building: () => !!stagingNow() || toolGate.isClosedFor(project.id),
    // The ff-merge into the folder is one save for the safe point before Evani.App closes: a close waits for it, briefly.
    moving: () => savePoint.begin({ cwd: project.path, what: 'merge' }),
    tell: (e, state) => updateExternalRun(e.projectId, e.runId, { mergeLine: { ...state, into: e.into } }),
    // The line waits on the project folder's own unsaved changes: the orchestrator is told once, since only it or the
    // owner can save them or put them aside (the helper whose branch waits can't).
    heldUp: (e, why, minutes) => {
      try { messages.send(e.projectId, lineWaitsWords(e.branch, why, minutes), [], 'queue', { as: { auto: true } }) } catch { /* the line waits all the same, and says so in its log */ }
    },
    // Its thread is reopened with the reason: a finished helper is woken in its own conversation when that is provably
    // safe, once per send-back; otherwise its thread keeps "Sent back" and the orchestrator is told at once
    // (mergeLineWakeCore.ts: why three of four finished helpers were never woken on 2026-11-27).
    sendBack: async (e, reason, kind) => {
      const text = kind === 'line' ? lineFaultWords(e.branch, reason) : sentBackWords(e.branch, reason)
      const run = getActivity(e.projectId).runs.find((r) => r.id === e.runId)
      await wakeSentBack({ projectId: e.projectId, runId: e.runId, entryId: e.id, branch: e.branch, reason, text, ...(run?.task ? { task: run.task } : {}) }, wakeDeps, wokenFor)
    }
  })
  // Settle what a stopped runner left, then put back the branches only their threads still know of.
  const started = line.start().then(async () => {
    const known: HandIn[] = getActivity(project.id).runs
      .filter((r) => !r.archived && r.mergeLine && (r.mergeLine.state === 'waiting' || r.mergeLine.state === 'merging'))
      .map((r) => ({ projectId: project.id, runId: r.id, branch: r.mergeLine!.branch, head: r.mergeLine!.head, into: r.mergeLine!.into ?? '', gatePassedAt: r.mergeLine!.gatePassedAt }))
      .filter((h) => h.into)
    await line.restore(known)
    // Records of checks whose entries are no longer in the line (merged, sent back) and that no longer run: gone.
    const inLine = new Set(line.view().entries.map((x) => x.id))
    for (const p of partRecords(dir)) {
      if (inLine.has(p.entryId) || (p.state && readPartRecord(p.dir, p.state).kind === 'running')) continue
      void fs.promises.rm(entryRecordsDir(dir, p.entryId), { recursive: true, force: true }).catch(() => undefined)
    }
  }).catch((e) => log(`${project.name}: could not start (${e instanceof Error ? e.message : String(e)})`))
  const made = { line, started }
  lines.set(project.id, made)
  return made
}

// When the gate passed on exactly the commit that is handed in (its gate record), or null: the hand-in's own time counts.
async function gatePassedAt(project: Project, head: string): Promise<number | null> {
  const node = nodeExe()
  if (!node) return null
  try {
    const r = await runBounded(node, [path.join(project.path, 'scripts', 'merge-line.mjs'), 'passed', '--head', head], { cwd: project.path, env: cleanEnv(), timeoutMs: 60_000 })
    const at = Number(lastJson(r.stdout)?.passedAt)
    return Number.isFinite(at) && at > 0 ? at : null
  } catch {
    return null
  }
}

/** A helper's green branch, taken into its project's line (the merge hook asks; null: this project has no line here). */
async function handIn(project: Project, agentId: string, ask: MergeLineAsk): Promise<HandInResult | null> {
  if (headless || !project.path || !hasMergeLine(project.path)) return null
  // A project being shredded takes nothing more into its line (shredGate.ts).
  if (isShredding(project.id)) return { ok: false, kind: 'out-of-order', why: SHREDDING_WHY }
  const l = lineOf(project)
  await l.started
  if (!l.line.working()) return { ok: false, kind: 'out-of-order', why: l.line.view().outOfOrder?.why ?? 'it is out of order' }
  // A helper of another project hands in work for this one (addinHooks.ts mergeStep): its own project's thread is told.
  const r = await l.line.handIn({ projectId: ask.helperProject ?? project.id, runId: agentId, branch: ask.branch, head: ask.head, into: ask.into, ...(ask.worktree ? { worktree: ask.worktree } : {}), ...(ask.summary ? { summary: ask.summary } : {}) })
  if (!r.ok) { log(`${project.name}: ${ask.branch} not taken (${r.kind}: ${r.why})`); return r }
  // The helper's step never waits for the gate record (a program of its own to start): the branch is in the line by the
  // time it was handed in, takes its place by the time its gate passed a moment later, and only then is the line worked.
  void gatePassedAt(project, ask.head)
    .then((at) => (at ? l.line.gatePassed(agentId, ask.head, at) : undefined))
    .catch(() => undefined)
    .then(() => l.line.pump())
  return r
}

/**
 * The merge check under way now, for Restart & update's confirm (src/shared/restartDialog.ts mergeCheckLine): the branch at
 * the head of a line being checked or merged, and when the line began on it. null: none.
 */
function mergeCheckNow(): { branch: string; startedAt: number } | null {
  for (const l of lines.values()) {
    try {
      const head = l.line.view().entries[0]
      if (head && (head.state === 'gating' || head.state === 'rebasing' || head.state === 'merging') && head.startedAt) return { branch: head.branch, startedAt: head.startedAt }
    } catch { /* none here */ }
  }
  return null
}

setMergeCheckNow(mergeCheckNow)

/** Shred project (stopWork.ts stopAllForShred): its line stops and is forgotten; nothing of it runs or is woken again. */
export function stopMergeLineFor(projectId: string): void {
  const l = lines.get(projectId)
  if (!l) return
  lines.delete(projectId)
  try {
    l.line.stop()
  } catch (e) {
    log(`its line didn't stop cleanly (${e instanceof Error ? e.message : String(e)})`)
  }
}

/** At app start: the merge hook learns of the line, and a line with branches waiting carries on where it stopped. */
export function startMergeLines(): void {
  setMergeLineHandIn(handIn)
  if (headless) return
  for (const p of getState().projects) {
    try {
      if (!p.path || !hasMergeLine(p.path) || isShredding(p.id)) continue
      const waiting = getActivity(p.id).runs.some((r) => !r.archived && r.mergeLine && (r.mergeLine.state === 'waiting' || r.mergeLine.state === 'merging'))
      if (!waiting && !fs.existsSync(path.join(lineFolder(p.path), 'line.json'))) continue
      const l = lineOf(p)
      void l.started.then(() => l.line.pump())
    } catch (e) {
      log(`${p.name}: not started (${e instanceof Error ? e.message : String(e)})`)
    }
  }
}
