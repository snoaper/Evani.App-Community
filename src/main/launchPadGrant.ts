// The one-run release grant in the running app (the rules: launchPadGrantCore.ts; the steps: src/shared/launchPadGrant.ts;
// ASK-26). One store, in memory only, read from the project's own run records.
//
// issueLaunchPadReleaseGrant is called from one place only: Launch Pad's Start press (launchPad.ts, which hands it to
// launchPadCore.ts start). tests/launchPadGrant.test.mjs fails if any other file names it. Every Allow card asks
// launchPadReleaseStep (chat.ts makeAskTool) before it is shown. Every change of a project's threads (and every run's
// end) sweeps the grant, so it ends the moment its run ends (the first review's M3), not at the next card; the store's
// own backstop (launchPadGrantCore.ts) catches an end that was never announced. Its looks at a release folder (git's
// own read-only answers) are launchPadGitCore.ts.
//
// The programs (the fourth review's MF1 and S2): every git read, the push, the Mac check and every covered release
// command use only Git for Windows and Node.js from their machine-wide install folders, with their signatures checked
// (launchPadToolsCore.ts findTrustedTools), found once soon after start and checked again (size and times) before each
// use. Until they are found, nothing is read and nothing is covered: the steps show their cards.

import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { getActivity, onActivityChange, onRunEnded } from './activity'
import { createLaunchPadGrants, type GrantAnswer, type GrantState, type LaunchPadGrants, type OwnerPress } from './launchPadGrantCore'
import { gitRead, isPrivateOriginIn, pinMainOf, pushConfigRiskIn, pushReleaseBranch, releaseScriptsRiskIn, useTrustedGit, type PushOptions, type PushResult } from './launchPadGitCore'
import { releaseBashFor, releaseHead, runReleaseBash } from './launchPadBashCore'
import { runMacCheckIn } from './launchPadMacCore'
import { cleanSystemEnv, findTrustedTools, toolsUnchanged, trustedPathDirs, type TrustedTools } from './launchPadToolsCore'
import { releaseFolderKey, releaseFolderShapeOk, type ReleaseTarget, type RunTools } from '../shared/launchPadGrant'

// ---- The trusted programs ----

let tools: TrustedTools | null = null
let toolsWhy = 'Evani.App is still checking Git for Windows and Node.js'
let finding: Promise<TrustedTools | null> | null = null
useTrustedGit(null) // nothing is read before the trusted git is known

/** Finds (or re-checks) the trusted programs. Never throws; null with toolsWhy when they can't be trusted. */
function refreshTools(): Promise<TrustedTools | null> {
  if (finding) return finding
  finding = findTrustedTools()
    .then((t) => {
      if ('why' in t) {
        tools = null
        toolsWhy = t.why
        useTrustedGit(null)
        console.log(`Launch Pad release: ${t.why}.`)
        return null
      }
      tools = t
      useTrustedGit(t.git)
      return t
    })
    .catch((e) => {
      tools = null
      toolsWhy = `Git and Node couldn’t be checked (${e instanceof Error ? e.message : String(e)})`
      useTrustedGit(null)
      return null
    })
    .finally(() => {
      finding = null
    })
  return finding
}
// Soon after start, off the start's own path (one hidden PowerShell, a second or two).
setTimeout(() => void refreshTools(), 4000).unref?.()

/** The trusted programs now, when they are still the ones checked; otherwise a fresh check starts and null. */
function currentTools(): TrustedTools | null {
  if (tools && toolsUnchanged(tools)) return tools
  if (tools) {
    tools = null
    toolsWhy = 'Git for Windows or Node.js changed since Evani.App checked them'
    useTrustedGit(null)
  }
  void refreshTools()
  return null
}
async function toolsNow(): Promise<TrustedTools | null> {
  return currentTools() ?? (await refreshTools())
}

// What a covered release command's own line is built from (src/shared/launchPadGrant.ts releaseRunLine).
function runToolsOf(t: TrustedTools): RunTools {
  const systemEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(cleanSystemEnv(process.env, [], t.systemRoot.replace(/\//g, '\\')))) if (typeof v === 'string' && k !== 'PATH') systemEnv[k] = v
  return { env: t.env, node: t.node, tail: t.tail, head: t.head, pathDirs: [...trustedPathDirs(t), `${t.systemRoot}/System32/WindowsPowerShell/v1.0`], systemEnv }
}

// This checkout's Evani.App work folder (scripts/devWork.mjs devWorkRoot, the same formula): its worktrees may run a release.
function workRootOf(projectPath: string): string {
  const repo = path.resolve(projectPath)
  const base = process.env.EVANI_DEV_WORK ? path.resolve(process.env.EVANI_DEV_WORK) : process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Evani.App-dev') : ''
  if (!base) return ''
  const id = `${path.basename(repo).replace(/[^A-Za-z0-9._-]+/g, '-') || 'repo'}-${crypto.createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 8)}`
  return path.join(base, id)
}

// The project's folder, or a worktree of exactly this repository (its common git folder is the project's .git and its
// top is that folder), in one of the places releases are made.
function isReleaseFolder(projectPath: string, folder: string): boolean {
  if (!releaseFolderShapeOk(folder, projectPath, workRootOf(projectPath))) return false
  const f = releaseFolderKey(folder)
  const proj = releaseFolderKey(projectPath)
  if (!f || !proj) return false
  if (f === proj) return true
  const out = gitRead(f, ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'])
  const [common, top] = (out ?? '').split(/\r?\n/)
  return releaseFolderKey(common ?? '') === `${proj}/.git` && releaseFolderKey(top ?? '') === f
}

let store: LaunchPadGrants | null = null
function grants(): LaunchPadGrants {
  if (store) return store
  store = createLaunchPadGrants({
    now: Date.now,
    runs: (projectId) => getActivity(projectId).runs,
    log: (line) => console.log(line),
    isReleaseFolder,
    isPrivateOrigin: isPrivateOriginIn,
    pushConfigRisk: pushConfigRiskIn,
    releaseScriptsRisk: releaseScriptsRiskIn,
    pinMain: pinMainOf,
    tools: () => {
      const t = currentTools()
      return t ? runToolsOf(t) : null
    }
  })
  const s = store
  onActivityChange((projectId) => s.sweep(projectId), 'launch pad release grant')
  onRunEnded((projectId) => s.sweep(projectId))
  return s
}

/** Launch Pad's Start press only (see the top of this file). */
export function issueLaunchPadReleaseGrant(press: OwnerPress): boolean {
  return false // Community builds have no publishing privileges.
}

/** Ends the project's release grant now (the press's send failed). */
export function endLaunchPadReleaseGrant(projectId: string, why: string): void {
  grants().end(projectId, why)
}

/** The release grant's answer for one step's Allow card (chat.ts makeAskTool). */
export function launchPadReleaseStep(projectId: string, agentId: string | undefined, tool: string, input: unknown, projectPath: string): GrantAnswer {
  return grants().check(projectId, agentId, tool, input, projectPath)
}

/**
 * The covered push, made by Evani.App itself (chat.ts, once the grant allowed the step): from a clean copy in Evani.App's
 * own work folder that reads no git settings, by the trusted git, signing in with Git for Windows' own credential
 * manager, to the private copy's fixed address (launchPadGitCore.ts pushReleaseBranch). Never throws.
 */
export async function runLaunchPadReleasePush(t: ReleaseTarget, projectPath: string, guard?: Pick<PushOptions, 'signal' | 'beforePush'>): Promise<PushResult> {
  try {
    const trusted = await toolsNow()
    if (!trusted) return { ok: false, detail: `${toolsWhy}, so nothing was pushed` }
    const root = workRootOf(projectPath)
    return await pushReleaseBranch(t.folder, t.version, { tools: trusted, signal: guard?.signal, beforePush: guard?.beforePush, workRoot: root ? path.join(root, 'release-push') : path.join(os.tmpdir(), 'evani-release-push') })
  } catch (e) {
    return { ok: false, detail: `it couldn’t run (${e instanceof Error ? e.message : String(e)}), so nothing was pushed` }
  }
}

/**
 * Before a covered Mac publish: Evani.App runs the Mac check itself (launchPadMacCore.ts). Null: it passed just now on
 * exactly the Mac files there; otherwise why the step is refused. Never throws.
 */
export async function runLaunchPadMacCheck(t: ReleaseTarget, signal?: AbortSignal): Promise<string | null> {
  try {
    const trusted = await toolsNow()
    if (!trusted) return `${toolsWhy}, so Evani.App couldn’t run the Mac check itself and the Mac files weren’t published`
    // The trusted node, in an environment built from nothing (the Mac check reads only files).
    return await runMacCheckIn(t.folder, t.version, { signal, node: trusted.node, env: cleanSystemEnv(process.env, trustedPathDirs(trusted), trusted.systemRoot.replace(/\//g, '\\')) })
  } catch (e) {
    return `Evani.App’s own Mac check couldn’t run (${e instanceof Error ? e.message : String(e)}), so the Mac files weren’t published`
  }
}

/** Where the project's release grant stands (Launch Pad's status). */
export function launchPadReleaseGrantState(projectId: string): GrantState | null {
  return grants().state(projectId)
}

export function bindLaunchPadBash(projectId: string, runId: string, projectPath: string, env: NodeJS.ProcessEnv,
  host: Pick<Parameters<typeof releaseBashFor>[1], 'stopped' | 'active' | 'guard' | 'notice' | 'completed'>) {
  const grant = store?.bindBash(projectId, runId, projectPath)
  if (!grant) return null
  return releaseBashFor(grant, {
    ...host,
    head: (folder, version) => releaseHead(projectPath, folder, version),
    push: (target, signal, beforePush) => runLaunchPadReleasePush(target, projectPath, { signal, beforePush }),
    mac: runLaunchPadMacCheck,
    bash: async (folder, line, signal) => {
      const t = currentTools()
      return !!t && runReleaseBash(t, env, folder, line, signal)
    }
  })
}
