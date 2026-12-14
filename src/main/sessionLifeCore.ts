// "Is it stuck, or only quiet?" (owner's rule, 2026-10-25): after 10 minutes with no visible step,
// Evani.App takes a zero-token look at a job before it calls it stuck. What it looks at, all free:
//   - its own AI stream: did a token, thinking or tool-progress frame arrive lately (a job that is
//     only thinking quietly streams them; includePartialMessages is on for every worker session);
//   - a step still open (a tool call that hasn't returned), or a model reply still being written;
//   - the background commands its turn ended waiting for (workerWaitCore.ts): are their programs
//     still using the processor or writing output, or have they frozen?
//   - whether the process behind it is up at all.
// Busy: the row stays Quiet with no alarm and it looks again in 10 minutes. Not busy: what is wrong,
// in plain words, and the remedy at its source (threadStallCore.ts asks for it):
//   - 'hung'    a background command it waits for has frozen: Evani.App stops that one command and
//               tells the job why, so it wakes, fixes the cause and runs it again (once);
//   - 'silent'  its AI reply stopped arriving mid-turn: that turn is cancelled and the job is told
//               to carry on (once);
//   - 'lost-review' its request_review call has had no answer for longer than any review call can take
//               (qqCallWatchCore.ts QQ_CALL_LOST_MS): the call was lost (an Evani.App restart, 2026-11-14). That turn is
//               cancelled and the job is told to ask for its review again (no round was used) (once);
//   - 'gone' / 'idle': nothing to fix from here; the stall watch's help request, nudge and the
//               escalation to you stay the last resort, as before.
//
// Why (2026-10-25, worker a2d7dc216583f91f2): a wallpaper job ran a 5120-px render that outlived the
// Bash tool's 3 minutes and was moved to the background; the job ended its turn "Waiting for the
// render to finish". The render had frozen (10 s of CPU in 30 min, nothing written), so nothing would
// ever wake the job, and its row said "Stuck · no activity for 17 min" with no reason.
//
// Pure: no Electron, no SDK at run time (tests/sessionLife.test.mjs).

import { STALL_MS } from '../shared/threadHelp'
import { commandTree, type CpuRow } from './bgTreeCore'
import { backgroundWaitWords } from '../shared/workingTruth'
import { QQ_CALL_ANSWER_BY_MS, QQ_CALL_LOST_MS, isReviewToolName } from './qqCallWatchCore'
import { QQ_LABEL, QQ_TOOL } from '../shared/bible/names' // words: the Evani Bible

// The look comes at the stall time (10 minutes); a reply that streamed nothing that long has stopped.
export const STREAM_SILENT_MS = STALL_MS
// A background command whose whole process tree (finished programs included, bgTreeCore.ts) used less
// than this much processor time over HUNG_WINDOW_MS, and that in that time started no new program, wrote
// no output and changed no files in its folder, has frozen. (The frozen render: ~0.1 s in 3 minutes,
// its browser's idle timers.) Any one sign of progress keeps it running: a busy build is never stopped.
export const HUNG_WINDOW_MS = 8 * 60_000
export const HUNG_CPU_MS = 2_000
// How often the programs of a command it waits for are looked at, while it waits.
export const PROBE_EVERY_MS = 4 * 60_000
// Each remedy is tried this many times per job; after that the stall watch's help request takes over.
export const REMEDY_TRIES = 1

// 'overdue' (2026-10-31): a background command that still works but has run far past what a run like it should take
// (OVERDUE_MS; a "quick" check that became the whole suite, a run starved on a busy PC). It used to stay "Quiet but
// alive" for as long as it ran, 30-60+ minutes, until the orchestrator stopped it by hand. Now it gets the same fix at
// the source as a frozen one: that command is stopped and the job is told to narrow it and re-run only what failed.
export type LifeKind = 'busy' | 'hung' | 'silent' | 'gone' | 'idle' | 'overdue' | 'lost-review'

export interface WaitedTask {
  id: string
  description: string
  command?: string // its command line, when its start was seen
  since?: number // when it started (ms), when its start was seen
}

// How long a background command may run before it counts as far over its time, by what it is. A bounded quick check
// stops itself well before this (scripts/testBudget.mjs); the full suite is the release run's and may take an hour.
export const OVERDUE_MS = { quick: 30 * 60_000, typecheck: 20 * 60_000, fullTests: 120 * 60_000, build: 60 * 60_000, monitor: 20 * 60_000, other: 60 * 60_000 } as const
export const MONITOR_PREFIX = 'Monitor: '
export function overdueMsFor(command: string | undefined): number {
  const c = String(command ?? '')
  // A Monitor waits for something else to happen; the run it waits for has its own task and time.
  if (c.startsWith(MONITOR_PREFIX)) return OVERDUE_MS.monitor
  if (/\btest:quick\b|--affected\b|--bounded\b|--only\b|node(?:\.exe)?["']?\s+(?:--[\w-]+(?:=\S+)?\s+)*--test\b/.test(c)) return OVERDUE_MS.quick
  if (/\b(?:typecheck|type-check)\b|\btsc\b/.test(c)) return OVERDUE_MS.typecheck
  if (/\bnpm\s+(?:run\s+)?t(?:est)?\b|scripts[\\/]test\.mjs\b/.test(c)) return OVERDUE_MS.fullTests
  if (/\b(?:build|package|cargo)\b/.test(c)) return OVERDUE_MS.build
  return OVERDUE_MS.other
}

export interface LifeSign {
  kind: LifeKind
  busy: boolean
  what: string // plain words: "its AI is still thinking or writing (last streamed 40 s ago)"
  task?: WaitedTask // the frozen background command ('hung')
  // Busy only because it waits for its own background run that still works: that run in plain words ("its test run",
  // workingTruth.ts backgroundWaitWords). The row says "Waiting for its test run" and the stall watch never calls it stuck.
  waitsFor?: string
  // What the job is told, when the caller words it itself (thread_repair's release of a hung step, hungHelperCore.ts).
  note?: string
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  return `${Math.round(s / 60)} min`
}

const named = (t: WaitedTask): string => (t.description ? `“${clip(t.description.replace(/\s+/g, ' ').trim(), 70)}”` : 'a background command')

// ---- Its own stream ----

// Frames that say its AI (or a step of it) is doing something now. Status lines, rate-limit notes and
// the CLI's keep-alives say only that the program is up: they aren't progress.
const PROGRESS_SYSTEM = new Set(['thinking_tokens', 'api_retry', 'task_progress'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell'])

export class SessionLife {
  streamAt = 0 // the last progress frame
  inTurn = false // a turn is under way (from its first frame to its result)
  private openTools = new Set<string>()
  private openInfo = new Map<string, { name: string; since: number }>() // its open steps' tool names, and when each opened
  private reviewCalls = new Map<string, number>() // its open request_review steps -> when each was seen opening
  private commands = new Map<string, { command: string; outputFile?: string }>() // by tool use id
  private taskTool = new Map<string, string>() // background task id -> the tool use that started it
  private taskAt = new Map<string, number>() // background task id -> when it started

  noteMessage(m: any, now: number): void {
    if (!m || typeof m !== 'object') return
    const type = String(m.type)
    if (type === 'result') {
      this.inTurn = false
      this.openTools.clear()
      this.openInfo.clear()
      this.reviewCalls.clear()
      return
    }
    if (type === 'system') {
      if (m.subtype === 'task_started' && m.task_id != null && typeof m.tool_use_id === 'string') {
        this.taskTool.set(String(m.task_id), m.tool_use_id)
        this.taskAt.set(String(m.task_id), now)
      }
      if (PROGRESS_SYSTEM.has(String(m.subtype))) this.progress(now)
      return
    }
    if (type === 'stream_event' || type === 'tool_progress') return this.progress(now)
    if (type === 'assistant') {
      this.progress(now)
      if (m.parent_tool_use_id) return
      for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (b?.type !== 'tool_use' || typeof b.id !== 'string') continue
        this.openTools.add(b.id)
        this.openInfo.set(b.id, { name: String(b.name ?? ''), since: now })
        if (isReviewToolName(b.name)) this.reviewCalls.set(b.id, now)
        if (SHELL_TOOLS.has(String(b.name)) && typeof b.input?.command === 'string') this.commands.set(b.id, { command: b.input.command })
        // A Monitor waits on a condition (2026-10-31: a merged helper sat 35 minutes on one that never fired): named so
        // its wait gets a Monitor's short expected time (overdueMsFor).
        else if (b.name === 'Monitor') this.commands.set(b.id, { command: `${MONITOR_PREFIX}${String(b.input?.command ?? b.input?.description ?? '').slice(0, 300)}` })
      }
      return
    }
    if (type === 'user') {
      this.progress(now)
      if (m.parent_tool_use_id) return
      for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (b?.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue
        this.openTools.delete(b.tool_use_id)
        this.openInfo.delete(b.tool_use_id)
        this.reviewCalls.delete(b.tool_use_id)
        const c = this.commands.get(b.tool_use_id)
        const file = c ? outputFileOf(b.content) : null
        if (c && file) c.outputFile = file
      }
    }
  }

  // A Codex worker's event (codex exec --json): every event is progress; a command or tool item is an
  // open step from its start to its completion; a turn's end is its result.
  noteCodexEvent(ev: any, now: number): void {
    if (!ev || typeof ev !== 'object') return
    const type = String(ev.type)
    if (type === 'turn.completed' || type === 'turn.failed') {
      this.inTurn = false
      this.openTools.clear()
      return
    }
    this.progress(now)
    const id = ev.item?.id != null ? `codex:${ev.item.id}` : ''
    if (!id || ev.item?.type === 'agent_message' || ev.item?.type === 'reasoning') return
    if (type === 'item.started') this.openTools.add(id)
    else if (type === 'item.completed') this.openTools.delete(id)
  }

  private progress(now: number): void {
    this.streamAt = now
    this.inTurn = true
  }

  // Its open steps (tool calls that haven't returned), oldest first: what thread_repair's hung look reads (hungHelperCore.ts).
  openSteps(): { id: string; name: string; since: number; command?: string }[] {
    return [...this.openTools]
      .map((id) => {
        const info = this.openInfo.get(id)
        const command = this.commands.get(id)?.command
        return { id, name: info?.name ?? '', since: info?.since ?? this.streamAt, ...(command ? { command } : {}) }
      })
      .sort((a, b) => a.since - b.since)
  }

  get toolOpen(): boolean {
    return this.openTools.size > 0
  }

  // When its oldest open request_review step was seen opening (undefined: none open).
  get reviewOpenSince(): number | undefined {
    let at: number | undefined
    for (const t of this.reviewCalls.values()) if (at === undefined || t < at) at = t
    return at
  }

  // The command line and output file of a background task, when its start was seen.
  commandOf(taskId: string): { command: string; outputFile?: string } | undefined {
    const tool = this.taskTool.get(taskId)
    return tool ? this.commands.get(tool) : undefined
  }

  // When a background task started, when its start was seen.
  startedAtOf(taskId: string): number | undefined {
    return this.taskAt.get(taskId)
  }
}

// "Output is being written to: C:\...\tasks\b3shxosg4.output" in a backgrounded step's result.
export function outputFileOf(content: unknown): string | null {
  let text = ''
  try {
    text = typeof content === 'string' ? content : JSON.stringify(content)
  } catch {
    return null
  }
  const m = /written to:\s*(.+?\.output)\b/i.exec(text.replace(/\\\\/g, '\\'))
  return m ? m[1].trim() : null
}

// ---- The programs of a command it waits for ----
// (bgTreeCore.ts counts its whole process tree, finished programs included; bgProbe.ts takes the looks.)

export type { CpuRow }

// One PowerShell look: "<pid>|<parent>|<cpu in 100 ns>|<start, Windows file time>|<command line>" per process.
export const CPU_SCRIPT =
  "$ErrorActionPreference='SilentlyContinue';Get-CimInstance Win32_Process|ForEach-Object{$c=0;if($_.CreationDate){$c=$_.CreationDate.ToFileTimeUtc()};('{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId,$_.ParentProcessId,[int64]($_.KernelModeTime+$_.UserModeTime),$c,(([string]$_.CommandLine) -replace '[\\r\\n|]',' '))}"

// Lines of CPU_SCRIPT ("pid|parent|cpu|start|command line"), or the older "pid|parent|cpu|command line".
export function parseCpuRows(text: string): CpuRow[] {
  const rows: CpuRow[] = []
  for (const line of text.split(/\r?\n/)) {
    const p = line.split('|')
    if (p.length < 4 || !/^\d+$/.test(p[0])) continue
    const withStart = p.length >= 5 && /^\d+$/.test(p[3])
    const created = withStart && p[3] !== '0' ? { created: p[3] } : {}
    rows.push({ pid: Number(p[0]), ppid: Number(p[1]), cpuMs: Math.round(Number(p[2]) / 10_000) || 0, cmd: p.slice(withStart ? 4 : 3).join('|'), ...created })
  }
  return rows
}

// The processor time of everything a background command runs now (its running programs only; the
// running total that keeps finished ones is TreeLedger's). null: none of its programs is running.
export function commandCpuMs(rows: readonly CpuRow[], c: { command: string; outputFile?: string }): number | null {
  const tree = commandTree(rows, c)
  return tree ? tree.members.reduce((t, r) => t + r.cpuMs, 0) : null
}

export interface ProbeSample {
  at: number
  cpuMs: number | null // the whole tree's processor time so far, finished programs included; null: its programs weren't found
  outBytes: number | null // null: no output file known
  procs?: number | null // how many programs its tree has had so far (grows when a new one starts)
  files?: number | null // changes seen in its working folder so far (null: not watched)
}

// What one frozen verdict measured, in plain words, from the signals the looks had.
export function idleWhat(s: Pick<ProbeSample, 'outBytes' | 'procs' | 'files'> | undefined, windowMs = HUNG_WINDOW_MS): string {
  const parts = ['used no processor time in its whole process tree (finished programs included)']
  if (s?.procs != null) parts.push('started no new programs')
  parts.push(s?.outBytes != null ? 'written no output' : 'shown no output')
  if (s?.files != null) parts.push('changed no files in its folder')
  const last = parts.pop()!
  return `has ${parts.join(', ')} and ${last} for ${ago(windowMs)}`
}

// The samples of each command it waits for; busy, frozen or not known yet.
export class BgProbe {
  private samples = new Map<string, ProbeSample[]>()

  add(taskId: string, s: ProbeSample): void {
    const list = [...(this.samples.get(taskId) ?? []), s].slice(-12)
    this.samples.set(taskId, list)
  }

  forget(taskId: string): void {
    this.samples.delete(taskId)
  }

  // 'busy': lately its process tree used processor time (finished programs included), started a new
  // program, wrote output or changed files in its folder; 'frozen': running, but none of these for
  // HUNG_WINDOW_MS; 'unknown': not looked at long enough, or its programs can't be found.
  state(taskId: string): 'busy' | 'frozen' | 'unknown' {
    const list = (this.samples.get(taskId) ?? []).filter((s) => s.cpuMs !== null)
    if (list.length < 2) return 'unknown'
    const last = list[list.length - 1]
    const prev = list[list.length - 2]
    if (grew(prev, last)) return 'busy'
    const base = [...list].reverse().find((s) => last.at - s.at >= HUNG_WINDOW_MS)
    if (!base) return 'unknown'
    return grew(base, last) ? 'busy' : 'frozen'
  }

  // What its last look measured (for the frozen verdict's words).
  last(taskId: string): ProbeSample | undefined {
    const list = this.samples.get(taskId) ?? []
    return list[list.length - 1]
  }
}

// Any sign of progress between two looks. A signal one of the looks didn't have says nothing.
function grew(a: ProbeSample, b: ProbeSample): boolean {
  const more = (x: number | null | undefined, y: number | null | undefined) => x != null && y != null && y > x
  return b.cpuMs! - a.cpuMs! >= HUNG_CPU_MS || more(a.outBytes, b.outBytes) || more(a.procs, b.procs) || more(a.files, b.files)
}

// ---- The verdict ----

export interface LifeFacts {
  now: number
  alive?: boolean // the process behind it (false: known gone)
  life?: Pick<SessionLife, 'streamAt' | 'inTurn' | 'toolOpen'> & { reviewOpenSince?: number }
  // Its turn ended waiting for these; idle: what the looks measured when frozen (idleWhat).
  waitingOn?: readonly (WaitedTask & { state: 'busy' | 'frozen' | 'unknown'; idle?: string })[]
}

// One look, no model call. null: nothing known about it from here (the stall watch carries on as before).
export function lifeSign(f: LifeFacts): LifeSign | null {
  if (f.alive === false) return { kind: 'gone', busy: false, what: "its worker's process isn't running" }
  const w = f.waitingOn ?? []
  if (w.length) {
    // Far past its time, even while it still works: stopped at the source and the job told to narrow it.
    const late = w.find((t) => t.state !== 'frozen' && t.since !== undefined && f.now - t.since > overdueMsFor(t.command))
    if (late)
      return {
        kind: 'overdue',
        busy: false,
        what: `its background command ${named(late)} has run ${ago(f.now - late.since!)}, far past the ${ago(overdueMsFor(late.command))} a run like it should take`,
        task: { id: late.id, description: late.description }
      }
    const busy = w.find((t) => t.state === 'busy')
    if (busy) return { kind: 'busy', busy: true, what: `its background command ${named(busy)} is still working`, waitsFor: backgroundWaitWords(busy.command, busy.description) }
    const unknown = w.find((t) => t.state === 'unknown')
    // Not looked at long enough to tell: waiting is what it is doing (the command's own time limit ends it).
    if (unknown) return { kind: 'busy', busy: true, what: `waiting for its background command ${named(unknown)}`, waitsFor: backgroundWaitWords(unknown.command, unknown.description) }
    const frozen = w[0]
    return { kind: 'hung', busy: false, what: `its background command ${named(frozen)} ${frozen.idle ?? idleWhat(undefined)}`, task: { id: frozen.id, description: frozen.description } }
  }
  const l = f.life
  if (!l) return null
  const since = f.now - l.streamAt
  // Its review call outlived the time every one answers by (qqCallWatchCore.ts backstop): no call is behind it any more.
  const review = l.reviewOpenSince
  if (review !== undefined && f.now - review > QQ_CALL_LOST_MS)
    return {
      kind: 'lost-review',
      busy: false,
      what: `its ${QQ_LABEL} review call has had no answer for ${ago(f.now - review)} (every review call answers within ${ago(QQ_CALL_ANSWER_BY_MS)}), so the call was lost, most likely in an Evani.App restart`
    }
  if (l.toolOpen) return { kind: 'busy', busy: true, what: 'a step it started is still running' }
  if (l.inTurn && l.streamAt && since < STREAM_SILENT_MS) return { kind: 'busy', busy: true, what: `its AI is still thinking or writing (last streamed ${ago(since)} ago)` }
  if (l.inTurn) return { kind: 'silent', busy: false, what: `its AI reply stopped arriving ${ago(since)} ago` }
  return { kind: 'idle', busy: false, what: 'its turn ended and nothing of it is running' }
}

// What the job is told when Evani.App fixed something for it (never the owner's words).
export function remedyNote(sign: LifeSign): string {
  if (sign.note) return sign.note
  if (sign.kind === 'overdue')
    return (
      `Evani.App sent you this notice (not the owner's words): [Evani.App: a check ran far over its time] ${sign.what.replace(/^its/, 'Your')}, ` +
      `so Evani.App stopped it${sign.task ? ` (task ${sign.task.id})` : ''}. Don't run it whole again: narrow it. Re-run only the files that failed or were not reached ` +
      '(`npm test -- --only a,b`), or `npm run test:quick` (bounded, with a time budget). A timeout on a busy PC is not a failure of your change until it fails alone.'
    )
  if (sign.kind === 'hung')
    return (
      `Evani.App sent you this notice (not the owner's words): [Evani.App: a background command froze] ${sign.what.replace(/^its/, 'Your')}, ` +
      `so Evani.App stopped it${sign.task ? ` (task ${sign.task.id})` : ''}. Find out why it hung (for example a wait with no time limit), fix that, and run it once more ` +
      `with a time limit. If it was a server or watcher you meant to leave running, start it again and finish your turn with your report.`
    )
  if (sign.kind === 'lost-review')
    return (
      `Evani.App sent you this notice (not the owner's words): [Evani.App: your review call was lost] ${sign.what.replace(/^its/, 'Your')}, ` +
      `so Evani.App cancelled that turn. Nothing was reviewed for that call, it has NOT passed, and no review round was used. Call ${QQ_TOOL} again now (the same arguments are fine), then carry on.`
    )
  return (
    `Evani.App sent you this notice (not the owner's words): [Evani.App: your reply stopped arriving] Nothing of your last reply arrived for ` +
    `${ago(STREAM_SILENT_MS)}, so Evani.App cancelled that turn. Carry on from your last finished step; don't repeat finished work.`
  )
}

// A remedy's plain line for the thread's check entry.
export function remedyLine(sign: LifeSign): string {
  if (sign.kind === 'overdue') return `${sign.what.replace(/^its/, 'Its')}; Evani.App stopped that command and told it to re-run only what failed`
  if (sign.kind === 'lost-review') return `${sign.what.replace(/^its/, 'Its')}; Evani.App cancelled that turn and told it to ask for its review again`
  return sign.kind === 'hung'
    ? `${sign.what.replace(/^its/, 'Its')}; Evani.App stopped that command and told it to fix the cause and run it again`
    : `${sign.what.replace(/^its/, 'Its')}; Evani.App cancelled that turn and told it to carry on`
}
