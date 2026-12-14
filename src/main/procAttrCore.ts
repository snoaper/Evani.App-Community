// Which job started a process (the process manager's "Job:" line). No Electron,
// so the tests run it in Node; procManagerCore.ts asks it for every row.
//
// The parent chain settles the project (a process under a project's Claude
// session, or carrying its Evani.App tag). All of a project's workers share
// that one session, so the chain alone can't name the job. What can:
//
//   - every Bash and PowerShell step each thread runs is noted here as it
//     starts (activity.ts's hook events), with its background task's id once
//     the step returns;
//   - sure: a process in the chain above it is that step's shell. Git Bash
//     carries the step's command in its command line ("eval '<command>'"); the
//     PowerShell tool's cmd.exe carries the background task's output file
//     ("...\tasks\<task id>.output");
//   - likely: its own command line (or one above it) names the same script or
//     the same distinctive words as a step the project ran shortly before it
//     started. Shown as "Likely", never as a fact;
//   - otherwise nothing: the row says the job isn't known.

export interface ShellCall {
  project: string
  agent: string // 'orchestrator' or the worker's agent id
  command: string
  at: number // ms since 1970, when the step started
  toolUseId?: string
  taskId?: string // its background task (run_in_background)
}

export interface JobMatch {
  agent: string
  sure: boolean
}

export const CALL_KEEP_MS = 24 * 60 * 60_000 // steps older than a day are forgotten
export const CALLS_PER_PROJECT = 400
export const LIKELY_WINDOW_MS = 12 * 60 * 60_000 // a step this long before a process started can still be its job (likely only)
const CLOCK_SLACK_MS = 10_000 // a process can't start before the step that ran it (bar clock rounding)
const NEEDLE_MAX = 200 // the start of a long command is enough (the helper keeps 2000 characters of a command line)
const NEEDLE_MIN = 8

// Command text as both sides show it: Git Bash's eval quoting ('\'' and \"), quotes,
// slashes and spacing don't count.
export function normCommand(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/'\\''/g, "'")
    .replace(/\\(["'$`])/g, '$1')
    .replace(/["'`]/g, '')
    .replace(/\\+/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
}

// The background task id in a step's result (Claude Code: "Command running in background with ID: b1x2...").
export function taskIdOf(response: unknown): string | null {
  if (!response) return null
  if (typeof response === 'object') {
    const r = response as Record<string, unknown>
    for (const k of ['backgroundTaskId', 'background_task_id', 'taskId', 'task_id']) if (typeof r[k] === 'string' && /^[\w-]{3,64}$/.test(r[k] as string)) return r[k] as string
  }
  let text = ''
  try {
    text = typeof response === 'string' ? response : JSON.stringify(response)
  } catch {
    return null
  }
  const m = /in background with ID:\s*([\w-]{3,64})/i.exec(text) ?? /tasks[\\/]+([\w-]{3,64})\.output/i.exec(text)
  return m ? m[1] : null
}

// ---- The notes ----

export class CallLog {
  private byProject = new Map<string, ShellCall[]>()

  add(call: ShellCall): void {
    if (!call.project || !call.command?.trim()) return
    const list = this.byProject.get(call.project) ?? []
    list.push({ ...call, command: call.command.slice(0, 4000) })
    const keepFrom = call.at - CALL_KEEP_MS
    const kept = list.filter((c) => c.at >= keepFrom).slice(-CALLS_PER_PROJECT)
    this.byProject.set(call.project, kept)
  }

  // The step returned: its background task id (when it ran in the background).
  setTask(project: string, toolUseId: string, taskId: string): void {
    const c = (this.byProject.get(project) ?? []).find((x) => x.toolUseId === toolUseId)
    if (c) c.taskId = taskId
  }

  calls(project: string): ShellCall[] {
    return this.byProject.get(project) ?? []
  }
}

// ---- Matching ----

// Words every project's builds and checks share (cargo xtask check, cargo test --release …): never a sign of one job.
const PROGRAM_WORDS = new Set([
  'node', 'python', 'python3', 'py', 'bash', 'sh', 'powershell', 'pwsh', 'cmd', 'npx', 'npm', 'run', 'exe', 'start', 'then', 'true', 'false', 'null', 'scripts', 'src', 'dist',
  'cargo', 'rustc', 'xtask', 'check', 'build', 'tests', 'release', 'debug', 'target', 'quiet', 'verbose', 'workspace'
])
// Launchers every helper is told to put in front of heavy work (run-low.mjs, SAFE-03; the Cycles render wrapper, SAFE-04):
// sharing one says nothing about which job it is (2026-12-11: a Satoshi's Deep check under run-low.mjs was pinned on
// Evani.Dev's latest run-low step). The command they wrap still counts.
export const LAUNCHER_FILES = new Set(['run-low.mjs', 'evani-cycles-render.mjs'])

// Its distinctive words: script and file names (synth.py, bench.mjs), and other long words that aren't flags.
export function keyWords(cmd: string): { files: string[]; words: string[] } {
  const parts = (cmd || '').match(/"[^"]*"|\S+/g) ?? []
  const files = new Set<string>()
  const words = new Set<string>()
  parts.slice(1).forEach((raw) => {
    const w = raw.replace(/^"|"$/g, '')
    if (!w || /^-/.test(w)) return
    const base = (w.split(/[\\/]/).pop() ?? '').toLowerCase()
    if (/^[\w.-]+\.(m?[jt]sx?|cjs|cts|py|rb|php|ps1|sh|bat|cmd|jar|mjs)$/.test(base)) {
      if (!LAUNCHER_FILES.has(base)) files.add(base)
    } else
      for (const piece of base.split(/[^\w.-]+/))
        if (piece.length >= 5 && !PROGRAM_WORDS.has(piece) && !/^\d+$/.test(piece) && !/\.exe$/.test(piece)) words.add(piece)
  })
  return { files: [...files], words: [...words] }
}

// What may follow a step's whole command where its shell runs it: the end, or the shell's own plumbing (Claude Code's
// Git Bash: "eval '<command>' < /dev/null && pwd -P >| …"; normCommand turns "\<" into "/<").
const AFTER_COMMAND = /^(?:$|\s*(?:\/?<|&&|\|\||;|\||&|>|[12]>)|[;&|)])/

/**
 * Whether a (normalised) command line carries this step's command, whole: never a longer command that only starts the
 * same way. 2026-12-11: another project's `node run-low.mjs cargo xtask check --full --app-dir …` "carried" a step that
 * ran `node run-low.mjs cargo xtask check --full`. A command cut at NEEDLE_MAX can't be checked to its end.
 */
export function carriesCommand(line: string, command: string): boolean {
  const full = normCommand(command)
  const needle = full.length > NEEDLE_MAX ? full.slice(0, NEEDLE_MAX) : full
  if (needle.length < NEEDLE_MIN) return false
  for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + 1)) {
    if (needle.length < full.length || AFTER_COMMAND.test(line.slice(at + needle.length))) return true
  }
  return false
}

// Which job started a process: `own` is its command line, `chain` the command lines
// above it (nearest first), `startedAt` when it started (ms).
export function matchJob(input: { own: string; chain: string[]; startedAt: number }, calls: readonly ShellCall[]): JobMatch | null {
  const before = calls.filter((c) => !input.startedAt || c.at <= input.startedAt + CLOCK_SLACK_MS)
  if (!before.length) return null
  const latestFirst = [...before].sort((a, b) => b.at - a.at)
  // Sure: a shell above it is the step's own (its task's output file, or its command).
  const above = input.chain.filter(Boolean)
  const aboveNorm = above.map(normCommand)
  for (const c of latestFirst) {
    if (c.taskId) {
      const re = new RegExp(`tasks[\\\\/]+${c.taskId.replace(/[^\w-]/g, '')}\\.output`, 'i')
      if (above.some((cmd) => re.test(cmd))) return { agent: c.agent, sure: true }
    }
    if (aboveNorm.some((cmd) => carriesCommand(cmd, c.command))) return { agent: c.agent, sure: true }
  }
  // Likely: the same script or distinctive words as a recent step (its own command line, then the ones above it).
  const recent = latestFirst.filter((c) => !input.startedAt || input.startedAt - c.at <= LIKELY_WINDOW_MS)
  for (const cmd of [input.own, ...above]) {
    const { files, words } = keyWords(cmd)
    if (!files.length && words.length < 2) continue
    let best: { c: ShellCall; score: number } | null = null
    for (const c of recent) {
      const text = normCommand(c.command)
      const hitFiles = files.filter((f) => new RegExp(`(^|[\\s/=:])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s;&|)])`).test(text)).length
      const hitWords = words.filter((w) => text.includes(w)).length
      const ok = hitFiles > 0 || (hitWords >= 2 && hitWords >= Math.ceil(words.length * 0.6))
      if (!ok) continue
      const score = hitFiles * 10 + hitWords
      if (!best || score > best.score) best = { c, score } // latest first: a tie keeps the latest step
    }
    if (best) return { agent: best.c.agent, sure: false }
  }
  return null
}
