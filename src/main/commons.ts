// Evani.commons in the running app (the Electron-free part: commonsCore.ts; the contract: docs/evani-commons.md).
// Wires the desk to the Evani library client (the signed-in account), the card desk (source 'commons': only the
// owner's own click on Share uploads) and the tab's event channel; and says where the built-in tabs ship.

import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_TABS_DIR, COMMONS_TAB_ID } from '../shared/commons'
import { MY_ITEMS_HOME } from '../shared/commonsMine'
import { onAttentionAnswer, raiseAttention, settleAttention } from './askUserControl'
import { writeFileAtomicSync } from './atomicWriteCore'
import { createCommonsDesk, type CommonsDesk } from './commonsCore'
import { authorModelSeen, authorOfRecordCore, carryLine, reviewerModelSeen, reviewerOfRecordFrom, runRecordsOf, runSessionModel, type ReviewerProof, type RunRecordSources, type SessionSeen } from './commonsAttestCore'
import { sessionsWebCalls } from './commonsWebCallsCore'
import type { WebSeen } from '../shared/commonsResearch'
import { authorArg, createReviewSeen, lineUnsure, REVIEW_SEEN_ACTIONS, ROUND_ACTION, runLine, SEEN_ARG, type ReviewSeenDesk } from './commonsReviewSeenCore'
import { getActivity } from './activity'
import type { AgentRun } from '../shared/types'
import { workerSessionRecord } from './transcript'
import { recordCrash } from './crashReport'
import { createMyItems, type MyItems } from './commonsMineCore'
import { moveToTrash } from './trashCore'
import { commonsRegister, recordCommonsUse } from './commonsRegister'
import { createMyScenes, type MyScenes } from './commonsScenesCore'
import type { SceneDesk } from './commonsSceneDeskCore'
import { createCommonsCatalogue, type CommonsCatalogue } from './commonsLiveCore'
import { tabBundles } from './tabBundles'
import { evaniServerOrigin, getClient } from './evaniPlatform'
import { findProject, getState } from './store'
import { spawn } from 'node:child_process'
import os from 'node:os'
import { killTree, toolEnv } from './appStudioDev'
import { previewBuildTarget } from './buildStorageCore'
import { buildJobs, createCommonsLoad, trunkEnv, type CommonsLoad, type RunResult } from './commonsLoadCore'
import { endCommonsLoad, queueCommonsLoad } from './computerQueue'
import { libraryLook } from './evaniDevMaterialsCore'
import { librarySynced } from './evaniLibrary'
import { hiddenTabsFor, isTabShown } from '../shared/projectTabs'
import { devWorkDir } from '../../scripts/devWork.mjs'

// Where the built-in tabs are: the installed app's resources (package.mjs copies resources/builtin-tabs), then the
// source folder when Evani.App runs from it. The first that has a tab wins (customTabsCore.ts builtinRoots).
export function builtinTabRoots(): string[] {
  return [app.getAppPath(), path.join(__dirname, '..', '..')].map((root) => path.join(root, 'resources', BUILTIN_TABS_DIR))
}

let desk: CommonsDesk | null = null
let loader: CommonsLoad | null = null

// ---- Load in Evani.dev (commonsLoadCore.ts) ----
// Its commands: only cargo, git and trunk with the arguments commonsLoadCore.ts built and checked; never a shell. Hidden,
// below normal priority, its output kept (the last MB), stopped by its own PID (and its children) if it runs too long.
const RUN_OUT_MAX = 1024 * 1024
// `whole`: `env` is the command's whole environment, with nothing of Evani.App's added (the fly-around build's scrubbed one,
// commons/fly.ts flyBuildEnv); else it is added to Evani.App's own.
export function runTool(command: string, args: string[], o: { cwd: string; env?: Record<string, string>; whole?: boolean; timeoutMs: number }): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = ''
    let errText = ''
    let settled = false
    const done = (r: RunResult) => {
      if (settled) return
      settled = true
      clearTimeout(limit)
      resolve(r)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, { cwd: o.cwd, env: o.whole ? trunkEnv(o.env ?? {}, {}) : trunkEnv(toolEnv(), o.env ?? {}), windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return resolve({ code: null, stdout: '', stderr: '', error: `${command} didn’t start (${(e as Error).message})` })
    }
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Normal priority, then.
    }
    child.stdout?.on('data', (b: Buffer) => void (out = (out + b.toString('utf8')).slice(-RUN_OUT_MAX)))
    child.stderr?.on('data', (b: Buffer) => void (errText = (errText + b.toString('utf8')).slice(-RUN_OUT_MAX)))
    const limit = setTimeout(() => {
      void killTree(child.pid)
      done({ code: null, stdout: out, stderr: errText })
    }, o.timeoutMs)
    limit.unref?.()
    child.on('error', (e) => done({ code: null, stdout: out, stderr: errText, error: (e as NodeJS.ErrnoException).code === 'ENOENT' ? `${command} isn’t installed on this computer (or isn’t on the PATH)` : `${command} didn’t start (${e.message})` }))
    child.on('close', (code) => done({ code, stdout: out, stderr: errText }))
  })
}

// The Evani.dev tab's module, held once it has loaded (it hosts the tab, so it is up long before a click), so the click's
// first step is synchronous: the loading screen never waits on an import.
let evaniDevMod: typeof import('./evaniDev') | null = null
const evaniDevNow = () => evaniDevMod
void import('./evaniDev').then(
  (m) => (evaniDevMod = m),
  () => {}
)

// Projects on this PC that hold a packed round of an item: <project>/evani/commons/out/<item>@<style>-<hash12>/commons.json.
export function packageHolders(dirs: (string | undefined)[], item: string, style: string): { dir: string; package: string }[] {
  const prefix = `${item}@${style}-`
  const found: { dir: string; package: string }[] = []
  for (const dir of dirs) {
    if (!dir) continue
    try {
      for (const name of fs.readdirSync(path.join(dir, 'evani', 'commons', 'out'))) {
        if (name.startsWith(prefix) && /^[0-9a-f]{12}$/.test(name.slice(prefix.length)) && fs.existsSync(path.join(dir, 'evani', 'commons', 'out', name, 'commons.json'))) found.push({ dir, package: `evani/commons/out/${name}` })
      }
    } catch {
      // No packed rounds in this project.
    }
  }
  return found
}

function commonsLoad(): CommonsLoad {
  return (loader ??= createCommonsLoad({
    projectDir: (projectId) => findProject(projectId).path,
    tabShown: (projectId) => isTabShown(hiddenTabsFor(getState().projects.find((p) => p.id === projectId), getState().settings), 'evanidev'),
    queue: async ({ projectId, title }) => {
      const id = randomUUID()
      const admitted = await queueCommonsLoad({ id, projectId, projectName: getState().projects.find((p) => p.id === projectId)?.name, title, cores: buildJobs(os.cpus().length) })
      return admitted === 'admitted' ? () => endCommonsLoad(id, 'done') : null
    },
    run: runTool,
    buildTarget: (id, path) => previewBuildTarget({ id, path }),
    workDir: (projectDir) => devWorkDir(projectDir, 'commons-load'),
    cores: () => os.cpus().length,
    show: async (r) => (await import('./evaniDev')).showCommonsLoad(r),
    // The click: the tab and the Evani loading screen at once (Evani.Dev's contract note for-evani-app-2.md section 7). evaniDev
    // is already loaded when the tab's own page calls (it hosts the tab), so this is synchronous; if not, it is a no-op.
    begin: (r) => evaniDevNow()?.commonsLoadBegin(r),
    screen: (r) => evaniDevNow()?.commonsLoadStage(r.stage, r.within),
    fail: (r) => evaniDevNow()?.commonsLoadFail(r.line),
    library: () => {
      const lib = librarySynced()
      return lib ? libraryLook(lib) : null
    },
    fetchLibrary: async (onProgress) => {
      const lib = librarySynced()
      if (!lib) return null
      const watch = setInterval(() => {
        const p = lib.view().progress
        if (p && p.totalBytes > 0) onProgress(Math.min(1, p.bytes / p.totalBytes))
      }, 250)
      try {
        await lib.check({ foreground: true, reason: 'Load in Evani.dev' })
      } catch {
        // Its view says why.
      } finally {
        clearInterval(watch)
      }
      return libraryLook(lib)
    },
    openLibrary: async (r) => (await import('./evaniDev')).commonsOpenLibrary(r),
    materialId: (nameOrId) => evaniDevNow()?.commonsMaterialId(nameOrId) ?? null,
    holders: (item, style) => packageHolders(getState().projects.map((p) => p.path), item, style),
    newId: () => randomUUID(),
    log: (line) => console.log(line)
  }))
}
let live: CommonsCatalogue | null = null
let mine: MyItems | null = null

// My items (unofficial): the owner's own items, one list for the whole PC in the data folder (commons-global), seen by
// every project. Any path that uploads to Evani.app asks myItems().shareBlock(files, folder) first and refuses on a reason.
export function myItems(): MyItems {
  // Delete moves an item's picture folder to the Recycle Bin; Windows asks before it would delete instead (mustKeep).
  if (!mine) mine = createMyItems({ dir: path.join(app.getPath('userData'), MY_ITEMS_HOME), now: () => Date.now(), log: (line) => console.log(line), trash: (paths) => moveToTrash(paths, { mustKeep: true, timeoutMs: 120_000 }) })
  return mine
}
let scenes: MyScenes | null = null
// Scenes of your own (src/shared/commonsScenes.ts): one list for the whole PC beside My items (commons-global), so every
// project has the same scenes, and they are still there after a restart.
export function myScenes(): MyScenes {
  if (!scenes) scenes = createMyScenes({ dir: path.join(app.getPath('userData'), MY_ITEMS_HOME), now: () => Date.now(), log: (line) => console.log(line) })
  return scenes
}

// The "Send better catalogue rounds automatically" switch and what went out automatically: Evani.App's own file in its
// data folder (shared by every project), never the tab's storage, so the tab can't fake it.
const autoShareFile = () => path.join(app.getPath('userData'), 'commons-global', 'auto-share.json')

// Which helpers a tab started here (customTabs.ts, tabAbilitiesCore.ts helperOf): Evani.App's own record of the reviewer
// helper that scored a round (trusted models v2: reviewerSeen below).
let helperLookup: ((who: string) => { tabId: string; projectId: string; runId: string; agentId?: string } | null) | null = null
export function setCommonsHelperLookup(fn: (who: string) => { tabId: string; projectId: string; runId: string; agentId?: string } | null): void {
  helperLookup = fn
}
export const commonsHelperOf = (who: string) => helperLookup?.(who) ?? null
// "Build your own scene" (commonsSceneWiring.ts, wired by customTabs.ts): the scene desk, once the tab's helper host is there.
let sceneDeskOf: (() => SceneDesk | null) | null = null
export function setCommonsSceneDeskSource(fn: () => SceneDesk | null): void {
  sceneDeskOf = fn
}

const MAX_REVIEWER_SESSION_BYTES = 40 * 1024 * 1024
// The reviewer helper's own session file, only when it is a helper Evani.App started for this tab in this project: Claude
// Code's, or Codex's own rollout for a helper run on an OpenAI sign-in (Sol, Astra).
async function reviewerRecord(projectId: string, tabId: string, agentId: string): Promise<{ transcript: string; provider: 'anthropic' | 'openai'; startedAs?: string } | null> {
  const h = helperLookup?.(agentId)
  if (!h || h.tabId !== tabId || h.projectId !== projectId) return null
  try {
    const f = await workerSessionRecord(findProject(projectId), h.runId)
    if (!f || fs.statSync(f.file).size > MAX_REVIEWER_SESSION_BYTES) return null
    return { transcript: fs.readFileSync(f.file, 'utf8'), provider: f.provider === 'codex' ? 'openai' : 'anthropic', ...(f.startedAs ? { startedAs: f.startedAs } : {}) }
  } catch {
    return null
  }
}
export const commonsReviewerSeen = async (projectId: string, tabId: string, agentId: string, round: number | null) => reviewerModelSeen(await reviewerRecord(projectId, tabId, agentId), round)
// The same for the helper that made a round (a first version's maker must be trusted too: REPO-09).
export const commonsAuthorSeen = async (projectId: string, tabId: string, agentId: string, round: number | null) => authorModelSeen(await reviewerRecord(projectId, tabId, agentId), round)

// Evani.App's own records of a helper's run, for reading its session (commonsAttestCore.ts runRecordsOf: the tab's helper
// records, the project, its runs and the run's session wherever its account is now).
const runSources: RunRecordSources<ReturnType<typeof findProject>> = {
  helperOf: (who) => helperLookup?.(who) ?? null,
  project: findProject,
  runs: (projectId) => getActivity(projectId).runs,
  sessionRecord: workerSessionRecord
}
const runRecords = runRecordsOf(runSources)
// The model of the helper making a call, from Evani.App's own record of its session (any helper of this project: the tab
// needn't have started it): the session record of the run with that id (Claude Code's, or Codex's rollout with the model
// Evani.App started it as), read in pieces at any length (27 Nov 2026, column 143: a 45 MB session was refused).
// commonsReviewSeenCore.ts records a review's model with it at submit time; the new flow's hand-ins too (commons/index.ts
// whoOf), and a refusal says `retry` only when the file alone could not be found or read.
export async function callerModel(projectId: string, who: string): Promise<SessionSeen> {
  try {
    findProject(projectId)
  } catch {
    return { why: 'the project can’t be found' }
  }
  return runSessionModel(runRecords, projectId, who)
}
// A review the new flow recorded without its reviewer's model, read again from Evani.App's own record of the session that
// handed it in (commonsAttestCore.ts reviewerOfRecordCore; commons/index.ts reattest). Never a model the helper or the tab names.
export const reviewerOfRecord = (projectId: string, seat: string, proof: ReviewerProof): Promise<SessionSeen> => reviewerOfRecordFrom(runSources, projectId, COMMONS_TAB_ID, seat, proof)
// The model that built a round, from Evani.App's own records of its author seat's whole carry-on line (a hand-over or a
// pick-up after the usage limit included: commonsAttestCore.ts authorOfRecordCore; commons/index.ts authorWho, reattestOf).
export async function authorOfRecord(projectId: string, seat: string, o: { who?: string; before?: number } = {}): Promise<{ model: string; provider: string } | { why: string }> {
  try {
    findProject(projectId)
  } catch {
    return { why: 'the project can’t be found' }
  }
  const lineOf = (p: string, id: string) => {
    try {
      return carryLine(getActivity(p).runs, id)
    } catch {
      return [{ id }]
    }
  }
  return authorOfRecordCore({ ...runRecords, lineOf }, projectId, COMMONS_TAB_ID, seat, o)
}
// Research is a must in a column's first round (TOOL-41, 2026-11-28): the web calls a helper's session really made at or
// after `since`, from Evani.App's own record of its run's session (commonsWebCallsCore.ts), never the helper's word. null:
// Evani.App has no session record of that helper.
export async function callerWebCalls(projectId: string, who: string, since: number): Promise<WebSeen | { why: string } | null> {
  try {
    findProject(projectId)
  } catch {
    return { why: 'the project can’t be found' }
  }
  // The caller's own session and every session of its carry-on line (a turn carried on or resumed is a run of its own: 3 Dec
  // 2026, column 219), never the helper that launched it or the helpers it launched (carryLine).
  let line: string[] = []
  try {
    line = carryLine(getActivity(projectId).runs, who).map((r) => r.id)
  } catch {
    // its own run only
  }
  const files: { file: string; provider: 'claude' | 'codex' }[] = []
  for (const id of new Set([who, ...line])) {
    const f = await runRecords.sessionOf(projectId, id)
    if (f !== null) files.push({ file: f.file, provider: f.provider })
  }
  return files.length === 0 ? null : sessionsWebCalls(files, since)
}
// The runs of a helper's line, from Evani.App's own records (commonsReviewSeenCore.ts runLine): the runs it carries on and
// that carry it on, the helper that started it and the helpers it starts, and the tab helper record's current carrier.
function runLineage(projectId: string, who: string): string[] {
  let out = new Set<string>([who])
  try {
    out = runLine(getActivity(projectId).runs, who)
  } catch {
    // the helper's own id only
  }
  const h = helperLookup?.(who)
  if (h) out.add(h.runId)
  return [...out]
}
const reviewSeenFile = () => path.join(app.getPath('userData'), 'commons-global', 'review-seen.json')
let reviewSeenDesk: ReviewSeenDesk | null = null
export function commonsReviewSeen(): ReviewSeenDesk {
  return (reviewSeenDesk ??= createReviewSeen({
    callerModel,
    lineage: runLineage,
    // Every run of the caller's line started in a way Evani.App saw (or is a helper the tab itself started here).
    lineUnsure: (projectId, who) => {
      let runs: AgentRun[]
      try {
        runs = getActivity(projectId).runs
      } catch {
        return 'Evani.App couldn’t read its record of this project’s helpers'
      }
      return lineUnsure(runs, who, (id) => {
        const h = helperLookup?.(id)
        return !!h && h.projectId === projectId
      })
    },
    load: () => {
      try {
        return JSON.parse(fs.readFileSync(reviewSeenFile(), 'utf8'))
      } catch {
        return null
      }
    },
    save: (v) => {
      fs.mkdirSync(path.dirname(reviewSeenFile()), { recursive: true })
      writeFileAtomicSync(reviewSeenFile(), JSON.stringify(v))
    },
    now: () => Date.now(),
    log: (line) => console.log(line)
  }))
}
// customTabs.ts: an agent's submit_round / submit_review / submit_rescore in the Evani.commons tab: a round's author, or a review's
// model from Evani.App's own record of the caller (or the call is refused); the tab is handed { thread, model } for a review, and
// what the tab's answer says it took is kept.
export async function commonsAttestCall(x: { projectId: string; tabId: string; action: string; who: string; sure: boolean; args: Record<string, unknown> }) {
  if (x.tabId !== COMMONS_TAB_ID || !(REVIEW_SEEN_ACTIONS.has(x.action) || x.action === ROUND_ACTION)) return null
  const desk = commonsReviewSeen()
  const r = await desk.attest(x)
  if (!r) return null
  if ('refuse' in r) return r
  if ('author' in r) {
    const author = r.author
    // The tab records the round's author from this, never from its own start record (tab 1.5.105; commonsReviewSeenCore.ts AUTHOR_ARG).
    const add = authorArg(author)
    return { ...(add ? { add } : {}), done: (answer: unknown) => desk.record({ projectId: x.projectId, tabId: x.tabId, action: x.action, args: x.args, author, answer }) }
  }
  const seen = r.seen
  return { add: { [SEEN_ARG]: { thread: seen.thread, model: seen.model, provider: seen.provider } }, done: (answer: unknown) => desk.record({ projectId: x.projectId, tabId: x.tabId, action: x.action, args: x.args, seen, answer }) }
}

export function commonsDesk(emit: (projectId: string, tabId: string, event: Record<string, unknown>) => void): CommonsDesk {
  if (desk) return desk
  desk = createCommonsDesk({
    client: () => getClient(),
    server: () => evaniServerOrigin(),
    projectDir: (projectId) => findProject(projectId).path,
    raise: (input) => raiseAttention(input),
    settle: (match, why) => void settleAttention(match, why),
    emit: (projectId, tabId, event) => emit(projectId, tabId, event as unknown as Record<string, unknown>),
    newId: () => randomUUID(),
    now: () => Date.now(),
    log: (line) => console.log(line),
    // The tab's error report (an outage, a failed send): kept with Evani.App's own error reports, which go out only with
    // the owner's consent (crashReport.ts: his setting, or his Send on the report's card). No card of its own.
    reportError: (r) => recordCrash('commons-send', { message: r.line }),
    loadAuto: () => {
      try {
        return JSON.parse(fs.readFileSync(autoShareFile(), 'utf8'))
      } catch {
        return null
      }
    },
    saveAuto: (st) => {
      fs.mkdirSync(path.dirname(autoShareFile()), { recursive: true })
      writeFileAtomicSync(autoShareFile(), JSON.stringify(st))
    },
    mine: myItems(),
    // The project's Evani.commons register (TOOL-43): what this desk brings in is recorded; the tab's view and Not now.
    recordUse: recordCommonsUse,
    register: commonsRegister(() => myItems()),
    scenes: myScenes(),
    // "Build your own scene": the scene window's chat, AI helper and 3D view; which helper an agent's action call is.
    sceneDesk: () => sceneDeskOf?.() ?? null,
    helperOf: (who) => helperLookup?.(who) ?? null,
    // The live library from the evani.app server, kept on this PC for offline use (commonsLiveCore.ts, section 5.7).
    catalogue: (live ??= createCommonsCatalogue({
      dir: path.join(app.getPath('userData'), 'commons-global', 'live'),
      server: () => evaniServerOrigin(),
      fetch: (u, i) => globalThis.fetch(u, i),
      now: () => Date.now(),
      emit: (projectId, tabId, event) => emit(projectId, tabId, event as unknown as Record<string, unknown>),
      newId: () => randomUUID(),
      log: (line) => console.log(line)
    })),
    // Load in Evani.dev: the item's load plan, built and shown in the project's Evani.dev tab (commonsLoadCore.ts).
    load: commonsLoad(),
    // The reviewer helper's model, from Evani.App's own record of it (trusted models v2).
    reviewerSeen: commonsReviewerSeen,
    authorSeen: commonsAuthorSeen,
    // The review of a round Evani.App itself saw posted through the tab, with the model recorded then (commonsReviewSeenCore.ts).
    reviewRecord: (projectId, tabId, item, thread, round, column) => commonsReviewSeen().lookup(projectId, tabId, item, thread, round, column ?? null),
    // Which copy of the tab runs: a signed update or the shipped one (tabBundlesCore.ts).
    tabCopy: (tabId) => {
      const st = tabBundles().status(tabId)
      return { version: st.running === 'shipped' ? st.shipped : st.running, from: st.running === 'shipped' ? 'shipped' : 'update' }
    }
  })
  // The old MCP submit tool (evani_commons_submit) is switched off (the owner, 29 Nov 2026; Bible TOOL-05): it has no
  // handler here; evaniTool.ts answers every call with the refusal (commonsOldRetiredCore.ts retiredSubmitAnswer).
  // Share / Not now on the card: the outcome goes to the tab (and a heads-up card), never to a thread.
  onAttentionAnswer('commons', (r) => {
    void desk!.answer(r).catch((e) => console.warn(`[commons] after the Share card: ${(e as Error)?.message ?? e}`))
    return 'app'
  })
  return desk
}

// The server check is retired (trusted models, the owner, 2026-11-17; Bible REPO-09): this PC no longer vouches for engine
// commits or checks sent designs (commonsVouchCore.ts and commonsDrainCore.ts are kept, unused, until a later clean-up).
