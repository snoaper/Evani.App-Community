// A helper is told when its run is stopped (runStopNoticeCore.ts says why). Who calls what:
//
//   tellRunStopped     the computer queue's Stop (computerQueue.ts), and runStopWatchHook below; Evani.App's overdue and
//                      frozen stops tell a helper in a session of its own straight away (workerAccount.ts remedyNote)
//   registerStopPush   a helper in a session of its own (workerAccount.ts): its notice goes straight into its session,
//                      which wakes it if it was waiting on what was stopped
//   takeRunStopNotes   every other helper reads its notices at its next step (orchestrator.ts directInput)
//   runStopWatchHook   a helper's step that stops processes by id (taskkill /PID, Stop-Process -Id, kill): before it runs,
//                      the processes are traced to the helpers that own them (up their parent chain to a helper's engine
//                      on the helper host, or a program the computer queue counts on a helper's row), and each owner
//                      other than the caller is told. It never holds or refuses the step (at most LOOKUP_MS).

import { byNameImpact, byNameRefusal, createRanSteps, createStopNotices, ownersOf, runStopNote, STOP_WORDS, type Owner, type RunStop } from './runStopNoticeCore'
import { namesStoppedBy, pidsStoppedBy, STOP_HOW } from '../shared/appKillBlock'
import { shellPid } from './shellSelfBuild'
import { processRows } from './bgProbe'
import { readSavedSessions } from './helperHostClientCore'
import { hostDir } from './helperHost'

const book = createStopNotices()
const ranSteps = createRanSteps()
const pushers = new Map<string, (text: string) => boolean>()
let queueRoots: (() => { projectId: string; runId: string; thread?: string; pids: number[] }[]) | null = null
const log = (line: string) => console.log(`[run-stop] ${line}`)

export const LOOKUP_MS = 4_000

export function registerStopPush(runId: string, push: (text: string) => boolean): void {
  pushers.set(runId, push)
}
export function unregisterStopPush(runId: string): void {
  pushers.delete(runId)
}
/** The computer queue's running programs by helper (computerQueue.ts), as owners for runStopWatchHook. */
export function setQueueRoots(fn: typeof queueRoots): void {
  queueRoots = fn
}

/** Tell the helper that owns a stopped command or program: straight into its own session, else at its next step. */
export function tellRunStopped(projectId: string, runId: string, stop: RunStop): void {
  if (!runId) return
  const pushed = tellHelper(projectId, runId, runStopNote(stop))
  log(`${runId}: told its run was stopped (${stop.why})${pushed ? '' : ', at its next step'}`)
}

/** A note for a helper by the same road (closingArchive.ts's wrap-up too): straight into its own session, else at its
 *  next step. Never the thread message queue, so a helper that has ended is never woken by it. True: pushed now. */
export function tellHelper(projectId: string, runId: string, text: string): boolean {
  if (!runId || !text) return false
  const push = pushers.get(runId)
  let pushed = false
  try {
    pushed = !!push?.(text)
  } catch {
    pushed = false
  }
  if (!pushed) book.note(projectId, runId, text)
  return pushed
}

export const takeRunStopNotes = (projectId: string, runId: string): string | null => book.take(projectId, runId)

// Every helper's roots: its engine on the helper host, and the programs the computer queue counts on its row.
function rootsNow(): Map<number, Owner> {
  const roots = new Map<number, Owner>()
  try {
    for (const r of readSavedSessions(hostDir())) {
      const runId = typeof r.meta?.runId === 'string' ? r.meta.runId : ''
      const projectId = typeof r.meta?.projectId === 'string' ? r.meta.projectId : ''
      if (runId && r.state === 'running' && r.pid > 0) roots.set(r.pid, { projectId, runId })
    }
  } catch { /* no host: none */ }
  try {
    for (const j of queueRoots?.() ?? []) for (const pid of j.pids) if (!roots.has(pid)) roots.set(pid, { projectId: j.projectId, runId: j.runId, ...(j.thread ? { thread: j.thread } : {}) })
  } catch { /* none */ }
  return roots
}

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

/**
 * PreToolUse of a Bash, PowerShell or Monitor step: remembers who ran it, tells the owners of the processes it stops by id,
 * and refuses a stop by name that would end someone else's programs. {} otherwise (it never holds a step).
 */
export async function runStopWatchHook(projectId: string, input: any, thread?: (runId: string) => string | undefined): Promise<object> {
  try {
    if (input?.hook_event_name !== 'PreToolUse') return {}
    const caller = typeof input.agent_id === 'string' ? input.agent_id : ''
    const tool = String(input.tool_name ?? '')
    const command = typeof input.tool_input?.command === 'string' ? input.tool_input.command : ''
    if ((tool !== 'Bash' && tool !== 'PowerShell' && tool !== 'Monitor') || !command) return {}
    if (caller) ranSteps.note(projectId, caller, command)
    const pids = pidsStoppedBy(command)
    const names = namesStoppedBy(command)
    if (!pids.length && !names.length) return {}
    const roots = rootsNow()
    const rows = await Promise.race([processRows(), new Promise<null>((r) => setTimeout(() => r(null), LOOKUP_MS).unref?.())])
    if (!rows) return {}
    for (const [pid, o] of ranSteps.rootsIn(rows)) if (!roots.has(pid)) roots.set(pid, o)
    if (names.length) {
      const impact = byNameImpact(names, rows, roots, caller, [process.pid, shellPid()])
      if (impact) {
        log(`${caller || 'orchestrator'}: refused a stop by name (${names.join(', ')})`)
        return deny(byNameRefusal(names, impact, (runId) => thread?.(runId), STOP_HOW))
      }
    }
    if (!pids.length || !caller) return {}
    const by = thread?.(caller)
    for (const { owner, pids: theirs } of ownersOf(pids, rows, roots).values()) {
      if (owner.runId === caller) continue // its own: it knows
      tellRunStopped(owner.projectId || projectId, owner.runId, {
        what: `your program${theirs.length > 1 ? 's' : ''} (process ${theirs.join(', ')})`,
        why: STOP_WORDS.byOther(by, command)
      })
    }
  } catch {
    // Never holds a step.
  }
  return {}
}
