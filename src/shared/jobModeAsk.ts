// Each job keeps the permission mode it was requested in (OWN-13), for helpers inside the orchestrator's own session too
// (the third review's M1).
//
// A switch of the chat's mode (to Bypass, or to CEO mode, which runs on Bypass) switches the orchestrator's whole Claude
// Code session, and helpers started with the Agent tool run inside it: Claude Code gives the parent's Bypass precedence
// over a helper's own mode, so their steps never reach Evani.App's card check (chat.ts canUseTool), where the step is
// judged by its job's mode. So every session's first safety hook (src/main/moneyGuard.ts moneyGuardMatcher, put first
// in every Claude Code session by procOwner.ts) answers "ask" for a step whose job's mode would ask about it while the
// session's mode would not; Claude Code honours a hook's ask under Bypass, and the card check then judges the step in
// the job's mode (it asks the owner, or answers from what he already allowed).
//
// The job's mode: ask-first mode (SAFE-29) first, else its mark (src/shared/jobPermission.ts), else (no mark) the
// session's mode, as before. A mark that can't be read counts as ask mode ('default'): fail closed.
//
// Which steps a mode asks about, as Claude Code decides them (approximately, never looser): Bypass asks about none;
// accept-edits asks about every step but reading and editing files in the project; every other mode (ask, plan, auto,
// one this doesn't know) asks about every step but reading files in the project, the tools a session allows without a
// card and Claude Code's own bookkeeping tools. Pure: tests/jobPermission.test.mjs.

import { stepCategory } from './safety'
import type { PermissionMark } from './jobPermission'

/** Claude Code's own tools that never ask in any mode: they read, plan or keep track, and change nothing outside. */
const NEVER_ASKS = new Set(['ToolSearch', 'TaskOutput', 'BashOutput', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TodoWrite', 'TodoRead', 'StructuredOutput', 'EnterPlanMode', 'ExitPlanMode', 'ListMcpResourcesTool', 'ReadMcpResourceTool'])

export interface ModeStep {
  tool: string
  input: unknown
  projectPath: string
  // The folder the step runs in (a helper's worktree): a read there doesn't ask, as in the project.
  cwd?: string
  // The tools the session runs without a card (orchestrator.ts allowedVibedeckTools): Evani.App's own card-backed tools.
  allowed?: ReadonlySet<string> | readonly string[]
}

const allowedHas = (allowed: ModeStep['allowed'], tool: string): boolean =>
  !!allowed && (Array.isArray(allowed) ? (allowed as readonly string[]).includes(tool) : (allowed as ReadonlySet<string>).has(tool))

/** Whether a permission mode would ask about a step (Claude Code's own decision, never looser). */
export function modeAsksAbout(mode: string | null | undefined, step: ModeStep): boolean {
  if (mode === 'bypassPermissions') return false
  const tool = String(step.tool ?? '')
  if (NEVER_ASKS.has(tool) || allowedHas(step.allowed, tool)) return false
  let category: string
  try {
    category = stepCategory(tool, step.input, step.projectPath).category
  } catch {
    return true
  }
  // A read asks only outside the project and the step's own folder, as Claude Code's own modes do (the fourth review's
  // S5: a path that climbs out with .., a bare drive or the root counts as outside).
  if (category === 'read' || (category === 'outside' && READ_PATH_TOOLS.has(tool))) return readsOutside(tool, step)
  if (mode === 'acceptEdits' && category === 'edit') return false
  return true
}

const READ_PATH_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'])
function readsOutside(tool: string, step: ModeStep): boolean {
  if (!READ_PATH_TOOLS.has(tool)) return false
  const g = step.input && typeof step.input === 'object' ? (step.input as Record<string, unknown>) : {}
  const p = String(g.file_path ?? g.notebook_path ?? g.path ?? '').trim()
  if (!p) return false
  const homes = [step.cwd, step.projectPath].filter((h): h is string => !!h && !!h.trim())
  if (!homes.length) return true
  return !homes.some((h) => insideStrict(h, p, homes[0]))
}

// A path's parts, resolved: `..` and `.` taken out against `base` for a relative path; a Git Bash path (/c/Users/..)
// read as its drive's. Null when it climbs above its drive.
function partsOf(p: string, base?: string): string[] | null {
  let f = p.replace(/\//g, '\\').replace(/^\\([a-z])(\\|$)/i, '$1:\\')
  const absolute = /^[a-z]:/i.test(f) || f.startsWith('\\')
  if (!absolute && base) f = `${base.replace(/\//g, '\\').replace(/\\+$/, '')}\\${f}`
  const out: string[] = []
  for (const s of f.split('\\')) {
    if (!s || s === '.') continue
    if (s === '..') {
      if (out.length <= 1) return null
      out.pop()
    } else out.push(s.toLowerCase())
  }
  return out
}
/** Whether `file` is inside `folder`, `..` resolved; a bare drive, the root or a path above its drive is outside. */
export function insideStrict(folder: string, file: string, base?: string): boolean {
  const root = partsOf(folder)
  const target = partsOf(file, base ?? folder)
  if (!root || !target || !root.length || target.length < root.length) return false
  return root.every((s, i) => target[i] === s)
}

/** The mode a step's job asks in: ask-first first, then its mark (unreadable: ask mode), else none (the session's). */
export function jobAskMode(o: { mark: PermissionMark | null | undefined; askFirst: boolean }): string | undefined {
  if (o.askFirst) return 'default'
  if (o.mark === null) return 'default'
  return o.mark?.mode
}

/**
 * The hook's reason to ask about a step, or null: the step's job's mode would ask about it and the session's mode would
 * not (a switch of the chat's mode since the job was requested). `sessionMode`: Claude Code's mode for the step (the
 * hook's permission_mode); unknown counts as Bypass, so the job's own mode decides (fail closed).
 */
export function jobModeAsk(o: ModeStep & { sessionMode: string | undefined; mark: PermissionMark | null | undefined; askFirst: boolean }): string | null {
  const job = jobAskMode(o)
  if (job === undefined) return null
  const session = o.sessionMode || 'bypassPermissions'
  if (session === job) return null
  if (!modeAsksAbout(job, o) || modeAsksAbout(session, o)) return null
  return o.askFirst
    ? 'This job is in ask-first mode, so this step waits for the owner’s Allow (SAFE-29).'
    : `This job was requested in ${MODE_WORDS[job] ?? 'ask'} mode and keeps it after the chat's mode changed (OWN-13), so this step asks first.`
}

const MODE_WORDS: Record<string, string> = { default: 'ask', acceptEdits: 'accept-edits', plan: 'plan', auto: 'auto' }
