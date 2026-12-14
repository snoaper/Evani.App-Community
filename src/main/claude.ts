// Finding and launching the `claude` CLI.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { printSettingsWithModels, withSettingsFile } from '../shared/claudeAllowedModels'
import { getState } from './store'
import { DEFAULT_ACCOUNT, accountOf, applyAccountEnv } from './accountDirs'
import { fullAccessOn } from '../shared/fullAccess'
import { killTree } from './killTree'
import { pauseGate } from './pauseGateCore'
import { bundledClaude } from './procOwner'
import { isDesktopApp } from './cliOnly'
import { providerSessionFor, providerViews } from './modelProviderTool'
import { evaniCloudConnections } from './evaniCloudConnection'
import { withProviderEnv, providerCapabilities } from '../shared/modelProviders'
import { helperRefusal, providerHelperArgs } from '../shared/ownModel'
import { accountModelToggles, currentToggles, modelAllowed, modelEffortOn, enforceChoice, requireModelAllowed } from '../shared/modelToggles'
import { applySearchSkips } from './searchSkipsCore'
import { earlySwitchOn } from './earlySwitches'
import { findCli } from './cliPathLive'

const isWindows = process.platform === 'win32'

// Apps opened from the macOS Finder don't get the PATH from your shell profile,
// so `claude` and `git` wouldn't be found. Ask a login shell for the real PATH once.
export function fixPathOnMac(): void {
  if (process.platform !== 'darwin') return
  try {
    const shell = process.env.SHELL || '/bin/zsh'
    const out = execSync(`${shell} -l -c 'printf %s "$PATH"'`, { encoding: 'utf8', timeout: 5000, windowsHide: true })
    if (out.trim()) process.env.PATH = out.trim()
  } catch {
    // Keep the PATH we have.
  }
}

export function findOnPath(name: string): string | null {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  // Common install locations, in case they're not on PATH.
  dirs.push(path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local'))
  if (!isWindows) dirs.push('/opt/homebrew/bin', '/usr/local/bin')

  const extensions = isWindows ? ['.exe', '.cmd', '.bat'] : ['']
  for (const dir of dirs) {
    for (const ext of extensions) {
      const full = path.join(dir, name + ext)
      try {
        // Only the CLIs (cliOnlyCore.ts): a `claude` or `codex` inside a desktop app's folders is skipped.
        if (fs.statSync(full).isFile() && !((name === 'claude' || name === 'codex') && isDesktopApp(full))) return full
      } catch {
        // Not here.
      }
    }
  }
  return null
}

// Where Claude Code is, by absolute path (null: not on this computer): on the PATH or in its usual
// install folders (cliPathCore.ts), so it is found even when this process's PATH is stale; when there
// are several copies, the newest (the owner's choice, 2026-11-14).
export function findClaude(): string | null {
  return findCli('claude') || findOnPath('claude')
}

// The program Evani.App runs as `claude`: the one saved in Settings, else findClaude.
export function claudeProgram(): string | null {
  return getState().settings.claudePath.trim() || findClaude()
}

// The program and arguments to run `claude <args>`.
export function claudeCommand(args: string[]): { file: string; args: string[] } {
  const file = claudeProgram() || 'claude'
  // An npm-installed claude on Windows is a .cmd script, which has to run through cmd.exe.
  if (isWindows && /\.(cmd|bat)$/i.test(file)) {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', file, ...args] }
  }
  return { file, args }
}

// Whether `claude` runs through cmd.exe (an npm-installed .cmd), which mangles
// arguments containing double quotes, such as inline JSON.
export function claudeRunsThroughShell(): boolean {
  return claudeCommand([]).file !== (claudeProgram() || 'claude') // see claudeCommand
}

// The environment every `claude` process gets. `account`: the Claude account
// it runs as (its CLAUDE_CONFIG_DIR, see accountDirs.ts); Account 1 if left out.
// For a project, pass accountOf(project).
export function claudeEnv(account?: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  // If this app was started from inside a Claude Code session, that session's
  // private variables are in our environment. Drop them so each chat starts clean.
  if (env.CLAUDECODE) {
    for (const key of Object.keys(env)) {
      if (key === 'CLAUDECODE' || (key.startsWith('CLAUDE_') && key !== 'CLAUDE_CONFIG_DIR')) delete env[key]
    }
  }
  env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS = '1'
  // Full computer access (src/shared/fullAccess.ts): make sure the PowerShell tool is on (Windows only:
  // a Mac has no Windows PowerShell). Claude Code's own safety checks (e.g. its block on deleting through Command Prompt) stay.
  if (isWindows && fullAccessOn(getState().settings)) env.CLAUDE_CODE_USE_POWERSHELL_TOOL = '1'
  // Glob skips git-ignored folders as Grep does, so a search of a project with big test copies or
  // build output answers instead of timing out (N2, searchSkipsCore.ts; switch tools.searchSkips).
  applySearchSkips(env, earlySwitchOn('tools.searchSkips'))
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  return applyAccountEnv(env, account)
}

// The account of the project a folder belongs to (the innermost project that
// contains it), else Account 1. So `claude` run in a project's folder always
// uses that project's account.
export function accountForFolder(folder: string): string {
  const norm = (p: string) => (process.platform === 'linux' ? path.resolve(p) : path.resolve(p).toLowerCase())
  const target = norm(folder)
  let best: { length: number; account: string } | null = null
  for (const p of getState().projects) {
    const root = norm(p.path)
    if ((target === root || target.startsWith(root + path.sep)) && (!best || root.length > best.length)) best = { length: root.length, account: accountOf(p) }
  }
  return best?.account ?? DEFAULT_ACCOUNT
}

// The project a folder belongs to (the innermost one), if any.
export function projectForFolder(folder: string): string | null {
  const norm = (p: string) => (process.platform === 'linux' ? path.resolve(p) : path.resolve(p).toLowerCase())
  const target = norm(folder)
  let best: { length: number; id: string } | null = null
  for (const p of getState().projects) {
    const root = norm(p.path)
    if ((target === root || target.startsWith(root + path.sep)) && (!best || root.length > best.length)) best = { length: root.length, id: p.id }
  }
  return best?.id ?? null
}

// Run `claude <args>` to completion (used for `claude mcp ...` and `claude -p`).
// `input` is sent on stdin, e.g. the prompt for `claude -p`. It runs as the
// account of the project `cwd` is in, unless `account` says otherwise.
// Past `timeoutMs` the whole process tree is ended, not just `claude` itself:
// `claude mcp ...` starts the MCP servers it checks, and they'd be left running.
// A model run (`-p`) asks the pause gate first: while Restart & update is pausing, none
// starts (a plain refusal instead), and one already going is waited for, never cut off
// (pauseGateCore.ts). `duringPause`: part of the update itself (its summary), so it goes.
// A model run for a project on a model of its own (Project.chatProvider; `projectId`, else the
// project `cwd` is in) runs on that model, never on Claude (ownModelHelper). `images`: the input
// carries a picture. Evani.App's own update summary (`duringPause`) isn't a project's: it stays as it is.
export async function runClaude(
  args: string[],
  cwd: string,
  timeoutMs = 120_000,
  input?: string,
  account?: string,
  o: { duringPause?: boolean; projectId?: string; images?: boolean; userModel?: string; route?: import('../shared/promptEngineerRoute').EngineerRoute; validate?: () => void; signal?: AbortSignal } = {}
): Promise<string> {
  const model = args.includes('-p') || args.includes('--print')
  const projectId = o.projectId ?? projectForFolder(cwd)
  if (model && !o.duringPause && (!o.route || o.route.engine === 'own')) {
    if (o.signal?.aborted) throw new Error('It was stopped.')
    const provider = o.route?.account || (projectId ? getState().projects.find((p) => p.id === projectId)?.chatProvider : undefined)
    const cloud = evaniCloudConnections()
    if (provider && cloud?.has(provider)) await cloud.prepare(provider, o.route?.model || o.userModel || (projectId ? getState().projects.find(p => p.id === projectId)?.chatProviderModel : undefined))
    if (o.signal?.aborted) throw new Error('It was stopped.')
  }
  const own = model && !o.duringPause && (!o.route || o.route.engine === 'own') ? ownModelHelper(projectId, args, account ?? accountForFolder(cwd), { images: o.images, route: o.route, userModel: o.userModel }) : null
  if (o.route?.engine === 'own' && !own) return Promise.reject(new Error('The selected prompt-engineer provider is unavailable.'))
  if (own && 'error' in own) return Promise.reject(new Error(own.error))
  if (model && !own) {
    args = [...args]
    const at = args.indexOf('--model')
    if (at >= 0 && args[at + 1]) {
      try {
        if (o.route) {
          requireModelAllowed(o.route.model, o.userModel === o.route.model)
          args[at + 1] = o.route.model
        } else args[at + 1] = enforceChoice(args[at + 1], undefined, o.userModel === args[at + 1]).model
      }
      catch (e) { return Promise.reject(e) }
    }
    // The models that are on in Settings, the one asked for included, so an account's own
    // availableModels can't quietly swap it for another (claudeAllowedModels.ts, REPO-20).
    try {
      const text = printSettingsWithModels(args, (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return null } })
      if (text) args = withSettingsFile(args, launchSettingsFile(text))
    } catch {
      // Can't write it: the call still runs, as before.
    }
  }
  const run = async () => {
    if (o.signal?.aborted) throw new Error('It was stopped.')
    o.validate?.()
    return own ? runCommand(own.file, own.args, own.env, cwd, timeoutMs, input, o.signal) : runClaudeNow(args, cwd, timeoutMs, input, account, o.signal)
  }
  if (!model || o.duringPause) return run()
  const gate = pauseGate.ask('helper', { projectId })
  if (!gate.go) return Promise.reject(new Error(`${gate.why} Try again once Evani.App is back.`))
  const busy = pauseGate.track('helper', 'a one-shot Claude run', projectId)
  return run().finally(() => busy.end())
}

// A helper (`claude -p`) for a project on a model of its own (src/shared/ownModel.ts): the bundled
// engine (or the Claude command you set in Settings) pointed at that provider, with its model in
// every slot and every Claude sign-in variable stripped (withProviderEnv). null: the project runs
// on Claude, so nothing changes. { error }: it can't run there right now, in plain words; never Claude instead.
export function ownModelHelper(
  projectId: string | null,
  args: string[],
  account: string,
  needs: { images?: boolean; route?: import('../shared/promptEngineerRoute').EngineerRoute; userModel?: string } = {}
): { file: string; args: string[]; env: Record<string, string> } | { error: string } | null {
  const p = projectId ? getState().projects.find((x) => x.id === projectId) : undefined
  const provider = needs.route?.account || p?.chatProvider
  if (!provider) return null
  const view = providerViews().find((v) => v.id === provider || v.aliases?.includes(provider))
  const name = view?.name ?? 'your own model'
  const s = providerSessionFor(provider, needs.route?.model || p?.chatProviderModel)
  if ('error' in s) return { error: helperRefusal(name, s.error) }
  const policy = accountModelToggles(currentToggles(), view?.modelModes, view?.disabledModelEfforts)
  if (!modelAllowed(s.model, needs.userModel === s.model, policy)) return { error: `${s.model} is unavailable for this account in Settings > Chat & agents > Models.` }
  const cloudDefault = s.env.VIBEDECK_CLOUD_PROXY === '1' && s.env.VIBEDECK_CLOUD_EFFORT_POLICY !== 'none' ? s.env.VIBEDECK_CLOUD_DEFAULT_EFFORT : undefined
  if (cloudDefault && !s.env.VIBEDECK_CLOUD_ALLOWED_EFFORTS?.split(',').includes(cloudDefault)) return { error: 'This cloud helper’s default effort is not admitted.' }
  const effort = needs.route?.effort ?? cloudDefault
  if (effort && (!modelEffortOn(policy, s.model, effort) || !view?.modelEfforts?.[s.model]?.includes(effort))) return { error: `${effort} effort is unavailable for ${s.model} on this account.` }
  if (needs.images && view && !providerCapabilities(view, s.model).images) return { error: helperRefusal(s.name, 'it can’t take pictures, and this needs one.') }
  const a = providerHelperArgs(args, s.model)
  if (effort && view?.modelEfforts?.[s.model]?.includes(effort)) a.push('--effort', effort)
  const bundled = getState().settings.claudePath.trim() ? null : bundledClaude()
  const cmd = bundled ? { file: bundled, args: a } : claudeCommand(a)
  return { ...cmd, env: withProviderEnv(claudeEnv(account), s.env) }
}

// A `claude -p` launch's settings, saved under the temp folder by their contents (so repeats reuse one file).
function launchSettingsFile(text: string): string {
  const dir = path.join(os.tmpdir(), 'evani-claude-settings')
  const file = path.join(dir, `${createHash('sha256').update(text).digest('hex').slice(0, 16)}.json`)
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, text)
    fs.renameSync(tmp, file)
  }
  return file
}

function runClaudeNow(args: string[], cwd: string, timeoutMs: number, input?: string, account?: string, signal?: AbortSignal): Promise<string> {
  const cmd = claudeCommand(args)
  return runCommand(cmd.file, cmd.args, claudeEnv(account ?? accountForFolder(cwd)), cwd, timeoutMs, input, signal)
}

function runCommand(file: string, args: string[], env: Record<string, string>, cwd: string, timeoutMs: number, input?: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('It was stopped.')); return }
    let timedOut = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const child = execFile(file, args, { cwd, env, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      cleanup()
      if (timedOut) return
      if (error) reject(new Error((stderr || stdout || error.message).trim()))
      else resolve(stdout)
    })
    const stop = (reason: string) => {
      if (timedOut) return
      timedOut = true
      cleanup()
      // The tree first (while `claude` is still there to find its children by),
      // then `claude` itself in case taskkill couldn't.
      void Promise.resolve().then(() => killTree(child.pid)).catch(() => {}).then(() => {
        try {
          child.kill()
        } catch {
          // Gone.
        }
      })
      reject(new Error(reason))
    }
    const onAbort = () => stop('It was stopped.')
    const timer = setTimeout(() => stop(`Claude Code didn't finish within ${Math.round(timeoutMs / 1000)} seconds, so it was stopped.`), timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    // It can exit before reading all its input: a broken pipe is no crash (its exit says what happened).
    child.stdin?.on('error', () => {})
    child.stdin?.end(input ?? '')
  })
}
