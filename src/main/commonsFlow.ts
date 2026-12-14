// Evani.commons' new flow in the running app (the clean rebuild's step A-12): the Electron-free bridge
// (src/main/commons/index.ts) with the real folder, helper host, website, engine and settings under it.
//
// It stands behind the setting commons.flow (src/shared/commons.ts commonsFlowOf): "old" unless the owner's switch-over
// set it to "new". With "old", nothing here opens a file, starts a timer or runs a command: `state` answers
// { flow: "old", versions } and every other call is refused, but for the migration's dry run (below), which only reads.
//
// The migration and the switch-over (src/main/commons/switchOver.ts) are commands of the same `cmd` call. The dry run
// reads this PC's old stores where they are and writes only its report (<userData>/commons-migration); the real run and
// the switch are open since the owner's switch-over answer (COMMONS_SWITCH_OPEN, tab 1.5.130). Going back to "old" lets
// the running flow go of the ledger (closeCommonsFlow), so a later switch to "new" can bring it over again.

import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_TAB_DATA_DIR, COMMONS_EVENT_CHANNEL, COMMONS_FLOW_OFF, COMMONS_METHODS, COMMONS_RPC, COMMONS_SWITCH_OPEN, COMMONS_TAB_ID, commonsFlowOf } from '../shared/commons'
import { TRUSTED_MODELS } from '../../platform/protocol/commonsTrust'
import { flowModelOf } from './commonsAttestCore'
import type { TrustedList } from '../../platform/protocol/commonsQuality'
import { toolEnv } from './appStudioDev'
import { authorOfRecord, builtinTabRoots, callerModel, callerWebCalls, myItems, reviewerOfRecord } from './commons'
import { webSearchOn } from '../shared/webSearch'
import { gitRepo, hostOver, siteOver, type AbilityCall } from './commons/adapters'
import { commonsGlobalFor } from './commonsGlobalCore'
import { openEngine } from './commons/engine'
import { FLY_READY_SCRIPT, FLY_SETTLE_MS, FLY_SHOT_MS, openSceneFly, readFlyPose, serveFlySite, type FlyBrowse, type FlyLookAnswer } from './commons/fly'
import { lookAtFly } from './commons/flyLook'
import { runModel } from './runModel'
import { FLY_READY_MS } from '../../platform/protocol/commonsFly'
import { findTestBrowser } from './previewMeasureCore'
import { browseFlyFramed } from './commons/flyBrowser'
import { endCommonsLoad, queueCommonsLoad } from './computerQueue'
import { devWorkDir } from '../../scripts/devWork.mjs'
import { runTool } from './commons'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { runCloseupCheck } from './commonsCloseupCheck'
import { engineHome } from './commons/home'
import { managedHomeDir, openManagedHome, type ManagedHome } from './commons/managedHome'
import { ENGINE_SOURCE } from '../shared/engineSource'
import { devWorkBase } from '../../scripts/devWork.mjs'
import { noticeMessage, ownLockFolder } from './commons/notice'
import { ownItemLockFor } from './commons/ownItems'
import { openCommonsFlow, treeWorkerOf, trustedWorkerOf, type CommonsFlow, type FlowAnswer, type FlowCaller } from './commons/index'
import { dropSharedReads, setLedgerNotes, setLedgerRoom, sharedReadsSize } from './commons/ledger'
import { healthLog } from './freezeWatch'
import { heavyReadRoom, holdMemory } from './memoryGuardCore'
import { ownerAsked, ownerHeldSince } from './ownerSaid'
import { ACCOUNT_METHODS } from '../shared/tabAbilities'
import { keysFromCatalogue, readWebsite, type MigrateSources } from './commons/migrate'
import { isSwitchCmd, switchCmd, type SwitchDeps } from './commons/switchOver'
import { COMMONS_GLOBAL_DIR } from './commonsGlobalCore'
import { LOCK_RESTORES, openReferenceMaker, rewordOwnPrompt, type PromptCatalogue, type ReferenceMaker } from './commons/makeReference'
import { generateImageDesk } from './generateImageTool'
import { SAVED_LINE } from '../shared/generatedImages'
import { resolveStyleRef, styledPrompt, type StyleRef } from './styleRefsCore'
import { getClient, thisInstallId } from './evaniPlatform'
import { gitRunIn } from './git'
import { runLowPath } from './runLow'
import { findProject, getState, updateState } from './store'
import { bundleReadingsNow } from './bundleSource'
import { autoPauseOf } from '../shared/shrink'
import { seatRoomWords } from '../shared/commonsSeatRoom'
import { pickSeatMove, seatRunCut, seatRunNow, type SeatRun } from '../shared/commonsSeatMove'
import { getActivity } from './activity'
import { recordCrash } from './crashReport'

type RpcAnswer = { result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }
// One free-fly checker per project folder (it keeps one build at a time in that project's work folder).
const flyChecks: Record<string, ReturnType<typeof openSceneFly>> = {}
// A scene's fly-around page in Evani.App's own hidden, muted, headless browser (commons/flyBrowser.ts), framed exactly as the
// owner's approval page frames it: the website's headers and sandbox, on a 127.0.0.1 port of its own, every other request
// refused, WebRTC kept from sending, a fresh profile removed afterwards. Never the owner's screen.
// At the round picture's size: the ready marker, then the view-0 pose the page reports (`evani-fly-start`) and its untouched first
// frame as a JPEG once the engine says the picture is final (fly.ts FLY_READY_SCRIPT).
async function browseFlySite(site: string, size: { width: number; height: number }): Promise<FlyBrowse> {
  const exe = findTestBrowser()
  if (!exe) return { unavailable: 'this PC has no Chrome or Edge for the hidden check' }
  const served = await serveFlySite(site)
  try {
    const r = await browseFlyFramed({ url: served.url, origin: served.origin, script: FLY_READY_SCRIPT, scriptTimeoutMs: FLY_READY_MS + FLY_SETTLE_MS + FLY_SHOT_MS + 5000, shot: 'jpeg', width: size.width, height: size.height, keep: ['evani-fly-start '] }, { exe, profile: path.join(path.dirname(site), `browser-${randomUUID().slice(0, 8)}`) })
    const v = (r.value ?? null) as { fly?: unknown; ms?: unknown; shot?: unknown } | null
    const start = r.kept.map(readFlyPose).filter((x) => x !== null).at(-1) ?? null
    const notFinal = v?.shot === false ? ['the engine never said its first picture was final'] : []
    return { fly: v && typeof v.fly === 'object' && v.fly !== null ? (v.fly as Record<string, unknown>) : null, ms: typeof v?.ms === 'number' ? v.ms : null, errors: [...(r.scriptError ? [r.scriptError] : []), ...notFinal, ...r.errors, ...r.refused.map((u) => `refused a request outside the page: ${u}`)].slice(0, 6), start, frame: r.png ? Buffer.from(r.png, 'base64') : null }
  } catch (error) {
    const words = String((error as Error)?.message ?? error)
    if (/check browser|was stopped/i.test(words)) return { unavailable: words }
    return { fly: null, ms: null, errors: [words] }
  } finally {
    await served.close()
  }
}

export interface FlowWiring {
  // The helper host, as the Evani.commons tab's own calls reach it (tabAbilitiesCore.ts `call`).
  ability(projectId: string): AbilityCall
  // A caller of an agent's action run → the tab's helper it is (or carries on), if any.
  helperOf(who: string): { tabId: string; projectId: string; agentId: string } | null
  // One helper of the tab in a project as it stands now, for the migration's report: a look that settles, wakes and
  // stops nothing. null: Evani.App has no such helper there; undefined: it could not be told.
  helperNow(projectId: string, agentId: string): { state: string; cause?: string } | null | undefined
  emit(projectId: string, tabId: string, event: Record<string, unknown>): void
  notice(projectId: string, words: string): void
  // An automatic message in a project's orchestrator chat (the tab's evani.notify route). Throws when it could not be
  // delivered now (a usage pause): the flow offers it again later. Left out: only the chat's line is shown.
  tell?(projectId: string, text: string, shown: string): Promise<void>
  // The running app, and the running copy of the tab.
  core(): string
  view(): string
}

let wiring: FlowWiring | null = null
let flow: CommonsFlow | null = null
let seq = 0
export function setCommonsFlowWiring(w: FlowWiring): void {
  wiring = w
}
const flowNow = (): 'old' | 'new' => {
  try {
    return commonsFlowOf(getState().settings)
  } catch {
    return 'old'
  }
}

// The trusted-model list: the website's own (its `abilities` answer, kept for an hour), else the one compiled in. The
// website checks every hand-in against its own list again.
// A website that does not answer is asked again after LIST_MISS_MS, not on every read (tab 1.5.148: every state() read
// waited on it, so the Workshop's first read could be slow enough that the page showed the old board); meanwhile the
// compiled list stands, as it always did when the website could not be read.
let listKept: { at: number; list: TrustedList } | null = null
let listMissed = 0
const LIST_MISS_MS = 300_000
const LIST_WAIT_MS = 5_000
async function trustedList(): Promise<TrustedList> {
  if (listKept && Date.now() - listKept.at < 3_600_000) return listKept.list
  if (listMissed && Date.now() - listMissed < LIST_MISS_MS) return TRUSTED_MODELS
  let list: TrustedList = TRUSTED_MODELS
  try {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_ok, no) => {
      timer = setTimeout(() => no(new Error('the website did not answer in time')), LIST_WAIT_MS)
    })
    const r = await Promise.race([getClient().commonsRequest('GET', '/v1/harness/commons/abilities'), late]).finally(() => clearTimeout(timer))
    const l = r.status === 200 ? r.data?.send?.trusted_list : null
    if (l && Number.isInteger(l.version) && Array.isArray(l.models) && l.models.every((m: unknown) => !!m && typeof m === 'object' && typeof (m as { family?: unknown }).family === 'string' && typeof (m as { provider?: unknown }).provider === 'string' && typeof (m as { min?: unknown }).min === 'string')) {
      list = l as TrustedList
      listKept = { at: Date.now(), list }
      listMissed = 0
    } else listMissed = Date.now()
  } catch {
    // the compiled list
    listMissed = Date.now()
  }
  return list
}

// Has the new flow nothing open for this helper's seat (the thread check's look: tabAbilitiesCore.ts columnClosedFor)?
// null: not known yet, or the flow is not on. After a restart the flow is made here when nothing has asked for it yet, and
// asking opens its ledger, so the thread check's next look knows (24 Nov 2026: finished column helpers raised "its tab
// needs a look" alarms after Restart & update while the flow was not open).
export function commonsSeatClosed(agentId: string): boolean | null {
  if (flowNow() !== 'new') return null
  const f = theFlow()
  if (f === null) return null
  try {
    return f.seatClosed(agentId)
  } catch {
    return null
  }
}

// The folders an Evani.commons Workshop helper may also write (the folder lock, activity.ts outsideProject): its own
// column's working copy in Evani.App's own copy of the blocks' code (REPO-43, 28 Nov 2026), and nothing for anyone else.
// Only a helper Evani.App itself started for the Evani.commons tab, in this project; only once the flow is open (it is never
// opened for this look).
export function commonsHelperWritable(projectId: string, agentId: unknown): string[] {
  if (typeof agentId !== 'string' || agentId === '' || flow === null || flowNow() !== 'new') return []
  const h = wiring?.helperOf(agentId) ?? null
  if (h === null || h.tabId !== COMMONS_TAB_ID || h.projectId !== projectId) return []
  try {
    return flow.writableFor(projectId, h.agentId)
  } catch {
    return []
  }
}

// Is a hand-in of this helper's being checked now (the thread check's look: tabAbilitiesCore.ts handingIn)? Its turn ends
// while the checks run, so it reads as moving, never stalled. false: none, or the flow is not on.
export function commonsSeatHandingIn(agentId: string): boolean {
  if (flowNow() !== 'new') return false
  const f = theFlow()
  if (f === null) return false
  try {
    return f.seatHandingIn(agentId)
  } catch {
    return false
  }
}

// A model Evani.App read from a session, as the ledger records it ("family@major.minor"), or why there is none.
const familyAt = flowModelOf

// A project's runs as the Workshop's seat move reads them (activity.ts), or none when they can't be read.
function seatRunsOf(project: string): SeatRun[] {
  try {
    return getActivity(project).runs as SeatRun[]
  } catch {
    return []
  }
}

// The worker-account module, loaded once without a wait (accountRoom reads it with none; `models` loads it the same way).
let workerAccountNow: typeof import('./workerAccount') | null = null

function theFlow(): CommonsFlow | null {
  if (flow) return flow
  const w = wiring
  if (!w) return null
  void import('./workerAccount').then((m) => (workerAccountNow = m)).catch(() => undefined)
  // A whole read of the ledger's log that is refused (too big, or its reader failed) is said in the health log.
  setLedgerNotes((line) => healthLog('commons', { line }))
  // Near the memory limit a new whole read is put off, and the shared reads are named and let go (memoryGuardCore.ts).
  setLedgerRoom((what) => heavyReadRoom(what))
  holdMemory({ name: 'Evani.commons whole-log reads', size: sharedReadsSize, shed: dropSharedReads })
  flow = openCommonsFlow({
    dir: LEDGER_DIR(),
    flow: flowNow,
    styleRoots: () => styleRoots(),
    versions: () => ({ core: w.core(), view: w.view() }),
    now: () => Date.now(),
    install: thisInstallId(),
    projectDir: (project) => {
      try {
        return findProject(project).path
      } catch {
        return null
      }
    },
    // The name the Tree shows for the project whose Workshop holds a block.
    projectName: (project) => {
      try {
        return findProject(project).name || null
      } catch {
        return null
      }
    },
    // Every block's home: the engine checkout among this PC's projects, where a tree run from any project runs
    // (commons/home.ts, Bible REPO-43). Each project's Workshop is its own.
    home: blocksHome,
    // Evani.App's own copy of the blocks' code for every project whose folder doesn't hold it (commons/managedHome.ts).
    managed: managedHome(),
    host: (project) => hostOver(w.ability(project)),
    site: siteOver(() => getClient()),
    // Hidden, below normal priority, one command at a time per project (engine.ts).
    engine: (projectDir) => openEngine({ command: ['node', runLowPath(), 'cargo', 'xtask'], cwd: projectDir, env: toolEnv() }),
    // Every scene flies before it is handed in (docs/commons-scene-fly.md, REPO-09): the engine's own fly-around build of the
    // package, in Evani.App's work folder, through the computer queue and below normal priority, then the hidden, muted browser.
    fly: (projectDir) => (flyChecks[projectDir] ??= openSceneFly({
      projectDir,
      workDir: devWorkDir(projectDir, 'commons-fly'),
      cargo: ['node', runLowPath(), 'cargo'],
      run: runTool,
      queue: async (title) => {
        const id = randomUUID()
        const project = getState().projects.find((p) => path.resolve(p.path) === path.resolve(projectDir))
        const admitted = await queueCommonsLoad({ id, projectId: project?.id ?? 'commons', projectName: project?.name, title, cores: Math.max(1, Math.floor(os.cpus().length * 0.6)) })
        return admitted === 'admitted' ? () => endCommonsLoad(id, 'done') : null
      },
      cores: () => os.cpus().length,
      browse: browseFlySite,
      // The round's trusted reviewer's look (commons/flyLook.ts): one call on a trusted Claude model of the owner's bundle, the
      // model never swapped (claudeOnly, keepModel); which model answered is read from the run's own usage record.
      look: (i): Promise<FlyLookAnswer> => {
        const project = getState().projects.find((p) => path.resolve(p.path) === path.resolve(projectDir))
        return lookAtFly(i, (c) => runModel({ kind: 'Evani.commons fly-around look', args: c.args, input: c.input, cwd: path.dirname(i.frame), timeoutMs: c.timeoutMs, images: true, claudeOnly: true, keepModel: true, ...(project ? { projectId: project.id } : {}) }))
      },
      now: () => Date.now(),
      log: (l) => console.log(l)
    })),
    repo: (projectDir) => gitRepo(projectDir, (dir, args) => gitRunIn(dir, args, 60_000)),
    git: () => (dir, args) => gitRunIn(dir, args, 60_000),
    attest: async (project, who) => familyAt(await callerModel(project, who)),
    // A review recorded without its reviewer's model, read again from Evani.App's own record of that seat's session (27 Nov
    // 2026, column 143): only when that session holds the reviewer's own call for that round with those scores.
    reviewedBy: async (project, seat, proof) => familyAt(await reviewerOfRecord(project, seat, proof)),
    builtBy: async (project, seat, o) => familyAt(await authorOfRecord(project, seat, o)),
    // Research is a must in a column's first round (TOOL-41, 2026-11-28): the web calls of the helper's own session, and the
    // owner's Allow internet search switch (a round that must research waits while it is off).
    webCalls: (project, who, since) => callerWebCalls(project, who, since),
    webSearchOn: () => webSearchOn(getState().settings),
    // The close-up crop rule (TOOL-45, 2026-12-03): the engine's own check of the author's evidence, in the project, hidden
    // and below normal priority (commonsCloseupCheck.ts).
    closeupCheck: (projectDir, file, picture) => runCloseupCheck({ projectDir, file, picture, node: 'node', runLow: runLowPath(), env: toolEnv() }),
    // A refusal for research waits for the session record to be written first: 0.3 s, 0.7 s and 1.5 s, then it stands.
    webSettle: async (attempt) => {
      const ms = [300, 700, 1500][attempt]
      if (ms === undefined) return false
      await new Promise<void>((r) => setTimeout(r, ms))
      return true
    },
    trusted: trustedList,
    // The owner's Submit re-scores on a helper type of the project whose model is on the trusted list (its roster, as
    // the tab's own accounts list reads it).
    reviewerWorker: async (project) => {
      const r = await w.ability(project)(ACCOUNT_METHODS.list, {}).catch(() => null)
      const workers = r && 'result' in r && r.result && typeof r.result === 'object' ? (r.result as { workers?: unknown }).workers : null
      return trustedWorkerOf(workers, await trustedList())
    },
    // A Build tree run's authors and reviewers: the helper type of the project that runs the trusted Claude model and
    // effort the tree asked for.
    treeWorker: async (project, want) => {
      const r = await w.ability(project)(ACCOUNT_METHODS.list, {}).catch(() => null)
      const workers = r && 'result' in r && r.result && typeof r.result === 'object' ? (r.result as { workers?: unknown }).workers : null
      return treeWorkerOf(workers, want)
    },
    // The draft column card's model lists (tab 1.5.153): the same roster, the helper types switched on in Settings.
    roster: async (project) => {
      const r = await w.ability(project)(ACCOUNT_METHODS.list, {}).catch(() => null)
      return r && 'result' in r && r.result && typeof r.result === 'object' ? (r.result as { workers?: unknown }).workers : null
    },
    // Tab 1.5.180: "no allowance until …" beside a model in the Workshop row's lists (display only; the model can still be
    // picked, and its start waits for it plainly).
    // 2 Dec 2026 (commons/workshopModels.ts): the signed-in ChatGPT accounts' and the model providers' models a column may
    // run on (names only); the Designer's list offers them, the Reviewer's only the trusted ones.
    models: async () => (await import('./workerAccount')).workshopModelSources(),
    modelRoom: (model) => {
      const pause = autoPauseOf(getState().settings)
      return seatRoomWords(model, { readings: bundleReadingsNow(), now: Date.now(), pauseAt: pause.enabled ? pause.percent : 100 })
    },
    // 3 Dec 2026: a ChatGPT seat's account with no room now (its allowance used up, a credit limit reached): its column waits
    // for credit until the reset instead of failing its tries (commons/starter.ts creditWait). Read with no wait: the module
    // is loaded once (as `models` loads it); until then nothing says, and the start's own refusal is read instead.
    accountRoom: (account) => workerAccountNow?.workshopAccountRoom(account) ?? null,
    // 4 Dec 2026 (the owner: "if Evani Commons runs out of usage, it can switch to another account that has usage
    // automatically"): a Claude seat cut for want of room for its model moves to an account of the Claude bundle with room
    // for the same model now, under the safe pause and the move line (shared/commonsSeatMove.ts); never OpenAI, a provider
    // or a paid key. The account it leaves is the one its helper's run (or the run carrying it on) ran on.
    seatMove: (project, model, cut) => {
      const pause = autoPauseOf(getState().settings)
      const run = seatRunNow(seatRunsOf(project), cut.agent)
      return pickSeatMove({ model, readings: bundleReadingsNow(), from: run?.account ?? null, avoid: cut.avoid, now: Date.now(), pauseAt: pause.enabled ? pause.percent : 100 })
    },
    seatCut: (project, agent) => seatRunCut(seatRunNow(seatRunsOf(project), agent)),
    // The orchestrator's Submit on the owner's own words (tab 1.5.132): checked against his own messages in that project,
    // as thread_resume and thread_archive check theirs (ORCH-36).
    ownerAsked: (project, words, intent) => ownerAsked(project, words, intent),
    ownerHeld: (project, intent, after) => ownerHeldSince(project, intent, after),
    // Each notice is a message in the block-home project's orchestrator chat (24 Nov 2026: before, it was only a line in
    // the chat's view, which the orchestrator never read). Not delivered now: false, and repair offers it again later.
    tell: async (project, n) => {
      const m = noticeMessage(n, projectDirOf(project))
      if (!w.tell) {
        w.notice(project, m.shown)
        return true
      }
      try {
        await w.tell(project, m.text, m.shown)
        return true
      } catch {
        return false
      }
    },
    // The owner's error report for a root-cause repair that didn't fix its cause (7 Dec 2026, see REPO-47): Evani.App's own error reports, scrubbed here and sent only with his consent
    // (his "send crash reports" setting, or his Send on the report's card; crashReport.ts). No card of its own.
    reportError: (l) => recordCrash('commons-repair', { message: l }),
    // A first version's own reference picture and prompt, from its home's .evani/commons/own/<block> (commons/notice.ts).
    // 5.77: an own item's block (My items' Create draft) takes its locked picture and prompt from the item, once (commons/ownItems.ts).
    own: (project, block, dir) => ownItemLockFor(dir ?? projectDirOf(project), block, (b) => myItems().lockFor(b), (line) => console.log(line)),
    // Its prompt, when it breaks the package rule (40 to 1,500 characters), put to the catalogue's current wording (never a
    // certified prompt: only a first version's own; 3 Dec 2026, column 205 ground mist).
    rewordOwn: (project, block, dir) => {
      const folder = ownLockFolder(dir ?? projectDirOf(project), block)
      if (folder === null) return { ok: false, why: 'its own reference folder could not be found' }
      const words = referenceMaker().promptFor(project, block)
      if (words === null) return { ok: false, why: 'the catalogue has no wording for this block' }
      return rewordOwnPrompt(folder, words, new Date().toISOString())
    },
    // None there: the owner's Go or Retry has them made, the old tab's way (commons/makeReference.ts).
    makeOwn: (project, block, stepId, ownerClick) => referenceMaker().forStep(project, block, stepId, ownerClick),
    // The owner's Make new reference (tab 1.5.211, commons/renewReference.ts): asked for only by his own click and his two
    // answers (the flow's renewCmd refuses anyone else), so the picture is made as his click's (TOOL-26).
    renewPicture: (project, block, prompt) => referenceMaker().picture(project, block, prompt, true),
    // A lock replaced by a picture with no content credentials, put back to its earlier credentialed one (column 84).
    lockRestores: LOCK_RESTORES,
    // Start again (commons/startAgain.ts): an item's entries in the shared reference store, moved out and back, each
    // under the id its run's journal named.
    refStore: {
      plan: (block) => commonsGlobalFor(app.getPath('userData'), Date.now, (l) => console.log(l)).planRetireRefs(block),
      retire: (block, meta, only, lenient) => commonsGlobalFor(app.getPath('userData'), Date.now, (l) => console.log(l)).retireRefs(block, meta, only, lenient),
      restore: (block, moves, mode) => commonsGlobalFor(app.getPath('userData'), Date.now, (l) => console.log(l)).restoreRefs(block, moves, mode)
    },
    changed: (project) => w.emit(project, COMMONS_TAB_ID, { channel: COMMONS_EVENT_CHANNEL, eventId: `cf-${Date.now()}-${++seq}`, type: 'state' })
  })
  return flow
}

// Evani.App's own copy of the blocks' code (the owner, 28 Nov 2026; REPO-43): one per PC user, in Evani.App's own work
// folder outside every project and outside the private data folder, cloned read only from the engine's official public
// home (ENGINE_SOURCE, the same one the engine download uses), by the app's own hidden git runner (no prompts).
let managed: ManagedHome | null = null
function managedHome(): ManagedHome {
  managed ??= openManagedHome({
    dir: managedHomeDir(devWorkBase()),
    origin: { url: `https://github.com/${ENGINE_SOURCE.repo}.git`, branch: 'main' },
    git: (cwd, args, timeoutMs) => gitRunIn(cwd, args, timeoutMs),
    now: () => Date.now()
  })
  return managed
}

// ---- A block's own reference, made as the old tab made it (commons/makeReference.ts) ----
// The old tab's picture path was evani.images.generate({ prompt, style }) (tabAbilitiesCore.ts image): the style's official
// picture first among the image inputs with its rule line in front of the prompt (TOOL-38), on generate_image's own
// ChatGPT-subscription path (TOOL-24), never a paid key. Only ChatGPT: a new Community item's reference must be the image
// generator's untouched PNG with its content credentials, which a Google AI Mode picture never has (column 84, 25 Nov).
const styleRoots = (): string[] => [app.getAppPath(), path.join(__dirname, '..', '..'), process.resourcesPath ?? ''].filter(Boolean)
function styleOf(project: string, style: string): { ok: true; ref: StyleRef | null } | { ok: false; why: string } {
  const root = workDirOf(project)
  if (!root) return { ok: false, why: 'the project’s folder isn’t known, so its style picture can’t be found' }
  const s = resolveStyleRef({ style, projectRoot: root, roots: styleRoots() })
  if (!s.ok) return { ok: false, why: s.error }
  return { ok: true, ref: 'ref' in s ? s.ref : null }
}
// Where a project's blocks are worked on: its own folder when it holds their code (Evani.Dev), else Evani.App's own copy
// once it is on this PC (REPO-43); null for neither, so nothing is made in a project's own folder that lacks the code.
function workDirOf(project: string): string | null {
  const own = projectDirOf(project)
  if (own !== null && fs.existsSync(path.join(own, 'catalog', 'procedural'))) return own
  const m = managedHome()
  return m.ready() ? m.dir : null
}
let maker: ReferenceMaker | null = null
let catalogue: PromptCatalogue | null = null
function referenceMaker(): ReferenceMaker {
  maker ??= openReferenceMaker({
    homeDir: workDirOf,
    catalogue: () => (catalogue ??= { data: tabData('data.js'), classes: tabData('classes.js'), blocks: tabData('blockdata.js') }),
    chatgpt: async (project, prompt, style, ownerClick) => {
      const desk = generateImageDesk()
      if (!desk) return { ok: false, why: 'pictures from ChatGPT aren’t available right now' }
      const s = styleOf(project, style)
      if (!s.ok) return { ok: false, why: s.why }
      // A project without the blocks' code: the picture works in Evani.App's own copy, so its folder stays untouched.
      const root = workDirOf(project)
      const saveIn = root !== null && root !== projectDirOf(project) ? { saveIn: root } : {}
      const r = await desk.generate(project, { prompt: s.ref ? styledPrompt(prompt, s.ref) : prompt, ...(s.ref ? { reference_images: [s.ref.rel] } : {}) }, undefined, { ...(ownerClick ? { ownerClick: true } : {}), ...saveIn })
      const said = r.content.map((c) => c.text).join('\n')
      const rel = said.match(new RegExp(`^${SAVED_LINE}(.+)$`, 'm'))?.[1]?.trim()
      return !r.isError && rel ? { ok: true, path: rel.replace(/\\/g, '/'), ...(s.ref ? { style_ref: { id: s.ref.id, sha256: s.ref.sha256 } } : {}) } : { ok: false, why: said.split('\n')[0] || 'no picture was made' }
    },
    now: () => Date.now(),
    log: (line) => console.log(line)
  })
  return maker
}

const LEDGER_DIR = (): string => path.join(app.getPath('userData'), 'commons-ledger')
function projectDirOf(project: string): string | null {
  try {
    return findProject(project).path || null
  } catch {
    return null
  }
}

// The blocks' home (Bible REPO-43): the Evani.Dev engine checkout among this PC's projects, where the blocks' code lives
// and where a tree run asked from any project runs; of several, the one the old shared board's record names. Read only.
export function blocksHome(): string | null {
  let owner: string | null = null
  try {
    const o = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID, 'board-owner.json'), 'utf8')) as { projectId?: unknown }
    owner = typeof o.projectId === 'string' ? o.projectId : null
  } catch {
    // no shared board on record
  }
  try {
    return engineHome(getState().projects.map((p) => ({ id: p.id, name: p.name, dir: p.path || null })), { owner })
  } catch {
    return null
  }
}

// ---- The migration and the switch-over ----

// A catalogue file of the tab ("window.NAME = { … };") as data; none: an empty object.
function tabData(name: string): unknown {
  for (const root of builtinTabRoots()) {
    try {
      const text = fs.readFileSync(path.join(root, COMMONS_TAB_ID, name), 'utf8')
      const from = text.indexOf('{', text.indexOf('window.'))
      return JSON.parse(text.slice(from, text.lastIndexOf('}') + 1))
    } catch {
      // the next place
    }
  }
  return {}
}
// This PC's old stores, where they are (only ever read), and what the importer cannot read from them itself: the
// projects' folders, the catalogue's keys, the old flow's folds in the board owner's checkout, the website's blocks
// and what became of the helpers the boards name.
async function migrationSources(): Promise<MigrateSources> {
  const data = app.getPath('userData')
  const boardsDir = path.join(data, BUILTIN_TAB_DATA_DIR, COMMONS_TAB_ID)
  const projects = getState().projects.map((p) => ({ id: p.id, name: p.name, dir: p.path || null }))
  let folds: MigrateSources['folds']
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(boardsDir, 'board-owner.json'), 'utf8')) as { projectId?: unknown }
    const dir = projects.find((p) => p.id === owner.projectId)?.dir
    if (dir && typeof owner.projectId === 'string') {
      let decisions = ''
      try {
        decisions = fs.readFileSync(path.join(dir, 'DECISIONS.md'), 'utf8')
      } catch {
        // no notes of folds in that checkout
      }
      const log = await gitRunIn(dir, ['log', '-i', '--grep=fold:', '--format=%H%x09%cI%x09%s', '-n', '3000'], 60_000)
      const commits = log.code === 0 ? log.out.split(/\r?\n/).map((l) => l.split(/\t/)).filter((p) => p.length >= 3).map((p) => ({ commit: p[0], at: p[1], subject: p.slice(2).join(' ') })) : []
      folds = { project: owner.projectId, decisions, commits }
    }
  } catch {
    // no shared board, or no owner on record: no folds are read
  }
  // The website's blocks, for the fourth check: its public pages are read (the block index, else the public list) and
  // nothing is ever sent. Unreachable: the check is not made, and the report says why.
  const site = siteOver(() => getClient())
  const website = await readWebsite((p, query) => site.request('GET', p, undefined, query))
  // What became of a helper an old board names: Evani.App's own record of it, looked at and not touched.
  const helperNow: MigrateSources['helperNow'] = (project, agent) => {
    const now = wiring?.helperNow(project, agent)
    return now ? { agent, ...now } : now
  }
  return { boardsDir, globalDir: path.join(data, COMMONS_GLOBAL_DIR), projects, ...(folds ? { folds } : {}), keys: keysFromCatalogue(tabData('data.js'), tabData('blockdata.js')), website, helperNow }
}
const switchDeps = (): SwitchDeps => ({
  open: COMMONS_SWITCH_OPEN,
  flow: flowNow,
  setFlow: (to) => {
    updateState((s) => {
      s.settings = { ...s.settings, commons: { ...(s.settings.commons ?? {}), flow: to } }
    })
  },
  closeFlow: closeCommonsFlow,
  sources: migrationSources,
  ledgerDir: LEDGER_DIR(),
  reportDir: path.join(app.getPath('userData'), 'commons-migration'),
  install: thisInstallId(),
  now: () => Date.now()
})

const ok = (v: unknown): RpcAnswer => ({ result: v })
// A refusal is an answer the caller reads ({ ok: false, code, words }), not a failed call: a helper fixes what it
// says and calls again.
const answer = (a: FlowAnswer<object>): RpcAnswer => ok(a)

// customTabsCore.ts routes the four flow calls here. Who is calling: a real click on the visible tab is the owner; an
// agent's action is the orchestrator, or one of the tab's helpers.
export async function commonsFlowCall(ctx: { projectId: string; tabId: string; gesture: boolean; hidden: boolean; agent?: { who: string; own: boolean; since?: number } }, method: string, params: Record<string, unknown>): Promise<RpcAnswer> {
  if (ctx.tabId !== COMMONS_TAB_ID) return { error: { code: COMMONS_RPC.notAllowed, message: 'The Evani.commons flow is for Evani.commons only.' } }
  // The migration and the switch-over: the same call, the owner's or the orchestrator's, under either flow.
  if (method === COMMONS_METHODS.flowCmd && isSwitchCmd(isObj(params.cmd) ? params.cmd : params)) {
    const by = ctx.agent ? (wiring?.helperOf(ctx.agent.who) || ctx.agent.own ? 'helper' : 'orchestrator') : ctx.gesture && !ctx.hidden ? 'owner' : null
    if (by === null) return ok({ ok: false, code: 'needs-click', words: 'A command needs the owner’s click in the visible tab, or an agent’s action' })
    return ok(await switchCmd(switchDeps(), isObj(params.cmd) ? params.cmd : params, by))
  }
  // Which flow runs, and nothing else (tab 1.5.148, view/boot.js): answered from the setting alone, at once, before the
  // flow is made, so the page never waits on the ledger or the website to know whether the old board may show.
  if (method === COMMONS_METHODS.flowState && params.flow_only === true) return answer(flowOnly())
  const f = theFlow()
  if (!f) return answer({ ok: false, code: COMMONS_FLOW_OFF, words: 'Evani.commons is not ready yet' })
  // The tab's "attention" read (3 Dec 2026): the same state call with view "attention", answered small (commonsAttention.ts).
  if (method === COMMONS_METHODS.flowState && params.view === 'attention')
    return answer(await f.attention(ctx.projectId, { ...(Number.isInteger(params.log_lines) ? { log_lines: params.log_lines as number } : {}), ...(params.include_waiting === true ? { include_waiting: true } : {}) }))
  if (method === COMMONS_METHODS.flowState) return answer(await f.state(ctx.projectId))
  if (method === COMMONS_METHODS.flowFile) return answer(await f.file(ctx.projectId, params))
  const helper = ctx.agent ? wiring?.helperOf(ctx.agent.who) ?? null : null
  const mine = helper !== null && helper.tabId === COMMONS_TAB_ID && helper.projectId === ctx.projectId ? helper.agentId : null
  if (method === COMMONS_METHODS.flowCmd) {
    const by = ctx.agent ? (mine !== null || ctx.agent.own ? `helper:${(mine ?? ctx.agent.who).replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 100)}` : 'orchestrator') : ctx.gesture && !ctx.hidden ? 'owner' : null
    if (by === null) return answer({ ok: false, code: 'needs-click', words: 'A command needs the owner’s click in the visible tab, or an agent’s action' })
    return answer(await f.cmd(ctx.projectId, isObj(params.cmd) ? params.cmd : params, by))
  }
  // The two proofs: only from an agent's action, and the caller is Evani.App's own record of it.
  if (!ctx.agent) return answer({ ok: false, code: 'ignored', words: 'A result is taken only from the helper’s own action call: nothing was recorded' })
  const caller: FlowCaller = { agent: mine, who: ctx.agent.who, ...(typeof ctx.agent.since === 'number' ? { since: ctx.agent.since } : {}) }
  if (method === COMMONS_METHODS.roundBuilt) return answer(await f.roundBuilt(ctx.projectId, caller, params))
  if (method === COMMONS_METHODS.roundReviewed) return answer(await f.roundReviewed(ctx.projectId, caller, params))
  return { error: { code: COMMONS_RPC.invalidParams, message: 'There is no such Evani.commons flow call.' } }
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
function flowOnly(): { ok: true; flow: 'old' | 'new'; flow_only: true; versions: { core: string; view: string } } {
  let core = ''
  let view = ''
  try {
    core = wiring?.core() ?? ''
    view = wiring?.view() ?? ''
  } catch {
    // the versions are only shown
  }
  return { ok: true, flow: flowNow(), flow_only: true, versions: { core, view } }
}

// The helper host's events for the Evani.commons tab (a helper's turn ended): customTabs.ts hands every one on.
export function commonsFlowHostEvent(projectId: string, tabId: string, event: Record<string, unknown>): void {
  if (tabId !== COMMONS_TAB_ID || event?.type !== 'result' || flowNow() !== 'new') return
  void theFlow()?.hostEvent(projectId, event).catch((e) => console.warn(`[commons] after a helper’s turn: ${(e as Error)?.message ?? e}`))
}

export async function closeCommonsFlow(): Promise<void> {
  const f = flow
  flow = null
  await f?.close().catch(() => undefined)
}
