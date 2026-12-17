// Custom tabs in the running app (the rules are in customTabsCore.ts, the shared words and
// types in src/shared/customTabs.ts):
//
//   Store     %APPDATA%\Evani.App\custom-tabs\<id>\ (app.getPath('userData')); updates and
//             installs never write there (tests/customTabs.test.mjs checks the scripts).
//   Hosting   each tab on its own vibedeck-artifact://t<random>/ origin, answered here before
//             the artifact viewer (artifactViewer.ts setCustomTabServer); the window shows it in a
//             sandboxed frame (CustomTabPage.tsx).
//   Bridge    the frame's JSON-RPC requests come through the window (customTabs:call) and are
//             checked in customTabsCore.ts: manifest, the user's approval, hidden tabs, rate.
//   Approval  only from the user's click on the tab's card (customTabs:approve); no tool and no
//             tab can approve. A tab added or changed by hand needs checking: the user chooses Check
//             with AI in Settings › Tabs (the same gate as every install, customTabSharing.ts), or an
//             agent fixes it with custom_tab_update.
//   Installs  every install path only stages a package for the compulsory check; the user's confirm
//             in Settings › Tabs installs it (customTabSharing.ts). The block list (tabBlocklistCore.ts)
//             switches off withdrawn gallery tabs.
//   Tools     custom_tab_* (customTabTool.ts); remove asks the user on a card in the chat.
//   Agents    custom_tab_actions / _read / _call (Claude: customTabTool.ts; Codex: deviceMcpHttpCore.ts),
//             checked in customTabActionsCore.ts; each run goes to the window's hidden runner
//             (customTabs:runAction, customTabActionHost.ts) and back (customTabs:actionResult); the
//             hidden copy's bridge calls carry the run's id and get the tab's own checks.
//   Updates   the build is noted at start; a new one raises "Check your custom tabs" once.
// Registered from index.ts.

import { BrowserWindow, ClipboardItem, app, clipboard, dialog, nativeImage, nativeTheme } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import type { Project } from '../shared/types'
import {
  CUSTOM_TAB_TOOL_NAMES,
  MANIFEST_FILE,
  RPC,
  STATE_WORDS,
  TAB_CALLABLE_TOOLS,
  customTabEntries as entriesOf,
  customTabGuide,
  customTabKey,
  fullToolName,
  isCoreTabView,
  lintTabPage,
  hasMojibake,
  MOJIBAKE_HINT,
  readTabRequest,
  tabRequestRefusal,
  rpcError,
  type CustomTabView,
  type TabResponse
} from '../shared/customTabs'
import { applyTabLists, hiddenTabsFor, isTabShown, withProjectTabChoice, withTabShown } from '../shared/projectTabs'
import { agentSurface, readActionOutcome, type ActionJob, type ActionOutcome } from '../shared/customTabActions'
import { isAbilityMethod } from '../shared/tabAbilities'
import { createCustomTabs, type CustomTabs, type ToolResult } from './customTabsCore'
import type { CopySaveDeps } from './tabCopySaveCore'
import { writeFileAtomicSync } from './atomicWriteCore'
import { createTabActions, type ActionCard, type TabActions } from './customTabActionsCore'
import { createWindowPage } from './windowPageCore'
import { setCustomTabDesk, type CustomTabAgentDesk } from './customTabTool'
import { onHookEvent } from './activity'
import { threadWakeHold } from './threadPauseGate'
import { setBlocksReceiver, syncEngineForBlocks } from './projectSync'
import { createCallerMap } from './planCore'
import { setCodexTabDesk, type CodexTabDesk } from './deviceMcpHttpCore'
import { codexRunOf } from './toolCallIdentity'
import { setCustomTabServer } from './artifactViewer'
import { registerTabOpenTiming } from './tabOpenTiming'
import { findProject, getState, updateState } from './store'
import { ceoOf } from '../shared/ceoMode'
import { ownerHoldsKnown } from './ownerHolds'
import { jobCeo } from './jobPermissionRuns'
import { publishFreeFor } from './publishSwitch'
import { buildInfo } from './update'
import * as chat from './chat'
import { nextStepsTools } from './nextStepsTool'
import { projectGoalTool } from './projectGoalTool'
import { resourceTools } from './resourceTool'
import { evaniTools } from './evaniTool'
import { devStatusTools } from './evaniDevStatusTool'
import { deviceTools } from './devicesTool'
import { mailAssistTools } from './mailAssistTool'
import { xWebTools } from './xWebTool'
import { registerTabSharing } from './customTabSharing'
import { createTabBlocklist, type TabBlocklistStore } from './tabBlocklistCore'
import { evaniServerOrigin } from './evaniPlatform'
import type { TabSharing } from './customTabSharingCore'
import { LAUNCH_PAD_TAB, LAUNCH_PAD_TOOL } from '../shared/launchPad'
import { LAUNCH_PAD_TEMPLATE_PINS } from '../shared/launchPadTemplate'
import { launchPadFor } from './launchPad'
import { emeshOffered, emeshPins, emeshService } from './emeshService'
import { EMESH_TAB_ID } from '../shared/emeshService'
import { createTabAbilities, helperLook, runStateOf, type AbilityTab, type TabAbilitiesCore, type TabStall } from './tabAbilitiesCore'
import { isSideBySide } from './sideBySide'
import { builtinTabRoots, commonsAttestCall, commonsDesk, setCommonsHelperLookup, setCommonsSceneDeskSource } from './commons'
import { commonsSceneDesk, commonsSceneHostEvent, setCommonsSceneWiring } from './commonsSceneWiring'
import { commonsFlowCall, commonsFlowHostEvent, commonsHelperWritable, commonsSeatClosed, commonsSeatHandingIn, setCommonsFlowWiring } from './commonsFlow'
import { setHandInCheck } from './handInCheck'
import { COMMONS_TAB_ID, commonsFlowOf } from '../shared/commons'
import { retiredAction } from './commonsOldRetiredCore'
import { finishedCards, registerFinishedCards } from './finishedCards'
import { boardSaved, registerFinishedModels } from './finishedModels'
import { tabHelperSettled } from './finishedJobs'
import { startTabBundles, tabBundles } from './tabBundles'
import { usagePauseOf } from './usagePauseControl'
import { setTabAgentSink } from './tabAgentSink'
import { tabAgentBriefLead, tabAgentMessageLead } from '../shared/bible/tools'
import { keepTabMessage } from './taskBriefs'
import { memoryOf, wakeTabHelper } from './tabWakeCore'
import { beforeLaunch, type ThreadAttempt } from './threadReceiptCore'
import { randomUUID } from 'node:crypto'
import { stopRefusal } from '../shared/stopHold'
import { safetyGuideNote } from './safety'
import { endRuns, getActivity, onActivityChange, setCommonsWritable, setRunEnd, unarchiveThread, updateExternalRun } from './activity'
import { tabWakeArchive } from '../shared/tabHelper'
import { carriedFromOf, currentCarrierOf, handedOverRun, liveCarrierOf, liveRun, titleOf } from '../shared/carriedOn'
import { computerQueueStateOf } from './computerQueue'
import { pauseGate } from './pauseGateCore'
import type { ThreadMessage } from '../shared/types'
import { generateImageDesk } from './generateImageTool'
import { SAVED_LINE } from '../shared/generatedImages'
import { childTitle, tabParentRequest } from '../shared/tabParent'
import { maxWorkerOff, workerPolicyOf } from '../shared/workers'

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

const TOOL_TIMEOUT_MS = 90_000
// A tab's helper the tab stopped (or replaced): its Threads row's line.
const TAB_STOPPED_WHY = 'Evani.App stopped it for its tab (the tab stopped or replaced this helper).'

function broadcast(channel: string, ...args: unknown[]): void {
  for (const w of BrowserWindow.getAllWindows?.() ?? []) if (!w.webContents.isDestroyed()) w.webContents.send(channel, ...args)
}

// The Evani tools a tab may call, as the project's own MCP server has them.
function toolsFor(project: Project): SdkMcpToolDefinition<any>[] {
  return [
    ...nextStepsTools(project),
    projectGoalTool(project),
    ...resourceTools(),
    ...evaniTools(project),
    ...devStatusTools(project),
    ...deviceTools(project),
    ...mailAssistTools(project),
    ...xWebTools(project)
  ]
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) })

// One tool call from a tab (already checked by customTabsCore.ts): its arguments checked against
// the tool's own schema, run with a time limit, stopped with the frame.
async function runTool(projectId: string, name: string, args: Record<string, unknown>, signal?: AbortSignal, context?: { tabId: string; mode: string; gesture?: boolean; pinned?: boolean }): Promise<ToolResult> {
  if (!Object.prototype.hasOwnProperty.call(TAB_CALLABLE_TOOLS, name)) return text(`"${name}" isn’t a tool custom tabs can use.`, true)
  if (name === LAUNCH_PAD_TOOL) return launchPadFor(projectId, args, context)
  const project = findProject(projectId)
  const def = toolsFor(project).find((d) => d.name === name)
  if (!def) return text(`${name} isn’t available right now.`, true)
  const parsed = z.object(def.inputSchema).safeParse(args)
  if (!parsed.success) return text(`The arguments for ${name} aren’t right: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ')}`, true)
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TOOL_TIMEOUT_MS)
  const stop = () => ctl.abort()
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const r = (await Promise.race([
      def.handler(parsed.data, { signal: ctl.signal }),
      new Promise<never>((_, rej) => ctl.signal.addEventListener('abort', () => rej(new Error('it took too long')), { once: true }))
    ])) as ToolResult
    return r
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

let core: CustomTabs | null = null
let sharing: TabSharing | null = null
// Evani's block list (tabBlocklistCore.ts): a withdrawn gallery tab is switched off, and the user is told once.
let blocklist: TabBlocklistStore | null = null
function blocks(): TabBlocklistStore {
  return (blocklist ??= createTabBlocklist({
    dataDir: app.getPath('userData'),
    origin: evaniServerOrigin,
    fetch: (u, i) => globalThis.fetch(u, i as RequestInit),
    changed: () => broadcast('customTabs:changed', tabs().scan())
  }))
}
function tabs(): CustomTabs {
  return (core ??= createCustomTabs({
    dataDir: app.getPath('userData'),
    now: () => Date.now(),
    project: (projectId) => {
      const p = getState().projects.find((x) => x.id === projectId)
      return p ? { name: p.name, path: p.path, hiddenTabs: hiddenTabsFor(p, getState().settings) } : null
    },
    // The window sends what it shows; this is only the fallback (Sticker Shop and "system" resolved).
    theme: () => {
      const t = getState().settings.theme
      return t === 'dark' || t === 'light' ? t : nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    },
    runTool,
    importBlockReason: (id) => sharing?.blockReason(id),
    blockedBy: (t) => {
      const e = blocks().match(t)
      return e ? { reason: e.reason } : null
    },
    abilities: (ctx, tab, method, params) => abilities().call(ctx, tab, method, params),
    // The account's Evani.commons block state (commonsBlocksCore.ts, docs/as-account-blocks.md): the linked PCs it goes to over
    // Sync with…'s Evani.Link channel, and the last move of a project's working Evani.commons helpers (lease liveness).
    blocksLink: {
      thisPc: () => syncEngineForBlocks().blocksMe(),
      peers: () => syncEngineForBlocks().blocksPeers(),
      send: (pc, body) => syncEngineForBlocks().blocksSend(pc, body),
      onReceive: (fn) => setBlocksReceiver(fn)
    },
    helperAliveAt: (projectId, tabId) => abilities().helperAliveAt(projectId, tabId),
    copySave: tabCopySave,
    // Evani.App's own tabs (Evani.commons) and their "commons" ability (commons.ts, docs/evani-commons.md).
    builtinRoots: builtinTabRoots(),
    // The Launch Pad page this Evani.App ships, file by file: only a page served exactly these files may start a release.
    // and the E.Mesh tab's (TOOL-47): only its page served exactly the files Evani.App ships may start, stop or install E.Mesh.
    pinnedFiles: (tabId) => (tabId === LAUNCH_PAD_TAB ? LAUNCH_PAD_TEMPLATE_PINS : tabId === EMESH_TAB_ID ? emeshPins() : null),
    // E.Mesh's service (emeshService.ts): its state, and Start, Stop and Install on the owner's click in its own tab.
    emeshService: (ctx, verb) => emeshService().call(verb, { click: ctx.click }),
    // The E.Mesh tab is listed only on a PC that can run it (the owner, 4 Dec 2026).
    builtinOffered: (id) => (id === EMESH_TAB_ID ? emeshOffered() : true),
    // Signed over-the-air updates of the built-in tabs (tabBundlesCore.ts, Bible REPO-19; the shipped copy is the fallback).
    bundles: tabBundles(),
    commons: (ctx, method, params) => commonsDesk((projectId, tabId, event) => broadcast('customTabs:agentEvent', { projectId, tabId, event })).call(ctx, method, params),
    // The clean rebuild's flow (commonsFlow.ts): off unless the setting commons.flow is "new".
    commonsFlow: (ctx, method, params) => commonsFlowCall(ctx, method, params),
    // While it is "new", the old board's page starts, wakes, sends, claims and saves nothing (commonsOldRetiredCore.ts).
    commonsFlowNow: () => commonsFlowOf(getState().settings),
    // Finished cards and pins in the orchestrator chat (the chat ability; finishedCards.ts, TOOL-29).
    chat: (ctx, method, params) => finishedCards().call(ctx, method, params),
    // A finished Evani.commons column's 3D model in the orchestrator chat (finishedModels.ts), never in a side-by-side copy.
    boardSaved: (projectId, data) => {
      if (!isSideBySide()) boardSaved(projectId, data)
    },
    changed: () => broadcast('customTabs:changed', tabs().list())
  }))
}

// ---- Copy and Save for a tab's own page (tabCopySaveCore.ts; TOOL-26) ----
// Your clipboard is only written (never read for a tab), and a file goes only where you chose in the Save window.
let saving = false
const tabCopySave: CopySaveDeps = {
  copy: async (what) => {
    if ('text' in what) await clipboard.writeText(what.text)
    else {
      const img = nativeImage.createFromBuffer(what.image)
      if (img.isEmpty()) throw new Error('that picture could not be read')
      // The Rust shell's clipboard takes a picture (shim/native.cjs writeImage); Electron 44's takes clipboard items.
      const legacy = clipboard as unknown as { writeImage?: (i: typeof img) => unknown }
      if (typeof legacy.writeImage === 'function') await legacy.writeImage(img)
      else await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(img.toPNG())], { type: 'image/png' }) })])
    }
  },
  saveAs: async (o) => {
    // One Save window at a time: a second click while one is open waits for nothing.
    if (saving) return null
    saving = true
    try {
      let dir = ''
      try { dir = app.getPath('downloads') } catch { dir = '' }
      const win = mainWindow()
      const opts = { title: 'Save as', defaultPath: dir ? path.join(dir, o.name) : o.name, filters: [o.filter, { name: 'All files', extensions: ['*'] }] }
      const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
      if (r.canceled || !r.filePath) return null
      writeFileAtomicSync(r.filePath, o.bytes)
      return { path: r.filePath }
    } finally {
      saving = false
    }
  }
}

// ---- A tab's abilities: helpers it starts (the rules: tabAbilitiesCore.ts; TOOL-26) ----

// How a helper's run ended, as Threads recorded it.
function runEnd(projectId: string, agentId: string): 'done' | 'failed' | 'stopped' | null {
  const run = getActivity(projectId).runs.find((r) => r.id === agentId)
  if (!run) return null
  return run.endedHow === 'stopped' ? 'stopped' : run.endedHow ? 'failed' : 'done'
}

// Its Threads row now: still going, or ended (how and when). What agents.list and agents.status report (1c).
function runState(projectId: string, agentId: string): ReturnType<typeof runStateOf> | null {
  const run = getActivity(projectId).runs.find((r) => r.id === agentId)
  return run ? runStateOf(run) : null
}

// The tab's actions and reads a helper it started may use (names and one line each), for the helper's brief.
function tabOffersFor(tabId: string): { id: string; actions: { name: string; description: string }[]; reads: { name: string; description: string }[] } {
  const m = tabs().agentInfo(tabId)?.manifest
  const surface = m ? agentSurface(m) : { actions: [], reads: [] }
  const line = (e: { name: string; description: string }) => ({ name: e.name, description: e.description })
  return { id: tabId, actions: surface.actions.map(line), reads: surface.reads.map(line) }
}

let abilitiesCore: TabAbilitiesCore | null = null
function abilities(): TabAbilitiesCore {
  return (abilitiesCore ??= createTabAbilities({
    dataDir: app.getPath('userData'),
    now: () => Date.now(),
    // Evani.App's own card, drawn by the window above the tab's frame (CustomTabPage.tsx); only the owner's click answers it.
    ask: (a) => broadcast('customTabs:abilityAsk', a),
    closeAsk: (a) => broadcast('customTabs:abilityAskClosed', a.id),
    notify: (projectId, line) => chat.postNotice(projectId, line, 'info'),
    emit: (projectId, tabId, event) => {
      broadcast('customTabs:agentEvent', { projectId, tabId, event })
      // The end of an Evani.commons helper's turn also goes to the new flow's starter and runner (commonsFlow.ts; nothing under "old").
      commonsFlowHostEvent(projectId, tabId, event as Record<string, unknown>)
      // A scene helper's turn that ended without its answer ("Build your own scene").
      commonsSceneHostEvent(tabId, event as Record<string, unknown>)
    },
    changed: (tabId) => broadcast('customTabs:abilitiesChanged', tabId),
    roster: (projectId) => {
      const p = getState().projects.find((x) => x.id === projectId)
      return p ? workerDesk?.names(p) ?? [] : []
    },
    workerOff: (projectId, worker) => {
      const p = getState().projects.find((x) => x.id === projectId)
      return p ? maxWorkerOff(worker, workerPolicyOf(p)) : undefined
    },
    accounts: () => workerDesk?.accounts() ?? [],
    // A helper is its own agent: started and woken outside any tab run (customTabActionsCore.ts outsideRun), so its own
    // later custom_tab_call and custom_tab_read are never refused as a loop of the run that started it (column 90, 24 Nov).
    startAgent: (r) =>
      actions().outsideRun(async () => {
        const project = findProject(r.projectId)
        const desk = await loadWorkerDesk()
        // Its brief: who started it and what that means (TOOL-26), the tab's task, and the owner's safety guide in full.
        const prompt = [tabAgentBriefLead(r.tabName, tabOffersFor(r.tabId)), r.spec.brief, safetyGuideNote(r.projectId)].filter(Boolean).join('\n\n')
        // Its column's own parent row (src/shared/tabParent.ts): filed there, never under the orchestrator's request, and
        // listed by its role under the parent title.
        const request = r.parent ? tabParentRequest({ projectId: r.projectId, folder: project.path, tabId: r.tabId, key: r.parent.key, title: r.parent.title }) : undefined
        return desk.start(project, {
          tabId: r.tabId,
          worker: r.spec.worker,
          title: r.parent ? childTitle(r.spec.title, r.spec.role) : r.spec.title,
          prompt,
          topic: r.spec.topic ?? (r.parent ? r.parent.title : `${r.tabName} tab helpers`),
          ...(request ? { request } : {}),
          ...(r.continuesRun ? { continues: r.continuesRun } : {}),
          // Its own placement id, when the start names one (F-21): a retry under a new id is never "the same dispatch".
          ...(r.spec.placement ? { placement: r.spec.placement } : {}),
          ...(r.spec.model ? { model: r.spec.model } : {}),
          ...(r.spec.effort ? { effort: r.spec.effort } : {}),
          ...(r.account ? { account: r.account.id } : {}),
          openAiByOwner: r.openAiByOwner,
          creditByOwner: r.creditByOwner,
          claim: r.claim
        })
      }),
    wakeAgent: (projectId, agentId, message, tabName) =>
      actions().outsideRun(async () => {
        // A tab's message is not the owner's: Restart & update's pause holds it like any automatic start.
        const held = pauseGate.blocked('worker', projectId)
        if (held) return { ok: false, error: held }
        // Its thread is paused (the orchestrator's thread_pause, or the owner's own pause): nothing is woken on it. A wait,
        // never a failed wake (F-61: a pause is a state of the thread, and every start path asks first).
        const paused = threadWakeHold(projectId, agentId)
        if (paused) return { ok: false, error: paused.words, paused: true }
        // A parked helper archived by the orchestrator or the tidy (its column had no open round) that the tab picks up again
        // comes back to Threads with its new round, saying so; one the orchestrator archived as a duplicate is not woken and
        // stays archived; the owner's own archive stays (src/shared/tabHelper.ts tabWakeArchive, src/shared/ownerArchive.ts).
        const parked = getActivity(projectId).runs.find((r) => r.id === agentId)
        const onArchive = tabWakeArchive(parked?.archived, tabName)
        if (onArchive.act === 'refuse') {
          console.log(`[custom-tabs] ${agentId}: not woken by the ${tabName} tab: ${onArchive.error}`)
          return { ok: false, error: onArchive.error }
        }
        if (onArchive.act === 'revive' && unarchiveThread(projectId, agentId, onArchive.note)) console.log(`[custom-tabs] ${agentId}: brought back from Archived ${onArchive.note}`)
        const { deliverDirectThread, startFresh } = await import('./threadDirect')
        const messages = [{ text: `${tabAgentMessageLead(tabName)}\n${message}` } as ThreadMessage]
        // The tab's newest message to this helper: a carry-on of it (its memory got long) starts from this, not from the
        // brief of the round it was first started for (src/shared/rootBrief.ts).
        keepTabMessage(projectId, agentId, message)
        // Its memory nearly full: a fresh helper with the tab's message, its notes and the root brief, never the long
        // conversation; otherwise its conversation is resumed (src/main/tabWakeCore.ts).
        const tabId = abilities().tabOfHelper(agentId)
        const fromTab = { lead: tabAgentBriefLead(tabName, tabId ? tabOffersFor(tabId) : undefined) }
        // A tab's live request has no owner authority. Recheck the target
        // after asynchronous preparation and report an ambiguous start to
        // the tab without dispatching the same work through another route.
        const launch = <T>(id: string, start: (guard: ThreadAttempt) => Promise<T>) => {
          const check = () => {
            const run = getActivity(projectId).runs.find(r => r.id === id)
            const why = stopRefusal(run) || pauseGate.blocked('worker', projectId) || threadWakeHold(projectId, id)?.words
            if (why) throw Error(why)
          }
          return beforeLaunch({ id: randomUUID(), begin: check }, guard => { check(); return start(guard) })
        }
        return wakeTabHelper(agentId, {
          tokens: async (id) => {
            const { getThreadContexts } = await import('./contextInfo')
            return memoryOf((await getThreadContexts(findProject(projectId), [id]))[id])
          },
          deliver: id => launch(id, guard => deliverDirectThread(projectId, id, messages, undefined, guard)),
          startFresh: (id, why) => launch(id, attempt => startFresh(projectId, id, messages, why, { fromTab, attempt })),
          // It handed over at full memory: a fresh helper carries it on, never its full conversation (2026-12-07, column 150).
          handedOver: (id) => !!getActivity(projectId).runs.find((r) => r.id === id && r.endedAt && !r.handedOverWhy && handedOverRun(r))
        })
      }),
    // A tab's stop or takeover is Evani.App's, never "You stopped it" (src/shared/stopBy.ts; 2026-11-08, columns 23 and 29).
    // Its Threads run ends as stopped too, so the Stop holds (src/shared/stopHold.ts): a helper still on the helper host
    // after a restart, which the stop above may not reach yet, is ended there by the take-back instead of carrying on
    // (2026-11-19, Holy Hell columns 18 and 28: the tab's stop found no session, the author was taken back and worked on
    // beside the replacement the tab started).
    stopAgent: async (projectId, agentId) => {
      await chat.stopAgentTask(projectId, agentId, 'app')
      endRuns(projectId, [agentId], TAB_STOPPED_WHY, 'stopped', 'app')
    },
    engineLive: (projectId, runId) => chat.liveAgentTasks(projectId).includes(runId),
    // evani.notify: an automatic message in the project's orchestrator chat, headed as the tab's (tabNoticeLead), the way the
    // message hub reaches it (agentHub.ts); a thrown reason is the tab's answer, and it may send the same notice again later.
    // Outside any tab run too: the chat it may open or wake is the orchestrator's own session (outsideRun, as startAgent).
    tellOrchestrator: (projectId, text, shown) =>
      actions().outsideRun(async () => {
        if (isSideBySide()) throw new Error('a side-by-side copy never messages the orchestrator')
        const project = findProject(projectId)
        if (usagePauseOf(projectId)) throw new Error('a usage pause holds this project')
        if (!chat.chatStatus(projectId).open) await chat.openChat(project)
        if (usagePauseOf(projectId)) throw new Error('a usage pause holds this project')
        chat.sendMessage(project, text, [], { auto: true, shown })
      }),
    lastMove: (projectId, agentId) => getActivity(projectId).runs.find((r) => r.id === agentId)?.lastAt,
    // Its heavy step waiting in the computer queue, or its job running there (read only: agents.options "computer-queue").
    computerQueue: (projectId, runId) => computerQueueStateOf(projectId, runId),
    // One carrier at a time (src/shared/carriedOn.ts): the run itself while it still works, else the live run carrying it on.
    liveCarrier: (projectId, runId) => {
      const runs = getActivity(projectId).runs
      const self = runs.find((r) => r.id === runId)
      const by = self && self.endedAt === undefined && liveRun(self) ? self : liveCarrierOf(runId, runs)
      return by ? { id: by.id, title: titleOf(by) } : null
    },
    // A tab's helper carried on by any path (src/shared/carriedOn.ts): the tab follows the Threads chain both ways.
    carriedFrom: (projectId, runId) => carriedFromOf(runId, getActivity(projectId).runs),
    carrierNow: (projectId, runId) => {
      const runs = getActivity(projectId).runs
      const by = currentCarrierOf(runId, runs)
      return by ? { id: by.id, title: titleOf(by), live: liveRun(by) } : null
    },
    runSteps: (projectId, runId) => getActivity(projectId).runs.find((r) => r.id === runId)?.steps,
    // A helper the tab replaced: stopped if it still runs (its Threads row ends as stopped), then thread_fix_state's own
    // check reads its state again from the facts (a finished turn that still reads Working gets its end).
    closeAgent: async (projectId, agentId, running, why) => {
      if (running) {
        await chat.stopAgentTask(projectId, agentId, 'app').catch(() => {})
        // The Stop holds (as stopAgent above): a take-back after a restart never revives a replaced helper.
        endRuns(projectId, [agentId], TAB_STOPPED_WHY, 'stopped', 'app')
      }
      if (!getActivity(projectId).runs.some((r) => r.id === agentId)) return
      const { fixThreadState } = await import('./threadRepairTool')
      await fixThreadState(projectId, agentId, why.slice(0, 200))
    },
    abilityTab: (tabId) => tabs().abilityTab(tabId) as AbilityTab | null,
    tabKnown: (tabId) => tabs().known(tabId),
    // Evani.commons's own "finished" (max rounds, goal reached, stopped), from its saved board: such a column is never stalled.
    closedColumns: (tabId, projectId) => tabs().closedColumns(tabId, projectId),
    flowSeatClosed: (_projectId, agentId) => commonsSeatClosed(agentId),
    flowSeatHandingIn: (_projectId, agentId) => commonsSeatHandingIn(agentId),
    syncHelper: (projectId, agentId, tabId, settled, stalled) => {
      const run = getActivity(projectId).runs.find((r) => r.id === agentId)
      if (!run) return
      // Marked as a tab's helper, whether its tab can still wake it, and whether its column stalled (src/shared/tabHelper.ts).
      const cur = run.tabHelper
      const stall = !settled && !!stalled
      if (!cur || cur.tabId !== tabId || !!cur.settledAt !== settled || !!cur.stalledAt !== stall)
        updateExternalRun(projectId, agentId, { tabHelper: { tabId, ...(settled ? { settledAt: cur?.settledAt ?? Date.now() } : {}), ...(stall ? { stalledAt: cur?.stalledAt ?? Date.now() } : {}) } })
      // Its tab settled it just now: its job is finished, and a 3D model it made shows in the chat (finishedJobs.ts).
      if (settled && cur?.tabId === tabId && !cur.settledAt && !isSideBySide()) tabHelperSettled(projectId, agentId, tabId)
      // A plan left open by a turn that ended normally is no failure here: the tab drives its plan.
      if (run.end?.kind === 'failed' && run.end.failure === 'incomplete') setRunEnd(projectId, agentId, undefined)
    },
    runEnd,
    runState,
    runCredit: (projectId, agentId) => workerDesk?.credit(projectId, agentId) ?? false,
    projectName: (projectId) => getState().projects.find((x) => x.id === projectId)?.name ?? null,
    projectRoot: (projectId) => getState().projects.find((x) => x.id === projectId)?.path ?? null,
    guideRoots: () => [app.getAppPath(), path.join(__dirname, '..', '..'), process.resourcesPath ?? ''],
    // ChatGPT pictures: the generate_image tool's own path (its first use in a project asks the owner on its own card,
    // unless the owner's click on the tab's Go started the run this picture is for: TOOL-26).
    generateImage: async (projectId, prompt, transparent, ownerClick, referenceImages) => {
      const desk = generateImageDesk()
      if (!desk) return { ok: false, error: 'Pictures from ChatGPT aren’t available right now.' }
      const r = await desk.generate(projectId, { prompt, ...(transparent ? { transparent_background: true } : {}), ...(referenceImages?.length ? { reference_images: referenceImages } : {}) }, undefined, ownerClick ? { ownerClick: true } : undefined)
      const said = r.content.map((c) => c.text).join('\n')
      const rel = said.match(new RegExp(`^${SAVED_LINE}(.+)$`, 'm'))?.[1]?.trim()
      return !r.isError && rel ? { ok: true, path: rel.replace(/\\/g, '/') } : { ok: false, error: said.split('\n')[0] || 'No picture was made.' }
    },
    accountList: (projectId) => {
      const p = getState().projects.find((x) => x.id === projectId)
      return p && workerDesk ? workerDesk.list(p) : { accounts: [], workers: [] }
    }
  }))
}

// Tabs whose run is open in this project while their helpers wait for them (stuckNoticeCore.ts, threadCheck.ts). Never starts
// anything: with no tab abilities used yet it answers none.
export function customTabStalls(projectId: string): TabStall[] {
  if (!abilitiesCore) return []
  return abilitiesCore.stalls().filter((s) => s.projectId === projectId)
}

// Reload a tab's hidden background copy (the window's customTabKeepAlive.ts does it; if it should be running and isn't, it starts).
export function relaunchCustomTabCopy(tabId: string, projectId: string): void {
  broadcast('customTabs:relaunchCopy', { tabId, projectId })
}

// The worker start, loaded when a tab first uses its abilities (workerAccount.ts pulls in the chat and the accounts).
interface WorkerDesk {
  names(p: Project): string[]
  accounts(): { id: string; name: string; provider: 'claude' | 'openai' | 'credit' | 'own'; usable: boolean }[]
  credit(projectId: string, agentId: string): boolean
  start: typeof import('./workerAccount').startTabWorker
  list: typeof import('./workerAccount').tabAccountList
}
let workerDesk: WorkerDesk | null = null
async function loadWorkerDesk(): Promise<WorkerDesk> {
  if (workerDesk) return workerDesk
  const w = await import('./workerAccount')
  return (workerDesk = { names: w.tabWorkerNames, accounts: w.tabAccountChoices, start: w.startTabWorker, list: w.tabAccountList, credit: w.tabRunCredit })
}

// ---- Agents using a tab's actions and reads (the rules: customTabActionsCore.ts) ----

// Which agent made a custom_tab_read / custom_tab_call / custom_tab_actions call (the PreToolUse hook
// says, as for the plan tools: planControl.ts), for the per-agent rate and the log.
const ACTION_TOOL_FULL_NAMES = [CUSTOM_TAB_TOOL_NAMES.actions, CUSTOM_TAB_TOOL_NAMES.read, CUSTOM_TAB_TOOL_NAMES.call].map(fullToolName)
const callers = createCallerMap(200, ACTION_TOOL_FULL_NAMES)
onHookEvent((project, event, _activity, input) => {
  if (event === 'PreToolUse') callers.note(project.id, input)
})

// Runs waiting for the window's hidden runner (customTabActionHost.ts), by run id.
const runs = new Map<string, (outcome: ActionOutcome) => void>()

// The window's page: while it crashed and isn't back, runs are refused at once (windowPageCore.ts).
const windowPage = createWindowPage()

// index.ts, for the main window: its page ending ends the runs waiting in it; a load brings it back.
export function watchWindowPage(win: BrowserWindow): void {
  win.webContents.on('render-process-gone', (_e, details) => {
    windowPage.gone((details as { recovering?: boolean } | undefined)?.recovering)
    const r = windowPage.refusal()
    if (r) for (const finish of [...runs.values()]) finish({ ok: false, error: r.text, code: r.code })
  })
  win.webContents.on('did-finish-load', () => windowPage.loaded())
}

// The window that runs hidden copies of tabs: Evani.App's own main window.
const mainWindow = (): BrowserWindow | undefined => (BrowserWindow.getAllWindows?.() ?? []).find((w) => !w.isDestroyed() && !w.webContents.isDestroyed())

function runInTab(job: ActionJob, signal: AbortSignal): Promise<ActionOutcome> {
  return new Promise((resolve) => {
    const down = windowPage.refusal()
    if (down) return resolve({ ok: false, error: down.text, code: down.code })
    const win = mainWindow()
    if (!win) return resolve({ ok: false, error: 'Evani.App’s window isn’t open, so the tab can’t run.', code: 'no-window' })
    const finish = (o: ActionOutcome) => {
      if (!runs.delete(job.runId)) return
      signal.removeEventListener('abort', stop)
      resolve(o)
    }
    const stop = () => {
      if (!win.webContents.isDestroyed()) win.webContents.send('customTabs:cancelAction', job.runId)
      finish({ ok: false, error: 'It was stopped.', code: 'stopped' })
    }
    runs.set(job.runId, finish)
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    win.webContents.send('customTabs:runAction', job)
  })
}

// The owner's own card (ownerWaits: an agent's restart of a column he stopped) opens the project chat quietly if it is closed and
// waits for his click (chat.ts askOwnerChoiceInChat); every other action card asks as before.
const askCard = (projectId: string, card: ActionCard, signal?: AbortSignal) => {
  const ask = {
    agentId: card.agentId,
    label: card.label,
    detail: card.detail,
    ...(card.raw ? { raw: card.raw } : {}),
    step: { tool: fullToolName(CUSTOM_TAB_TOOL_NAMES.call), category: card.category, why: card.why },
    allowLabel: card.allowLabel,
    ...(card.onceLabel ? { onceLabel: card.onceLabel } : {}),
    declineLabel: card.declineLabel,
    userOnly: card.userOnly
  }
  return card.ownerWaits ? chat.askOwnerChoiceInChat(projectId, ask, signal) : chat.askChoiceInChat(projectId, ask, signal)
}

let actionsCore: TabActions | null = null
function actions(): TabActions {
  return (actionsCore ??= createTabActions({
    tabs: tabs(),
    project: (projectId) => {
      const p = getState().projects.find((x) => x.id === projectId)
      return p ? { name: p.name, path: p.path, hiddenTabs: hiddenTabsFor(p, getState().settings) } : null
    },
    // The old Evani.commons board's actions are refused while the new flow runs (commonsOldRetiredCore.ts).
    retired: (tabId, type, name) => (tabId === COMMONS_TAB_ID ? retiredAction(commonsFlowOf(getState().settings), type, name) : null),
    ask: askCard,
    runInTab,
    now: () => Date.now(),
    ownHelper: (tabId, projectId, who) => {
      const t = tabs().abilityTab(tabId)
      return !!t && abilities().ownHelper(t, projectId, who)
    },
    tabHelper: (who) => abilities().tabHelper(who),
    notCurrent: (tabId, projectId, who) => abilities().notCurrent(tabId, projectId, who),
    pageDown: () => windowPage.refusal(),
    // CEO mode at the action (OWN-13, the fifth review's S2): his holds and publish switch. A project that can't be
    // found throws, so the action counts as CEO mode on with his holds unknown (fail closed).
    // `who`: the calling helper; its job requested in CEO mode keeps these checks after the project's switch goes off
    // (OWN-13, jobPermissionRuns.ts). A mark that can't be read counts as on.
    // The Evani.commons tab's reviews: the reviewer's model from Evani.App's own record of the calling session (commons.ts).
    attest: (x) => commonsAttestCall(x),
    ceo: (projectId, who) => {
      const p = getState().projects.find((x) => x.id === projectId)
      if (!p) throw new Error('The project can’t be found.')
      const job = who && who !== 'orchestrator' ? jobCeo(projectId, who) : 'none'
      if (!ceoOf(p) && job !== 'on' && job !== 'unread') return null
      return { ownerHolds: ownerHoldsKnown(projectId), publishFree: publishFreeFor(projectId, who) }
    }
  }))
}

const toolUseIdOf = (extra: unknown): string | undefined => {
  const id = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta?.['claudecode/toolUseId']
  return typeof id === 'string' ? id : undefined
}

// The three tools for Claude agents (customTabTool.ts) and Codex runs (deviceMcpHttp.ts).
export const customTabAgentDesk: CustomTabAgentDesk = {
  actions: (projectId, args, extra) => actions().list({ projectId, who: codexRunOf(extra) ?? callers.who(projectId, toolUseIdOf(extra), args) }, args),
  read: (projectId, args, extra, signal) => actions().read({ projectId, who: codexRunOf(extra) ?? callers.who(projectId, toolUseIdOf(extra), args) }, args, signal),
  // `sure`: tied to its agent by the call's own tool-use id (the Evani.commons reviews' model is recorded only then).
  call: (projectId, args, extra, signal) => {
    const run = codexRunOf(extra)
    const caller = run ? { who: run, sure: true } : callers.which(projectId, toolUseIdOf(extra), args)
    return actions().call({ projectId, ...caller }, args, signal)
  }
}

// A Codex run's calls (deviceMcpHttp.ts; no hook ids): `who` is its run id (its Threads row), or "codex"
// for a helper with no row. The run id is Evani.App's own (the endpoint it gave that run), so it is sure.
const codexDesk: CodexTabDesk = {
  actions: async (projectId: string, who: string, args: unknown) => actions().list({ projectId, who }, args),
  read: (projectId: string, who: string, args: unknown, signal?: AbortSignal) => actions().read({ projectId, who }, args, signal),
  call: (projectId: string, who: string, args: unknown, signal?: AbortSignal) => actions().call({ projectId, who, sure: who !== 'codex' }, args, signal)
}

// Test instances only (headless, VIBEDECK_CHAT_TEST=1): an agent's calls as the real tools make them,
// with the real cards and the window's hidden runner (scripts/custom-tab-actions-ui-check.mjs).
if (process.env.VIBEDECK_HEADLESS === '1' && process.env.VIBEDECK_CHAT_TEST === '1') {
  ;(globalThis as { __evaniTabActionsTest?: unknown }).__evaniTabActionsTest = {
    list: (projectId: string, args: unknown) => codexDesk.actions(projectId, 'orchestrator', args),
    read: (projectId: string, args: unknown) => codexDesk.read(projectId, 'orchestrator', args),
    call: (projectId: string, args: unknown) => codexDesk.call(projectId, 'orchestrator', args)
  }
}

// ---- The tools' answers ----

const asksLine = (v: CustomTabView) =>
  [...v.asks.tools.map((t) => `${t.name} (${t.words})`), ...v.asks.network.map((h) => `network: ${h}`)].join(', ') || 'nothing (no tools, no network)'

const approvalLine = (v: CustomTabView) => (v.approval === 'approved' ? 'allowed by the user' : v.approval === 'needed' ? 'waiting for the user to allow it on the tab' : 'nothing to allow')

function viewLines(v: CustomTabView): string {
  return [
    `${v.name} (id ${v.id}${v.version ? `, v${v.version}` : ''}${v.apiVersion !== undefined ? `, apiVersion ${v.apiVersion}` : ''}${isCoreTabView(v) ? ', part of Evani.App: not a custom tab, so it can’t be changed, shared or removed' : ''}): ${STATE_WORDS[v.state]}${v.reason ? ` — ${v.reason}` : ''}`,
    `  asks for: ${asksLine(v)}; ${approvalLine(v)}`
  ].join('\n')
}

function listText(): ToolResult {
  const views = tabs().scan()
  if (!views.length) return text('There are no custom tabs yet. custom_tab_guide explains how to make one.')
  return text(`Custom tabs (in every project’s tab bar unless hidden there):\n${views.map(viewLines).join('\n')}`)
}

function filesOf(dir: string): string[] {
  const out: string[] = []
  const walk = (abs: string, rel: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (!rel && e.name.toLowerCase() === 'data') continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(abs, e.name), r)
      else out.push(r)
      if (out.length > 400) return
    }
  }
  try {
    walk(dir, '')
  } catch {
    // listed as far as it could be
  }
  return out.sort()
}

function checkText(args: unknown): ToolResult {
  const id = String((args as { id?: unknown } | null)?.id ?? '')
  const t = tabs()
  const v = t.scan().find((x) => x.id === id)
  if (!v) return text(`There is no custom tab "${id}"; custom_tab_list shows them.`, true)
  const dir = path.join(t.paths.root, v.id)
  const m = t.manifestOf(v.id)
  const lines = [viewLines(v)]
  if (m) {
    lines.push(`Manifest (${MANIFEST_FILE}):\n${JSON.stringify(m, null, 2)}`)
    try {
      const hints = lintTabPage(fs.readFileSync(path.join(dir, ...m.entry.split('/')), 'utf8'))
      if (hints.length) lines.push(`Problems seen in ${m.entry}:\n${hints.map((h) => `  - ${h}`).join('\n')}`)
      else lines.push(`No common mistakes seen in ${m.entry}.`)
    } catch {
      // its page is missing: the state line says so
    }
    const garbled = filesOf(dir).filter((f) => /\.(js|mjs|css|json|svg|txt|md)$/i.test(f) && f !== m.entry).filter((f) => {
      try {
        return hasMojibake(fs.readFileSync(path.join(dir, ...f.split('/')), 'utf8'))
      } catch {
        return false
      }
    })
    if (garbled.length) lines.push(`Garbled characters in ${garbled.join(', ')}: ${MOJIBAKE_HINT}`)
  }
  lines.push(`Files: ${filesOf(dir).join(', ') || '(none)'}`)
  if (v.state === 'needs-check') lines.push('Fix it with custom_tab_update (that marks it checked), or the user can choose Check with AI in Settings › Tabs.')
  if (v.state === 'needs-update') lines.push('Rewrite it for the current API (custom_tab_guide) and set apiVersion with custom_tab_update.')
  return text(lines.join('\n'))
}

// The pattern checks' warnings on a tab an agent just wrote (a block is refused before anything is written).
const notesLine = (notes?: string[]) => (notes?.length ? `\nPattern-check notes to fix: ${notes.join(' ')}` : '')

// Where a tab file's `source` may come from: the calling project's folder and the folders it may use.
function sourceRoots(projectId: string): string[] {
  const p = getState().projects.find((x) => x.id === projectId)
  return p ? [p.path, ...(p.allowedPaths ?? [])].filter(Boolean) : []
}

// custom_tab_create / custom_tab_update are authoring (the agent writes the tab's own files), not an
// install: someone else's package always goes through custom_tab_install and the user's confirm.
function createTool(args: unknown, projectId: string): ToolResult {
  sharing?.guardAuthoring(projectId)
  const a = (args ?? {}) as { manifest?: unknown; files?: unknown; name?: unknown }
  if (a.manifest && typeof a.manifest === 'object' && sharing?.reserved(String((a.manifest as { id?: unknown }).id ?? ''))) throw new Error('This id belongs to a quarantined import. Complete its required import review and isolated tests first.')
  const v = tabs().create({ manifest: a.manifest, files: a.files, name: a.name, roots: sourceRoots(projectId) })
  return text(
    `Made the custom tab "${v.name}" (id ${v.id}). It is now in every project’s tab bar (the user can hide it per project in Customize tabs).\n` +
      (v.approval === 'needed' ? `When it’s opened, the user is asked once to allow: ${asksLine(v)}. Tell them to open the tab and choose Allow.` : 'It asks for no tools or network.') +
      notesLine(v.notes)
  )
}

function updateTool(args: unknown, projectId: string): ToolResult {
  sharing?.guardAuthoring(projectId)
  const a = (args ?? {}) as { id?: unknown; manifest?: unknown; files?: unknown; remove?: unknown }
  if (sharing?.reserved(String(a.id ?? ''))) throw new Error('This id belongs to a quarantined import. Existing installed tabs and their approvals were not changed.')
  const v = tabs().update({ id: a.id, manifest: a.manifest, files: a.files, remove: a.remove, roots: sourceRoots(projectId) })
  return text(`${`Updated "${v.name}": ${STATE_WORDS[v.state]}${v.reason ? ` — ${v.reason}` : ''}. ${v.approval === 'needed' ? `The user is asked to allow it again on the tab: ${asksLine(v)}.` : ''}`.trim()}${notesLine(v.notes)}`)
}

async function removeTool(projectId: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
  const id = String((args as { id?: unknown } | null)?.id ?? '')
  const v = tabs()
    .scan()
    .find((x) => x.id === id)
  if (!v) return text(`There is no custom tab "${id}"; custom_tab_list shows them.`, true)
  const ok = await chat.askInChat(projectId, `Delete the custom tab “${v.name}”?`, 'It goes from every project, with anything it saved. This can’t be undone.', fullToolName(CUSTOM_TAB_TOOL_NAMES.remove), signal)
  if (!ok) return text(`Not deleted: the user didn’t confirm. "${v.name}" is still there.`)
  removeTab(v.id)
  return text(`Deleted the custom tab "${v.name}".`)
}

// Delete a custom tab (after the user confirmed), and its place in the default list and in
// each project's own on / off lists.
function removeTab(id: string): void {
  tabs().remove(id)
  abilities().forget(id)
  const key = customTabKey(id)
  updateState((s) => {
    for (const p of s.projects) if (p.hiddenTabs?.includes(key) || p.shownTabs?.includes(key)) applyTabLists(p, withProjectTabChoice(p, key, 'default'))
    if (s.settings.defaultHiddenTabs?.includes(key)) {
      const list = withTabShown(s.settings.defaultHiddenTabs, key, true)
      if (list) s.settings.defaultHiddenTabs = list
      else delete s.settings.defaultHiddenTabs
    }
  })
  broadcast('state:changed')
}

// ---- The window's side ----

async function bridgeCall(ctx: unknown, data: unknown): Promise<TabResponse> {
  const req = readTabRequest(data)
  const id = data && typeof data === 'object' && 'id' in data && (typeof (data as { id: unknown }).id === 'string' || typeof (data as { id: unknown }).id === 'number') ? ((data as { id: string | number }).id) : null
  if (!req) return rpcError(id, RPC.invalidRequest, tabRequestRefusal(data))
  const c = (ctx && typeof ctx === 'object' ? ctx : {}) as { projectId?: unknown; tabId?: unknown; visible?: unknown; theme?: unknown; runId?: unknown; gesture?: unknown; background?: unknown; frame?: unknown }
  // An ability call's roster and accounts come from the worker start (loaded once, on first use).
  if (isAbilityMethod(req.method)) await loadWorkerDesk().catch(() => null)
  // A hidden copy running an agent's action or read: only while that run is live, with the tab's own checks.
  if (c.runId !== undefined) return actions().bridge(c, req)
  const theme = c.theme === 'dark' || c.theme === 'light' ? c.theme : undefined
  // gesture: the window saw a real click on the visible tab just now (navigator.userActivation; a frame can't fake it).
  // background: the window's background copy of a tab with an open run (customTabKeepAlive.ts): never visible, never a click.
  if (c.background === true) return tabs().call({ projectId: String(c.projectId ?? ''), tabId: String(c.tabId ?? ''), visible: false, theme, gesture: false, background: true }, req)
  // frame: the address host the window loaded this page from (its own <iframe src>), so the page's served files can be
  // checked (customTabsCore.ts pinnedNow).
  const frame = typeof c.frame === 'string' && /^t[0-9a-f]{24}$/.test(c.frame) ? c.frame : undefined
  return tabs().call({ projectId: String(c.projectId ?? ''), tabId: String(c.tabId ?? ''), visible: c.visible !== false, theme, gesture: c.gesture === true, ...(frame ? { frame } : {}) }, req)
}

function buildId(): string {
  const b = buildInfo()
  return `${app.getVersion()}+${b?.fingerprint ?? b?.commit ?? ''}`
}

export function registerCustomTabs(handle: Handle): void {
  // Evani.commons' Share card answers are handled from the start (a card can be answered right after a restart).
  commonsDesk((projectId, tabId, event) => broadcast('customTabs:agentEvent', { projectId, tabId, event }))
  // Which helpers a tab started here (kept for Evani.App's own look at a round's helpers; commons.ts).
  setCommonsHelperLookup((who) => abilities().helperOf(who))
  // "Build your own scene" (commonsSceneWiring.ts): its AI helper starts on the Evani.commons tab's own helper host, and its
  // events go to the tab's event channel.
  setCommonsSceneWiring({
    ability: (projectId) => async (method, params) => {
      const tab = tabs().abilityTab(COMMONS_TAB_ID)
      if (!tab) return { error: { code: -32000, message: 'The Evani.commons tab is not ready, so its helper host cannot be asked.' } }
      return abilities().call({ projectId, tabId: COMMONS_TAB_ID }, tab, method, params)
    },
    emit: (projectId, tabId, event) => broadcast('customTabs:agentEvent', { projectId, tabId, event })
  })
  setCommonsSceneDeskSource(commonsSceneDesk)
  // The new Evani.commons flow's hands in this app (commonsFlow.ts): the tab's own helper host, the tab's event channel,
  // a notice in the project's chat, and the running versions. Nothing is opened until the flow is "new" and asked.
  // The folder lock lets a Workshop helper write its own column's working copy in Evani.App's copy of the blocks' code.
  setCommonsWritable(commonsHelperWritable)
  // A Workshop helper's hand-in is recorded once its seat has nothing open (its round built and recorded, or its column
  // moved on): with every plan step ticked, a later drop of its connection is no failure (handInCheck.ts).
  setHandInCheck((projectId, runId) => {
    const run = getActivity(projectId).runs.find((r) => r.id === runId)
    return run?.tabHelper?.tabId === COMMONS_TAB_ID && commonsSeatClosed(runId) === true
  })
  setCommonsFlowWiring({
    ability: (projectId) => async (method, params) => {
      const tab = tabs().abilityTab(COMMONS_TAB_ID)
      if (!tab) return { error: { code: -32000, message: 'The Evani.commons tab is not ready, so its helper host cannot be asked.' } }
      return abilities().call({ projectId, tabId: COMMONS_TAB_ID }, tab, method, params)
    },
    helperOf: (who) => abilities().helperOf(who),
    // A look only (the migration's dry run): the register's own record and the helper's Threads row, as they are.
    // Never the tab's list or status call, which settles an ended helper and sends its tab the end.
    helperNow: (projectId, agentId) => {
      try {
        const h = abilities().helperOf(agentId)
        if (!h || h.tabId !== COMMONS_TAB_ID || h.projectId !== projectId) return null
        const run = getActivity(projectId).runs.find((r) => r.id === h.runId)
        return run ? helperLook(run) : { state: 'gone', cause: 'gone' }
      } catch {
        return undefined
      }
    },
    emit: (projectId, tabId, event) => broadcast('customTabs:agentEvent', { projectId, tabId, event }),
    notice: (projectId, words) => chat.postNotice(projectId, words, 'info'),
    // The flow's notices reach the orchestrator as the tab's evani.notify does (a side-by-side copy only shows the line).
    tell: async (projectId, text, shown) => {
      if (isSideBySide()) return chat.postNotice(projectId, shown, 'info')
      const project = findProject(projectId)
      if (usagePauseOf(projectId)) throw new Error('a usage pause holds this project')
      if (!chat.chatStatus(projectId).open) await chat.openChat(project)
      if (usagePauseOf(projectId)) throw new Error('a usage pause holds this project')
      chat.sendMessage(project, text, [], { auto: true, shown })
    },
    core: () => buildId(),
    view: () => {
      const st = tabBundles().status(COMMONS_TAB_ID)
      return String((st.running === 'shipped' ? st.shipped : st.running) ?? '')
    }
  })
  // The built-in tabs' signed updates: what runs is decided now; the server is asked a few seconds later.
  startTabBundles(() => {
    if (core) broadcast('customTabs:changed', core.scan())
  })
  sharing = registerTabSharing(
    handle,
    tabs,
    () => {
      broadcast('customTabs:importsChanged', sharing?.list() ?? [])
      if (core) broadcast('customTabs:changed', core.scan())
    },
    broadcast,
    // The same block list stops a withdrawn package at the gate, before any check runs.
    (t) => {
      const e = blocks().match(t)
      return e ? { reason: e.reason } : null
    }
  )
  setCustomTabDesk({
    guide: () => text(customTabGuide()),
    create: async (projectId, args) => createTool(args, projectId),
    list: listText,
    check: checkText,
    update: async (projectId, args) => updateTool(args, projectId),
    remove: removeTool,
    entries: () => entriesOf(tabs().list()),
    agents: customTabAgentDesk
  })
  setCodexTabDesk(codexDesk)
  setCustomTabServer((request) => tabs().serve(request))
  // A helper a tab started reports to its tab (also one that kept running through a restart): set before any can end.
  setTabAgentSink({
    owns: (projectId, runId) => abilities().sink.owns(projectId, runId),
    message: (projectId, runId, m) => abilities().sink.message(projectId, runId, m),
    finished: (projectId, runId, outcome) => abilities().sink.finished(projectId, runId, outcome),
    background: (projectId, runId, jobs) => abilities().sink.background(projectId, runId, jobs)
  })
  // Helpers a tab started that ended without the tab hearing (Stop in Threads, a kill, a close, a restart that cut them
  // short or cut their start, an archive): checked against Threads when Threads changes (a few seconds after, so the
  // worker's own end comes first), every minute, and once just after start (tabAbilitiesCore.ts reconcile).
  if (process.env.VIBEDECK_HEADLESS !== '1') {
    let sweep: ReturnType<typeof setTimeout> | null = null
    const reconcileSoon = (): void => {
      if (sweep) return
      sweep = setTimeout(() => {
        sweep = null
        try {
          abilities().reconcile()
        } catch (e) {
          console.warn('[custom tabs] helper ends were not checked:', (e as Error)?.message ?? e)
        }
      }, 3500)
      sweep.unref?.()
    }
    onActivityChange(() => reconcileSoon(), 'Custom tab helpers ended')
    const every = setInterval(reconcileSoon, 60_000)
    every.unref?.()
    const first = setTimeout(() => {
      try {
        const n = abilities().reconcile({ startup: true })
        if (n) console.log(`[custom tabs] ${n} tab helper(s) had ended while Evani.App was closed: their tabs were told`)
      } catch (e) {
        console.warn('[custom tabs] tab helpers were not checked at start:', (e as Error)?.message ?? e)
      }
    }, 15_000)
    first.unref?.()
    // Once, a minute after start (Threads and its repair desk are up by then): helpers a tab started twice for the same kind
    // before one per kind (its reviewer) are closed, the newest kept (tabAbilitiesCore.ts closeDuplicates).
    const t = setTimeout(() => {
      try {
        const n = abilities().closeDuplicates()
        if (n) console.log(`[custom tabs] closed ${n} duplicate tab helper(s)`)
      } catch (e) {
        console.warn('[custom tabs] duplicate helpers were not closed:', (e as Error)?.message ?? e)
      }
    }, 60_000)
    t.unref?.()
  }
  // Finished cards, pins and comments in the orchestrator chat: the owner's own clicks only (finishedCards.ts).
  registerFinishedCards(handle, { tabs, actions, broadcast })
  // A finished Evani.commons column's 3D model in the orchestrator chat (finishedModels.ts).
  registerFinishedModels(handle, broadcast)
  // How long each tab takes from click to first content (logs/tab-open.log; src/shared/tabOpenTiming.ts).
  registerTabOpenTiming(handle, app.getPath('userData'))
  handle('customTabs:list', () => tabs().scan())
  handle('customTabs:open', (id: string) => {
    const r = tabs().open(String(id))
    // Its files changed (or its manifest broke) since the list was sent: the page shows why.
    if (!r.ok) broadcast('customTabs:changed', tabs().list())
    return r
  })
  handle('customTabs:call', (ctx: unknown, data: unknown) => bridgeCall(ctx, data))
  // The user's own clicks on the tab's cards (never reachable from a tab's frame or a tool).
  handle('customTabs:approve', (id: string, shownKey: string) => tabs().approve(String(id), String(shownKey ?? '')))
  handle('customTabs:revoke', (id: string) => tabs().revoke(String(id)))
  // "Agents can use this tab": Allow and Turn off, on the tab and in Settings › Tabs (the owner's own click in Evani.App's
  // window, never a tab's frame or a tool). Allow is tied to the files and agent list the control showed (agentsKey).
  handle('customTabs:allowAgents', (id: string, shownKey: string) => tabs().allowAgents(String(id), String(shownKey ?? '')))
  handle('customTabs:revokeAgents', (id: string) => tabs().revokeAgents(String(id)))
  // Settings › Tabs › Remove, after the user confirmed it there (their own click; never a tool or a tab's frame).
  handle('customTabs:remove', (id: string) => {
    const v = tabs()
      .scan()
      .find((x) => x.id === String(id))
    if (!v) throw new Error('That custom tab is already gone.')
    removeTab(v.id)
  })
  // The window's hidden runner (customTabActionHost.ts) answers a run: checked before it is believed.
  handle('customTabs:actionResult', (runId: string, raw: unknown) => {
    runs.get(String(runId))?.(readActionOutcome(raw))
  })
  // A tab's abilities: its status and recent calls (the counter on the tab, Settings › Tabs), the owner's answer on
  // Evani.App's own card, and Turn off. All from the window's own controls, never from a tab's frame.
  handle('customTabs:abilities', (id: string, projectId?: string) => {
    const t = tabs().abilityTab(String(id))
    return t ? { status: abilities().status(t, typeof projectId === 'string' ? projectId : undefined), recent: abilities().recent(t.id, 12), asks: abilities().asks().filter((a) => a.tabId === t.id) } : null
  })
  // The runs open now, for the window's background copies (customTabKeepAlive.ts): only tabs that are ready and shown in
  // that project (a hidden tab is closed there, so it gets no copy).
  handle('customTabs:openRuns', () => {
    const list = tabs().list()
    const projects = getState().projects
    return abilities()
      .openRuns((id) => tabs().abilityTab(id))
      .filter((r) => {
        const v = list.find((x) => x.id === r.tabId)
        const p = projects.find((x) => x.id === r.projectId)
        return !!v && !!p && v.state === 'ready' && isTabShown(hiddenTabsFor(p, getState().settings), v.key)
      })
      // The files each tab has now: a copy loaded with other files (the tab was updated, the run kept) is reloaded.
      .map((r) => {
        const filesKey = list.find((x) => x.id === r.tabId)?.filesKey
        return filesKey ? { ...r, filesKey } : r
      })
  })
  // A page of the tab (or its background copy) is ready for helper events: the ones it missed are sent again; and the
  // window confirms each event it gave to a tab's frame, which takes it out of the tab's outbox.
  handle('customTabs:eventsReady', (projectId: string, tabId: string) => abilities().replay(String(projectId), String(tabId)))
  handle('customTabs:eventDelivered', (eventId: string) => abilities().delivered(String(eventId)))
  handle('customTabs:abilityAnswer', (askId: string, yes: boolean) => abilities().answer(String(askId), yes === true))
  handle('customTabs:revokeAbilities', (id: string) => abilities().revoke(String(id)))
  handle('customTabs:notice', () => tabs().notice())
  handle('customTabs:noticeSeen', () => tabs().noticeSeen())
  // The first start on a new build raises the notice once (if there are tabs).
  void app
    .whenReady()
    .then(() => {
      tabs().noteBuild(buildId())
      broadcast('customTabs:changed', tabs().list())
      blocks().start() // fetch Evani's block list now and every few hours (the last list is kept offline)
    })
    .catch(() => {})
}
