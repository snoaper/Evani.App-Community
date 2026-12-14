// A helper is told when its run is stopped (owner's rule 2026-10-31). Helpers sat waiting on a command someone else had
// ended (another helper killed the test run a helper's Monitor watched; the owner stopped a run in the computer queue),
// and nothing told them, so they waited until their own wait timed out. Now whoever stops a helper's command or program
// (the owner in the computer queue, Evani.App's overdue or frozen stop, another helper by its process id) leaves the
// helper that owns it a notice: what was stopped, why, and what to do next.
//
//   runStopNote(stop)                 the notice's words (an Evani.App notice, never the owner's words)
//   ownersOf(pids, rows, roots)       which helper owns each process: up its parent chain to a helper's engine or a
//                                     program the computer queue counts on a helper's row
//   createStopNotices()               notices kept per helper until its next step takes them (bounded)
//
// Pure: no Electron, no I/O (tests/runStopNotices.test.mjs). Wiring: runStopNotices.ts.

import { commandTree, type CpuRow } from './bgTreeCore'

export interface RunStop {
  what: string // "your command `npm test`", "your programs (process 4242)"
  why: string // "the owner stopped it in the computer queue"
  next?: string // what to do now (default: NEXT_DEFAULT)
}

export const RUN_STOP_LABEL = '[Evani.App: your run was stopped]'
export const NEXT_DEFAULT =
  "Don't wait on it. If your task still needs it, run it again, narrower if you can (only the files that failed or weren't reached: `npm test -- --only a,b`, or `npm run test:quick`); otherwise carry on with the rest."

const clean = (s: string, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

export function runStopNote(s: RunStop): string {
  const what = clean(s.what, 240) || 'your command'
  return `Evani.App sent you this notice (not the owner's words): ${RUN_STOP_LABEL} ${what[0].toUpperCase()}${what.slice(1)} was stopped: ${clean(s.why, 300).replace(/[.\s]+$/, '')}. ${clean(s.next ?? NEXT_DEFAULT, 400)}`
}

export interface Owner {
  projectId: string
  runId: string
  thread?: string
}

/**
 * Which helper owns each process: walking up from it through its parents (at most 64 steps), the first that is a root
 * (a helper's engine, or a program the computer queue counts for a helper) names its owner. Processes nobody owns are
 * left out. Returns the owners with the processes of theirs.
 */
export function ownersOf(pids: readonly number[], rows: readonly { pid: number; ppid: number }[], roots: ReadonlyMap<number, Owner>): Map<string, { owner: Owner; pids: number[] }> {
  const parent = new Map(rows.map((r) => [r.pid, r.ppid] as const))
  const out = new Map<string, { owner: Owner; pids: number[] }>()
  for (const pid of pids) {
    let at: number | undefined = pid
    for (let i = 0; i < 64 && at !== undefined && at > 0; i++) {
      const o = roots.get(at)
      if (o) {
        const key = `${o.projectId}\n${o.runId}`
        const e = out.get(key) ?? { owner: o, pids: [] }
        if (!e.pids.includes(pid)) e.pids.push(pid)
        out.set(key, e)
        break
      }
      const up = parent.get(at)
      at = up === at ? undefined : up
    }
  }
  return out
}

const MAX_PER_RUN = 5
const MAX_RUNS = 200

/** Notices waiting for each helper's next step. */
export function createStopNotices() {
  const waiting = new Map<string, string[]>()
  const key = (projectId: string, runId: string) => `${projectId}\n${runId}`
  return {
    note(projectId: string, runId: string, text: string): void {
      if (!runId || !text) return
      const k = key(projectId, runId)
      const list = (waiting.get(k) ?? []).filter((t) => t !== text)
      list.push(text)
      waiting.delete(k)
      waiting.set(k, list.slice(-MAX_PER_RUN))
      while (waiting.size > MAX_RUNS) waiting.delete(waiting.keys().next().value!)
    },
    take(projectId: string, runId: string): string | null {
      const k = key(projectId, runId)
      const list = waiting.get(k)
      if (!list?.length) return null
      waiting.delete(k)
      return list.join('\n\n')
    },
    has: (projectId: string, runId: string): boolean => !!waiting.get(key(projectId, runId))?.length
  }
}

// ---- Stops by program name, and helpers that share one session (owner's rule 2026-10-31, second part) ----
//
// 1. By name. `taskkill /IM vitest.exe` or `Stop-Process -Name tsc` ends every program of that name, whoever started it.
//    appKillBlock.ts already refuses the shared names (node, python, chrome, evani-*, ...). For any other name the programs
//    the name would end are looked up in the process list and traced to their owners (ownersOf): a step that would end
//    another helper's program, or one of Evani.App's own, is refused with the way to stop by process number (the
//    helper is not told, as nothing was stopped). Programs nobody owns, and the caller's own, are fine.
// 2. Helpers inside one session. The orchestrator's helpers share its engine process, so ancestry cannot tell their
//    programs apart. What tells them apart is what the hook sees of every step: who ran it (agent_id) and its command.
//    A Git Bash step's shell carries its command line ("eval '<command>'", as bgTreeCore.ts commandTree reads it), so
//    each step a helper runs is remembered (RanSteps) and the shell that runs it, and everything it starts, is that
//    helper's. LIMIT: a PowerShell step's shell does not carry its command, and nothing else on it names the helper
//    (Claude Code gives the child no tag we may rely on, and the tool-use id is not in its environment), so a program
//    started from an in-session helper's PowerShell step is not tagged; a helper in a session of its own is found by
//    ancestry (helperHostRoots.ts), as before.
//
// All the wording a helper reads for these two lives here (STOP_WORDS), for the rulebook to take over.

export const STOP_WORDS = {
  // Refusal of a by-name stop that would end programs of someone else. {names} {whose}
  byNameRefused: (names: string[], whose: string[]): string =>
    `This step was not run: it stops programs by name (${names.join(', ')}), and that would also end ${whose.join(' and ')}. ` +
    'Stop only what you started, by process number, so nobody else’s run is ended without a word: ',
  // One owner in the refusal.
  whoseHelper: (task?: string): string => (task ? `a program of another helper ("${clean(task, 80)}")` : 'a program of another helper'),
  whoseApp: 'programs of Evani.App itself',
  // Why a stop notice says it was stopped (runStopWatchHook, by process number).
  byOther: (by: string | undefined, command: string): string => `another helper${by ? ` ("${clean(by, 80)}")` : ''} ran \`${clean(command, 160)}\``
} as const

/** A program's name from its command line: "C:\Program Files\x\Vitest.EXE" --run → "vitest". '' when none. */
export function imageName(cmd: string): string {
  const t = String(cmd ?? '').trim()
  const first = t.startsWith('"') ? t.slice(1).split('"')[0] : t.split(/\s/)[0]
  return (first.split(/[\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '')
}

/** The programs in the process list that a stop by these names (exact, or "name*" for a prefix) would end. */
export function programsNamed(names: readonly string[], rows: readonly { pid: number; cmd: string }[]): number[] {
  if (!names.length) return []
  return rows
    .filter((r) => {
      const n = imageName(r.cmd)
      return !!n && names.some((w) => (w.endsWith('*') ? n.startsWith(w.slice(0, -1)) : n === w))
    })
    .map((r) => r.pid)
}

export interface ByNameImpact {
  /** Programs of other helpers it would end, by owner. */
  others: { owner: Owner; pids: number[] }[]
  /** Evani.App's own programs it would end. */
  app: number[]
}

/**
 * Whose programs a stop by name would end, other than the caller's own. `app`: Evani.App's own program ids (and its
 * evani-* programs). Nothing to report: null.
 */
export function byNameImpact(
  names: readonly string[],
  rows: readonly { pid: number; ppid: number; cmd: string }[],
  roots: ReadonlyMap<number, Owner>,
  callerRunId: string,
  appPids: readonly number[]
): ByNameImpact | null {
  const hit = programsNamed(names, rows)
  if (!hit.length) return null
  const others = [...ownersOf(hit, rows, roots).values()].filter((e) => e.owner.runId !== callerRunId)
  const app = rows.filter((r) => hit.includes(r.pid) && (appPids.includes(r.pid) || imageName(r.cmd).startsWith('evani-'))).map((r) => r.pid)
  return others.length || app.length ? { others, app } : null
}

/** The refusal a helper reads: what the name would end, and how to stop by process number instead. */
export function byNameRefusal(names: readonly string[], impact: ByNameImpact, taskOf: (runId: string) => string | undefined, how: string): string {
  const whose = [...impact.others.map((e) => STOP_WORDS.whoseHelper(taskOf(e.owner.runId))), ...(impact.app.length ? [STOP_WORDS.whoseApp] : [])]
  return STOP_WORDS.byNameRefused([...names], whose) + how
}

const STEPS_KEEP_MS = 4 * 60 * 60_000
const STEPS_MAX = 300

/** The steps each helper ran lately, to find the shell that runs one by its command line (limit: see above). */
export function createRanSteps() {
  const steps: { projectId: string; runId: string; command: string; at: number }[] = []
  return {
    note(projectId: string, runId: string, command: string, at = Date.now()): void {
      if (!runId || String(command ?? '').trim().length < 8) return
      const i = steps.findIndex((s) => s.runId === runId && s.command === command)
      if (i >= 0) steps.splice(i, 1)
      steps.push({ projectId, runId, command, at })
      while (steps.length > STEPS_MAX || (steps.length && at - steps[0].at > STEPS_KEEP_MS)) steps.shift()
    },
    /** The shell of each remembered step that still runs, as a root named for the helper that ran it. */
    rootsIn(rows: readonly CpuRow[]): Map<number, Owner> {
      const out = new Map<number, Owner>()
      for (const s of steps) {
        const tree = commandTree(rows, { command: s.command })
        for (const r of tree?.roots ?? []) if (!out.has(r.pid)) out.set(r.pid, { projectId: s.projectId, runId: s.runId })
      }
      return out
    },
    size: (): number => steps.length
  }
}
