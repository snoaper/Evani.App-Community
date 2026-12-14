// The per-process Launch Pad capability. Only the authenticated worker endpoint can call it.
// Inputs never become a shell line. The one-run grant supplies the replacement (ASK-26).
import { releaseBranchOf, releaseFolderKey, releaseGrantNote, RELEASE_PASS_VARS, type ReleaseTarget } from '../shared/launchPadGrant'
import { isAstraModel } from '../shared/providers'
import type { ReleaseBashGrant } from './launchPadGrantCore'
import type { ReleaseBash } from './deviceMcpHttpCore'
import { cleanSystemEnv, toolsUnchanged, trustedPathDirs, type TrustedTools } from './launchPadToolsCore'
import { gitRead, type PushResult } from './launchPadGitCore'
import { runBoundedHere } from './boundedRunCore'
import { runChain, type ChainCheck, type ChainStep } from './gateChainCore'

export function supportsLaunchPadCodexBash(model: string, platform = process.platform): boolean {
  return platform === 'win32' && (isAstraModel(model) || model.toLowerCase() === 'gpt-6.2-sol')
}

// A publish ask is only one of the answers. A later safety-list ask must not be hidden by it.
export async function releaseChecksPass(checks: ChainCheck[], step: ChainStep, signal: AbortSignal): Promise<boolean> {
  for (const check of checks) {
    if (signal.aborted) return false
    const answer = await runChain([check], step, { signal })
    if (answer.updatedInput || answer.decision === 'deny' || (answer.decision === 'ask' && answer.by !== 'publishLive')) return false
  }
  return !signal.aborted
}

// Cross-check the caller's checkout against the trusted project's own worktree registration and HEAD.
export function releaseHead(projectPath: string, folder: string, version: string): string | null {
  const branch = 'refs/heads/' + releaseBranchOf(version)
  const entries = gitRead(projectPath, ['worktree', 'list', '--porcelain', '-z'])
  const entry = entries?.split('\0\0').find(e => e.startsWith('worktree ') && releaseFolderKey(e.split('\0')[0].slice(9)) === folder)
  const [, head, ref] = entry?.split('\0') ?? []
  if (ref !== 'branch ' + branch || !/^HEAD (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return null
  return gitRead(folder, ['symbolic-ref', '--quiet', 'HEAD']) === branch && gitRead(folder, ['rev-parse', '--verify', 'HEAD']) === head.slice(5) ? head.slice(5) : null
}

// The signed Git for Windows bash is already part of TrustedTools. Never look for bash on PATH,
// import startup files, or forward any MCP, hook or account credentials. Avoid exposing child output.
export async function runReleaseBash(tools: TrustedTools, workerEnv: NodeJS.ProcessEnv, folder: string, line: string, signal: AbortSignal) {
  const bash = tools.gitRoot + '/usr/bin/bash.exe'
  if (!tools.stamps[bash] || !toolsUnchanged(tools)) return false
  const env = cleanSystemEnv(process.env, trustedPathDirs(tools), tools.systemRoot.replace(/\//g, '\\'))
  for (const key of RELEASE_PASS_VARS) if (workerEnv[key] !== undefined) env[key] = workerEnv[key]
  const r = await runBoundedHere(bash, ['--noprofile', '--norc', '-p', '-o', 'pipefail', '-c', line], {
    cwd: folder, env, signal, timeoutMs: 2 * 60 * 60_000
  })
  return r.code === 0 && !r.cancelled && !r.timedOut && !r.tooLong
}

interface ReleaseHost {
  stopped: AbortSignal
  active(): boolean
  guard(command: string, signal: AbortSignal): Promise<boolean>
  head(folder: string, version: string): string | null
  bash(folder: string, line: string, signal: AbortSignal): Promise<boolean>
  mac(target: ReleaseTarget, signal: AbortSignal): Promise<string | null>
  push(target: ReleaseTarget, signal: AbortSignal, beforePush: (sha: string) => boolean): Promise<PushResult>
  notice(text: string, error?: boolean): void
  completed(command: string): void
}

export function releaseBashFor(grant: ReleaseBashGrant, host: ReleaseHost): ReleaseBash {
  const pending = new Set<string>()
  let checkout: string | undefined
  let releaseCommit: string | undefined
  const live = () => !host.stopped.aborted && !grant.signal.aborted && grant.live() && host.active()
  const result = (text: string, ok = false) => ({ content: [{ type: 'text' as const, text }], isError: !ok })
  const failed = (message: string) => {
    grant.fail()
    host.notice(message, true)
    return result(message)
  }
  return {
    projectId: grant.projectId, runId: grant.runId,
    live,
    async run(command, request) {
      const signal = AbortSignal.any([request, grant.signal, host.stopped])
      if (signal.aborted || !live() || command !== command.trim()) return result('The release step is unavailable or malformed.')
      const first = grant.check(command)
      if (!first.allowed) return result(first.why)
      if (pending.has(first.operation)) return result('This operation is already running.')
      pending.add(first.operation)
      try {
        const folder = releaseFolderKey(first.folder)
        if (!folder || (checkout && folder !== checkout)) return result('Wrong release checkout.')
        const sha = host.head(folder, first.version)
        if (!sha || (releaseCommit && sha !== releaseCommit)) return result('The expected release commit is not checked out there.')
        const current = () => !signal.aborted && live() && (!checkout || checkout === folder) && (!releaseCommit || releaseCommit === sha) && host.head(folder, first.version) === sha
        if (!await host.guard(command, signal) || !current()) return result('Evani.App could not approve this Bash step.')
        if (first.macCheck && await host.mac({ ...first.macCheck, folder }, signal) !== null) return failed('The Mac check failed. The Mac files were not published.')
        // Re-read the pinned scripts, origin, tool stamps and run after asynchronous checks.
        const checked = grant.check(command)
        if (!checked.allowed || !current() || checked.operation !== first.operation || checked.runLine !== first.runLine) return result('The release changed during checks.')
        const claim = () => {
          if (!current() || !grant.claim(checked.operation)) return false
          checkout = folder
          if (checked.push) releaseCommit = sha
          host.notice(releaseGrantNote(checked.version, checked.commands))
          return true
        }
        let ok = false
        let tampered = false
        if (checked.push) {
          const pushed = await host.push(checked.push, signal, id => id === sha && grant.check(command).allowed && claim())
          tampered = !!pushed.tampered
          ok = pushed.ok && !pushed.tampered && pushed.sha === sha
        } else if (checked.runLine && claim()) {
          ok = await host.bash(folder, checked.runLine, signal)
        }
        ok = ok && current()
        const text = 'Launch Pad release ' + checked.version + ' · ' + checked.operation + (ok ? ' passed at ' + sha + '.' : ' failed or stopped. Do not repeat this operation.')
        if (!ok) return failed(text + (tampered ? ' Evani.App could not confirm the push destination. Treat it as not pushed and tell the owner.' : ''))
        host.notice(text)
        host.completed(command)
        return result(text, true)
      } catch {
        return failed('Launch Pad could not complete its protected Bash step.')
      } finally {
        pending.delete(first.operation)
      }
    }
  }
}
