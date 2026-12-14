// A worker run as a Codex agent on an OpenAI account (workerAccount.ts starts it).
//
// The runtime is OpenAI's own Codex CLI, non-interactive: `codex exec --json`,
// working in the project folder with Codex's tools (shell, file edits); see "The
// sandbox" below for how contained it is. It is never a plain chat call. The account's
// sign-in comes from its own CODEX_HOME (a ChatGPT sign-in) or, for an API key,
// CODEX_API_KEY in that run's environment only.
//
// The model is always passed explicitly (-m), so Codex's own default is never
// followed: a worker runs on the model asked for when the account offers it (any
// of its Codex models), else on the account's newest Astra model (the Codex-tuned
// coding-agent family, e.g. "gpt-6-astra"), else its newest model. A model the
// account doesn't offer is refused in plain words.
//
// Pure apart from the child process it's handed: tests drive it with a fake
// Codex (a node script) and never spend quota.

import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { CODEX_WORKER_FAMILY, codexWorkerModels, defaultCodexModel, isAstraModel, isCodexModelId, type CodexModel } from '../shared/providers'
import { SHARED_PROCESS_NAMES } from '../shared/appKillBlock'
import { CODEX_WORK_HABITS_RULE } from '../shared/workHabits'
import { KEY_LIST_FIRST_CODEX_NOTE } from '../shared/keyListFirst'
import { QQ_BUILDER_RULE, QQ_TOOL } from '../shared/qqLoop'
import { MERGE_ON_GREEN_RULE } from '../shared/mergeOnGreen'
import { WORKER_PLAN_NOTE } from '../shared/milestones'
import { WORKER_PUBLIC_PROGRESS_RULE } from '../shared/workerProgress'
import { OWNER_RULE, ownerCode } from '../shared/ownerWord'
import { EVANI_SHOTS_PATTERN, EVANI_TMP_PATTERN, evaniFolderPath } from '../shared/evaniDir'
import { allowedModelEffort, automaticModels, availableModels, currentToggles, modelAllowed, modelEffortOn } from '../shared/modelToggles'

export { CODEX_WORKER_FAMILY, codexWorkerModels, defaultCodexModel, isAstraModel, isCodexModelId }

// ---- The model ----

export type ModelPick = { model: CodexModel } | { error: string }

// The model for one worker run: the one asked for (it must be a model the account
// offers), else the account's newest Astra model, else its newest model.
export function pickCodexModel(models: readonly CodexModel[], requested?: string | null, accountLabel = 'This account', keepInUse = false): ModelPick {
  const ok = availableModels(codexWorkerModels(models))
  const want = String(requested ?? '').trim()
  if (want) {
    const hit = ok.find((m) => m.id.toLowerCase() === want.toLowerCase() && modelAllowed(m.id, keepInUse))
    if (hit) return { model: hit }
    const listed = ok.map((m) => m.id).join(', ')
    return { error: `${accountLabel} doesn’t offer ${want}.${listed ? ` Its Codex models: ${listed}.` : ''}` }
  }
  const def = defaultCodexModel(automaticModels(ok))
  if (def) return { model: def }
  if (models.length) return { error: `${accountLabel} has no enabled models. Enable one in Settings > Chat & agents > Models.` }
  return { error: `${accountLabel}’s Codex models couldn’t be read, so no worker was started. Press Check again on it in Settings › Accounts.` }
}

// A roster worker's effort ("opus-high" -> "high"), as Codex's reasoning effort, when the model takes it.
export function codexEffort(worker: string, model: CodexModel, requested?: string): string | undefined {
  // Codex omits efforts when model/list advertises none. Neither a route nor a
  // worker's name can supply a level the current account doesn't offer.
  if (!model.efforts?.length) return undefined
  const t = currentToggles()
  const allowed = model.efforts.filter((e) => modelEffortOn(t, model.id, e))
  if (requested && allowed.includes(requested)) return requested
  const m = /-(low|medium|high|xhigh|max)$/i.exec(String(worker ?? ''))
  if (!m) return undefined
  const want = m[1].toLowerCase()
  if (!model.efforts.includes(want)) return undefined
  return allowedModelEffort(model, want, t)
}

// ---- The sandbox ----
//
// Windows (2026-10-16, Codex CLI 0.159, checked offline against a stand-in model server):
// - `--sandbox workspace-write` with no `windows.sandbox` setting refuses every command,
//   even `Get-Content`, with "rejected: blocked by policy" (with or without our rules file
//   or `approval_policy="never"`): Codex has no Windows sandbox to run it in.
// - `windows.sandbox="unelevated"` (a restricted token) runs commands and refuses writes
//   outside the project, but no command can start a program with piped output (libuv:
//   spawn EPERM), so `node --test`, esbuild, git from node and most build tools fail.
// - `windows.sandbox="elevated"` needs an administrator (UAC) setup per Codex folder,
//   which a background worker can't click through.
// So on Windows a Codex worker runs with full access, like Claude workers: the guards are
// Codex's own command rules (CODEX_SAFETY_RULES_FILE, still enforced at full access) and
// the brief's rules. Elsewhere Codex's workspace-write sandbox works, so it stays on.
export function codexSandboxMode(platform: string = process.platform): 'workspace-write' | 'danger-full-access' {
  return platform === 'win32' ? 'danger-full-access' : 'workspace-write'
}

// ---- The command ----

export interface CodexExecSpec {
  resumeThread?: string
  cwd: string // the project folder: its working root
  model: string // always passed (-m)
  effort?: string
  // Evani.App's test-device tools for this run (deviceMcpHttpCore.ts codexToolsConfig): `-c` pairs only, never a token.
  tools?: string[]
  // Evani.App's guards for this run (codexGuardCore.ts codexGuardArgs): its hooks and settings, never a token.
  guard?: string[]
  // Codex's own Windows sandbox (MXC) for its commands (codexSandboxCore.ts codexMxcArgs), when this
  // run's check passed (codexGuard.ts): in place of `--sandbox <mode>`.
  sandbox?: string[] | null
  // A helper run (runModelCore.ts): nothing may change (`--sandbox read-only` when there's no MXC
  // profile), no session is saved (`--ephemeral`), and its pictures go in with `-i`.
  readOnly?: boolean
  ephemeral?: boolean
  images?: string[]
  platform?: string // tests only; defaults to this PC's
}

// `codex exec` arguments. The brief goes in on stdin ("-"), never the command line.
export function codexExecArgs(s: CodexExecSpec): string[] {
  if (!s.model) throw new Error('A Codex run needs its model.')
  if (!isCodexModelId(s.model)) throw new Error(`${s.model} isn’t a Codex model name.`)
  const platform = s.platform ?? process.platform
  const sandbox = s.sandbox?.length ? s.sandbox : null
  const permissions = sandbox ?? ['--sandbox', s.readOnly ? 'read-only' : codexSandboxMode(platform)]
  const args = [
    ...(s.resumeThread ? ['--cd', s.cwd, ...permissions, 'exec', 'resume', '--json'] : ['exec', '--json', '--cd', s.cwd]),
    '--skip-git-repo-check',
    ...(s.ephemeral ? ['--ephemeral'] : []),
    // Codex's permission profile (MXC) or its sandbox mode: one or the other.
    ...(s.resumeThread ? [] : permissions),
    // One value per -i, each followed by another flag (it takes several values).
    ...(s.images ?? []).flatMap((f) => ['-i', f]),
    '-m',
    s.model,
    '-c',
    'cli_auth_credentials_store="file"',
    '-c',
    'approval_policy="never"'
  ]
  // Codex runs commands in Windows PowerShell, whose default policy refuses npm's own
  // npm.ps1 ("running scripts is disabled"), so `npm test` failed. For its commands only.
  if (platform === 'win32') args.push('-c', 'shell_environment_policy.set.PSExecutionPolicyPreference="RemoteSigned"')
  if (s.effort) args.push('-c', `model_reasoning_effort="${s.effort}"`)
  if (s.tools?.length) args.push(...s.tools)
  if (s.guard?.length) args.push(...s.guard)
  if (s.resumeThread) args.push(s.resumeThread)
  args.push('-')
  return args
}

// ---- Tests in Codex's Windows sandbox (MXC) ----
//
// Tried on this PC (2026-10-17, Codex 0.163.0, `codex sandbox` and an offline `codex exec` with the
// worker's profile): a command's own temp folder (the app container's `AC\Temp`) takes new files but
// refuses renames (EPERM) and loses the file the rename was for (ENOENT after), so tests that write
// atomically there failed (artifactViewer, browserCookieImport, accountPremium, cacheAware). The
// sandbox sets TEMP and TMP itself, over `shell_environment_policy.set` and the environment Codex
// starts with, so only the command can point them elsewhere: in a folder inside the project they work
// (codexGuard.ts prepareCodexTemp makes it). Symbolic links and junctions can't be made anywhere in
// the sandbox, the project included (appStudioReview, accounts): those tests go to the orchestrator.
export const CODEX_TEMP_NAME = 'codex' // its folder is .evani/tmp/codex (src/shared/evaniDir.ts)

// The temp folder a sandboxed worker's commands point TEMP and TMP at: .evani/tmp/codex/tmp.
export function codexTempDir(projectPath: string, platform: string = process.platform): string {
  const sep = platform === 'win32' ? '\\' : '/'
  return `${evaniFolderPath(projectPath, 'tmp', CODEX_TEMP_NAME, sep)}${sep}tmp`
}

const psLiteral = (s: string) => `'${s.replace(/['‘’‚‛]/g, (q) => q + q)}'`

// The Codex brief's own rules, by name (Stage 6 T7: the one rulebook, src/shared/rulebook.ts, takes them as they are:
// project-rules, outward-by-card, refusals, patch-edits, devices, sandbox-limits, free-limits).
import { CODEX_PROJECT_RULES } from '../shared/bible/work' // words: the Evani Bible
export { CODEX_PROJECT_RULES }
import { CODEX_OUTWARD_RULE, CODEX_OUTWARD_CARD_NOTE, CODEX_REFUSALS_RULE } from '../shared/bible/safety' // words: the Evani Bible
export { CODEX_OUTWARD_RULE, CODEX_OUTWARD_CARD_NOTE, CODEX_REFUSALS_RULE }
import { CODEX_DEVICES_RULE, CODEX_PATCH_RULE } from '../shared/bible/tools' // words: the Evani Bible
export { CODEX_DEVICES_RULE, CODEX_PATCH_RULE }
/** The limits of where a Codex worker's commands run: Codex's Windows sandbox (MXC), or none (the limits are its own to keep). */
/** The line a sandboxed Codex helper puts before every test, build or install (its own temp folder). */
export const codexTempSet = (projectPath: string): string => `$env:TEMP = ${psLiteral(codexTempDir(projectPath, 'win32'))}; $env:TMP = $env:TEMP;`

export function codexLimitsTexts(projectPath: string): { sandbox: string; free: string } {
  const tempSet = codexTempSet(projectPath)
  return {
    ...codexLimitsWords(tempSet)
  }
}

// The brief Codex gets is built from the Evani Bible's renderer (codexSharedTools.ts codexBrief, piece 6): its old
// hand-built list of rules retired with T13d.

// ---- Never stopping processes by name (Codex's own command rules) ----
//
// On 2026-10-15 a helper's blanket "kill every node.exe" closed Evani.App and every project's
// work. Claude helpers are checked before each step (src/shared/appKillBlock.ts); a Codex run
// gets the same rule as Codex's own exec policy: <CODEX_HOME>/rules/evani-app-safety.rules,
// written before each run (workerAccount.ts). Codex refuses a matching command, also inside a
// PowerShell sequence, with "rejected: <justification>".
//
// Codex rules match a command's first words exactly (case and order count), so each one lists
// the spellings: taskkill /IM with /F and /T in either order, /FI "IMAGENAME eq ...",
// Stop-Process (and its kill / spps aliases) -Name, pkill and killall, and wmic process where
// name=... (which also refuses a wmic read of those names: Get-Process reads them). Pipelines
// (Get-Process node | Stop-Process) and kills inside scripts aren't prefixes, so Codex can't
// refuse them: the engine's own name (evani-node.exe) and its self-heal cover those.

import { STOP_BY_PID } from '../shared/bible/safety' // words: the Evani Bible
import { CODEX_CHECK_LINE, CODEX_REPORT_LINE, CODEX_TOOLS_LEAD, codexIdentity, codexLimitsWords, codexQQLine, codexRunsOn, codexStopByName, codexTaskLine } from '../shared/bible/codex' // words: the Evani Bible
export { STOP_BY_PID }
export const CODEX_SAFETY_RULES_FILE = 'evani-app-safety.rules'
const STOP_BY_NAME_REASON = `Evani.App: ${STOP_BY_PID} Other projects and Evani.App itself use these programs.`

const title = (w: string) => w.replace(/[a-z]/i, (c) => c.toUpperCase())
// The spellings a Windows command word is typed in: as written, lower, UPPER and Title case.
function cases(words: readonly string[]): string[] {
  const out = new Set<string>()
  for (const w of words) for (const v of [w, w.toLowerCase(), w.toUpperCase(), title(w.toLowerCase())]) out.add(v)
  return [...out]
}

// A shared name as typed: node, node.exe, node*, in each case.
function nameForms(names: readonly string[]): string[] {
  return cases(names.flatMap((n) => [n, `${n}.exe`, `${n}*`]))
}

const starlark = (v: string) => JSON.stringify(v)
function rule(pattern: string[][]): string {
  return [
    'prefix_rule(',
    `    pattern = [${pattern.map((alts) => (alts.length === 1 ? starlark(alts[0]) : `[${alts.map(starlark).join(', ')}]`)).join(', ')}],`,
    '    decision = "forbidden",',
    `    justification = ${starlark(STOP_BY_NAME_REASON)},`,
    ')'
  ].join('\n')
}

// The rules file's text. `names`: the shared names (tests pass a harmless one for a live check).
export function codexSafetyRules(names: readonly string[] = SHARED_PROCESS_NAMES): string {
  const N = nameForms(names)
  const plain = cases(names.flatMap((n) => [n, `${n}.exe`]))
  const taskkill = cases(['taskkill', 'taskkill.exe'])
  const tkOpt = cases(['/F', '/T', '-F', '-T'])
  const im = cases(['/IM', '-IM'])
  const fi = cases(['/FI', '-FI'])
  const filters = plain.flatMap((n) => ['IMAGENAME eq', 'imagename eq', 'ImageName eq', 'IMAGENAME EQ'].map((f) => `${f} ${n}`))
  const stop = cases(['Stop-Process', 'kill', 'spps'])
  const nameFlag = cases(['-Name', '-ProcessName', '-n', '-na', '-nam'])
  const stopOpt = cases(['-Force', '-PassThru', '-f'])
  const pkill = ['pkill', 'killall']
  const pkOpt = ['-f', '-9', '-15', '-x', '-i', '-e', '-KILL', '-TERM', '-SIGKILL', '-SIGTERM', '-s', '-u']
  const pkNames = [...new Set(names.flatMap((n) => [n, `${n}.exe`]))]
  const wmic = cases(['wmic', 'wmic.exe'])
  const where = plain.flatMap((n) => cases(['name']).flatMap((k) => [`${k}='${n}'`, `${k}="${n}"`, `${k}=${n}`, `(${k}='${n}')`, `${k} = '${n}'`]))
  const rules = [
    [taskkill, im, N],
    [taskkill, tkOpt, im, N],
    [taskkill, tkOpt, tkOpt, im, N],
    [taskkill, fi, filters],
    [taskkill, tkOpt, fi, filters],
    [taskkill, tkOpt, tkOpt, fi, filters],
    [stop, nameFlag, N],
    [stop, stopOpt, nameFlag, N],
    [stop, stopOpt, stopOpt, nameFlag, N],
    [pkill, pkNames],
    [pkill, pkOpt, pkNames],
    [pkill, pkOpt, pkOpt, pkNames],
    [wmic, cases(['process']), cases(['where']), where]
  ]
  return [
    '# Evani.App: never stop processes by program name (written by Evani.App before each worker run;',
    '# changes here are replaced). Stop only processes you started, by PID.',
    '',
    ...rules.map(rule),
    ''
  ].join('\n')
}

// ---- Reading what it does (codex exec --json: one JSON event per line) ----

export interface CodexRunState {
  threadId?: string
  lastMessage: string
  steps: number
  files: string[]
  failed?: string
  usage?: { input: number; cached: number; output: number }
  turns: number
}

export const newCodexRunState = (): CodexRunState => ({ lastMessage: '', steps: 0, files: [], turns: 0 })

const short = (s: unknown, n = 120) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

// Codex's notice that a run's hooks were taken without its trust review (the guard's own hooks,
// given on the command line with --dangerously-bypass-hook-trust: codexGuardCore.ts). Not a failure.
export const isHookTrustNotice = (message: unknown): boolean => /^\W*--dangerously-bypass-hook-trust\b/.test(String(message ?? '').trim())

// Apply one event; returns what it's doing now (for Threads), when that changed.
export function applyCodexEvent(state: CodexRunState, ev: any): { now?: string; files?: string[] } | null {
  if (!ev || typeof ev !== 'object') return null
  switch (ev.type) {
    case 'thread.started':
      if (typeof ev.thread_id === 'string') state.threadId = ev.thread_id
      return { now: 'Codex started' }
    case 'turn.completed': {
      state.turns++
      const u = ev.usage
      if (u && typeof u === 'object') {
        state.usage = {
          input: (state.usage?.input ?? 0) + (Number(u.input_tokens) || 0),
          cached: (state.usage?.cached ?? 0) + (Number(u.cached_input_tokens) || 0),
          output: (state.usage?.output ?? 0) + (Number(u.output_tokens) || 0)
        }
      }
      return null
    }
    case 'turn.failed':
      state.failed = short(ev.error?.message ?? 'Codex stopped with an error', 300)
      return null
    case 'error':
      if (isHookTrustNotice(ev.message)) return null
      state.failed = short(ev.message ?? 'Codex reported an error', 300)
      return null
    case 'item.started':
    case 'item.completed': {
      const item = ev.item ?? {}
      const done = ev.type === 'item.completed'
      if (item.type === 'agent_message' && done && typeof item.text === 'string' && item.text.trim()) {
        state.lastMessage = item.text.trim()
        return null
      }
      if (item.type === 'command_execution' && !done) {
        state.steps++
        return { now: `Running ${short(item.command, 100)}` }
      }
      if (item.type === 'file_change' && done && Array.isArray(item.changes)) {
        const paths = item.changes.map((c: any) => String(c?.path ?? '')).filter(Boolean)
        state.steps++
        state.files = [...new Set([...state.files, ...paths])].slice(-200)
        return { now: `Editing ${short(paths.map((p: string) => p.split(/[\\/]/).pop()).join(', '), 100)}`, files: paths }
      }
      if (item.type === 'mcp_tool_call' && !done) {
        state.steps++
        return { now: `Using ${short(item.tool ?? item.server ?? 'a tool', 60)}` }
      }
      if (item.type === 'web_search' && !done) {
        state.steps++
        return { now: `Searching ${short(item.query, 80)}` }
      }
      if (item.type === 'error' && done && item.message && !isHookTrustNotice(item.message)) state.failed = short(item.message, 300)
      return null
    }
    default:
      return null
  }
}

export interface CodexRunResult extends CodexRunState {
  exitCode: number | null
  stopped: boolean
}

export interface CodexRunDeps {
  start: () => ChildProcess // `codex exec …` (tests: a fake)
  stopOversized?: () => void
  input: string // the brief, written to stdin
  onStep?: (step: { now?: string; files?: string[] }) => void
  onStarted?: (child: ChildProcess) => void
  // Every event as it comes (the guard's watch: codexGuardCore.ts createCodexGuardWatch).
  onEvent?: (ev: any) => void
}

// Run it to the end. Never throws: a failure is in `failed`.
export function runCodexExec(d: CodexRunDeps): Promise<CodexRunResult> {
  const state = newCodexRunState()
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = d.start()
    } catch (e) {
      resolve({ ...state, failed: `Couldn’t start Codex: ${(e as Error).message}`, exitCode: null, stopped: false })
      return
    }
    d.onStarted?.(child)
    let buf = ''
    let errTail = ''
    let settled = false
    const decoder = new StringDecoder('utf8')
    const maxFrame = 32 * 1024 * 1024
    const overflow = () => {
      settled = true
      buf = ''
      try {
        if (d.stopOversized) d.stopOversized()
        else child.kill()
      } catch { /* the process may already be gone */ }
      resolve({ ...state, failed: 'Codex exceeded the output limit for one event. Check this run before retrying.', exitCode: null, stopped: false })
    }
    const handle = (line: string) => {
      const t = line.trim()
      if (!t || t[0] !== '{') return
      let ev: any
      try {
        ev = JSON.parse(t)
      } catch {
        return
      }
      try {
        d.onEvent?.(ev)
      } catch {
        // A watcher's problem never stops reading the run.
      }
      const step = applyCodexEvent(state, ev)
      if (step) d.onStep?.(step)
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      buf += decoder.write(chunk)
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        if (i > maxFrame) return overflow()
        handle(buf.slice(0, i))
        buf = buf.slice(i + 1)
      }
      if (buf.length > maxFrame) overflow()
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      errTail = (errTail + chunk.toString('utf8')).slice(-2000)
    })
    const done = (exitCode: number | null, signal: string | null, startError?: string) => {
      if (settled) return
      settled = true
      buf += decoder.end()
      if (buf.trim()) handle(buf)
      const stopped = !startError && exitCode === null && !!signal
      let failed = state.failed
      if (startError) failed = `Couldn’t start Codex: ${startError}`
      else if (!failed && exitCode !== 0 && !stopped) {
        const last = errTail.trim().split('\n').filter(Boolean).pop() ?? ''
        // Its own text only when it can't hold a link or a token-looking string.
        failed = last && !/https?:\/\/|[A-Za-z0-9_-]{32,}/.test(last) ? `Codex stopped: ${short(last, 200)}` : `Codex stopped (exit ${exitCode})`
      }
      resolve({ ...state, ...(failed ? { failed } : {}), exitCode, stopped })
    }
    child.on('error', (e) => done(null, null, e.message))
    child.on('close', (code, signal) => done(code, signal))
    child.stdin?.on?.('error', () => {}) // it closed first: a broken pipe is no crash (close says what happened)
    try {
      child.stdin?.end(d.input)
    } catch {
      // It ended before reading; 'close' reports it.
    }
  })
}
