// A worker in a session of its own (workerAccount.ts: another usage account, or a model of
// the user's own) that ends a turn while its background commands still run isn't done. A worker
// inside the orchestrator's session is woken by Claude Code when such a command ends; this gives
// an own-session worker the same: its session stays open (its prompt is a stream that stays open,
// never a single string, which makes the Agent SDK close the session after the first result), the
// completion notification starts its next turn, and only a turn that ends with nothing in the
// background is its end, and its report.
//
// Where the background work is known from, best first:
//   1. the turn's Stop hook: Claude Code lists the session's in-flight background work in it
//      (background_tasks), just before the turn's result
//   2. background_tasks_changed: the live set, whenever it changes (newer Claude Code)
//   3. task_started / task_updated / task_notification: each task's start and end
// Ambient tasks (housekeeping, watchers Claude Code marks as not activity) never hold it open.
//
// While it waits, the Stop hook isn't passed on as the worker's end (SubagentStop): its Threads
// row stays running and the add-ins check its real end only. It never waits forever: past the
// longest a background command may run (WAIT_CAP_MS) it is ended with a plain line saying what it
// was waiting for, and when everything it waited for ended but no new turn came (WAKE_GRACE_MS),
// it is ended with its last report.
//
// Its mail while it waits (2026-11-08): anything saved for its next step (the orchestrator's answer to its request, a
// message sent straight to it, another agent's message, a stop notice) goes into its session as soon as it waits between
// turns, and then every INBOX_TICK_MS while it waits (DriveDeps.inbox), which starts its next turn. Before, those waited
// for a step that never came until its background work ended: helpers that asked the orchestrator and then waited on a
// long test run sat 20-40+ minutes (up to the 2-hour cap) with the answer they were waiting for held back.
//
// A final report ends it, whatever is still armed (owner's rule 2026-10-31): a helper that wrote its report while a
// Monitor or background wait of its own was still armed (one watching a run another helper had killed) stayed
// "working" 27 more minutes, until that wait timed out. A turn whose last words are a final report (the report format,
// src/shared/finalReport.ts) is its end: its Stop is passed on, its session is closed at once (the helper host ends the
// engine's whole process tree, so its leftover Monitors and background commands stop with it), and the waits it left
// are named in the result (`leftover`) for the log.
//
// Steps cut off with nobody's No (2026-11-10): Claude Code answers a step with "The user doesn't want to take this action
// right now. STOP what you are doing…" (its own words, marked "cancelled") when it can't reach Evani.App to run the step's
// checks: the control link to Evani.App is closed or being replaced. Its turn goes on, so the helper reads it as the
// owner's No and stops, although he answered no card and pressed no Stop. Two ways it happens:
//   - its session was closed after a turn that looked like its last (finish), but a background command it started then
//     finished and woke it: every step of that self-started turn is cut off. That turn is ended at once, and its report
//     says plainly what happened (ORPHAN_TURN_NOTE) instead of "I've stopped, as asked".
//   - a step began while Evani.App couldn't answer for it (a restart's hand-back, a link being replaced): its input is
//     still open, so it gets a plain note to run the step again and carries on by itself (CUT_OFF_NUDGE, at most
//     MAX_CUT_OFF_NUDGES), and a report that still ends on a cut-off step says nobody declined it (CUT_OFF_REPORT_NOTE).
// A real No on a card ("The user declined this.") and a Stop the owner pressed (`stopped`) are never touched.
//
// A result it has not read yet (2026-11-10, the Mail helper): Claude Code sends a task's end (task_notification) when it
// queues the "finished" notice, not when the model reads it. A notice queued while the turn still has steps to take is
// folded into that turn at its next step; one queued after the turn's last step result (while its last words are being
// written) starts a turn of its own straight after the result. So a job that ended after the last step result is still
// unread: the turn waits for that notice's turn (a short grace, NOTICE_GRACE_MS) instead of closing the input, and when
// no turn comes it ends as an ordinary end with its own report. Before, nothing was live, its input was closed, and the
// notice's turn had every step cut off (ORPHAN_TURN_NOTE, the last resort, stays for anything else).
//
// A report written while its own run still goes (2026-11-10, helpers ae2a7c633a0982437 and ae7aee0285374d0ae): a helper
// started a long check in the background and ended its turn with "it is re-running in the background, and I have no result
// yet", then an Acceptance list of ✗ lines. That reads as the report format, so the rule above took it as its end and closed
// its session, which killed the check; twice, with 30-60 minutes lost each time. A report that says its own background
// command is still going (saysOwnRunStillGoing, src/shared/finalReport.ts) while one runs is an interim note: it waits for
// that command and is woken by its end, as any other turn that ends with work in the background. Monitors and waits still
// end with a real report (the rule above), and a report that doesn't say its run is still going ends it as before.
//   - Its cap is the command's own limit: a background Bash or PowerShell command runs at most its timeout (30 minutes
//     when none is given), so the wait ends at the latest one's limit plus CAP_MARGIN_MS, with a plain line, instead of
//     only at WAIT_CAP_MS. A command whose limit isn't known keeps WAIT_CAP_MS.
//   - A notice that never came (lost in a Restart & update, helpers a2afc3875e0425418 and acafe4ce006fe0cb7): what it
//     waited for ended, but no turn started. Before, it was ended with "it didn't carry on". Now it is woken once with a
//     plain note naming the command and its output file (rewakeNote), and only ended if that brings no turn either.
//   - Taken back after a restart, its turn is replayed with no Stop hook: the result alone decides, the same way.
//
// A plain "Waiting for it." closed anyway (2026-11-11 04:10 UTC, helper a4eef71ce2cebc013): its Sandbox run failed 0.13 s
// after the step's result, while its last model call was under way, so its notice was unread (the Mail helper's case above).
// But every real notice names its output file, and 15020e3e had put the output-file line in front of the unread check with
// `else`: no notice was ever unread, the turn read as its end, its session was closed and the notice's turn was cut off. Now:
//   - a notice is unread whatever it carries, and a background job's end heard first as a status change (task_updated: the
//     order of the two isn't promised) is unread too;
//   - without the live set, a command its own step put in the background ("Command running in background with ID: …")
//     counts as running until its end is heard, even with no task_started, capped by its own limit;
//   - woken after its session was closed anyway (ORPHAN_TURN_NOTE), it isn't ended: its driver resumes its saved
//     conversation in a new session (as thread_restart resumes one) with ORPHAN_RESUME_NOTE, at most MAX_ORPHAN_RESUMES
//     times (resumeOrphan; workerAccount.ts, threadDirect.ts), and newSession() forgets the old process's work.
//
// Pure: no Electron, no SDK at run time. tests/workerWait.test.mjs drives it with a fake stream.

import type { SessionLife } from './sessionLifeCore'
import { looksLikeFinalReport, saysOwnRunStillGoing } from '../shared/finalReport'

// The Bash tool's longest background run is 2 hours; a little more for its notification to land.
export const WAIT_CAP_MS = 2 * 60 * 60_000 + 10 * 60_000
// Everything it waited on ended, and no turn started this long after: it isn't coming.
export const WAKE_GRACE_MS = 3 * 60_000
// A turn ended with a finished job's notice still unread: its turn starts within milliseconds (15 ms in the Mail helper's
// case). Past this, no turn is coming: it ends as an ordinary end.
export const NOTICE_GRACE_MS = 20_000
// A background Bash or PowerShell command's own limit when its step gave no timeout (the tools' default background run).
export const BG_DEFAULT_LIMIT_MS = 30 * 60_000
// Past a command's own limit, this long for its end and notice to land.
export const CAP_MARGIN_MS = 10 * 60_000
// What it waited for ended but no turn came: woken this many times with a note before it is ended.
export const MAX_REWAKES = 1
// How often a waiting worker's clock is checked.
export const WAIT_TICK_MS = 30_000
// While it waits only for an unread notice: its clock is checked this often.
export const NOTICE_TICK_MS = 5_000
// How often a waiting worker's mail is checked (a look at in-memory lists: no model calls).
export const INBOX_TICK_MS = 5_000

// Claude Code's words on a step it cut off (its CANCEL text): the same words whatever the reason, so they never mean the
// owner said No by themselves.
export const CUT_OFF_WORDS = "The user doesn't want to take this action right now."
export const MAX_CUT_OFF_NUDGES = 2
export const CUT_OFF_NUDGE =
  'Evani.App note: nobody declined your last step. The words "The user doesn\'t want to take this action right now" came from Claude Code itself, ' +
  'because Evani.App could not check that step at that moment (it was restarting or replacing its link to you). The owner answered no card and pressed no Stop. ' +
  'Run that step again and carry on with your task.'
export const CUT_OFF_REPORT_NOTE =
  'Evani.App note: some of this helper\'s last steps were cut off by Claude Code ("The user doesn\'t want to take this action right now") because Evani.App could not check them at that moment. ' +
  'Nobody declined anything and nobody pressed Stop, so its work may be unfinished: carry it on.'
export const ORPHAN_TURN_NOTE =
  'Evani.App note: this helper\'s turn ended and Evani.App closed its session, but a background command it had started finished afterwards and woke it. ' +
  'With its session already closed none of its steps could be checked, so Claude Code cut them off ("The user doesn\'t want to take this action right now") and Evani.App ended it. ' +
  'Nobody declined anything and nobody pressed Stop; its last background result was not read, so its work may be unfinished: have that result read and carry it on.'

// Woken after its session was closed (ORPHAN_TURN_NOTE's case) it isn't left ended: its saved conversation is resumed in a
// new session that can run steps (as thread_restart resumes one), with this note, at most MAX_ORPHAN_RESUMES times a run.
export const MAX_ORPHAN_RESUMES = 2
export const ORPHAN_RESUME_NOTE =
  'Evani.App note: your session was closed after your last turn, but a background command you had started finished afterwards and woke you, ' +
  'so Claude Code cut off the steps you just took ("The user doesn\'t want to take this action right now"). Nobody declined anything and nobody pressed Stop. ' +
  'Evani.App has reopened your session: read that command\'s result (its notice and output file are above) and carry on with your task.'
// Should a run whose late wake was cut off (DriveResult.cutOff 'orphan') be resumed? Not when it was stopped, and not past the cap.
export const resumeOrphan = (r: Pick<DriveResult, 'cutOff'>, stopped: boolean, resumedSoFar: number): boolean =>
  r.cutOff === 'orphan' && !stopped && resumedSoFar < MAX_ORPHAN_RESUMES

// The note that wakes it when a command it waited for ended but its notice never started a turn.
export function rewakeNote(tasks: readonly BgTask[], outputs: readonly string[]): string {
  const what = tasks.length ? waitingList(tasks) : 'the background command you were waiting for'
  return (
    `Evani.App note: ${what} ended while you waited, but its "finished" notice never reached you (it can be lost while Evani.App restarts). ` +
    (outputs.length ? `Its output is in ${outputs.join(', ')}. ` : '') +
    'Read its result now and carry on with your task; if it was cut off before it finished, run it again in the foreground.'
  )
}

// A shell command (Bash, PowerShell), not a Monitor, a subagent or a workflow: the kind of run whose result a helper waits for.
export const isCommandTask = (t: BgTask): boolean => !t.type || /shell|bash|powershell/i.test(t.type)

// "Command running in background with ID: b7gaiwt1z. Output is being written to: C:\…\tasks\b7gaiwt1z.output"
// and "…was moved to the background (ID: bhd798pwf). Output is being written to: …".
const BG_OUTPUT = /ID:\s*([A-Za-z0-9_-]+)\)?\.?\s*Output is being written to:\s*(\S+?\.output)\b/

// A step's result that is Claude Code's cut-off words.
export function isCutOffResult(m: any): boolean {
  if (m?.type !== 'user' || m.parent_tool_use_id) return false
  const blocks = m.message?.content
  if (!Array.isArray(blocks)) return false
  return blocks.some((b: any) => {
    if (b?.type !== 'tool_result') return false
    const c = b.content
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => (x?.type === 'text' && typeof x.text === 'string' ? x.text : '')).join('') : ''
    return text.trim().startsWith(CUT_OFF_WORDS)
  })
}

export interface BgTask {
  id: string
  description: string
  type?: string
}

// leftover: its own background work still armed when its final report ended it (stopped with its session).
export type Verdict = { final: true; leftover?: BgTask[] } | { final: false; waitingOn: BgTask[] }
// 'quiet': it waited only for an unread notice and no turn came: an ordinary end (its own report, no line of Evani.App's).
export type WaitEnd = { end: 'cap' | 'settled' | 'quiet'; line: string }

const TERMINAL = new Set(['completed', 'failed', 'killed', 'stopped'])
const IN_FLIGHT = new Set(['running', 'pending', ''])
// Messages that come between turns too, so they don't mean it woke.
const NOT_A_TURN = new Set(['result', 'rate_limit_event', 'keep_alive', 'auth_status', 'prompt_suggestion', 'active_goal', 'autocompact_state', 'undefined'])

const taskOf = (id: unknown, description: unknown, type?: unknown): BgTask => ({
  id: String(id),
  description: String(description ?? '').trim(),
  ...(type ? { type: String(type) } : {})
})

// "2 hours 10 minutes", "3 minutes".
export function plainDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`
  if (!h) return part(m, 'minute')
  return m ? `${part(h, 'hour')} ${part(m, 'minute')}` : part(h, 'hour')
}

// What it was waiting for, in a few plain words each.
export function waitingList(tasks: readonly BgTask[]): string {
  const names = tasks.map((t) => (t.description ? `"${t.description.slice(0, 120)}"` : t.type === 'shell' || !t.type ? 'a background command' : `a background ${t.type}`))
  if (names.length <= 1) return names[0] ?? 'background work'
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

export class WorkerWait {
  private tasks = new Map<string, BgTask>() // backgrounded and live, from the start/end edges
  private foreground = new Map<string, BgTask>() // started in the foreground (may be backgrounded later)
  private ambient = new Set<string>()
  private ended = new Set<string>()
  private level: Map<string, BgTask> | null = null // the last background_tasks_changed, when one came
  private turnStop: { held: boolean; tasks: BgTask[]; reported?: boolean; unread?: BgTask[] } | null = null // this turn's Stop hook
  private waiting: { since: number; on: Map<string, BgTask>; emptySince?: number; notice?: boolean; deadline?: number; done: BgTask[] } | null = null
  // Jobs whose end came after this turn's last step result: their notice is still queued and starts a turn of its own.
  private unread = new Map<string, BgTask>()
  private known = new Map<string, BgTask>() // every task's name, for the unread list
  private foregroundOnly = new Set<string>() // started in the foreground and never backgrounded: no notice of its own
  private carryOnNext = false // Evani.App cancelled this turn on purpose and starts the next one itself
  private toolLimit = new Map<string, number>() // a background command's step (tool use id) -> its own time limit
  private deadline = new Map<string, number>() // task id -> when its own limit runs out
  private outputs = new Map<string, string>() // task id -> its output file
  private started = new Map<string, BgTask>() // task id -> a command its own step put in the background (from the step's result)
  private stepWhat = new Map<string, string>() // a background command's step (tool use id) -> its description

  // Its saved conversation goes on in a new Claude Code process (a resume): the old process's background work ended with it,
  // and its notices never reach the new one, so nothing of it is waited for any more.
  newSession(): void {
    this.tasks.clear()
    this.foreground.clear()
    this.foregroundOnly.clear()
    this.started.clear()
    this.level = null
    this.unread.clear()
    this.turnStop = null
    this.waiting = null
    this.carryOnNext = false
  }

  // The next result isn't its end, whatever it says (sessionLifeCore.ts: a reply that stopped arriving
  // is cancelled, and a note starts its next turn). If no turn comes, the usual grace ends it.
  carryOn(on = true): void {
    this.carryOnNext = on
  }

  get isWaiting(): boolean {
    return !!this.waiting
  }

  // Waiting only for a finished job's unread notice to start its turn.
  get waitingForNotice(): boolean {
    return !!this.waiting?.notice
  }

  // Finished jobs whose notice it has not read yet.
  unreadNotices(): BgTask[] {
    return [...this.unread.values()]
  }

  // Evani.App cancelled this turn on purpose and starts the next one itself (its note says why).
  get carryingOn(): boolean {
    return this.carryOnNext
  }

  // What it is waiting on right now (empty when not waiting).
  waitingOn(): BgTask[] {
    return this.waiting ? [...this.waiting.on.values()] : []
  }

  // The background work live now, as the stream tells it. Without the live set (background_tasks_changed), a command its
  // own step put in the background ("Command running in background with ID: …") counts until its end is heard, even when
  // no task_started came for it: nothing else says it runs, and closing its session then would cut off the turn its end starts.
  live(): BgTask[] {
    const from = this.level ?? this.tasks
    const out = [...from.values()]
    if (!this.level) for (const t of this.started.values()) if (!from.has(t.id) && !this.foreground.has(t.id)) out.push(t)
    return out.filter((t) => !this.ended.has(t.id) && !this.ambient.has(t.id))
  }

  // A job whose end brings a "finished" notice of its own (not a housekeeping task, not a command that ran in the foreground).
  private noticeComes(id: string): boolean {
    return !this.ambient.has(id) && !this.foregroundOnly.has(id)
  }

  // Known to be running in the background (its start, the live set, or its own step's "running in background" result).
  private isBackground(id: string): boolean {
    return this.tasks.has(id) || this.started.has(id) || !!this.level?.has(id)
  }

  private taskEnded(id: string, now: number): void {
    this.ended.add(id)
    this.tasks.delete(id)
    this.foreground.delete(id)
    this.level?.delete(id)
    this.dropWaited(id, now)
  }

  private dropWaited(id: string, now: number): void {
    if (!this.waiting) return
    const t = this.waiting.on.get(id)
    if (t) this.waiting.done.push(t)
    this.waiting.on.delete(id)
    if (!this.waiting.on.size) this.waiting.emptySince ??= now
  }

  // Every message of the session. 'turn': a new turn started while it waited (the
  // notification woke it), so the wait is over and this turn's result decides again.
  noteMessage(m: any, now: number): 'turn' | null {
    if (!m || typeof m !== 'object') return null
    // Anything arriving after its work ended: the session is alive, so the grace starts again.
    if (this.waiting?.emptySince !== undefined) this.waiting.emptySince = now
    if (m.type === 'system') {
      const id = m.task_id != null ? String(m.task_id) : ''
      if (m.subtype === 'task_started' && id) {
        this.known.set(id, taskOf(id, m.description, m.task_type))
        const limit = m.tool_use_id != null ? this.toolLimit.get(String(m.tool_use_id)) : undefined
        if (limit !== undefined) this.deadline.set(id, now + limit)
        if (m.ambient || m.skip_transcript) this.ambient.add(id)
        else if (m.is_backgrounded === false) {
          this.foreground.set(id, taskOf(id, m.description, m.task_type))
          this.foregroundOnly.add(id)
        } else this.tasks.set(id, taskOf(id, m.description, m.task_type))
      } else if (m.subtype === 'task_updated' && id) {
        const patch = m.patch ?? {}
        if (patch.is_backgrounded === true && this.foreground.has(id)) {
          this.tasks.set(id, this.foreground.get(id)!)
          this.foreground.delete(id)
        }
        if (patch.is_backgrounded === true) this.foregroundOnly.delete(id)
        if (typeof patch.status === 'string' && TERMINAL.has(patch.status)) {
          // A background job's end: its "finished" notice follows (the order of the two isn't promised), so it is unread
          // until a step or a turn takes it in.
          if (!this.ended.has(id) && this.isBackground(id) && this.noticeComes(id)) this.unread.set(id, this.known.get(id) ?? this.started.get(id) ?? taskOf(id, patch.description))
          this.taskEnded(id, now)
        }
      } else if (m.subtype === 'task_notification' && id) {
        if (m.ambient || m.skip_transcript) this.ambient.add(id)
        if (typeof m.output_file === 'string' && m.output_file) this.outputs.set(id, m.output_file)
        // Its notice is queued now; it is read at the turn's next step, or starts a turn of its own. (Every notice names its
        // output file: 15020e3e chained this on that line with `else`, so no notice was ever unread, and a helper whose
        // command ended while its last words were written was closed and woken in a dead session: a4eef71ce2cebc013.)
        if (this.noticeComes(id)) this.unread.set(id, this.known.get(id) ?? this.started.get(id) ?? taskOf(id, m.summary, m.task_type))
        this.taskEnded(id, now)
      } else if (m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) {
        const level = new Map<string, BgTask>()
        for (const t of m.tasks) {
          if (!t || t.task_id == null) continue
          const tid = String(t.task_id)
          if (t.ambient) this.ambient.add(tid)
          else level.set(tid, taskOf(tid, t.description, t.task_type))
        }
        this.level = level
        if (this.waiting) for (const tid of [...this.waiting.on.keys()]) if (!level.has(tid)) this.dropWaited(tid, now)
      } else if (m.subtype === 'init' && this.waiting) return this.wake()
      return null
    }
    // Its own steps: a background command's own time limit, and where its output goes.
    if (m.type === 'assistant' && !m.parent_tool_use_id && Array.isArray(m.message?.content)) {
      for (const b of m.message.content) {
        if (b?.type !== 'tool_use' || !/^(?:Bash|PowerShell)$/.test(String(b.name)) || b.id == null) continue
        const what = String(b.input?.description ?? '').trim()
        if (what) this.stepWhat.set(String(b.id), what)
        if (b.input?.run_in_background !== true) continue
        const t = Number(b.input?.timeout)
        this.toolLimit.set(String(b.id), Number.isFinite(t) && t > 0 ? t : BG_DEFAULT_LIMIT_MS)
      }
    }
    if (m.type === 'user' && !m.parent_tool_use_id && Array.isArray(m.message?.content)) {
      for (const b of m.message.content) {
        if (b?.type !== 'tool_result') continue
        const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x: any) => (typeof x?.text === 'string' ? x.text : '')).join('') : ''
        const out = BG_OUTPUT.exec(text)
        if (!out) continue
        const [, tid, file] = out
        this.outputs.set(tid, file)
        // Its own step says it runs in the background now (started there, or moved there when it ran long): it counts as
        // running until its end is heard, and its end brings a notice.
        if (this.ended.has(tid)) continue
        const step = b.tool_use_id != null ? String(b.tool_use_id) : ''
        const known = this.known.get(tid) ?? this.foreground.get(tid)
        this.started.set(tid, known ?? { id: tid, description: this.stepWhat.get(step) ?? '', type: 'local_bash' })
        if (step && !this.deadline.has(tid)) this.deadline.set(tid, now + (this.toolLimit.get(step) ?? BG_DEFAULT_LIMIT_MS))
        if (this.foreground.has(tid)) {
          this.tasks.set(tid, this.foreground.get(tid)!)
          this.foreground.delete(tid)
        }
        this.foregroundOnly.delete(tid)
      }
    }
    // A step's result: Claude Code takes every notice queued so far into the turn before its next model call.
    if (m.type === 'user' && !m.parent_tool_use_id && Array.isArray(m.message?.content) && m.message.content.some((b: any) => b?.type === 'tool_result')) this.unread.clear()
    // Any sign of a new turn of its own (its words, a stream event, a step's progress, the
    // notification as its next prompt), not a sub-step's and not a status line: woken.
    if (this.waiting && !NOT_A_TURN.has(String(m.type)) && !m.parent_tool_use_id) return this.wake()
    return null
  }

  private wake(): 'turn' {
    this.waiting = null
    // The turn that woke it starts with the notices queued so far.
    this.unread.clear()
    return 'turn'
  }

  // The turn's Stop hook (heard before its result). true: background work is in flight, so this
  // isn't the worker's end (don't pass it on as SubagentStop). Asked once per hook callback, so
  // the same input always gets the same answer.
  holdEnd(input: any): boolean {
    // A turn Evani.App cancelled on purpose (carryOn): its Stop isn't the worker's end either.
    if (this.carryOnNext) {
      this.turnStop = { held: true, tasks: [] }
      return true
    }
    const listed = Array.isArray(input?.background_tasks) ? (input.background_tasks as any[]) : null
    const tasks = listed
      ? listed
          .filter((t) => t && t.id != null && IN_FLIGHT.has(String(t.status ?? '')))
          .map((t) => taskOf(t.id, t.description ?? t.command, t.type))
          .filter((t) => !this.ended.has(t.id) && !this.ambient.has(t.id))
      : this.live()
    const unread = this.unreadNotices()
    // Its last words are its final report: its end, even with waits still armed (they stop with its session) or a
    // notice unread (its session is closed at once, so that notice never starts a turn nothing can answer for).
    const last = typeof input?.last_assistant_message === 'string' ? input.last_assistant_message : ''
    // …unless those words say its own command is still going: then it is a note while it waits, not its end.
    if ((tasks.length || unread.length) && looksLikeFinalReport(last) && !this.stillGoing(last, [...tasks, ...unread])) {
      this.turnStop = { held: false, tasks, reported: true, unread }
      return false
    }
    // A finished job's notice still unread starts its next turn: this isn't its end either.
    this.turnStop = { held: tasks.length > 0 || unread.length > 0, tasks, unread }
    return this.turnStop.held
  }

  // Report-shaped words that say its own command (not a Monitor) in this list is still going.
  private stillGoing(text: string, tasks: readonly BgTask[]): boolean {
    return tasks.some(isCommandTask) && saysOwnRunStillGoing(text)
  }

  // Its own waited-for commands' limits: the latest one plus CAP_MARGIN_MS, when every one is a command whose limit is known.
  private deadlineFor(on: Map<string, BgTask>): number | undefined {
    if (!on.size) return undefined
    let latest = 0
    for (const t of on.values()) {
      const d = this.deadline.get(t.id)
      if (!isCommandTask(t) || d === undefined) return undefined
      latest = Math.max(latest, d)
    }
    return latest + CAP_MARGIN_MS
  }

  private startWaiting(now: number, on: Map<string, BgTask>, notice = false): void {
    const deadline = this.deadlineFor(on)
    this.waiting = { since: now, on, done: [], ...(on.size ? {} : { emptySince: now }), ...(notice ? { notice: true } : {}), ...(deadline !== undefined ? { deadline } : {}) }
  }

  // What it waited for ended but no turn came: the note that wakes it (its clock starts again), or null when there is no
  // wait. Asked by driveOwnSession at most MAX_REWAKES times.
  rewake(now: number): string | null {
    const w = this.waiting
    if (!w) return null
    w.emptySince = now
    const outputs = w.done.map((t) => this.outputs.get(t.id)).filter((p): p is string => !!p)
    return rewakeNote(w.done, [...new Set(outputs)])
  }

  // A turn's result: is it the end? Not while background work it started is still running.
  // An error result ends it as before.
  onResult(m: any, now: number): Verdict {
    const stop = this.turnStop
    this.turnStop = null
    // Whatever happens next, the notices queued so far go to the next turn (or stop with the session).
    const unread = this.unreadNotices()
    this.unread.clear()
    if (this.carryOnNext) {
      this.carryOnNext = false
      const on = new Map(this.live().map((t) => [t.id, t] as const))
      this.startWaiting(now, on)
      return { final: false, waitingOn: [...on.values()] }
    }
    if (m?.subtype !== 'success') return { final: true }
    if (stop?.reported) return { final: true, leftover: [...stop.tasks.filter((t) => !this.ended.has(t.id)), ...(stop.unread ?? [])] }
    // The Stop hook's list is best, but when it says nothing is in flight while the stream's own record still has a
    // background command of its own running, that command isn't finished: closing the input then leaves the turn it starts by
    // itself with no link to Evani.App, and every step of it is cut off (the 2026-11-10 promo helper).
    const tasks = stop?.held ? stop.tasks : this.live()
    if (!tasks.length) {
      if (!unread.length) return { final: true }
      // A final report ends it: its session is closed at once, so the unread notice never starts a turn.
      const said = typeof m.result === 'string' ? m.result : ''
      if (looksLikeFinalReport(said) && !this.stillGoing(said, unread)) return { final: true, leftover: unread }
      // The Mail helper's case: its check ended while its last words were written. Its notice starts its next turn:
      // the input stays open so that turn's steps can be checked, and the result is read.
      this.startWaiting(now, new Map(), true)
      return { final: false, waitingOn: unread }
    }
    // A final report ends it (the Stop hook may not have carried its last words): what it left armed stops with it.
    const said = typeof m.result === 'string' ? m.result : ''
    if (looksLikeFinalReport(said) && !this.stillGoing(said, tasks)) return { final: true, leftover: tasks.filter((t) => !this.ended.has(t.id)) }
    const on = new Map(tasks.filter((t) => !this.ended.has(t.id)).map((t) => [t.id, t] as const))
    this.startWaiting(now, on)
    return { final: false, waitingOn: tasks }
  }

  // While it waits: past the cap, or everything ended and no turn came. null: keep waiting.
  tick(now: number, capMs = WAIT_CAP_MS, graceMs = WAKE_GRACE_MS, noticeGraceMs = NOTICE_GRACE_MS): WaitEnd | null {
    const w = this.waiting
    if (!w) return null
    // Waiting only for an unread notice's turn, and none came: an ordinary end with its own report.
    if (w.notice && !w.on.size && w.emptySince !== undefined && now - w.emptySince >= noticeGraceMs) {
      this.waiting = null
      return { end: 'quiet', line: '' }
    }
    const own = w.deadline !== undefined && now >= w.deadline && w.on.size > 0
    if (now - w.since >= capMs || own) {
      const on = w.on.size ? [...w.on.values()] : []
      return {
        end: 'cap',
        line:
          `Evani.App ended this worker: after its last turn it waited ${plainDuration(now - w.since)} for ${waitingList(on)}, ` +
          (own && now - w.since < capMs
            ? `past that command's own time limit and a margin of ${plainDuration(CAP_MARGIN_MS)}, so it looks stuck. That work may be unfinished.`
            : `longer than a background command may run. That work may be unfinished.`)
      }
    }
    if (w.emptySince !== undefined && now - w.emptySince >= graceMs)
      return { end: 'settled', line: 'Evani.App ended this worker: the background work it was waiting for finished, but it didn’t carry on after it.' }
    return null
  }
}

// ---- The session's stream, start to end ----

export interface DriveResult {
  report: string // the last turn's result (or its last words when no result came)
  failed?: string
  ended?: WaitEnd // ended by Evani.App while waiting (the cap, or no turn after the work ended)
  leftover?: BgTask[] // its final report ended it with these still armed; its session was closed, so they stopped
  // Claude Code cut off its steps with nobody's No: 'orphan', it woke after its session was closed and was ended;
  // 'step', its last turn ended on a cut-off step. Its report starts with a plain note saying so.
  cutOff?: 'orphan' | 'step'
}

export interface DriveDeps {
  wait: WorkerWait
  // Its live signs for the stall watch's zero-token look (sessionLifeCore.ts): every message goes to it.
  life?: SessionLife
  onWait?: (tasks: BgTask[]) => void // a turn ended while its background work runs: it now waits for it (what it waits on)
  onWake?: () => void // a notification woke it: its wait is over
  onMessage?: (m: any) => void // every message (its process row, rate limits)
  // Delivers what was saved for its next step into its session (starting its next turn); true when something went.
  // Called when it starts waiting between turns and every INBOX_TICK_MS while it waits.
  inbox?: () => boolean
  finish: () => void // no more turns: close its input so the session ends by itself
  // One message of Evani.App's own into its session (starting its next turn); false when its input is closed.
  // Without it, a cut-off step is only named in its report.
  nudge?: (text: string) => boolean
  // The owner stopped it: its cut-off steps are his Stop, never re-run or explained away.
  stopped?: () => boolean
  abort: () => void // end it now (the cap)
  now?: () => number
  every?: (fn: () => void, ms: number) => () => void // a repeating timer; returns its stop
  capMs?: number
  graceMs?: number
  noticeGraceMs?: number
}

const assistantText = (m: any): string => {
  const blocks = m?.message?.content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n')
    .trim()
}

const defaultEvery = (fn: () => void, ms: number) => {
  const t = setInterval(fn, ms)
  t.unref?.()
  return () => clearInterval(t)
}

// Reads the whole session. Stop (its query closed from outside) just ends the stream: the
// caller knows it stopped it. Throws nothing: a broken stream is `failed`.
export async function driveOwnSession(messages: AsyncIterable<any>, d: DriveDeps): Promise<DriveResult> {
  const now = d.now ?? Date.now
  const every = d.every ?? defaultEvery
  let report = ''
  let lastWords = ''
  let failed: string | undefined
  let ended: WaitEnd | undefined
  let leftover: BgTask[] | undefined
  let finished = false // its input was closed: no step of a later turn can be checked
  let orphan = false // it woke after that anyway (a background command's end) and was ended
  let cutOff = false // this turn had a step Claude Code cut off
  let cutOffLeft = false // the last turn ended on one, unexplained
  let nudges = 0
  let rewakes = 0
  const stopped = () => !!d.stopped?.()
  let stopClock: (() => void) | null = null
  let stopInbox: (() => void) | null = null
  const clockOff = () => {
    stopClock?.()
    stopClock = null
    stopInbox?.()
    stopInbox = null
  }
  // Its mail, while it waits: a failing look is tried again on the next tick, never thrown.
  const checkInbox = () => {
    if (ended || !d.inbox || !d.wait.isWaiting) return
    try {
      d.inbox()
    } catch {
      // Tried again on the next tick.
    }
  }
  try {
    for await (const m of messages) {
      d.life?.noteMessage(m, now())
      d.onMessage?.(m)
      // Woken after its session was closed (a background command it started ended): nothing this turn does can be
      // checked, so every step would be cut off as if refused. Ended now, and said so in its report.
      if (finished && !stopped() && m?.type === 'assistant' && !m.parent_tool_use_id) {
        orphan = true
        d.abort()
        break
      }
      if (isCutOffResult(m) && !stopped()) cutOff = true
      if (d.wait.noteMessage(m, now()) === 'turn') {
        // Woken by a notification: this new turn decides.
        clockOff()
        d.onWake?.()
        report = ''
        failed = undefined
      }
      if (m?.type === 'assistant' && !m.parent_tool_use_id) lastWords = assistantText(m) || lastWords
      else if (m?.type === 'result') {
        if (m.subtype === 'success' && typeof m.result === 'string') {
          report = m.result
          failed = undefined
        } else failed = Array.isArray(m.errors) && m.errors.length ? String(m.errors[0]) : String(m.subtype ?? 'error')
        if (ended) continue
        const wasCutOff = cutOff && !stopped()
        cutOff = false
        cutOffLeft = wasCutOff
        // A step was cut off with nobody's No and its turn ended on it: told so plainly, it runs the step again
        // (a note starts its next turn; this result isn't its end). Never for a turn Evani.App itself cancelled.
        let nudged = false
        if (wasCutOff && !finished && d.nudge && nudges < MAX_CUT_OFF_NUDGES && !d.wait.carryingOn) {
          d.wait.carryOn()
          nudged = d.nudge(CUT_OFF_NUDGE)
          if (nudged) nudges++
          else d.wait.carryOn(false)
        }
        if (nudged) cutOffLeft = false
        const v = d.wait.onResult(m, now())
        if (v.final) {
          clockOff()
          finished = true
          d.finish()
          if (v.leftover?.length) {
            // Its report is in: end the session now rather than let it wait on what it left armed.
            leftover = v.leftover
            d.abort()
            break
          }
        } else if (!stopClock) {
          d.onWait?.(v.waitingOn)
          stopClock = every(() => {
            if (ended || finished) return
            const e = d.wait.tick(now(), d.capMs, d.graceMs, d.noticeGraceMs)
            if (!e) return
            // What it waited for ended but its notice never started a turn (lost in a restart): woken once with a note
            // naming the command and its output, before it is ended. Its clock starts again; a turn that comes decides.
            if (e.end === 'settled' && d.nudge && rewakes < MAX_REWAKES && !stopped()) {
              const note = d.wait.rewake(now())
              if (note && d.nudge(note)) {
                rewakes++
                return
              }
            }
            clockOff()
            if (e.end === 'quiet') {
              // No turn came for the notice: its end, as if the turn had been final (its report stands).
              finished = true
              d.finish()
              return
            }
            ended = e
            d.abort()
          }, d.wait.waitingForNotice ? NOTICE_TICK_MS : WAIT_TICK_MS)
          if (d.inbox) {
            stopInbox = every(checkInbox, INBOX_TICK_MS)
            checkInbox()
          }
        }
      }
    }
  } catch (e) {
    // Closed by Evani.App at the cap, or after its final report: that's the end it chose, not a failure.
    if (!ended && !leftover) failed = (e as Error).message
  } finally {
    clockOff()
  }
  report ||= lastWords
  if (orphan) return { report: report ? `${ORPHAN_TURN_NOTE}\n\nIts last words before that: ${report}` : ORPHAN_TURN_NOTE, cutOff: 'orphan' }
  if (ended) return { report: report ? `${ended.line}\n\nIts last words before waiting: ${report}` : ended.line, ended }
  if (cutOffLeft && !stopped()) return { report: report ? `${CUT_OFF_REPORT_NOTE}\n\n${report}` : CUT_OFF_REPORT_NOTE, cutOff: 'step', ...(failed ? { failed } : {}), ...(leftover ? { leftover } : {}) }
  return { report, ...(failed ? { failed } : {}), ...(leftover ? { leftover } : {}) }
}

// Its prompt as a stream that stays open (so Claude Code keeps the session for the next turn)
// until `close`. `push`: one more message of Evani.App's own into the conversation (a remedy's note,
// sessionLifeCore.ts); false once closed. `text` null: no first message (a helper taken back after a restart is mid-turn
// already: helperHost.ts).
export function openPrompt(text: string | null, images: import('../shared/types').ImageAttachment[] = []): { prompt: AsyncIterable<any>; close: () => void; push: (text: string) => boolean } {
  let closed = false
  let wake: ((r: IteratorResult<any>) => void) | null = null
  const userMessage = (content: any[]) => ({ type: 'user', session_id: '', message: { role: 'user', content }, parent_tool_use_id: null })
  const queue: any[] = text === null ? [] : [userMessage([...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })), { type: 'text', text }])]
  const prompt: AsyncIterable<any> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
        if (closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (wake = resolve))
      },
      return: () => {
        closed = true
        return Promise.resolve({ value: undefined, done: true })
      }
    })
  }
  return {
    prompt,
    close: () => {
      closed = true
      wake?.({ value: undefined, done: true })
      wake = null
    },
    push: (more: string) => {
      if (closed) return false
      const value = userMessage([{ type: 'text', text: more }])
      if (wake) {
        const w = wake
        wake = null
        w({ value, done: false })
      } else queue.push(value)
      return true
    }
  }
}
