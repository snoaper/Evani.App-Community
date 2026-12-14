// Stage 6 T5: the orchestrator does small things itself (docs/refactor/stage6-tools.md section 5 and 8.3 T5, widened by
// DECISIONS 2026-10-28: showing the owner things, keeping its own notes, searching the project). The owner's words: "the
// orchestrator has the ability to help… God mode", "Small things I can do myself", "The orchestrator can always unblock".
//
// One role policy by class, the same answer for the same step every time on every engine (Claude, Evani Cloud, local
// models, OpenAI), instead of a hand-kept name list with a "only while a thread looks stuck" exception:
//   - show, coordinate, outward and secret tools the one list gives the orchestrator (src/shared/toolRegistry.ts) always
//     pass: status, reads, previews, the thread repair tools, job_resume, Restart & update, Pause all and quit, a one-call
//     outward action (its own card, or the owner's word, settles it), key_get (never a value: KEYS-011);
//   - Claude Code's Read, Grep and Glob are show for the orchestrator; project_read, project_search and quick_check are
//     the same reads for every engine (orchestratorDirectTool.ts);
//   - its own notes: its memory folder in full (Read, Write, Edit, MultiEdit, and a plain list, read or new-folder
//     command on it), and the project's two shared notes (NOTES_IN_PROJECT; ORCH-02);
//   - everything else goes to a helper, and the refusal says what to do instead (TOOLS-017): an edit (Agent or
//     run_worker), a shell command (quick_check for the read-only ones), a change tool, browsing or desktop control.
// The chain's other checks (private data, the keys folder, Burn mode, hidden tabs, the update pause, the web switch …)
// apply to these steps exactly as to a helper's.
//
// It also reads the job record (Stage 5 S4/S5) so the thread tools never refuse a job that is truly finished or stuck
// with "still working" or "being picked back up": a helper whose turn ended though its end never reached Evani.App, and
// a pick-up that never started, are what they are (turnEndedWhy, pickUpOf).
//
// Behind Stage 2's switch tools.orchestratorDirect under tools.sharedSet (orchestratorDirect.ts): shadow by default.
// Pure: no Electron, no SDK (tests/orchestratorDirect.test.mjs).

import os from 'node:os'
import path from 'node:path'
import { greetingOnly, GREETING_NO_WORK } from '../shared/conversationIntent'
import { ORCHESTRATOR_COLLAB_TOOLS, ORCHESTRATOR_TAB_TOOLS, registryEntry, type ToolServer } from '../shared/toolRegistry'
import { resumeInFlight, RESUME_IN_FLIGHT_MS, usageWaitWords, whenAt, type WorkerEnd } from '../shared/workerEnd'
import { isEndingCall, PICK_UP_MS, type EndingCall } from '../shared/jobEndings'
import { CODEX_COLLAB, CODEX_COLLAB_REASON, MEMORY_BY_SHELL } from './gateChainCore'

export const DIRECT_SWITCH = 'tools.orchestratorDirect'

// ---- The refusals, each with what to do instead ----

export const DIRECT_DELEGATE_PREFIX = 'Delegate this step to a worker'
export const DIRECT_EDIT =
  `${DIRECT_DELEGATE_PREFIX}: editing project files goes to a helper (start one with Agent or run_worker). You may write only your own notes yourself: ${ORCH_OWN_NOTES}. To read a file, use Read or project_read.`
export const DIRECT_SHELL =
  `${DIRECT_DELEGATE_PREFIX}: shell commands go to a helper. For a quick read-only check, call quick_check yourself (${QUICK_CHECK_LIST}); to read or search files, use Read, Grep, Glob, project_read or project_search.`
export const DIRECT_EXEC =
  `${DIRECT_DELEGATE_PREFIX}: browsing, desktop apps, web searches and notebooks go to a helper. To show the owner a page or a file, use show_in_chat (ORCH-35), html_preview, studio_review or evani_dev_show_game.`
export const directChange = (name: string): string =>
  `${DIRECT_DELEGATE_PREFIX}: ${name} changes things, which a helper does. You may call show, status and coordination tools, and one-call outward actions the owner asked for (their card, or the owner’s word, settles them), yourself.`
export const directHelpersOwn = (name: string): string =>
  `${DIRECT_DELEGATE_PREFIX}: ${name} is a helper’s own (its plan, its review, its report); you have no plan of your own. Coordinate the helper instead (ask_orchestrator, answer_worker, the thread tools).`
export const DIRECT_KEYS =
  'The keys folder is never read by the orchestrator: a key’s value goes to the project, never to you (KEYS-011). Use key_list to see which keys exist, and key_get to give one to the project; a helper that needs the value gets it there.'
export const DIRECT_UNKNOWN =
  `${DIRECT_DELEGATE_PREFIX}: Evani.App doesn’t know what this tool may change, so a helper runs it.`

// ---- The role policy by class ----

// The engine's own coordination tools (Claude Code's sub-agents, tool search): always the orchestrator's.
const NATIVE_COORDINATION = new Set(['Agent', 'Task', 'SendMessage', 'TaskOutput', 'TaskStop', 'TaskGet', 'TaskList', 'ToolSearch'])
// Claude Code's reads: show for the orchestrator (stage6-tools.md 5.1, Appendix B).
export const NATIVE_READS: ReadonlySet<string> = new Set(['Read', 'Glob', 'Grep'])
const NOTE_WRITES: ReadonlySet<string> = new Set(['Write', 'Edit', 'MultiEdit'])
const SHELLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'Monitor'])
// Steps a helper does for it, whatever their input: editing a notebook, web search and fetch, the engines' own shells
// and patches under their own names, Claude in Chrome.
const EXEC_NATIVE = /^(?:NotebookEdit|WebSearch|WebFetch|apply_patch|shell|exec|web_search|view_image|mcp__claude-in-chrome__.+)$/

// The project's shared notes the orchestrator keeps itself (DECISIONS 2026-10-28; ORCH-02), relative to the project folder.
export const NOTES_IN_PROJECT: readonly string[] = ['docs/refactor/PROGRESS.md', 'docs/refactor/DECISIONS.md']
export const notesFilesOf = (projectPath: string): string[] => NOTES_IN_PROJECT.map((rel) => path.resolve(projectPath, rel))

export interface DirectContext {
  originalRequest?: string
  memoryDir?: string // the orchestrator's own memory folder
  notes?: readonly string[] // its other note files (absolute): PROGRESS.md and DECISIONS.md of its project
  cwd?: string
  keysDir?: string // the owner's keys folder: never read by the orchestrator (KEYS-011)
}

const fold = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s)
function inside(dir: string, file: string): boolean {
  const rel = path.relative(fold(path.resolve(dir)), fold(path.resolve(file)))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
const sameFile = (a: string, b: string): boolean => fold(path.resolve(a)) === fold(path.resolve(b))

/** The file a note step names (Write, Edit, MultiEdit), resolved from its folder. */
function noteTarget(input: unknown, cwd: string): string | null {
  const f = (input && typeof input === 'object' ? (input as Record<string, unknown>).file_path : undefined)
  return typeof f === 'string' && f && !f.includes('\0') ? path.resolve(cwd, f) : null
}

/** A read, search or command that reaches the keys folder (inside it, or a search from a folder that holds it). */
function reachesKeys(tool: string, input: unknown, o: DirectContext): boolean {
  if (!o.keysDir) return false
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const cwd = o.cwd || process.cwd()
  if (tool === 'Read') return typeof i.file_path === 'string' && inside(o.keysDir, path.resolve(cwd, i.file_path))
  if (tool === 'Glob' || tool === 'Grep') {
    const from = path.resolve(cwd, typeof i.path === 'string' && i.path ? i.path : cwd)
    return inside(o.keysDir, from) || inside(from, o.keysDir)
  }
  if (SHELLS.has(tool)) {
    const norm = (s: string) => fold(s.replace(/\\/g, '/'))
    return norm(String(i.command ?? '')).includes(norm(path.resolve(o.keysDir)))
  }
  return false
}

/** A write to the orchestrator's own notes: its memory folder in full, or one of its project's note files. */
export function isOwnNote(tool: string, input: unknown, o: DirectContext): boolean {
  if (!NOTE_WRITES.has(tool)) return false
  const cwd = o.cwd || o.memoryDir || process.cwd()
  const target = noteTarget(input, cwd)
  if (!target) return false
  if (o.memoryDir && inside(o.memoryDir, target)) return true
  return (o.notes ?? []).some((n) => sameFile(n, target))
}

// A plain command on the memory folder: list it, read a note, make a folder in it. One command, no chaining, piping,
// redirection or substitution, every path inside the memory folder. Anything else on it: "use Read, Write or Edit".
const MEMORY_SHELL_VERBS = new Set(['ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'stat', 'get-childitem', 'gci', 'get-content', 'gc', 'get-item', 'test-path', 'mkdir', 'md', 'new-item'])
const FLAG_VALUES = new Set(['-itemtype', '-type', '-n', '-tail', '-totalcount', '-first', '-last', '-encoding', '-filter', '-include', '-exclude', '-depth'])
function words(command: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(command))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}
const expandHome = (p: string): string => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(1)) : p)
export function memoryShellOk(command: string, memoryDir: string | undefined, cwd: string): boolean {
  if (!memoryDir) return false
  const c = String(command ?? '').trim()
  if (!c || /[;&|<>`\r\n]|\$\(|\$\{|\$env:|%[A-Za-z_]+%/i.test(c)) return false
  const w = words(c)
  const verb = (w[0] ?? '').toLowerCase()
  if (!MEMORY_SHELL_VERBS.has(verb)) return false
  if (verb === 'new-item' && !/-itemtype\s+["']?directory\b/i.test(c)) return false
  const paths: string[] = []
  for (let i = 1; i < w.length; i++) {
    const a = w[i]
    if (/^--?[A-Za-z]/.test(a)) {
      if (FLAG_VALUES.has(a.toLowerCase())) i++
      continue
    }
    if (/^\d+$/.test(a)) continue
    paths.push(a)
  }
  return paths.length > 0 && paths.every((p) => inside(memoryDir, path.resolve(cwd, expandHome(p))))
}
const namesMemory = (command: string, memoryDir: string | undefined): boolean => {
  if (!memoryDir) return false
  const norm = (s: string) => fold(s.replace(/\\/g, '/'))
  return norm(command).includes(norm(path.resolve(memoryDir)))
}

/** An Evani.App tool's entry: the app's canonical servers only (the Codex endpoint translates its names to them). */
function evaniTool(tool: string): { server: ToolServer; name: string } | null {
  const m = /^mcp__(vibedeck|x-share|desktop)__([^_].*)$/.exec(tool)
  return m ? { server: m[1] as ToolServer, name: m[2] } : null
}

/**
 * The orchestrator's role step by class (T5): null to pass the step on to the rest of the chain, or why it goes to a
 * helper, with what to do instead. The same answer for the same step every time, on every engine.
 */
export function orchestratorDirectDenial(tool: string, input: unknown, o: DirectContext = {}): string | null {
  // A greeting starts no work (CHAT-004), whatever else is allowed.
  if (o.originalRequest && greetingOnly(o.originalRequest) && (['Agent', 'Task', 'SendMessage'].includes(tool) || /(?:^|__)(?:run_worker|run_worker_on_account|resume_jobs)$/.test(tool))) return GREETING_NO_WORK
  if (CODEX_COLLAB.test(tool)) return CODEX_COLLAB_REASON
  if (NATIVE_COORDINATION.has(tool)) return null
  // Never the keys folder: a key's value goes to the project, never to the orchestrator (KEYS-011).
  if (reachesKeys(tool, input, o)) return DIRECT_KEYS
  // Reading and searching: wherever a helper may read (the chain's private-data check still applies).
  if (NATIVE_READS.has(tool)) return null
  if (NOTE_WRITES.has(tool)) return isOwnNote(tool, input, o) ? null : DIRECT_EDIT
  if (SHELLS.has(tool)) {
    const command = String((input as { command?: unknown } | null)?.command ?? '')
    const cwd = o.cwd || o.memoryDir || process.cwd()
    if (memoryShellOk(command, o.memoryDir, cwd)) return null
    return namesMemory(command, o.memoryDir) ? MEMORY_BY_SHELL : DIRECT_SHELL
  }
  if (EXEC_NATIVE.test(tool)) return DIRECT_EXEC
  const own = evaniTool(tool)
  if (!own) return DIRECT_UNKNOWN
  // Evani.Collaborate, writing under a lease included: the owner's word (ORCH-27). Its own checks still answer.
  if (own.server === 'vibedeck' && ORCHESTRATOR_COLLAB_TOOLS.has(own.name)) return null
  // A custom tab's reads and the actions it offers agents (TOOL-09). The tab's own checks still answer.
  if (own.server === 'vibedeck' && ORCHESTRATOR_TAB_TOOLS.has(own.name)) return null
  const entry = registryEntry(own.server, own.name)
  if (!entry) return DIRECT_UNKNOWN
  if (!entry.roles.includes('orchestrator')) return entry.class === 'coordinate' ? directHelpersOwn(own.name) : entry.class === 'exec' ? DIRECT_EXEC : directChange(own.name)
  return entry.class === 'show' || entry.class === 'coordinate' || entry.class === 'outward' || entry.class === 'secret' ? null : directChange(own.name)
}

/** Whether a refusal is one of the role step's (today's or this one's). */
export const isDelegation = (text: string | null | undefined): boolean => String(text ?? '').startsWith(DIRECT_DELEGATE_PREFIX)

// ---- What the orchestrator is told (orchestrator.ts, both engines through one prompt) ----

import { ORCHESTRATOR_DIRECT_RULE } from '../shared/bible/orchestration' // words: the Evani Bible
import { ORCH_OWN_NOTES, QUICK_CHECK_LIST } from '../shared/bible/orchestration' // words: the Evani Bible
export { ORCHESTRATOR_DIRECT_RULE }

// ---- quick_check: a fixed menu (stage6-tools.md 5.1) ----

import { QUICK_CHECKS, type QuickCheckId } from '../shared/bible/names'
export { QUICK_CHECKS, type QuickCheckId }
export const QUICK_CHECK_TIMEOUT_MS = 20_000
export const QUICK_CHECK_MAX_CHARS = 8_000
// The exact git arguments for each git check (no shell, no user input reaches the command line).
export const QUICK_GIT: Readonly<Record<Exclude<QuickCheckId, 'test files' | 'npm scripts'>, readonly string[]>> = {
  'git status': ['status', '--short', '--branch'],
  'git log': ['log', '--oneline', '--decorate', '-n', '20'],
  'git diff --stat': ['diff', '--stat'],
  'git branch': ['branch', '-vv'],
  'git worktree list': ['worktree', 'list']
}
/** The menu entry a request names (a little lenient: case, spacing, "status", "log"), or null. */
export function quickCheckOf(raw: unknown): QuickCheckId | null {
  const t = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!t) return null
  const exact = QUICK_CHECKS.find((c) => c === t)
  if (exact) return exact
  const alias: Record<string, QuickCheckId> = { status: 'git status', log: 'git log', diff: 'git diff --stat', 'git diff': 'git diff --stat', 'diff --stat': 'git diff --stat', branch: 'git branch', branches: 'git branch', 'git branches': 'git branch', worktrees: 'git worktree list', 'worktree list': 'git worktree list', 'git worktrees': 'git worktree list', tests: 'test files', 'test list': 'test files', 'list tests': 'test files', scripts: 'npm scripts', 'npm run': 'npm scripts', 'package scripts': 'npm scripts' }
  return alias[t] ?? null
}
export const quickCheckMenu = (): string => QUICK_CHECKS.map((c) => `"${c}"`).join(', ')

/** Output cut to the cap, saying so. */
export function clipOutput(text: string, max = QUICK_CHECK_MAX_CHARS): string {
  const t = String(text ?? '').replace(/\r\n/g, '\n')
  return t.length > max ? `${t.slice(0, max)}\n… (cut at ${max.toLocaleString('en-GB')} characters)` : t
}

// Test files: the usual names, from a list of project-relative paths (forward slashes).
const TEST_NAME = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py)$|(?:^|\/)test_[^/]+\.py$/
export const isTestFile = (rel: string): boolean => TEST_NAME.test(rel) && /\.(?:[cm]?[jt]sx?|py|go|rs)$/.test(rel)

/** The npm scripts of a package.json text, one per line. */
export function npmScriptsText(packageJson: string): string {
  let scripts: Record<string, unknown> = {}
  try {
    scripts = (JSON.parse(packageJson) as { scripts?: Record<string, unknown> }).scripts ?? {}
  } catch {
    return 'package.json could not be read as JSON.'
  }
  const names = Object.keys(scripts)
  return names.length ? names.map((n) => `${n}: ${String(scripts[n])}`).join('\n') : 'package.json has no scripts.'
}

// ---- project_read: a file, with offset and limit ----

export const READ_DEFAULT_LINES = 400
export const READ_MAX_LINES = 2_000
export const READ_MAX_CHARS = 60_000
export const READ_MAX_BYTES = 10 * 1024 * 1024
/** Numbered lines of a text, from `offset` (1-based), at most `limit` lines and READ_MAX_CHARS characters. */
export function readSlice(text: string, offset = 1, limit = READ_DEFAULT_LINES): { text: string; from: number; to: number; total: number; more: boolean } {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const total = lines.length
  const from = Math.max(1, Math.floor(offset) || 1)
  const want = Math.min(READ_MAX_LINES, Math.max(1, Math.floor(limit) || READ_DEFAULT_LINES))
  const out: string[] = []
  let chars = 0
  let to = from - 1
  for (let i = from - 1; i < total && out.length < want; i++) {
    const line = `${String(i + 1).padStart(6)}\t${lines[i]}`
    if (chars + line.length > READ_MAX_CHARS && out.length) break
    out.push(line.length > READ_MAX_CHARS ? `${line.slice(0, READ_MAX_CHARS)}…` : line)
    chars += line.length + 1
    to = i + 1
  }
  return { text: out.join('\n'), from, to, total, more: to < total }
}
/** A file that is most likely binary (a NUL in its first 8 KB). */
export const looksBinary = (buf: Uint8Array): boolean => buf.subarray(0, 8192).includes(0)

// ---- project_search: names and text ----

// Folders a search never walks (bulk output, packages, git's own): the same idea as the helpers' search skips (N2).
export const SEARCH_SKIP_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules', '.evani', '.tmp-self', '.tmp-build', '.tmp-dist', 'target', 'out', 'dist', 'build', '.next', '.cache', '__pycache__', '.venv', 'venv', '.gradle', '.idea', 'Pods', 'DerivedData', 'worktrees'])
export const SEARCH_MAX_FILES = 20_000
export const SEARCH_MAX_FILE_BYTES = 1024 * 1024
export const SEARCH_MAX_RESULTS = 100
export const SEARCH_TIME_MS = 4_000
/** A glob (*, **, ?, {a,b}) as a regular expression over project-relative paths with forward slashes. */
export function globToRegex(glob: string): RegExp {
  let g = String(glob ?? '').trim().replace(/\\/g, '/')
  if (!g) return /.*/
  // A bare name or pattern without a folder matches at any depth ("*.ts", "README.md").
  if (!g.includes('/')) g = `**/${g}`
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]
    if (ch === '*') {
      if (g[i + 1] === '*') {
        re += g[i + 2] === '/' ? '(?:.*/)?' : '.*'
        i += g[i + 2] === '/' ? 2 : 1
      } else re += '[^/]*'
    } else if (ch === '?') re += '[^/]'
    else if (ch === '{') {
      const end = g.indexOf('}', i)
      if (end < 0) re += '\\{'
      else {
        re += `(?:${g.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})`
        i = end
      }
    } else re += ch.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '')
}
/** The text pattern: a regular expression when it is one, else the words as written (case-insensitive). */
export function searchPattern(query: string, regex = false): RegExp | null {
  const q = String(query ?? '')
  if (!q) return null
  try {
    return regex ? new RegExp(q, 'i') : new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  } catch {
    return null
  }
}

// ---- The job record: a turn that ended, a pick-up that never started (S4/S5 own these states) ----

// A helper must be quiet this long before Evani.App reads its turn as ended without its end (a start's first events).
export const TURN_END_GRACE_MS = 60_000
export interface TurnFacts {
  now: number
  ended: boolean // the run has an end recorded
  paused: boolean // you paused it, or Evani.App's own pause holds it
  processAlive: boolean // S4 (jobResume.ts processAlive): its helper's process runs
  taskFinished: boolean // Claude Code reported its task finished (task_notification), though no end reached Evani.App
  wakeNeverCame: boolean // S5: its turn ended waiting for a wake-up that never came (jobEndings.ts)
  lastAt: number // its last step, or its start
}
/** Why a helper that looks "still working" isn't (its turn ended), or null when it may really be working. */
export function turnEndedWhy(f: TurnFacts): string | null {
  if (f.ended || f.paused) return null
  if (f.now - f.lastAt < TURN_END_GRACE_MS) return null
  if (f.wakeNeverCame) return 'its turn ended waiting for a wake-up that never came'
  if (f.taskFinished) return 'its task finished, but its end never reached Evani.App'
  if (!f.processAlive) return 'its helper’s process is gone'
  return null
}

// What a "being picked back up" really is now.
export type PickUpState = 'in-flight' | 'scheduled' | 'stale' | 'finished'
export interface PickUpFacts {
  now: number
  end: WorkerEnd
  newerStart: number // the latest start of a newer worker of the same thread or request (0: none)
  running: boolean // a worker of its thread is running now
  lastAt: number
  ending?: { call: EndingCall; at: number } // S5's decision for its latest end (shadow or on)
}
export const STALE_AFTER_MS = 5 * 60_000
const clock = (ms: number): string => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
/**
 * A failed end Evani.App is "picking back up" (workerEnd.ts isBeingResumed): really starting now (in flight: wait for
 * it), a try due later that the orchestrator may run now instead (scheduled), a pick-up that never started (stale), or a
 * job its record says ended (finished). Holds (your pause, usage, the update) and waits for other work are not asked here.
 */
export function pickUpOf(f: PickUpFacts): { state: PickUpState; why: string; until?: number } {
  const e = f.end
  if (f.ending && isEndingCall(f.ending.call)) return { state: 'finished', why: `its job record says it ended (${f.ending.call.replace(/-/g, ' ')})` }
  if (f.running) return { state: 'in-flight', why: 'a worker of its thread is running now' }
  // A usage wait lasts until its limit resets (days, for a model's weekly limit): never stale by the pick-up's two hours.
  if (f.ending?.call === 'picking-back-up' && e.phase !== 'waitingUsage' && f.now - f.ending.at > PICK_UP_MS) return { state: 'stale', why: `Evani.App has been picking it back up since ${clock(f.ending.at)} with no new start` }
  if (e.phase === 'resuming') {
    if (resumeInFlight({ end: e }, f.now, f.newerStart)) {
      const sent = e.sentAt ?? e.at
      return { state: 'in-flight', why: `its pick-up was sent at ${clock(sent)} and may be starting now`, until: sent + RESUME_IN_FLIGHT_MS }
    }
    return { state: 'stale', why: f.newerStart > (e.sentAt ?? e.at) ? 'a newer worker already carried it on' : 'its pick-up was sent a while ago and never started' }
  }
  if (e.phase === 'running') return f.now - f.lastAt > STALE_AFTER_MS * 2 ? { state: 'stale', why: 'it was marked working again, but nothing has run since' } : { state: 'in-flight', why: 'it is working again after a try' }
  if (e.phase === 'scheduled') return e.nextAt && f.now > e.nextAt + STALE_AFTER_MS ? { state: 'stale', why: `its try due at ${clock(e.nextAt)} never ran` } : { state: 'scheduled', why: e.nextAt ? `its next try is due at ${clock(e.nextAt)}` : 'its next try is due shortly' }
  if (e.phase === 'waitingUsage') {
    const back = e.resetsAt ?? e.until
    return back && f.now > back + 6 * STALE_AFTER_MS ? { state: 'stale', why: `its usage came back at ${whenAt(back, f.now)} and it never carried on` }
      : { state: 'in-flight', why: usageWaitWords(e, f.now).replace(/^Waiting/, 'it waits'), ...(back ? { until: back } : {}) }
  }
  return f.now - e.at > STALE_AFTER_MS ? { state: 'stale', why: 'nothing has picked it up' } : { state: 'scheduled', why: 'its pick-up is due shortly' }
}
/** The thread tools' words for a pick-up that is really starting (not a dead end: when to try again). */
// `now`: the facts' own clock (a time later today reads as a plain clock time), as the usage-wait words use.
export const inFlightWords = (p: { why: string; until?: number }, now: number = Date.now()): string =>
  `Evani.App is picking it back up: ${p.why}.${p.until ? ` If nothing has started by ${whenAt(p.until, now)}, call this again and it will be carried on.` : ' Wait for it; you are told when it moves.'}`

// ---- The shadow ----

export interface DirectShadowLine {
  at: string
  kind: 'direct'
  engine: string
  role: 'orchestrator'
  tool: string // the tool name only: no input, text or secret
  today: string // 'allow' | 'deny' | the old refusal's kind ("still working", "being picked back up")
  direct: string
}
export function directDifference(engine: string, tool: string, today: string, direct: string, at = new Date()): DirectShadowLine | null {
  return today === direct ? null : { at: at.toISOString(), kind: 'direct', engine, role: 'orchestrator', tool, today, direct }
}

// ---- What an AI needs to be the orchestrator (stage6-tools.md 5.5, MODELS-049) ----

// The orchestrator packet, its tools and working room (about 64k tokens today).
export const ORCHESTRATOR_MIN_CONTEXT = 64_000
/** Why a model of the owner's own can help but can't run a project (null: it can, or nothing says it can't). */
export function orchestratorUnfitWhy(name: string, caps: { tools?: boolean | null; contextTokens?: number } | undefined): string | null {
  if (!caps) return null
  if (caps.tools !== true) return null // providerUnusable already says why (no verified tool calls)
  const ctx = caps.contextTokens
  if (ctx && ctx < ORCHESTRATOR_MIN_CONTEXT) return `${name} can help but can’t run the project: its ${Math.round(ctx / 1000)}k context can’t hold the orchestrator’s tools (it needs ${Math.round(ORCHESTRATOR_MIN_CONTEXT / 1000)}k). Pick it for helpers instead.`
  return null
}
