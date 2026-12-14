// Evani.App's guards for Codex workers (workerAccount.ts starts them; codexGuard.ts wires in the real hooks).
//
// A Claude worker's every step goes through Evani.App's PreToolUse hooks (orchestrator.ts). A Codex
// worker gets the same hooks through Codex's own hook system: each `codex exec` is given a PreToolUse
// hook (and a PostToolUse one for file edits) on its command line, a small node script that hands the
// step to a local endpoint in Evani.App and prints its answer. There each step is put into the shape
// the Claude hooks know (a shell command, a file write or read) and goes through the same hook
// functions. Codex can't show Evani.App's cards, so a step a Claude worker would be asked about is
// refused, with a reason telling the worker to hand that step back to the orchestrator.
//
// Checked offline against Codex CLI 0.159.2 and a stand-in model server (2026-10-16):
//   - `codex exec` runs hooks from `-c hooks.…` only with --dangerously-bypass-hook-trust (it skips
//     hooks it hasn't reviewed otherwise). The flag makes Codex report two "error" items saying so,
//     which aren't failures (codexRunCore.ts applyCodexEvent skips them).
//   - On Windows a hook command runs in PowerShell: `& 'node' 'script'` (a bare quoted path does
//     nothing), and only `exit $LASTEXITCODE` carries a refusal's exit code 2 out. A hook that fails
//     to run (no node, no script) lets the step go ahead, so the command turns any failure into a
//     refusal, the script answers "deny" whenever Evani.App doesn't answer, and the run's watch below
//     stops a run whose commands or edits happen without a check.
//   - What a hook gets: tool_name "Bash" for every shell command (PowerShell on Windows), with
//     tool_input.command; "apply_patch" with the patch text in tool_input.command (also when the
//     patch comes inside a shell command: `apply_patch <<'EOF'`, then only as "Bash");
//     "view_image" with tool_input.path; MCP tools as mcp__<server>__<tool>. A JSON "deny" refuses
//     shell commands and patches alike.
//   - Typing into a running interactive shell (write_stdin into a `tty` session) reaches no hook, so
//     Codex workers run with `features.unified_exec_tty=false`: commands get no terminal and their
//     input is closed, and write_stdin has nothing to type into.
//   - The hook gets Codex's whole environment, and shell_environment_policy filters only commands' env:
//     so Codex itself starts with an allowlisted environment (codexWorkerEnv), and commands lose
//     anything named like a key, secret or token, and the guard's own settings, on top.
//
// No Electron here: tests drive the endpoint with hooks of their own (tests/codexSafetyRules.test.mjs).

import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { DenyDecision } from './processJobCore'
import { denyDecisionStands, denyHookAnswer } from './procOwnerCore'
import { gateOf } from '../shared/bypassGate'
import { EVANI_TMP_PATTERN } from '../shared/evaniDir'
import { plainlyReadOnlyStep } from '../shared/readOnlyCommand'

export const CODEX_GUARD_URL_ENV = 'EVANI_CODEX_GUARD_URL'
export const CODEX_GUARD_TOKEN_ENV = 'EVANI_CODEX_GUARD_TOKEN'
export const CODEX_GUARD_SCRIPT = 'evani-codex-guard.cjs'
// The step a run's pre-flight sends: the endpoint answers it itself (no hook runs, nothing is recorded).
export const CODEX_GUARD_PREFLIGHT_ID = 'evani-guard-preflight'
export const CODEX_GUARD_PREFLIGHT_REASON = 'Evani.App guard pre-flight: checked'
// The oldest Codex the hooks were checked against (above). Older ones are refused.
export const CODEX_GUARD_MIN_VERSION = '0.159.2'
// How long the hook waits for Evani.App before refusing the step itself (Codex's own limit is longer). Well past the
// endpoint's own time limit below, so on a busy PC the endpoint can still give a clear reason to retry.
export const CODEX_HOOK_WAIT_MS = 45_000
const CODEX_HOOK_TIMEOUT_SEC = 60
// The endpoint allows a shorter wait for a read. Both kinds require a completed check.
export const CODEX_CHECK_BUDGET_MS = 30_000
export const CODEX_READ_ONLY_BUDGET_MS = 8_000

type Answer = Record<string, unknown>
export type GuardHook = (input: any) => object | Promise<object>

// ---- Plain words ----

export const HAND_BACK =
  'A Codex worker can’t ask the user, so this step was not run. Don’t try another way round it. ' +
  'If the task needs it, finish the rest and say in your report exactly what this step is and why, so the orchestrator can do it or ask the user.'

export const UNCHECKED_STEP = 'Evani.App couldn’t check this step, so it was not run'

export const PAUSED_REASON =
  'Evani.App is pausing this work, so this step was not run. Don’t start anything else and don’t retry it. ' +
  'End now with a short report: what you did, where you got to and what is left, so the orchestrator can carry it on later.'

export const OUTSIDE_REASON = (file: string, project: string) =>
  `Evani.App refused writing ${file}: a Codex worker creates and changes files only inside the project folder (${project}). ` +
  `Put scratch files in a ${EVANI_TMP_PATTERN} folder inside the project.`

// Helpers on Codex (runModel.ts): one that only answers in words gets no step at all; one that
// reads the project (the project map, the QQloop reviewer) never writes.
export const HELPER_TEXT_ONLY_REASON =
  'Evani.App: this is a text-only helper, so no command, file read or edit runs. Everything you need is in the request: answer from it, in the shape it asks for.'
// Codex's own picture tool (the namespaced `image_gen.imagegen` extension tool, on by default; generate_image runs only
// it). Codex sends it through PreToolUse like any function tool, under its flat name: namespace + name, so
// "image_genimagegen" (codex-rs core/src/tools/mod.rs flat_tool_name). The other spellings cover a separator in a
// later Codex. A text-only run that may make a picture (`pictures`) lets only this through.
export const CODEX_IMAGE_TOOL_HOOK_NAMES = ['image_genimagegen', 'image_gen.imagegen', 'image_gen__imagegen', 'image_gen/imagegen'] as const
export const isCodexImageTool = (name: unknown): boolean => CODEX_IMAGE_TOOL_HOOK_NAMES.includes(String(name ?? '').trim().toLowerCase() as (typeof CODEX_IMAGE_TOOL_HOOK_NAMES)[number])
export const HELPER_READ_ONLY_REASON = 'Evani.App: this helper only reads, so nothing may be created, changed or deleted. Answer from what you can read.'
export const SPEND_OR_LIVE_REASON =(why: string) => `Evani.App would ask the user first: ${why}.`

export const SAFETY_LIST_OFF = 'Evani.App’s safety list isn’t running, so this step couldn’t be checked and was not run.'
export const SAFETY_LIST_SILENT = `${UNCHECKED_STEP} (its safety list didn’t answer in time). Try it once more; if it’s refused again, say so in your report.`
// The words for a step whose checks didn't finish in time. A timeout is no refusal and no blocked step: retry it, and
// carry on with other work meanwhile (planControl.ts doesn't take it as a blocked step: src/shared/checkTimeout.ts).
export const CHECK_TIMEOUT_REASON = `${UNCHECKED_STEP} in time (Evani.App is busy). This is not a refusal: try it once more in a moment, and carry on with other parts meanwhile. If it happens again, say so in your report; don’t mark a step blocked for it.`

export const deny = (reason: string): Answer => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })
const ask = (reason: string): Answer => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } })

// A hook's answer as a refusal reason for a Codex worker: "deny" as it is, "ask" refused with the hand-back.
export function refusalOf(answer: unknown): string | null {
  const out = (answer as any)?.hookSpecificOutput
  const decision = out?.permissionDecision
  const why = String(out?.permissionDecisionReason ?? '').trim()
  if (decision === 'deny') return why || 'Evani.App refused this step.'
  if (decision === 'ask') return `${why ? `${why} ` : ''}${HAND_BACK}`
  if ((answer as any)?.decision === 'block') return String((answer as any)?.reason ?? '') || 'Evani.App refused this step.'
  return null
}

// ---- What a Codex step does, in the Claude hooks' terms ----

export type PatchChange = 'add' | 'update' | 'delete' | 'move-to'

// The files a patch (`*** Begin Patch` … `*** End Patch`) touches, in order.
export function patchFiles(text: string): { path: string; change: PatchChange }[] {
  const out: { path: string; change: PatchChange }[] = []
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '')
    const m = /^\s*\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line)
    if (m) out.push({ path: m[2], change: m[1].toLowerCase() as PatchChange })
    const to = /^\s*\*\*\* Move to:\s*(.+?)\s*$/.exec(line)
    if (to) out.push({ path: to[1], change: 'move-to' })
  }
  return out
}

const PATH_FIELDS = ['file_path', 'path', 'dir_path', 'notebook_path', 'filename', 'file']

// A Windows path in its plain form: `\\?\C:\…` is `C:\…` and `\\?\UNC\server\share\…` is
// `\\server\share\…` (the same file; Codex models sometimes write them), so the folder lock and the
// safety list read it as the path it is. Only when it can't name anything else: no `.` or `..` parts
// and no forward slashes (which `\\?\` takes literally and the plain form would read differently).
// Git Bash's `/c/…` isn't rewritten: Codex's own patch tool and PowerShell read it as `C:\c\…`.
export function plainWinPath(file: string, platform: string = process.platform): string {
  if (platform !== 'win32' || !file.startsWith('\\\\?\\')) return file
  const rest = file.slice(4)
  if (rest.includes('/') || /(^|\\)\.\.?(\\|$)/.test(rest)) return file
  if (/^[A-Za-z]:\\/.test(rest)) return rest
  const unc = /^UNC\\(.+)$/i.exec(rest)
  return unc ? `\\\\${unc[1]}` : file
}

// ---- A patch carried in a shell command ----
//
// Codex models often give a patch as a shell command, `apply_patch <<'EOF'` … `EOF` (in PowerShell
// `apply_patch @'` … `'@`), sometimes after `cd <dir> &&`. Its body is file text no shell runs, but the
// safety list reads a command's whole text as shell, so a `$`, `%` or a path-like word in that text (a
// template string in JavaScript, a path in the docs) read as a write outside the project: "Editing or
// writing files outside the project folder", refused with the hand-back (2026-10-17, two Codex workers
// editing their own project's harness and docs). For exactly these shapes the command step carries the
// patch's file lines only, and each file is checked as its own write, as the apply_patch tool's are.
// Anything else stays whole: a heredoc that expands (`<<EOF`, `<<-`), a here-string that expands
// (`@"`), text after the end marker, another command before or after it, a `cd` to a path that hides
// one ($, %, backticks).
export interface ShellPatch {
  dir: string | null // the `cd` folder before it, as written
  body: string // `*** Begin Patch` … `*** End Patch`
  masked: string // the command with the body's file lines only
}

const SHELL_CD = /^cd\s+(?:'([^'$`%\r\n]*)'|"([^"$`%\r\n]*)"|([^\s'"`$%;&|<>(){}]+))\s*(?:&&|;)\s*/i
const PATCH_HEAD = /^\s*\*\*\* (Begin Patch|End Patch|Add File:|Update File:|Delete File:|Move to:)/

export function shellPatch(command: string, platform: string = process.platform): ShellPatch | null {
  let rest = String(command ?? '').replace(/^\s+/, '')
  let dir: string | null = null
  let cdText = ''
  const cd = SHELL_CD.exec(rest)
  if (cd) {
    dir = cd[1] ?? cd[2] ?? cd[3] ?? null
    // Only a folder the shell reads as Evani.App does: not home (~), the last folder (-), a
    // drive-relative path (C:foo) or a provider path (HKLM:\, env:).
    if (!dir || dir.startsWith('~') || dir === '-' || (dir.includes(':') && !/^[A-Za-z]:[\\/][^:]*$/.test(dir))) return null
    cdText = cd[0]
    rest = rest.slice(cd[0].length)
  }
  const lines = rest.split('\n').map((l) => l.replace(/\r$/, ''))
  const first = lines[0]
  const heredoc = /^apply_patch\s*<<\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)")\s*$/.exec(first)
  const hereString = /^apply_patch\s+@'\s*$/.test(first)
  if (!heredoc && !hereString) return null
  // The first line that ends it (PowerShell ends a here-string at any line starting `'@`).
  const end = heredoc ? (heredoc[1] ?? heredoc[2]) : "'@"
  const close = lines.findIndex((l, i) => i > 0 && (heredoc ? l === end : l.startsWith("'@")))
  if (close < 0 || lines[close].trimEnd() !== end || lines.slice(close + 1).some((l) => l.trim())) return null
  const bodyLines = lines.slice(1, close)
  const filled = bodyLines.filter((l) => l.trim())
  if (!filled.length || filled[0].trim() !== '*** Begin Patch' || filled[filled.length - 1].trim() !== '*** End Patch') return null
  // Its file lines, each path in its plain form (plainWinPath), as the file steps check them.
  const heads = bodyLines.filter((l) => PATCH_HEAD.test(l)).map((l) => l.replace(/^(\s*\*\*\* [A-Za-z ]+:\s*)(.+?)\s*$/, (_m, head: string, file: string) => head + plainWinPath(file, platform)))
  return { dir, body: bodyLines.join('\n'), masked: `${cdText}${first}\n${heads.join('\n')}\n${end}` }
}

// One Codex hook input as the steps the Claude hooks check, each a Claude-shaped hook input:
//   - a shell command as Bash (PowerShell on Windows, where Codex runs it), plus a write for each
//     file of a patch it carries (only those, for a command that is nothing but a patch: shellPatch);
//   - apply_patch as a Write (new, deleted or moved-to file) or an Edit (changed file) per file;
//   - view_image as a Read; an MCP tool as it is;
//   - any other tool as it is, plus a Read of each path it names.
// Each gets its own tool_use_id (`<id>#<n>` after the first), the same every time for the same input.
export function codexSteps(input: any, o: { platform?: string; agentId: string; projectPath: string }): any[] {
  const platform = o.platform ?? process.platform
  const tool = String(input?.tool_name ?? '')
  const ti = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : o.projectPath
  const p = platform === 'win32' ? path.win32 : path.posix
  const id = String(input?.tool_use_id ?? '')
  const base = { hook_event_name: input?.hook_event_name, session_id: input?.session_id, cwd, agent_id: o.agentId }
  const steps: any[] = []
  const add = (tool_name: string, tool_input: Record<string, unknown>) =>
    steps.push({ ...base, tool_name, tool_input, tool_use_id: steps.length ? `${id}#${steps.length}` : id })
  const full = (from: string, f: string) => p.resolve(from, plainWinPath(f, platform))
  const fileSteps = (text: string, from = cwd) => {
    for (const f of patchFiles(text)) add(f.change === 'update' ? 'Edit' : 'Write', { file_path: full(from, f.path), ...(f.change === 'update' ? { old_string: '', new_string: '' } : { content: '' }) })
  }
  if (tool === 'Bash' || tool === 'shell' || tool === 'local_shell' || tool === 'exec_command' || tool === 'shell_command') {
    const command = typeof ti.command === 'string' ? ti.command : Array.isArray(ti.command) ? ti.command.join(' ') : String(ti.cmd ?? '')
    // A command asking to run outside Codex's sandbox says so (codexPreChecks: the sandbox doesn't vouch for it).
    const escalated = ti.sandbox_permissions === 'require_escalated' || ti.with_escalated_permissions === true
    const sp = shellPatch(command, platform)
    // The step's own words for its card (Codex's justification, or a description), as a Claude step's description: the
    // same card text on every engine (Stage 6 T3). Words only: no check reads them.
    const said = typeof ti.description === 'string' && ti.description.trim() ? ti.description : typeof ti.justification === 'string' && ti.justification.trim() ? ti.justification : ''
    add(platform === 'win32' ? 'PowerShell' : 'Bash', { command: sp ? sp.masked : command, ...(escalated ? { escalated: true } : {}), ...(said ? { description: said.slice(0, 300) } : {}) })
    if (sp) fileSteps(sp.body, sp.dir ? full(cwd, sp.dir) : cwd)
    else if (command.includes('*** Begin Patch')) fileSteps(command)
  } else if (tool === 'apply_patch') {
    const text = String(ti.command ?? ti.input ?? ti.patch ?? '')
    fileSteps(text)
    // A patch with no file Evani.App can read is checked as the text it is (and refused when it names one later).
    if (!steps.length) add(platform === 'win32' ? 'PowerShell' : 'Bash', { command: text })
  } else if (tool === 'view_image') {
    add('Read', { file_path: full(cwd, String(ti.path ?? ti.file_path ?? '')) })
  } else {
    add(codexMcpName(tool), ti)
    if (!tool.startsWith('mcp__'))
      for (const k of PATH_FIELDS) if (typeof ti[k] === 'string' && ti[k]) add('Read', { file_path: full(cwd, ti[k]) })
  }
  return steps
}

// Evani.App's own tools reach a Codex run on its `evani` server (deviceMcpHttpCore.ts CODEX_TOOLS_SERVER),
// the same tools a Claude session has on `vibedeck`. They're checked under the Claude name, so the rules
// that know Evani.App's own tools read them the same (bypassGate.ts: they show their own cards; Burn
// mode: ask_user is a question to the user; QQloop's step count). request_review keeps its own name:
// QQloop tells a Codex worker's call from a Claude one by it (qqLoop.ts QQ_CODEX_TOOL_FULL_NAME).
const CODEX_EVANI_PREFIX = 'mcp__evani__'
const CODEX_REVIEW_NAME = `${CODEX_EVANI_PREFIX}request_review`
export function codexMcpName(tool: string): string {
  if (!tool.startsWith(CODEX_EVANI_PREFIX) || tool === CODEX_REVIEW_NAME) return tool
  return `mcp__vibedeck__${tool.slice(CODEX_EVANI_PREFIX.length)}`
}

// ---- The folder lock (Codex workers: always on; they can't ask) ----

const WRITES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

function insideFolder(folder: string, file: string, p: typeof path.win32): boolean {
  const rel = p.relative(p.resolve(folder), p.resolve(file))
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel))
}

// The file a write would put outside the project (and the folders the user allowed), or null.
export function writeOutside(step: any, folders: readonly string[], platform: string = process.platform): string | null {
  if (!WRITES.has(String(step?.tool_name ?? ''))) return null
  const target = step?.tool_input?.file_path || step?.tool_input?.notebook_path
  if (!target) return null
  const p = platform === 'win32' ? path.win32 : path.posix
  const full = p.resolve(step.cwd || folders[0] || '.', plainWinPath(String(target), platform))
  const fold = (s: string) => (platform === 'win32' ? s.toLowerCase() : s)
  return folders.some((f) => f && insideFolder(fold(f), fold(full), p)) ? null : full
}

// Codex's own settings folders (`.codex`: config.toml, hooks.json, exec policies). A hook or setting put
// there runs outside every check for whoever opens Codex in that folder next (Codex workers themselves
// ignore the project's: codexUntrustArgs). A file edit inside one, or a command that names one, is refused.
const CODEX_DIR_IN_PATH = /(^|[\\/])\.codex([\\/]|$)/i
const CODEX_DIR_IN_COMMAND = /(^|[\s\\/'"`=(,;:@])\.codex([\s\\/'"`),;|&>]|$)/i

export const CODEX_SETTINGS_REASON = (what: string) =>
  `Evani.App refused this step (${what}): a Codex worker doesn't read or change Codex's settings folders (.codex), ` +
  'because a hook or setting put there would run outside Evani.App’s checks. If the task needs it, say so in your report, so the orchestrator can do it or ask the user.'

// What a step would touch in a `.codex` folder, or null.
export function codexSettingsTouch(step: any): string | null {
  const tool = String(step?.tool_name ?? '')
  if (WRITES.has(tool)) {
    const target = String(step?.tool_input?.file_path || step?.tool_input?.notebook_path || '')
    return target && CODEX_DIR_IN_PATH.test(target) ? target : null
  }
  if (tool === 'PowerShell' || tool === 'Bash') return CODEX_DIR_IN_COMMAND.test(String(step?.tool_input?.command ?? '')) ? 'a command naming a .codex folder' : null
  return null
}

// ---- Every check a Codex worker's step goes through, in order ----

// The safety list's decision on a step (procOwner.ts safetyListCheck). `retry`: asked again after it didn't answer,
// with a longer wait (codexSafetyListHook).
export type SafetyListAnswer = DenyDecision | null | 'off' | 'no-answer'
export type SafetyListAsk = (tool: string, input: unknown, o?: { retry?: boolean }) => Promise<SafetyListAnswer>

export interface CodexGuardChecks {
  projectPath: string
  platform?: string
  // Why this run's steps are refused now (Evani.App pausing, or this job paused), or null.
  paused: () => string | null
  // The Claude workers' own PreToolUse hooks, as they are: the data folder, stopping processes, the keys folder.
  guards: GuardHook[]
  safetyList: SafetyListAsk
  // The project folder and the folders the user allowed edits in, as they are now.
  folders: () => readonly string[]
  // This run's commands run in Codex's Windows sandbox (MXC), which lets them write only in the
  // project and the folders allowed when it started (codexGuard.ts sets it once the sandbox passed its check).
  sandboxed?: () => boolean
  // Checks that come last and can still refuse: Burn mode, QQloop (they also keep their own books).
  after?: GuardHook[]
  // Codex's own sub-agents on for this run (as codexGuardArgs' `subAgents`); off, their calls are refused.
  subAgents?: boolean
}

// The safety list's "editing outside the project" ask on a shell command, when the run's commands are in
// Codex's sandbox (MXC) and this one didn't ask to leave it. Never a block, never another rule, never a file edit.
function sandboxVouches(d: DenyDecision, s: any, c: Pick<CodexGuardChecks, 'sandboxed'>): boolean {
  const tool = String(s?.tool_name ?? '')
  return d.action === 'ask' && d.rule === 'edit-outside' && (tool === 'PowerShell' || tool === 'Bash') && s?.tool_input?.escalated !== true && c.sandboxed?.() === true
}

// The PreToolUse checks for one Codex run (the endpoint's `pre`): the first refusal or ask wins.
//   0. Codex's own sub-agents, while they're off (codexSubAgentHook)
//   1. paused: Evani.App is pausing, or this job was paused (toolGate.ts)
//   2. the Claude hooks: data folder, stopping shared processes or Evani.App's own, keys folder
//   3. the safety list (force-push, credential files, deleting or editing outside the project ...):
//      a Codex worker is never on Bypass, so every ask stands (and is refused with the hand-back),
//      except the list's known mis-fire on ordinary commands in the project (procOwnerCore.ts), and
//      its "editing outside the project" ask on a command that runs in Codex's sandbox (MXC), where
//      Windows itself refuses a write outside the project, however the command names it. The list
//      reads a command's text, so file text written by a command (a `$` in code, a path in docs) read
//      as a write outside. Its other asks, its blocks, and every check on file edits still stand.
//   4. the folder lock: file writes only inside the project and the folders the user allowed, and
//      none in Codex's settings folders (.codex), not even there
//   5. publishing live and payments (bypassGate.ts), which Claude workers are asked about even on Bypass
//   6. Burn mode, QQloop
export function codexPreChecks(c: CodexGuardChecks): GuardHook[] {
  return [codexSubAgentHook({ on: c.subAgents }), codexPausedHook(c.paused), ...c.guards, codexSafetyListHook(c), codexFolderLockHook(c), codexSpendOrLiveHook(c.projectPath), ...(c.after ?? [])]
}

// The parts above, each on its own, so the one chain of checks (gateChain.ts, Stage 6 T2) runs the very same ones.
export const codexPausedHook = (paused: () => string | null): GuardHook => () => {
  const why = paused()
  return why ? deny(why) : {}
}
export function codexSafetyListHook(c: Pick<CodexGuardChecks, 'safetyList' | 'projectPath' | 'platform' | 'sandboxed'>): GuardHook {
  const platform = c.platform ?? process.platform
  return async (s) => {
    const tool = String(s?.tool_name ?? '')
    let d = await c.safetyList(tool, s?.tool_input)
    if (d === 'no-answer') {
      // Even a read needs an answer. Retry once within the step's time budget.
      d = await c.safetyList(tool, s?.tool_input, { retry: true })
    }
    // No list to check against: refused where Codex has no sandbox of its own (Windows).
    if (d === 'off') return platform === 'win32' ? deny(SAFETY_LIST_OFF) : {}
    if (d === 'no-answer') return deny(SAFETY_LIST_SILENT)
    if (!d || !denyDecisionStands(d, s?.tool_name, s?.tool_input, c.projectPath, false)) return {}
    if (sandboxVouches(d, s, c)) return {}
    return denyHookAnswer(d)
  }
}
export function codexFolderLockHook(c: Pick<CodexGuardChecks, 'folders' | 'projectPath' | 'platform'>): GuardHook {
  const platform = c.platform ?? process.platform
  return (s) => {
    const out = writeOutside(s, c.folders(), platform)
    if (out) return deny(OUTSIDE_REASON(out, c.projectPath))
    const settings = codexSettingsTouch(s)
    return settings ? deny(CODEX_SETTINGS_REASON(settings)) : {}
  }
}
export const codexSpendOrLiveHook = (projectPath: string): GuardHook => (s) => {
  const g = gateOf(String(s?.tool_name ?? ''), s?.tool_input, projectPath)
  return g.kind === 'allow' ? {} : ask(SPEND_OR_LIVE_REASON(g.why))
}

// ---- Which checks a run gets, by what it is (codexGuard.ts setUpCodexGuard) ----
//   work  a worker: every check above, then Burn mode and QQloop's books; its patches journalled
//   read  a helper that reads (runModel.ts): every write refused first, no folder writable, the
//         same checks, but not Burn mode or QQloop (it isn't a builder, and does nothing they guard)
//   text  a helper that only answers: every step refused, nothing else asked
export type CodexRunMode = 'work' | 'read' | 'text'

export interface CodexRunChecks extends Omit<CodexGuardChecks, 'after'> {
  mode: CodexRunMode
  investigation?: boolean
  after: GuardHook[] // Burn mode, QQloop: a worker's only
  journal: GuardHook[] // the edit journal, before and after a patch: a worker's only
  // 'text' only: Codex's own picture tool may run (generate_image's one picture); every other step is still refused.
  pictures?: boolean
}

export function codexRunHooks(c: CodexRunChecks): { pre: GuardHook[]; allowed: GuardHook[]; post: GuardHook[] } {
  if (c.mode === 'text') return { pre: [(s) => (c.pictures && isCodexImageTool(s?.tool_name) ? {} : deny(HELPER_TEXT_ONLY_REASON))], allowed: [], post: [] }
  const platform = c.platform ?? process.platform
  if (c.mode === 'read') {
    const noWrite: GuardHook = (s) => {
      if (c.investigation && !plainlyReadOnlyStep(s)) return deny(HELPER_READ_ONLY_REASON)
      return writeOutside(s, [], platform) ? deny(HELPER_READ_ONLY_REASON) : {}
    }
    return { pre: codexPreChecks({ ...c, guards: [noWrite, ...c.guards], folders: () => [], after: [] }), allowed: [], post: [] }
  }
  return { pre: codexPreChecks(c), allowed: c.journal, post: c.journal }
}

// ---- The endpoint ----

export interface CodexGuardRun {
  // Only for a native MCP approval after PreToolUse. Each request owns its answer.
  mcpPermission?: (tool: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<boolean>
  permissionWaitMs?: number
  revisionContext?: () => string | null
  waitMs?: number // orchestrator cards may wait for the user; helpers keep their short timeout
  trackAll?: boolean
  runId: string // its Threads row (agent_id in the hooks)
  projectPath: string
  platform?: string
  // Every PreToolUse check, in order, on each step; the first refusal (or ask) wins.
  pre: GuardHook[]
  // On each step that passed every check, before it runs (the edit journal's "before").
  allowed?: GuardHook[]
  // After a file edit (the journal's "after"); also for edits whose PostToolUse never came, at the end.
  post?: GuardHook[]
}

export interface CodexGuardStats {
  allowed: number // steps it let through
  shellOrPatch: number // of those, shell commands and patches: each can show as one command or file change
  denied: number
  calls: number
}

export interface CodexGuardHandle {
  token: string
  stats(): CodexGuardStats
  end(): Promise<void>
}

export interface CodexGuardServer {
  url: string
  port: number
  addRun(run: CodexGuardRun): CodexGuardHandle
  runs(): number
  close(): Promise<void>
}

const MAX_BODY = 8 * 1024 * 1024
const SHELLISH = new Set(['Bash', 'apply_patch', 'shell', 'local_shell', 'exec_command', 'shell_command'])

const within = <T>(ms: number, p: Promise<T>, fallback: T): Promise<T> =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      () => {
        clearTimeout(t)
        resolve(fallback)
      }
    )
  })

interface LiveRun extends CodexGuardRun {
  ended: AbortController
  stats: CodexGuardStats
  pending: Map<string, any> // allowed file edits waiting for their "after"
}

// One step through every check: a refusal reason, or null to let it run.
async function check(run: LiveRun, step: any): Promise<string | null> {
  for (const hook of run.pre) {
    let answer: unknown
    try {
      answer = await hook(step)
    } catch {
      return `${UNCHECKED_STEP}.`
    }
    const why = refusalOf(answer)
    if (why) return why
  }
  return null
}

async function runAll(hooks: GuardHook[] | undefined, input: any): Promise<void> {
  for (const hook of hooks ?? []) {
    try {
      await hook(input)
    } catch {
      // Bookkeeping never changes the answer.
    }
  }
}

// The answer for one hook call from Codex.
export async function answerCodexHook(run: LiveRun, input: any, waitMs = CODEX_CHECK_BUDGET_MS, disconnected?: AbortSignal): Promise<Answer> {
  run.stats.calls++
  const event = String(input?.hook_event_name ?? '')
  if (event === 'PermissionRequest') {
    // The CLI has no interactive fallback. Never convert an error or a late answer into consent.
    const { tool_name: tool } = input
    // Some hook payloads omit the empty object for a parameterless ChimpVibe call.
    const emptyCall = /^mcp__chimpvibe__chimpvibe_(?:guide|games|whoami|my_games|my_submissions)$/.test(tool)
    const args = emptyCall && !Object.hasOwn(input, 'tool_input') ? {} : input.tool_input
    const timer = new AbortController()
    const signal = AbortSignal.any([run.ended.signal, timer.signal, ...(disconnected ? [disconnected] : [])])
    const timeout = setTimeout(() => timer.abort(), run.permissionWaitMs ?? 3_540_000)
    let allowed = false
    try {
      if (!signal.aborted && run.mcpPermission && typeof tool === 'string' && tool.startsWith('mcp__') && args && typeof args === 'object' && !Array.isArray(args)) {
        const stopped = new Promise<false>(resolve => signal.addEventListener('abort', () => resolve(false), { once: true }))
        allowed = await Promise.race([stopped, run.mcpPermission(tool, args, signal)]) === true && !signal.aborted
      }
    } catch { /* no decision */ } finally { clearTimeout(timeout) }
    if (!allowed) run.stats.denied++
    const decision = allowed ? { behavior: 'allow' } : { behavior: 'deny', message: 'The owner did not approve this tool call. It was not run.' }
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }
  }
  if (event === 'PreToolUse' && input?.tool_use_id === CODEX_GUARD_PREFLIGHT_ID) return deny(CODEX_GUARD_PREFLIGHT_REASON)
  const steps = codexSteps(input, { platform: run.platform, agentId: run.runId, projectPath: run.projectPath })
  if (event === 'PostToolUse') {
    for (const s of steps) {
      if (!run.pending.has(s.tool_use_id)) continue
      run.pending.delete(s.tool_use_id)
      await runAll(run.post, { ...s, hook_event_name: 'PostToolUse' })
    }
    return {}
  }
  const interrupted = () => run.ended?.signal.aborted || disconnected?.aborted
  if (event !== 'PreToolUse' || interrupted() || !input?.tool_name || !steps.length) {
    run.stats.denied++
    return deny(`${UNCHECKED_STEP}.`)
  }
  const decided = (async (): Promise<string | null> => {
    for (const s of steps) {
      const why = await check(run, s)
      if (why) return why
    }
    return null
  })()
  // Reads have a shorter wait. A timeout is never a successful check.
  const readOnly = steps.length > 0 && steps.every((s) => plainlyReadOnlyStep(s))
  const late = Symbol('late')
  const out = await within<string | null | typeof late>(readOnly ? Math.min(waitMs, CODEX_READ_ONLY_BUDGET_MS) : waitMs, decided, late)
  const why = out === late ? CHECK_TIMEOUT_REASON : out
  if (why || interrupted()) {
    run.stats.denied++
    return deny(why || `${UNCHECKED_STEP}.`)
  }
  for (const s of steps) {
    await runAll(run.allowed, s)
  }
  if (interrupted()) {
    run.stats.denied++
    return deny(`${UNCHECKED_STEP}.`)
  }
  const context = run.revisionContext?.()
  for (const s of steps) {
    const command = (s.tool_input as { command?: unknown } | null)?.command
    if (run.trackAll || WRITES.has(s.tool_name) || (typeof command === 'string' && /\bworktree\b/i.test(command))) run.pending.set(s.tool_use_id, s)
  }
  run.stats.allowed++
  if (SHELLISH.has(String(input?.tool_name ?? ''))) run.stats.shellOrPatch++
  return context ? { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: context } } : {}
}

export function createCodexGuardServer(o: { log?: (line: string) => void } = {}): Promise<CodexGuardServer> {
  const runs = new Map<string, LiveRun>()
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: Answer) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const token = String(req.headers['x-evani-guard'] ?? '')
    const run = token ? runs.get(token) : undefined
    if (req.method !== 'POST' || !run) {
      req.resume()
      return reply(403, {})
    }
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size <= MAX_BODY) chunks.push(c)
    })
    req.on('end', () => {
      let input: any
      try {
        if (size > MAX_BODY) throw new Error('too big')
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return reply(200, deny(`${UNCHECKED_STEP} (its details couldn’t be read). Try a smaller step.`))
      }
      const disconnected = new AbortController()
      res.once('close', () => { if (!res.writableEnded) disconnected.abort() })
      answerCodexHook(run, input, run.waitMs, disconnected.signal).then(
        (a) => reply(200, a),
        () => reply(200, deny(`${UNCHECKED_STEP}.`))
      )
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      const url = `http://127.0.0.1:${port}/codex-hook`
      o.log?.(`Codex guard endpoint on 127.0.0.1:${port}`)
      resolve({
        url,
        port,
        runs: () => runs.size,
        addRun(r: CodexGuardRun): CodexGuardHandle {
          if (!r.pre.length) throw Error('A worker must have safety checks before it can start.')
          const token = randomBytes(24).toString('hex')
          const live: LiveRun = { ...r, ended: new AbortController(), stats: { allowed: 0, shellOrPatch: 0, denied: 0, calls: 0 }, pending: new Map() }
          runs.set(token, live)
          return {
            token,
            stats: () => ({ ...live.stats }),
            async end() {
              runs.delete(token)
              live.ended.abort()
              const left = [...live.pending.values()]
              live.pending.clear()
              for (const s of left) await runAll(live.post, { ...s, hook_event_name: 'PostToolUse' })
            }
          }
        },
        close: () => new Promise<void>((ok) => server.close(() => ok()))
      })
    })
  })
}

// ---- The hook Codex runs ----

// The script's text (plain node, nothing to install). It reads the step from stdin, asks the endpoint
// named in its environment, and prints the answer; whenever Evani.App doesn't answer, it refuses.
export function codexHookScript(waitMs = CODEX_HOOK_WAIT_MS): string {
  return `// Evani.App's guard for a Codex worker (written by Evani.App before each run; changes here are replaced).
'use strict'
const http = require('http')
let body = ''
let done = false
const finish = (out) => {
  if (done) return
  done = true
  process.stdout.write(out, () => process.exit(0))
}
const refuse = (pre, why) =>
  finish(pre ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: ${JSON.stringify(UNCHECKED_STEP)} + ' (' + why + ').' } }) : '{}')
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (body += d))
process.stdin.on('end', () => {
  let pre = true
  let permission = false
  try {
    const event = JSON.parse(body).hook_event_name
    pre = event !== 'PostToolUse'
    permission = event === 'PermissionRequest'
  } catch {}
  const url = process.env.${CODEX_GUARD_URL_ENV}
  const token = process.env.${CODEX_GUARD_TOKEN_ENV}
  if (!url || !token || !/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.test(url)) return refuse(pre, 'its guard is not set up')
  const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-evani-guard': token } }, (res) => {
    let out = ''
    res.setEncoding('utf8')
    res.on('data', (d) => (out += d))
    res.on('end', () => {
      if (res.statusCode !== 200) return refuse(pre, 'Evani.App said ' + res.statusCode)
      try {
        JSON.parse(out)
      } catch {
        return refuse(pre, 'its answer could not be read')
      }
      finish(out)
    })
  })
  req.setTimeout(permission ? 3600000 : ${waitMs}, () => {
    req.destroy()
    refuse(pre, 'no answer in time')
  })
  req.on('error', () => refuse(pre, 'Evani.App did not answer'))
  req.end(body)
})
`
}

// PowerShell takes the curly single quotes as quote marks too (a ’ ends a '…' string): each is doubled.
const psQuote = (s: string) => `'${s.replace(/['‘’‚‛]/g, (q) => q + q)}'`
const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

// The command Codex runs for each hook: any failure to run the script refuses the step (exit 2).
// A command PowerShell can't parse would let every step go ahead, so its own text is plain ASCII.
export function codexHookCommand(o: { node: string; script: string; platform?: string }): string {
  const platform = o.platform ?? process.platform
  const why = 'Evani.App could not check this step, so it was not run (its guard did not run).'
  if (platform === 'win32') return `& ${psQuote(o.node)} ${psQuote(o.script)}; if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine(${psQuote(why)}); exit 2 }`
  return `${shQuote(o.node)} ${shQuote(o.script)} || { echo ${shQuote(why)} >&2; exit 2; }`
}

const tomlString = (s: string) => JSON.stringify(s)

// The project's own Codex settings (`.codex/config.toml`, `.codex/hooks.json`, its exec policies, in the
// project or any folder above it) load only for a folder Codex trusts, and `codex exec` trusts the
// project by itself (it saves that in the run's Codex folder). With --dangerously-bypass-hook-trust a
// hook put there (by a worker, or a repo it cloned) would then run, outside the sandbox and every check.
// So each run marks the project and every folder above it untrusted, for that run only (nothing is
// saved). Codex keeps these keys in lower case on Windows, and a saved "trusted" in the same case would
// win over ours in another, so both are given. Tried offline on 0.159.2: hooks planted in the project
// and in its git root stay off, also after an earlier run had trusted them; Evani.App's own still run.
export function codexUntrustArgs(paths: readonly string[], platform: string = process.platform): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix
  const keys = new Set<string>()
  for (const raw of paths) {
    if (!raw) continue
    let dir = p.resolve(raw)
    for (;;) {
      keys.add(dir)
      if (platform === 'win32') keys.add(dir.toLowerCase())
      const up = p.dirname(dir)
      if (up === dir) break
      dir = up
    }
  }
  if (!keys.size) return []
  return ['-c', `projects={${[...keys].map((k) => `${tomlString(k)}={trust_level="untrusted"}`).join(',')}}`]
}

// ---- Codex's own sub-agents (its `collaboration` tools: spawn_agent ...) ----
//
// One worker, one set of checks: a run's own Codex sub-agents aren't Evani.App workers (no Threads
// row, account routing or run identity), so they are off unless a run turns them on (`subAgents`).
// `features.multi_agent=false` alone didn't do it (Codex 0.163, checked offline against a stand-in
// model server, 2026-10-20): the model list gives gpt-6-* and gpt-5.6-* models
// `multi_agent_version: "v2"`, which brings the `collaboration` tools back whatever that feature
// says. Codex's own override comes first, for new and resumed threads alike (config
// multi_agent_version_override, also in 0.159.2): `agents.enabled=false` gives "disabled", unless
// `features.multi_agent_v2` is on, so that one is pinned off too.
export function codexSubAgentArgs(on = false): string[] {
  if (on) return []
  return ['-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false', '-c', 'agents.enabled=false']
}

// A call to one of them, under any of the names Codex gives its hooks: bare, or after its namespace
// (`collaboration`, `multi_agent_v1`; Codex joins the two with no separator) with or without a dot
// or `__`. Codex's code-mode `wait` (functions.wait) isn't one.
const SUB_AGENT_TOOL = /^(?:(?:collaboration|multi_agent(?:_v[12])?|functions)(?:\.|__)?)?(?:spawn_agent|send_input|send_message|followup_task|wait_agent|list_agents|interrupt_agent|close_agent|resume_agent)$/
export const isCodexSubAgentTool = (tool: string): boolean => SUB_AGENT_TOOL.test(tool)

export const SUB_AGENTS_OFF_REASON =
  'Evani.App refused this step: Codex’s own sub-agents are off in this run, so every step stays under Evani.App’s checks. ' +
  'Do the work in this run yourself. If it really needs another worker, say so in your report, so the orchestrator can start one.'
export const ORCHESTRATOR_SUB_AGENTS_OFF_REASON =
  'Evani.App refused this step: Codex’s own sub-agents are off. Use mcp__evani__run_worker (or run_worker_on_account) to start an Evani.App worker, and worker_status to check it.'

// The check that refuses them (codexPreChecks; the OpenAI orchestrator's chat: codexGuard.ts), while they're off.
export function codexSubAgentHook(o: { on?: boolean; orchestrator?: boolean } = {}): GuardHook {
  return (s) => (!o.on && isCodexSubAgentTool(String(s?.tool_name ?? '')) ? deny(o.orchestrator ? ORCHESTRATOR_SUB_AGENTS_OFF_REASON : SUB_AGENTS_OFF_REASON) : {})
}

// Every `codex exec` argument the guards need (codexRunCore.ts codexExecArgs puts them in).
// `projectPaths`: the run's project folder, as given and as it is on disk.
// `subAgents`: Codex's own sub-agents on for this run (off unless given: codexSubAgentArgs).
// `keys` (Stage 6 T7, tools.startPacket on): the run's environment holds the project's granted keys, which its commands keep
// (KEYS-015, MODELS-046): Codex's own name-based excludes (anything named like a key, secret or token) are off, and Evani.App's
// own run settings and tokens are excluded by name instead; the run's environment holds no other secret (codexWorkerEnv).
const CODEX_PRIVATE_ENV = ['EVANI_CODEX_GUARD*', 'EVANI_MCP_HEADER_*', 'ELECTRON_RUN_AS_NODE', 'CODEX_HOME']
export const CODEX_OWN_ENV_EXCLUDES = [...CODEX_PRIVATE_ENV, 'EVANI_DEVICES_*']
// `trusted`: the hooks are trusted through the app-server's own hook review (the OpenAI chat, Stage 6 T9's helpers), not
// the bypass flag. `patchPost`: PostToolUse only for patches (a worker's edit journal), also when trusted.
export function codexGuardArgs(o: { node: string; script: string; projectPaths: readonly string[]; platform?: string; webSearch?: boolean; trusted?: boolean; patchPost?: boolean; hookTimeoutSec?: number; subAgents?: boolean; keys?: boolean; mcpServers?: readonly string[] }): string[] {
  const cmd = tomlString(codexHookCommand(o))
  const handler = `{type="command",command=${cmd},timeout=${o.hookTimeoutSec ?? CODEX_HOOK_TIMEOUT_SEC}}`
  return [
    // Our own hooks, given here (nothing on disk): Codex runs them only with this flag.
    ...(o.trusted ? [] : ['--dangerously-bypass-hook-trust']),
    // ... and only ours: the project's own settings and hooks stay off (above).
    ...codexUntrustArgs(o.projectPaths, o.platform),
    '-c',
    `hooks.PreToolUse=[{hooks=[${handler}]}]`,
    // The ordinary checks and the noninteractive policy stay in force. Only the pending MCP call can ask.
    ...(o.mcpServers?.length ? ['-c', `hooks.PermissionRequest=[{matcher="^mcp__(${o.mcpServers.join('|')})__.+$",hooks=[{type="command",command=${cmd},timeout=3600}]}]`] : []),
    '-c',
    `hooks.PostToolUse=[{${o.trusted && !o.patchPost ? '' : 'matcher="^apply_patch$",'}hooks=[${handler}]}]`,
    // Typing into a running interactive shell reaches no hook: no terminals, so nothing to type into.
    '-c',
    'features.unified_exec_tty=false',
    // Sub-agents inside the run: one worker, one set of checks (codexSubAgentArgs).
    ...codexSubAgentArgs(o.subAgents),
    // Commands lose anything named like a key, secret or token, the guard's settings, and where
    // the run's Codex folder (its sign-in) is.
    '-c',
    `shell_environment_policy.ignore_default_excludes=${o.keys ? 'true' : 'false'}`,
    '-c',
    `shell_environment_policy.exclude=${JSON.stringify(o.keys ? CODEX_OWN_ENV_EXCLUDES : CODEX_PRIVATE_ENV)}`,
    // Settings › Chat & agents › Allow internet search, off: Codex's own web search is off too.
    ...(o.webSearch === false ? ['-c', 'web_search="disabled"'] : [])
  ]
}

// ---- The pre-flight: the hook runs as Codex will run it, and Evani.App answers ----

export const powershellExe = (env: NodeJS.ProcessEnv = process.env): string =>
  path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

// Runs the hook command once, in the shell Codex runs hooks in and with the run's environment,
// on a made-up step the endpoint answers itself. null: the guard works; else why it doesn't.
export function runCodexHookPreflight(o: { command: string; env: Record<string, string>; cwd: string; platform?: string; timeoutMs?: number }): Promise<string | null> {
  const platform = o.platform ?? process.platform
  const [file, args] = platform === 'win32' ? [powershellExe(o.env), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', o.command]] : ['/bin/sh', ['-c', o.command]]
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: CODEX_GUARD_PREFLIGHT_ID, tool_input: { command: 'echo evani-guard-preflight' }, cwd: o.cwd })
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (why: string | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(why)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, { cwd: o.cwd, env: o.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    } catch (e) {
      return done(`its check couldn’t start (${(e as Error).message})`)
    }
    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      done('its check didn’t answer in time')
    }, o.timeoutMs ?? 30_000)
    child.stdout?.on('data', (d: Buffer) => {
      out = (out + d.toString('utf8')).slice(-64 * 1024)
    })
    child.on('error', (e) => done(`its check couldn’t start (${e.message})`))
    child.on('close', (code) => {
      let reason = ''
      try {
        reason = String(JSON.parse(out.trim())?.hookSpecificOutput?.permissionDecisionReason ?? '')
      } catch {}
      done(reason === CODEX_GUARD_PREFLIGHT_REASON ? null : `its check gave no answer from Evani.App (exit ${code})`)
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

// ---- A clean environment ----

const KEEP_ENV = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
  'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'NUMBER_OF_PROCESSORS', 'OS',
  'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'COMPUTERNAME', 'LOGONSERVER', 'PSMODULEPATH', 'DRIVERDATA',
  'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM', 'NO_COLOR', 'TZ',
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  // Build tools that look for their own folders
  'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'GRADLE_USER_HOME', 'GOPATH', 'GOROOT', 'CARGO_HOME', 'RUSTUP_HOME',
  'NVM_HOME', 'NVM_SYMLINK', 'NVM_DIR', 'VOLTA_HOME', 'PNPM_HOME', 'PYENV', 'PYENV_ROOT', 'PYENV_HOME',
  // Reaching the internet through this PC's proxy and certificates
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE'
]
const KEEP = new Set(KEEP_ENV)
// Never passed on, even when a name above would let it through.
export const SECRET_NAME = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|BEARER|SIGN/i

// The environment a Codex worker starts with: only the names above from Evani.App's own (never its
// sign-ins, keys, tokens or its own settings), then `add` (its Codex folder, the guard's address and
// token, the device tools' token: commands lose those again through shell_environment_policy).
export function codexWorkerEnv(from: NodeJS.ProcessEnv, add: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(from)) {
    if (typeof v !== 'string' || !KEEP.has(k.toUpperCase()) || SECRET_NAME.test(k)) continue
    // A proxy address holding a user name and password stays out.
    if (/PROXY$/i.test(k) && /\/\/[^/@\s]*:[^/@\s]*@/.test(v)) continue
    env[k] = v
  }
  return { ...env, ...add }
}

// ---- Which Codex ----

// "codex-cli 0.159.2" -> [0, 159, 2]
export function codexVersionOf(text: string): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

export function versionAtLeast(v: number[] | null, min: string): boolean {
  const want = codexVersionOf(min)
  if (!v || !want) return false
  for (let i = 0; i < 3; i++) if (v[i] !== want[i]) return v[i] > want[i]
  return true
}

// ---- The watch: a command or edit that happened without a check stops the run ----

const WATCHED = new Set(['command_execution', 'file_change'])

// A replay can only restore an observation the previous watch matched. It never advances
// the current run's allowance, even when a new hook already answered during reattachment.
type GuardFrame = { prior: boolean; verified: boolean; remember(): void }
export function createCodexGuardWatch(checked: () => number): (ev: any, frame?: GuardFrame) => string | null {
  const started = new Set<string>()
  const completed = new Set<string>()
  let live = 0
  let tripped = false
  return (ev, frame) => {
    if (tripped || (ev?.type !== 'item.started' && ev?.type !== 'item.completed')) return null
    const item = ev.item
    if (!item || !WATCHED.has(item.type)) return null
    const id = typeof item.id === 'string' && item.id ? `${item.type}:${item.id}` : null
    if (id && ev.type === 'item.completed' && started.delete(id)) {
      completed.add(id)
      return null
    }
    if (id && !started.has(id) && !completed.has(id) && (frame?.prior ? frame.verified : live < checked())) {
      if (ev.type === 'item.started') started.add(id)
      else completed.add(id)
      if (!frame?.prior) {
        live++
        frame?.remember()
      }
      return null
    }
    tripped = true
    const what = item.type === 'file_change' ? 'file edit' : 'command'
    return `Evani.App stopped the worker because it couldn’t confirm the safety check for a ${what}${frame?.prior ? ' from before the restart' : ''}. It’s unclear whether that step ran.`
  }
}
