// The bridge between the UI and the main process, exposed as `window.api`.

import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { customTitleBarOn } from '../shared/titleBar'
import { plainIpcError } from '../shared/ipcError'
import { applyActivityDelta, type ActivityDelta } from '../shared/activityDelta'
import type { QueuePriority, QueueView } from '../shared/computerQueue'
import type { WindowsMic } from '../shared/micResolve'
import type { QueueUsageView } from '../shared/queueUsage'
import type { NamedUse } from '../shared/namedUse'
import type { PcSyncView } from '../shared/pcSync'
import type {
  XDraft,
  XEngine,
  XFixOptions,
  XFoundCredentials,
  XMediaInfo,
  XPostInput,
  XPostRecord,
  XPostResult,
  XProgress,
  XStatus
} from '../shared/xshare'
import type {
  AppState,
  ChangeDescription,
  ChangeGroupDescription,
  ChangeGroupSummary,
  ChatItem,
  ChatState,
  ChatStatus,
  Effort,
  FileContent,
  FileEntry,
  GitCommit,
  GitFile,
  GitStatus,
  ImageAttachment,
  McpAddInput,
  McpServer,
  PermissionChoice,
  PermissionModeName,
  ProjectActivity,
  PauseMode,
  PauseState,
  RestartRequest,
  Settings,
  UpdateStatus,
  WorkSummary,
  UsageLimit
} from '../shared/types'
import type { Comparisons, PanePrep } from '../shared/previewManifest'
import type { PhoneState } from '../shared/androidPreview'
import type { UpdatePendingState } from '../shared/updatePending'
import type { UsagePauseView } from '../shared/usagePause'
import type { JobPauseView, StopOffer, WorkPauseView } from '../shared/stopWork'
import type { UpdateSummary, UpdateSummaryView } from '../shared/updateSummary'
import type { PendingWorkItem } from '../shared/pendingWork'
import type { CheckFinding } from '../shared/runStatus'
import type { NextStep, NextStepsState, StepSize } from '../shared/types'
import type { ThreadMark, ThreadReviews } from '../shared/types'
import type { MessageQueue, SendMode } from '../shared/types'
import type { ScheduleInput, SchedulesView } from '../shared/types'
import type { ChromeActivity, ChromeStatus } from '../shared/types'
import type { AccountInfo, AccountLogin, AccountSuggestion, AccountSwitchMode, AccountUsage } from '../shared/types'
import type { AccountSwitchScope } from '../shared/pendingAccountSwitch'
import type { OtherProvider, ProviderAccountInfo, ProviderLogin, ProviderOptions } from '../shared/providers'
import type { ShortcutStatus } from '../shared/types'
import type {
  TranscriptEntry,
  TranscriptExportOptions,
  TranscriptInfo,
  TranscriptMatch,
  TranscriptRef,
  TranscriptSession,
  TranscriptUpdate,
  TranscriptWorker
} from '../shared/transcript'
import type { ProjectUsage } from '../shared/usageCost'
import type { AccountForecast } from '../shared/usageForecast'
import type { CacheReadout } from '../shared/cacheAware'
import type { ContextInfo } from '../shared/context'
import type { UsageValueReport } from '../shared/usageHistory'
import type { EngineerAnswers, EngineerCard, EngineerEffort, EngineerModelList, EngineerSource, GlossaryEntry } from '../shared/promptEngineer'
import type { AssetIndex, DevServer, LiveView, ReviewInput, ReviewResult, ReviewSummary, ViewerSettings, ViewerThresholds } from '../shared/viewer'
import type { AssetBrief, BriefRequest } from '../shared/assetBrief'
import type { ClassifyResult, VoiceHistoryEntry, VoiceModelId, VoiceModelStatus } from '../shared/voice'
import type { KokoroStatus } from '../shared/tts'
import type { Artifact, ArtifactOpenResult } from '../shared/artifacts'
import type { KokoroVoiceMix } from '../shared/kokoro'
import type { TessAction, TessHomeEvent, TessHomeState, TessPlan, TessProgress, TessRequest } from '../shared/tessTools'
import type { TessCommandLogEntry, TessCommandResult } from '../shared/tessCommand'
import type { AccountDesignAccess, DesignPushResult, DesignSummary, DesignView } from '../shared/design'
import type { BuildState, EditRequest, EditStatus, PlayTrack, ShipPlan, StudioDesign, StudioHistory, StudioList, StudioSigning, StudioStage, ToolchainStatus } from '../shared/appStudio'
import type {
  AppCandidate,
  AppEdit,
  AppReview,
  AppShipState,
  AppShipView,
  BeforeOptions,
  PaneState,
  ReleaseTarget,
  ReviewChanges,
  ReviewProgress,
  ReviewRun,
  ReviewState,
  StudioApp,
  StudioAppView
} from '../shared/appStudioApps'
import type { AskRequest } from '../shared/askUser'
import type { VisualOpenResult } from '../shared/visualReview'
import type { HandoffCard } from '../shared/handoff'
import type { BrowserCapture, BrowserPageState, BrowserStateMessage, BrowserUiMessage, MarkupMode } from '../shared/browser'
import type { PageLoad } from '../shared/browserLoad'
import type { BrowserTabsMessage } from '../shared/browserTabs'
import type { BrowserViewport } from '../shared/browserViewport'
import type { XApprovalSeen, XRunMode, XShowDraftResult, XWebUpdate, XWebView } from '../shared/xweb'
import type { SafetyLevel } from '../shared/safety'
import type { FileActivityView } from '../shared/fileActivity'

// Your safety settings as Settings shows them (src/main/safetyCore.ts SafetyView).
export interface SafetyView {
  level: SafetyLevel
  guide: string
  projects: Record<string, string>
  changedOutside?: boolean
}

// Every call's error reaches the window as its plain message, without "Error invoking remote method 'x': Error:" (src/shared/ipcError.ts).
const invoke = (channel: string, ...args: any[]): Promise<any> => ipcRenderer.invoke(channel, ...args).catch((e: unknown) => { throw plainIpcError(e) })

// What Settings shows about the graphics card (src/main/gpuGuard.ts GpuStatus; choices: src/shared/gpuPick.ts).
export interface GpuStatusView {
  choice: 'auto' | 'all' | 'software' | `card:${string}`
  softwareNow: boolean
  softwareNext: boolean
  why: string
  since?: number
  retryAt?: number
  failures: number
  cards: { id: string; name: string; vendor: string; memoryMb?: number; cudaIndex?: number; uuid?: string; pciBus?: string }[]
  cardsLooked: boolean
  options: { value: string; label: string }[]
  cardName?: string
  cardMissing?: boolean
  keptEnv: string[]
}

// What Settings shows about RTX acceleration (src/main/rtxRenderNow.ts RtxStatusView).
export interface RtxStatusView {
  setting: 'auto' | 'off'
  looked: boolean
  why: 'ok' | 'off' | 'never-gpu' | 'no-nvidia' | 'not-rtx' | 'old-driver' | 'picked-other-card' | null
  card?: string
  driver?: string
  text: string
}

// Subscribe to a main-process event; returns a function that unsubscribes.
function listen<T extends unknown[]>(channel: string, callback: (...args: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, ...args: unknown[]) => callback(...(args as T))
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

// A project's activity: whole (activity:update, with its number) or as what changed (activity:delta,
// src/shared/activityDelta.ts), put back together here, so every view still gets the whole record.
const activityViews = new Set<(id: string, activity: ProjectActivity) => void>()
const activityCopies = new Map<string, { seq: number; activity: ProjectActivity }>()
// Updates that arrive within ACTIVITY_FLUSH_MS go to the views together, in one task, so the window
// draws once for all of them (busy projects each report up to 4 times a second).
const ACTIVITY_FLUSH_MS = 100
const activityDue = new Map<string, ProjectActivity>()
let activityTimer: ReturnType<typeof setTimeout> | null = null
function flushActivity(): void {
  activityTimer = null
  const due = [...activityDue]
  activityDue.clear()
  for (const [id, activity] of due) {
    for (const cb of [...activityViews]) {
      try {
        cb(id, activity)
      } catch (e) {
        console.error(e)
      }
    }
  }
}
function toActivityViews(id: string, activity: ProjectActivity): void {
  activityDue.set(id, activity)
  activityTimer ??= setTimeout(flushActivity, ACTIVITY_FLUSH_MS)
}
ipcRenderer.on('activity:update', (_event: IpcRendererEvent, id: string, activity: ProjectActivity, seq?: number) => {
  activityCopies.set(id, { seq: typeof seq === 'number' ? seq : 0, activity })
  toActivityViews(id, activity)
})
ipcRenderer.on('activity:delta', (_event: IpcRendererEvent, id: string, delta: ActivityDelta) => {
  const have = activityCopies.get(id)
  const activity = have && have.seq === delta.prev ? applyActivityDelta(have.activity, delta) : null
  if (!activity) {
    // This copy doesn't fit (the window reloaded, or missed an update): ask for the whole record.
    activityCopies.delete(id)
    ipcRenderer.invoke('activity:resync', id).catch(() => {})
    return
  }
  activityCopies.set(id, { seq: delta.seq, activity })
  toActivityViews(id, activity)
})

const api = {
  // Projects and settings
  getState: (): Promise<AppState> => invoke('state:get'),
  // Whether Haiku workers run Haiku 5.5 (the bundled Claude Code supports it) or 4.5.
  haiku55: (): Promise<boolean> => invoke('app:haiku55'),
  // folderNote: set when the folder already belonged to another project, so the new one got a folder inside it (projectFolderCore.ts).
  // New project (src/main/projectCreate.ts, the one create path): the phone's form also sends a goal and a place inside the projects folder.
  createProject: (name: string, more?: { goal?: string; place?: string }): Promise<AppState & { folderNote?: string }> => invoke('projects:create', name, more),
  addProject: (): Promise<AppState & { folderNote?: string }> => invoke('projects:add'),
  removeProject: (id: string): Promise<AppState> => invoke('projects:remove', id),
  // Shred project (src/main/shred.ts, the Evani Bible's SAFE-28): the question at once, then the shred in the background after the owner typed its name.
  shredPlan: (id: string): Promise<import('../shared/shred').ShredPlan & { kept: { path: string; why: string }[] }> => invoke('projects:shredPlan', id),
  shredProject: (id: string, token: string, typed: string): Promise<import('../shared/shred').ShredResult & { state?: AppState }> => invoke('projects:shred', id, token, typed),
  // Leave it, on a shred that stopped part way (Try again is shredProject with the same confirmation).
  shredLeave: (id: string): Promise<import('../shared/shred').ShredResult & { state?: AppState }> => invoke('projects:shredLeave', id),
  // The shred in the background (src/main/shred.ts, SAFE-50): Try again from its notice, its jobs, a notice closed, and
  // the jobs' progress and results as they change.
  shredAgain: (id: string): Promise<import('../shared/shred').ShredResult & { state?: AppState }> => invoke('projects:shredAgain', id),
  shredJobs: (): Promise<import('../shared/shred').ShredJobView[]> => invoke('projects:shredJobs'),
  shredSeen: (id: string): Promise<import('../shared/shred').ShredJobView[]> => invoke('projects:shredSeen', id),
  onShredJobs: (cb: (jobs: import('../shared/shred').ShredJobView[]) => void) => listen('shred:jobs', cb),
  renameProject: (id: string, name: string): Promise<AppState> => invoke('projects:rename', id, name),
  selectProject: (id: string): Promise<AppState> => invoke('projects:select', id),
  // The window's own switch (src/shared/projectSwitch.ts): it already shows the project and only tells main, which
  // answers with the switch's number, never the whole state. Then its timing, for the health log only.
  switchProject: (id: string, seq: number): Promise<{ seq: number }> => invoke('projects:switch', id, seq),
  reportProjectSwitch: (timing: import('../shared/projectSwitch').SwitchTiming): void => ipcRenderer.send('switch:report', timing),
  // Pop-out windows (src/main/popoutWindows.ts): a tab (or the chat) in a window of its own, with its own project.
  popoutOpen: (projectId: string, tab: string): Promise<import('../shared/popoutWindows').PopoutInfo> => invoke('popout:open', projectId, tab),
  popoutList: (): Promise<import('../shared/popoutWindows').PopoutInfo[]> => invoke('popout:list'),
  popoutFocus: (id: string): Promise<boolean> => invoke('popout:focus', id),
  // From a pop-out: its top bar chose another project (only that window changes).
  popoutSetProject: (projectId: string): Promise<import('../shared/popoutWindows').PopoutInfo | null> => invoke('popout:setProject', projectId),
  popoutWhoAmI: (): Promise<string | null> => invoke('popout:whoAmI'),
  onPopoutsChanged: (cb: (list: import('../shared/popoutWindows').PopoutInfo[]) => void) => listen('popout:changed', cb),
  // The project's optional goal (src/shared/projectGoal.ts); empty clears it.
  setProjectGoal: (id: string, goal: string): Promise<AppState> => invoke('projects:setGoal', id, goal),
  // Which models its workers may use (WorkerPolicy in src/shared/workers.ts); new chats use it.
  setProjectWorkerModels: (id: string, policy: import('../shared/workers').WorkerPolicy): Promise<AppState> =>
    invoke('projects:setWorkerModels', id, policy),
  // Its robot in the sidebar (src/main/projectMascot.ts): save missing ones; Choose robot… (null: back to automatic).
  // Sidebar project groups (src/shared/projectGroups.ts): one change at a time.
  projectGroupsApply: (op: import('../shared/projectGroups').GroupOp): Promise<AppState> => invoke('projectGroups:apply', op),
  mascotEnsure: (): Promise<AppState> => invoke('mascot:ensure'),
  mascotPick: (id: string, change: { robot?: string | null; scheme?: string | null }): Promise<AppState> => invoke('mascot:pick', id, change),
  // Customize tabs (src/main/tabAccess.ts): turn one tab on or off in one project. Hidden tabs keep everything in them.
  setProjectTabShown: (id: string, tab: string, shown: boolean): Promise<AppState> => invoke('projects:setTabShown', id, tab, shown),
  // Settings › Tabs (src/main/tabAccess.ts): a project's own on / off / default for one tab, a project
  // back to the default list, and one tab on or off in the default list.
  setProjectTabChoice: (id: string, tab: string, choice: import('../shared/projectTabs').TabChoice): Promise<AppState> => invoke('projects:setTabChoice', id, tab, choice),
  resetProjectTabs: (id: string): Promise<AppState> => invoke('projects:resetTabs', id),
  // The project's tab order (src/main/tabAccess.ts): saved when a tab is dropped; an empty list goes back to the default order.
  setProjectTabOrder: (id: string, order: string[]): Promise<AppState> => invoke('projects:setTabOrder', id, order),
  setDefaultTabShown: (tab: string, shown: boolean): Promise<AppState> => invoke('tabs:setDefaultShown', tab, shown),
  // Settings › Tabs › Optional (src/main/tabCatalog.ts): install an optional tab, or uninstall it
  // (its saved data kept unless deleteData, the user's confirm in the uninstall step).
  installOptionalTab: (tab: string): Promise<AppState> => invoke('tabs:install', tab),
  uninstallOptionalTab: (tab: string, deleteData: boolean): Promise<AppState> => invoke('tabs:uninstall', tab, deleteData),
  // Websites helpers may use in the Browser tab (src/main/browserSites.ts): the list, and Remove.
  browserSitesList: (): Promise<{ projectId: string; project: string; origin: string; site: string; at: number }[]> => invoke('browserSites:list'),
  browserSitesRemove: (projectId: string, origin: string): Promise<{ projectId: string; project: string; origin: string; site: string; at: number }[]> => invoke('browserSites:remove', projectId, origin),
  // Custom tabs (src/main/customTabs.ts): the list, a tab's page address, one bridge call from its frame,
  // and the user's own clicks (Allow, Load it anyway, the after-update notice).
  listCustomTabs: (): Promise<import('../shared/customTabs').CustomTabView[]> => invoke('customTabs:list'),
  exportCustomTabZip: (id: string): Promise<import('../shared/customTabSharing').TabExportResult> => invoke('customTabs:exportZip', id),
  importCustomTabZip: (projectId: string): Promise<import('../shared/customTabSharing').TabPackageResult> => invoke('customTabs:importZip', projectId),
  listCustomTabImports: (): Promise<import('../shared/customTabSharing').TabImportView[]> => invoke('customTabs:imports'),
  retryCustomTabImport: (id: string): Promise<import('../shared/customTabSharing').TabImportView> => invoke('customTabs:retryImport', id),
  cancelCustomTabImport: (id: string): Promise<import('../shared/customTabSharing').TabImportView> => invoke('customTabs:cancelImport', id),
  onCustomTabImports: (cb: (list: import('../shared/customTabSharing').TabImportView[]) => void) => listen('customTabs:importsChanged', cb),
  onCustomTabs: (cb: (list: import('../shared/customTabs').CustomTabView[]) => void) => listen('customTabs:changed', cb),
  openCustomTab: (id: string): Promise<{ ok: boolean; url?: string; view: import('../shared/customTabs').CustomTabView | null }> => invoke('customTabs:open', id),
  customTabCall: (ctx: { projectId: string; tabId: string; visible: boolean; theme?: 'dark' | 'light'; runId?: string; gesture?: boolean; background?: boolean; frame?: string }, data: unknown): Promise<import('../shared/customTabs').TabResponse> =>
    invoke('customTabs:call', ctx, data),
  // The runs open now (tab, project), for the window's background copies of their tabs (customTabKeepAlive.ts).
  customTabOpenRuns: (): Promise<unknown> => invoke('customTabs:openRuns'),
  // Click to first content of a tab (src/shared/tabOpenTiming.ts): one record per open, for logs/tab-open.log.
  tabOpenTiming: (record: import('../shared/tabOpenTiming').TabOpenRecord): Promise<void> => invoke('tabs:timing', record),
  // Agents' calls to a tab's actions and reads: the main process asks this window to run one in a hidden
  // copy of the tab (customTabActionHost.ts) and gets its answer back.
  onCustomTabRunAction: (cb: (job: import('../shared/customTabActions').ActionJob) => void) => listen('customTabs:runAction', cb),
  onCustomTabCancelAction: (cb: (runId: string) => void) => listen('customTabs:cancelAction', cb),
  customTabActionResult: (runId: string, outcome: unknown): Promise<void> => invoke('customTabs:actionResult', runId, outcome),
  // "Agents can use this tab": Allow (tied to the agents key the control showed) and Turn off; the owner's own clicks.
  allowCustomTabAgents: (id: string, shownKey: string): Promise<void> => invoke('customTabs:allowAgents', id, shownKey),
  revokeCustomTabAgents: (id: string): Promise<void> => invoke('customTabs:revokeAgents', id),
  // A tab's abilities (src/main/tabAbilitiesCore.ts, TOOL-26): its status for the counter, the owner's answer on
  // Evani.App's own card, Turn off, and the events its helpers send it.
  customTabAbilities: (id: string, projectId?: string): Promise<{ status: import('../shared/tabAbilities').TabAbilityStatus; recent: Record<string, unknown>[]; asks: import('../shared/tabAbilities').AbilityAsk[] } | null> =>
    invoke('customTabs:abilities', id, projectId),
  answerCustomTabAbility: (askId: string, yes: boolean): Promise<boolean> => invoke('customTabs:abilityAnswer', askId, yes),
  revokeCustomTabAbilities: (id: string): Promise<void> => invoke('customTabs:revokeAbilities', id),
  onCustomTabAbilityAsk: (cb: (ask: import('../shared/tabAbilities').AbilityAsk) => void) => listen('customTabs:abilityAsk', cb),
  onCustomTabAbilityAskClosed: (cb: (askId: string) => void) => listen('customTabs:abilityAskClosed', cb),
  onCustomTabAbilitiesChanged: (cb: (tabId: string) => void) => listen('customTabs:abilitiesChanged', cb),
  // Main asks for a tab's hidden background copy to be reloaded (its helpers wait and the tab is silent: stuckNoticeCore.ts).
  onCustomTabRelaunchCopy: (cb: (e: { tabId: string; projectId: string }) => void) => listen('customTabs:relaunchCopy', cb),
  onCustomTabAgentEvent: (cb: (e: { projectId: string; tabId: string; event: Record<string, unknown> }) => void) => listen('customTabs:agentEvent', cb),
  // Finished cards and pins in the orchestrator chat (src/main/finishedCards.ts, TOOL-29): the owner's own clicks only.
  finishedView: (projectId: string): Promise<import('../shared/finishedCards').FinishedView> => invoke('finished:view', projectId),
  finishedPicture: (projectId: string, rel: string): Promise<string | null> => invoke('finished:picture', projectId, rel),
  finishedAct: (projectId: string, op: import('../shared/finishedCards').FinishedOp | import('../shared/recipe').RecipeOp): Promise<import('../shared/finishedCards').FinishedOpResult> => invoke('finished:act', projectId, op),
  recipePicture: (block: string): Promise<string | null> => invoke('finished:recipePicture', block),
  onFinishedChanged: (cb: (projectId: string) => void) => listen('finished:changed', cb),
  // A finished Evani.commons column's 3D model in the orchestrator chat (src/main/finishedModels.ts).
  finishedModelsView: (projectId: string): Promise<import('../shared/finishedModels').FinishedModelsView> => invoke('finishedModels:view', projectId),
  finishedModelLoadInDev: (projectId: string, cardId: string): Promise<{ ok: true } | { ok: false; reason: string }> => invoke('finishedModels:loadInDev', projectId, cardId),
  onFinishedModelsChanged: (cb: (projectId: string) => void) => listen('finishedModels:changed', cb),
  // A tab's frame is ready for helper events (its page, or its background copy): missed ones are sent again. And: this one was given to the frame.
  customTabEventsReady: (projectId: string, tabId: string): Promise<number> => invoke('customTabs:eventsReady', projectId, tabId),
  customTabEventDelivered: (eventId: string): Promise<void> => invoke('customTabs:eventDelivered', eventId),
  // Settings › Tabs › Remove, after the user confirmed: deletes the tab from every project.
  removeCustomTab: (id: string): Promise<void> => invoke('customTabs:remove', id),
  approveCustomTab: (id: string, shownKey: string): Promise<import('../shared/customTabs').CustomTabView> => invoke('customTabs:approve', id, shownKey),
  revokeCustomTab: (id: string): Promise<void> => invoke('customTabs:revoke', id),
  // The compulsory tab check (customTabSharing.ts): Check with AI, the user's confirm from the report,
  // Share to gallery and Your gallery tabs. Only confirmCustomTabImport installs, and only for the shown report.
  recheckCustomTab: (id: string, projectId: string): Promise<import('../shared/customTabSharing').TabImportView> => invoke('customTabs:recheck', id, projectId),
  confirmCustomTabImport: (id: string, req: import('../shared/customTabSharing').TabConfirmRequest): Promise<import('../shared/customTabSharing').TabImportView> => invoke('customTabs:confirmImport', id, req),
  shareCheckCustomTab: (tabId: string): Promise<import('../shared/customTabSharing').TabShareCheck> => invoke('customTabs:shareCheck', tabId),
  shareCustomTab: (checkId: string): Promise<import('../shared/customTabSharing').TabShareResult> => invoke('customTabs:share', checkId),
  // One-click Share: check quietly, then upload that one tab (replace: the live version the owner agreed to replace).
  publishCustomTab: (tabId: string, replace?: string): Promise<import('../shared/customTabSharing').TabPublishResult> => invoke('customTabs:publish', tabId, replace),
  myGalleryTabs: (): Promise<import('../shared/tabGallery').MyGalleryTab[]> => invoke('customTabs:galleryMine'),
  galleryAiCheckCustomTab: (id: string, version: string, sha256: string): Promise<import('../shared/customTabSharing').TabGalleryAiCheckResult> => invoke('customTabs:galleryAiCheck', id, version, sha256),
  customTabLinkProblem: (): Promise<string | null> => invoke('customTabs:linkProblem'),
  onCustomTabReview: (cb: (e: { importId?: string; error?: string }) => void) => listen('customTabs:openReview', cb),
  customTabsNotice: (): Promise<{ show: boolean; tabs: import('../shared/customTabs').CustomTabView[]; withdrawn: import('../shared/customTabs').CustomTabView[] }> => invoke('customTabs:notice'),
  customTabsNoticeSeen: (): Promise<void> => invoke('customTabs:noticeSeen'),
  // "Evani found Claude's command tool and made it available everywhere" (src/main/cliPathSetup.ts): once, at install time.
  cliPathNotice: (): Promise<import('../shared/cliPath').CliPathNoticeView> => invoke('cliPath:notice'),
  cliPathNoticeSeen: (): Promise<void> => invoke('cliPath:noticeSeen'),
  onCliPath: (cb: (v: import('../shared/cliPath').CliPathNoticeView) => void) => listen('cliPath:changed', cb),
  // Evani.Link built in (src/main/linkAgent.ts): its state, the on/off switch and the firewall button (Settings › Evani Plus › Evani.Link and screen share).
  linkAgentView: (): Promise<import('../shared/linkAgent').BuiltInLinkView> => invoke('linkAgent:view'),
  linkAgentSetEnabled: (on: boolean): Promise<import('../shared/linkAgent').BuiltInLinkView> => invoke('linkAgent:setEnabled', on),
  linkAgentAllowFirewall: (opts?: { publicToo?: boolean }): Promise<{ ok: boolean; message: string }> => invoke('linkAgent:allowFirewall', opts),
  linkAgentOpenNetworkSettings: (): Promise<{ ok: boolean }> => invoke('linkAgent:openNetworkSettings'),
  // A Mac: macOS's own page for one permission Evani.Link needs (Screen Recording, Accessibility, Local Network).
  linkAgentOpenMacSettings: (key: import('../shared/linkAgent').MacPermissionKey): Promise<{ ok: boolean }> => invoke('linkAgent:openMacSettings', key),
  // The sidebar status box: the icon picked for one PC (its key from the view, or 'this-pc'); 'auto' brings detection back.
  linkAgentSetDeviceIcon: (key: string, choice: import('../shared/linkDevice').LinkIconChoice): Promise<import('../shared/linkAgent').BuiltInLinkView> => invoke('linkAgent:setDeviceIcon', key, choice),
  onLinkAgent: (cb: (v: import('../shared/linkAgent').BuiltInLinkView) => void) => listen('linkAgent:changed', cb),
  // "Link my other PC" (src/main/linkPair.ts): named pairing actions only; the window never gets the agent's token or a pairing id.
  linkPairOpen: (): Promise<import('../shared/linkPair').LinkPairView> => invoke('linkPair:open'),
  linkPairShow: (): Promise<import('../shared/linkPair').LinkPairView> => invoke('linkPair:show'),
  linkPairEnter: (code: string): Promise<import('../shared/linkPair').LinkPairView> => invoke('linkPair:enter', code),
  linkPairConfirm: (): Promise<import('../shared/linkPair').LinkPairView> => invoke('linkPair:confirm'),
  linkPairCancel: (): Promise<import('../shared/linkPair').LinkPairView> => invoke('linkPair:cancel'),
  linkPairClose: (): Promise<import('../shared/linkPair').LinkPairView> => invoke('linkPair:close'),
  linkPairInputOpen: (): Promise<import('../shared/linkPair').LinkPairView> => invoke('linkPair:inputOpen'),
  linkPairInputSet: (change: { enabled?: boolean; n?: number; side?: 'left' | 'right' | 'above' | 'below'; allowed?: boolean }): Promise<import('../shared/linkPair').LinkPairView> => invoke('linkPair:inputSet', change),
  onLinkPair: (cb: (v: import('../shared/linkPair').LinkPairView) => void) => listen('linkPair:changed', cb),
  // The setup card's switches (src/main/linkSetupCore.ts): read back from the agent; every switch-on waits for a Windows box.
  linkSetupRead: (): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:read'),
  linkSetupScreen: (on: boolean): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:screen', on),
  linkSetupJobs: (on: boolean): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:jobs', on),
  linkSetupCloseAgentJobs: (): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:closeAgentJobs'),
  linkSetupUnlink: (h: string): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:unlink', h),
  // The sharper picture: one setting for the whole Evani.Link on this PC (src/main/linkSharpCore.ts).
  linkSetupSharp: (on: boolean): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:sharp', on),
  // "Allow peripherals" (src/main/linkPeripheralsCore.ts): one switch, mirrored on the other PC; on waits for a Windows box.
  linkSetupPeripherals: (on: boolean): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:peripherals', on),
  // Evani.Link 0.6.4: listen to the other PC's microphone here (only while Allow peripherals is on; src/main/linkMicCore.ts),
  // its sound for the player (src/renderer/src/linkMicPlayer.ts), and the camera's one-time setup (Windows' own OK).
  linkSetupListen: (on: boolean): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:listen', on),
  onLinkMic: (cb: (m: import('../main/linkMicCore').MicPlay) => void) => listen('linkMic:play', cb),
  linkAgentSetUpCamera: (): Promise<{ ok: boolean; message: string }> => invoke('linkAgent:setUpCamera'),
  // Same network only or Over the internet (Evani.Link 0.6.1+ link_scope; Over the internet waits for a Windows box).
  linkSetupReach: (scope: 'local' | 'internet'): Promise<import('../shared/linkSetup').LinkSetupView> => invoke('linkSetup:reach', scope),
  // "Look at it": a linked PC's screen inside this window (by its row's handle in the card, or a Live tab source id).
  linkSetupLook: (h: string): Promise<{ ok: true; url: string; name: string } | { ok: false; error: string }> => invoke('linkSetup:look', h),
  linkSetupLookSource: (sourceId: string): Promise<{ ok: true; url: string; name: string } | { ok: false; error: string }> => invoke('linkSetup:lookSource', sourceId),
  linkSetupLookStop: (): Promise<boolean> => invoke('linkSetup:lookStop'),
  onLinkSetup: (cb: (v: import('../shared/linkSetup').LinkSetupView) => void) => listen('linkSetup:changed', cb),
  // "Use Remote Computer's Resources" (src/main/linkResourcesCore.ts, wired in projectSync.ts): the drop-down under the
  // Evani.Link box; turning it off brings the jobs on the other PC back first.
  linkResourcesRead: (): Promise<import('../shared/linkResources').ResourcesView> => invoke('linkResources:read'),
  linkResourcesSet: (on: boolean): Promise<import('../shared/linkResources').ResourcesView> => invoke('linkResources:set', on),
  onLinkResources: (cb: (v: import('../shared/linkResources').ResourcesView) => void) => listen('linkResources:changed', cb),
  // "Sync with…" (src/main/projectSync.ts, docs/sync-with.md): one project on several of your PCs. A PC is named by its
  // place in the list (n): the window never gets a device id, and syncing waits for a Windows box on both PCs.
  projectSyncView: (projectId: string, quick = false): Promise<import('../shared/projectSync').SyncView> => invoke('projectSync:view', projectId, quick),
  projectSyncBind: (projectId: string, n: number): Promise<import('../shared/projectSync').SyncView> => invoke('projectSync:bind', projectId, n),
  projectSyncUnbind: (projectId: string, n: number | null): Promise<import('../shared/projectSync').SyncView> => invoke('projectSync:unbind', projectId, n),
  projectSyncRunOn: (projectId: string, choice: import('../shared/projectSync').RunOnChoice): Promise<import('../shared/projectSync').SyncView> => invoke('projectSync:runOn', projectId, choice),
  projectSyncAnswer: (projectId: string, cardId: string, option: string): Promise<boolean> => invoke('projectSync:answer', projectId, cardId, option),
  onProjectSync: (cb: (projectId: string) => void) => listen('projectSync:changed', cb),
  // Moving a running job to the owner's other PC (src/main/jobHandoff.ts, docs/job-handoff.md): the PCs that can take one
  // now (none: no icon), the moves to show, the owner's click, and Keep it here / Take it back.
  jobHandoffState: (projectId: string): Promise<{ pcs: import('../shared/jobHandoff').HandoffPc[]; moves: import('../shared/jobHandoff').HandoffView[] }> => invoke('jobHandoff:state', projectId),
  jobHandoffStart: (projectId: string, job: { key: string; title: string; asked: string; submissionId: string; runIds: string[] }, n: number): Promise<import('../shared/jobHandoff').HandoffView> => invoke('jobHandoff:start', projectId, job, n),
  jobHandoffCancel: (projectId: string, jobKey: string): Promise<import('../shared/jobHandoff').HandoffView | null> => invoke('jobHandoff:cancel', projectId, jobKey),
  onJobHandoff: (cb: (projectId: string) => void) => listen('jobHandoff:changed', cb),
  // The project's folder in Explorer (its ⋯ menu).
  openProjectFolder: (id: string): Promise<void> => invoke('projects:openFolder', id),
  // "Change path…" (src/main/projectMove.ts): move it safely, relink a folder you moved, or link a second folder.
  pathMoveStatus: (id: string): Promise<import('../shared/projectPath').PathMoveStatus> => invoke('projectPath:status', id),
  pathPick: (id: string, mode: string): Promise<{ picked: string; dest: string; problem: string | null; check?: import('../shared/projectPath').RelinkCheck } | null> => invoke('projectPath:pick', id, mode),
  pathDescribe: (id: string, mode: string, folder: string): Promise<{ picked: string; dest: string; problem: string | null; check?: import('../shared/projectPath').RelinkCheck }> => invoke('projectPath:describe', id, mode, folder),
  pathMove: (id: string, dest: string): Promise<import('../shared/projectPath').PathMoveStatus> => invoke('projectPath:move', id, dest),
  pathCancel: (id: string): Promise<import('../shared/projectPath').PathMoveStatus> => invoke('projectPath:cancel', id),
  pathRetry: (id: string): Promise<import('../shared/projectPath').PathMoveStatus> => invoke('projectPath:retry', id),
  pathRelink: (id: string, folder: string, acknowledged: boolean): Promise<AppState> => invoke('projectPath:relink', id, folder, acknowledged),
  pathLink: (id: string, folder: string): Promise<AppState> => invoke('projectPath:link', id, folder),
  pathUnlink: (id: string, folder: string): Promise<AppState> => invoke('projectPath:unlink', id, folder),
  pathRemoveOld: (id: string, confirm: string): Promise<AppState> => invoke('projectPath:removeOld', id, confirm),
  pathForgetOld: (id: string): Promise<AppState> => invoke('projectPath:forgetOld', id),
  setSettings: (changes: Partial<Settings>): Promise<AppState> => invoke('settings:set', changes),
  // Save power on now (src/main/savePower.ts: its setting, or Evani.Live's while a stream is on air), and its changes.
  getSavePower: (): Promise<boolean> => invoke('power:get'),
  onSavePower: (cb: (on: boolean) => void) => listen('power:save', cb),
  // Plan usage: one Claude account's (left out, Account 1)
  getUsage: (accountId?: string): Promise<UsageLimit[]> => invoke('usage:get', accountId),
  getAgentUsage: (id: string): Promise<ProjectUsage> => invoke('usage:agents', id),
  // Predicted usage once current work finishes, per account (pushed when it changes)
  getUsageForecast: (): Promise<AccountForecast[]> => invoke('usage:forecast'),
  onUsageForecast: (cb: (forecast: AccountForecast[]) => void) => listen('usage:forecast', cb),
  // A new limit reading for any account (a running job's rate-limit event, the regular read): read getAccountsUsage again
  onUsageChanged: (cb: () => void) => listen('usage:changed', cb),
  // Value for money week by week (Settings > Usage value); the export returns the file written, or null
  getUsageValue: (accountId?: string): Promise<UsageValueReport> => invoke('usage:value', accountId),
  // Today's prompt-cache reuse, for the usage meter's cache line
  getCacheToday: (): Promise<CacheReadout> => invoke('usage:cache'),
  // Project Cost Tracker (the Costs tab): estimated cost from token counts, and a nudge when it changes.
  getProjectCosts: (id: string): Promise<import('../shared/projectCosts').CostReport> => invoke('costs:get', id),
  onProjectCosts: (cb: (id: string) => void) => listen('costs:update', cb),
  // Evani Workflow (src/main/workflow.ts): the Workflows tab's list, one workflow, changes, Duplicate (a copy by id: a
  // certified one's copy is then used in its place) and "Use the certified one again" (by id). No call here sends a
  // workflow's definition: only the AI's checked tools write one (WORK-22).
  getWorkflows: (): Promise<import('../shared/workflow').WorkflowsView> => invoke('workflows:view'),
  getWorkflowRecipe: (id: string): Promise<import('../shared/workflow').WorkflowRecipeView | null> => invoke('workflows:recipe', id),
  onWorkflows: (cb: (view: import('../shared/workflow').WorkflowsView) => void) => listen('workflows:update', cb),
  duplicateWorkflow: (id: string): Promise<{ ok: true; id: string; title: string; preferred: boolean } | { ok: false; why: string }> => invoke('workflows:duplicate', id),
  useCertifiedWorkflow: (id: string): Promise<{ ok: true; title: string } | { ok: false; why: string }> => invoke('workflows:use-certified', id),
  // "Where time goes" (src/main/timeSplit.ts): each run's split, one thread's jobs (the timeline), the 7/30-day page (id null: every project).
  getTimeSplits: (id: string): Promise<Record<string, import('../shared/timeSplit').Split>> => invoke('timeSplit:threads', id),
  getTimeJobs: (id: string, runIds: string[]): Promise<import('../shared/timeSplit').JobRecord[]> => invoke('timeSplit:jobs', id, runIds),
  getTimeReport: (id: string | null, days: 7 | 30): Promise<import('../shared/timeSplit').TimeReport & { on: boolean; names: Record<string, string> }> =>
    invoke('timeSplit:report', id, days),
  onTimeSplit: (cb: (id: string) => void) => listen('timeSplit:update', cb),
  // Disk clean-up (the tab, src/main/diskClean.ts): check (deletes nothing), delete a confirmed pick from that check, Later.
  diskBuildLocation: (action: import('../shared/buildLocation').BuildLocationAction): Promise<import('../shared/buildLocation').BuildLocationView> => invoke('disk:build-location', action),
  diskStatus: (id: string): Promise<import('../shared/diskRetention').DiskStatus> => invoke('disk:status', id),
  // `byOwner`: you pressed Check yourself; with "Remove what can go by itself" on, what it finds that can go is then removed.
  diskScan: (id: string, byOwner?: boolean): Promise<import('../shared/diskRetention').DiskScan> => invoke('disk:scan', id, byOwner === true),
  diskDelete: (id: string, scanId: string, ids: string[], confirmed: boolean): Promise<import('../shared/diskRetention').DeleteAnswer> => invoke('disk:delete', id, scanId, ids, confirmed),
  // The delete as a background job of the main process (src/main/diskDeleteJobCore.ts): start it with the confirm, read it
  // again whenever the tab opens, stop it, clear its summary. It runs whether or not this window shows it.
  diskDeleteStart: (picks: import('../shared/diskDeleteJob').DeleteJobPick[], confirmed: boolean): Promise<{ ok: true; started: boolean; view: import('../shared/diskDeleteJob').DeleteJobView } | { ok: false; reason: string }> => invoke('disk:delete-start', picks, confirmed),
  diskDeleteStatus: (): Promise<import('../shared/diskDeleteJob').DeleteJobView | null> => invoke('disk:delete-status'),
  diskDeleteCancel: (): Promise<boolean> => invoke('disk:delete-cancel'),
  diskDeleteDismiss: (): Promise<boolean> => invoke('disk:delete-dismiss'),
  onDiskDeleteUpdate: (cb: (view: import('../shared/diskDeleteJob').DeleteJobView | null) => void) => listen('disk:delete-update', cb),
  // Keep (or Undo) an item of the list, and Show in folder for one: neither moves or deletes anything.
  diskKeep: (id: string, itemId: string, on: boolean): Promise<import('../shared/diskRetention').DiskRecord> => invoke('disk:keep', id, itemId, on),
  diskReveal: (id: string, itemId: string): Promise<void> => invoke('disk:reveal', id, itemId),
  onDiskUpdate: (cb: (id: string) => void) => listen('disk:update', cb),
  // A project's check as it goes: its totals count up, then its sorted kinds; null when the check is over.
  // `mark`: where the project's check stands by the main process's count, so the tab keeps the newer of this and a status.
  // Settings › Disk space, "Recently removed": what Disk clean-up removed, read from each project's own list (read only).
  diskRemoved: (max?: number): Promise<import('../shared/diskRemoved').RemovedList> => invoke('disk:removed', max),
  // Settings › Disk space, "Held for 2 days": what the 2-day hold keeps now; Show opens its folder; Put back moves it back.
  diskHeld: (): Promise<import('../shared/diskRemoved').HeldItem[]> => invoke('disk:held'),
  diskHeldShow: (id: string): Promise<void> => invoke('disk:held-show', id),
  diskHeldPutBack: (id: string): Promise<import('../shared/diskRemoved').PutBackResult> => invoke('disk:held-put-back', id),
  // A project's Disk Clean Up tab, "Rescued work": what removed working copies alone held, kept in the project (read only).
  diskRescued: (id: string): Promise<import('../shared/diskRescued').RescuedList> => invoke('disk:rescued', id),
  // Evani.Map (src/main/evaniMap.ts, docs/evani-map.md): the project's knowledge graph. Its tab: the state, the collapsed
  // clusters, one cluster opened, one question, "Update now". And the notes beside Disk clean-up's list, which are
  // advice only and never part of that list. All read-only but the update, which reads the project again.
  evaniMapStatus: (id: string): Promise<import('../shared/evaniMap').MapStatus> => invoke('evaniMap:status', id),
  // E.Mesh (src/main/emeshService.ts, TOOL-47): Settings › Tabs › E.Mesh's state line, Install (the window says whether a real
  // click made the call), and E.Mesh's folder (Use this folder on a suggestion: the window says whether a real click made it).
  emeshInfo: (): Promise<import('../shared/emeshService').EmeshInfo> => invoke('emesh:info'),
  emeshStatus: (): Promise<{ status?: import('../shared/emeshService').ServiceStatus; error?: string }> => invoke('emesh:status'),
  emeshInstall: (gesture: boolean): Promise<{ status?: import('../shared/emeshService').ServiceStatus; error?: string }> => invoke('emesh:install', gesture),
  emeshChooseDir: (): Promise<{ info: import('../shared/emeshService').EmeshInfo; error?: string }> => invoke('emesh:chooseDir'),
  emeshUseDefaultDir: (): Promise<import('../shared/emeshService').EmeshInfo> => invoke('emesh:useDefaultDir'),
  emeshFresh: (gesture: boolean, on: boolean): Promise<{ info: import('../shared/emeshService').EmeshInfo; error?: string }> => invoke('emesh:fresh', gesture, on),
  // shown: the folder the button showed, only compared with the one main suggests now (never used as a path).
  emeshUseSuggested: (gesture: boolean, shown: string): Promise<{ info: import('../shared/emeshService').EmeshInfo; error?: string }> => invoke('emesh:useSuggested', gesture, shown),
  evaniMapView: (id: string): Promise<import('../shared/evaniMap').MapView | null> => invoke('evaniMap:view', id),
  evaniMapCluster: (id: string, cluster: number): Promise<import('../shared/evaniMap').MapClusterDetail | null> => invoke('evaniMap:cluster', id, cluster),
  evaniMapAsk: (id: string, query: import('../shared/evaniMap').MapQuery): Promise<import('../shared/evaniMap').MapAnswer> => invoke('evaniMap:ask', id, query),
  evaniMapSync: (id: string): Promise<import('../shared/evaniMap').MapStatus> => invoke('evaniMap:sync', id),
  // "What is this?" on a dot, a card or a Most connected row (src/main/evaniMapWhat.ts): a plain-words answer, kept
  // until the map is read again (again: Ask again); and the owner's own "Look into it" (one read-only helper).
  evaniMapWhat: (id: string, target: import('../shared/evaniMapWhat').MapWhatTarget, again?: boolean): Promise<import('../shared/evaniMapWhat').MapWhatAnswer> => invoke('evaniMap:what', id, target, again === true),
  evaniMapLookInto: (id: string, target: import('../shared/evaniMapWhat').MapWhatTarget): Promise<import('../shared/evaniMapWhat').MapLookResult> => invoke('evaniMap:lookInto', id, target),
  // Disk clean-up's "Review with AI" (src/main/diskReviewAi.ts): a plain-words look at Keep, Not Evani’s or Needs your OK;
  // it deletes, ticks and keeps nothing (again: Try again).
  diskReviewAi: (ask: import('../shared/diskReviewAi').ReviewAsk, again?: boolean): Promise<import('../shared/diskReviewAi').ReviewAnswer> => invoke('disk:reviewAi', ask, again === true),
  evaniMapDiskNotes: (id: string): Promise<import('../shared/evaniMap').MapDiskNotes | null> => invoke('evaniMap:diskNotes', id),
  onEvaniMap: (cb: (id: string, update: import('../shared/evaniMap').MapUpdate) => void) => listen('evaniMap:update', cb),
  // The tab's "AI reading" switch: watch a project's helpers' reads (renewed each minute while on), and hear them.
  evaniMapReadsWatch: (id: string, on: boolean): Promise<boolean> => invoke('evaniMap:readsWatch', id, on),
  onEvaniMapReads: (cb: (id: string, reads: import('../shared/evaniMap').MapReadItem[]) => void) => listen('evaniMap:reads', cb),
  // EVANI AI's map tab: every project's saved map, grouped by project (src/main/evaniMapAllCore.ts, src/shared/evaniMapAll.ts).
  // The list at once, then each project's summary as it arrives; a group's files and questions on demand. Read-only
  // but Update now (one project, or every project with null), queued one project at a time.
  evaniMapAll: (): Promise<import('../shared/evaniMapAll').MapAllState> => invoke('evaniMap:all'),
  evaniMapAllSync: (id: string | null): Promise<import('../shared/evaniMapAll').MapAllState> => invoke('evaniMap:allSync', id),
  evaniMapAllCluster: (id: string, cluster: number): Promise<import('../shared/evaniMap').MapClusterDetail | null> => invoke('evaniMap:allCluster', id, cluster),
  evaniMapAllAsk: (query: import('../shared/evaniMap').MapQuery, id?: string): Promise<{ projectId: string; name: string; answer: import('../shared/evaniMap').MapAnswer }[]> => invoke('evaniMap:allAsk', query, id),
  onEvaniMapAllProject: (cb: (summary: import('../shared/evaniMapAll').MapProjectSummary) => void) => listen('evaniMap:allProject', cb),
  onEvaniMapAllDone: (cb: () => void) => listen('evaniMap:allDone', cb),
  // Settings › Computer & browser › Antivirus (src/main/antivirusHealth.ts): read only; the Dev Drive choice only on the owner's click.
  antivirusView: (): Promise<import('../shared/antivirusHealth').AntivirusView> => invoke('antivirus:view'),
  antivirusCheck: (): Promise<import('../shared/antivirusHealth').AntivirusView> => invoke('antivirus:check'),
  antivirusUseDevDrive: (volume: string): Promise<import('../shared/antivirusHealth').AntivirusView> => invoke('antivirus:useDevDrive', volume),
  antivirusSwitchBack: (): Promise<import('../shared/antivirusHealth').AntivirusView> => invoke('antivirus:switchBack'),
  antivirusOpenDevDriveSettings: (): Promise<boolean> => invoke('antivirus:openDevDriveSettings'),
  // EVANI AI's tab: every project together (src/main/diskAllCore.ts); the check deletes nothing.
  diskAllStatus: (): Promise<import('../shared/diskAll').DiskAllStatus> => invoke('disk:all-status'),
  diskAllScan: (byOwner?: boolean): Promise<import('../shared/diskAll').DiskAllScan | null> => invoke('disk:all-scan', byOwner === true),
  diskAllCancel: (): Promise<boolean> => invoke('disk:all-cancel'),
  onDiskAllUpdate: (cb: (status: import('../shared/diskAll').DiskAllStatus) => void) => listen('disk:all-update', cb),
  // Tool and system clean-ups (src/main/diskToolsCore.ts): the look and the preview remove nothing; a run needs the
  // preview's id and your confirm, and runs only that tool's own clean-up command.
  diskToolsStatus: (): Promise<import('../shared/diskTools').ToolLook | null> => invoke('disk:tools-status'),
  diskToolsLook: (): Promise<import('../shared/diskTools').ToolLook> => invoke('disk:tools-look'),
  diskToolsPreview: (taskId: string): Promise<{ ok: true; preview: import('../shared/diskTools').ToolPreview } | { ok: false; reason: string }> => invoke('disk:tools-preview', taskId),
  diskToolsRun: (previewId: string, confirmed: boolean): Promise<import('../shared/diskTools').ToolRunAnswer> => invoke('disk:tools-run', previewId, confirmed === true),
  exportUsageCsv: (accountId?: string): Promise<string | null> => invoke('usage:exportCsv', accountId),

  // Claude accounts (Settings > Accounts): add and sign in (in your browser), rename, remove;
  // each project's account, moving a project's conversation to another account, failover suggestions
  listAccounts: (): Promise<AccountInfo[]> => invoke('accounts:list'),
  refreshAccounts: (): Promise<AccountInfo[]> => invoke('accounts:refresh'),
  addAccount: (label?: string): Promise<AccountLogin> => invoke('accounts:add', label),
  // A Claude account that uses an API key from the Claude Console: checked with Anthropic, saved encrypted; only the
  // key's last four characters ever come back.
  addClaudeKeyAccount: (label: string | undefined, key: string): Promise<AccountInfo[]> => invoke('accounts:addKey', label, key),
  replaceClaudeKey: (id: string, key: string): Promise<AccountInfo[]> => invoke('accounts:replaceKey', id, key),
  checkClaudeAccount: (id: string): Promise<AccountInfo[]> => invoke('accounts:check', id),
  signInAccount: (id: string): Promise<AccountLogin> => invoke('accounts:login', id),
  accountLoginState: (id: string): Promise<AccountLogin | null> => invoke('accounts:loginState', id),
  sendAccountLoginCode: (id: string, code: string): Promise<void> => invoke('accounts:loginCode', id, code),
  cancelAccountLogin: (id: string): Promise<void> => invoke('accounts:cancelLogin', id),
  renameAccount: (id: string, label: string): Promise<AccountInfo[]> => invoke('accounts:rename', id, label),
  removeAccount: (id: string): Promise<{ accounts: AccountInfo[]; folder: string }> => invoke('accounts:remove', id),
  getAccountsUsage: (fresh?: boolean): Promise<AccountUsage[]> => invoke('accounts:usage', fresh === true),
  // "Use reset on <account> →": claude.ai's usage page in a window signed in as that account (never uses the reset).
  openAccountReset: (id: string): Promise<void> => invoke('accounts:openReset', id),
  // An AI account's own provider website (claude.ai, chatgpt.com) in a window with its own remembered sign-in
  // (main/accountWebWindow.ts); and "Sign out and forget" for that window only (its vault logins too if asked).
  openAccountWeb: (id: string): Promise<void> => invoke('accounts:openWeb', id),
  forgetAccountWeb: (id: string, alsoVault: boolean): Promise<void> => invoke('accounts:forgetWeb', id, alsoVault === true),
  setProjectAccount: (projectId: string, accountId: string, mode: AccountSwitchMode, force?: boolean): Promise<AppState> =>
    invoke('accounts:setProject', projectId, accountId, mode, force),
  // The Move popover (src/main/pendingSwitch.ts): move now with a scope, "Move as soon as it's free", and its Cancel / Try again.
  moveProjectScoped: (projectId: string, accountId: string, mode: AccountSwitchMode, force: boolean, scope: AccountSwitchScope): Promise<AppState> =>
    invoke('accounts:moveScoped', projectId, accountId, mode, force, scope),
  moveProjectWhenFree: (projectId: string, accountId: string, scope: AccountSwitchScope): Promise<AppState> => invoke('accounts:moveWhenFree', projectId, accountId, scope),
  cancelPendingMove: (projectId: string): Promise<AppState> => invoke('accounts:cancelPendingMove', projectId),
  retryPendingMove: (projectId: string): Promise<AppState> => invoke('accounts:retryPendingMove', projectId),
  // Manual or Automatic accounts, and "Keep this project on <its account>" (src/main/accountAuto.ts).
  setAccountMode: (mode: 'manual' | 'automatic'): Promise<AppState> => invoke('accounts:setMode', mode),
  pinProjectAccount: (projectId: string, pinned: boolean): Promise<AppState> => invoke('accounts:pin', projectId, pinned),
  getAccountSuggestions: (): Promise<AccountSuggestion[]> => invoke('accounts:suggestions'),
  dismissAccountSuggestion: (projectId: string): Promise<void> => invoke('accounts:dismissSuggestion', projectId),
  onAccounts: (cb: (accounts: AccountInfo[]) => void) => listen('accounts:changed', cb),
  onAccountLogin: (cb: (login: AccountLogin) => void) => listen('accounts:login', cb),
  onAccountSuggestion: (cb: (projectId: string, suggestion: AccountSuggestion | null) => void) => listen('accounts:suggestion', cb),
  // OpenAI accounts (src/main/providerAccounts.ts): a key goes in, only its last four come back.
  listProviderAccounts: (): Promise<ProviderAccountInfo[]> => invoke('providers:list'),
  providerOptions: (): Promise<ProviderOptions> => invoke('providers:options'),
  addProviderKey: (provider: OtherProvider, label: string | undefined, key: string): Promise<ProviderAccountInfo[]> => invoke('providers:addKey', provider, label, key),
  replaceProviderKey: (id: string, key: string): Promise<ProviderAccountInfo[]> => invoke('providers:replaceKey', id, key),
  checkProviderAccount: (id: string): Promise<ProviderAccountInfo[]> => invoke('providers:check', id),
  // ChatGPT sign-ins' Codex usage limits, read again when the last reading is stale (no quota used).
  refreshProviderUsage: (): Promise<ProviderAccountInfo[]> => invoke('providers:usage'),
  signInChatGPT: (label?: string, id?: string): Promise<ProviderLogin> => invoke('providers:signIn', label, id),
  cancelProviderSignIn: (id: string): Promise<void> => invoke('providers:cancelSignIn', id),
  renameProviderAccount: (id: string, label: string): Promise<ProviderAccountInfo[]> => invoke('providers:rename', id, label),
  removeProviderAccount: (id: string): Promise<ProviderAccountInfo[]> => invoke('providers:remove', id),
  onProviderAccounts: (cb: (accounts: ProviderAccountInfo[]) => void) => listen('providers:changed', cb),
  // Models of your own (a local or custom model provider, src/main/modelProviders.ts): the saved list (no keys),
  // "Run this project on" one of them (chat and workers; null: back on Claude), and the model its chat uses.
  listModelProviders: (): Promise<import('../shared/modelProviders').ModelProviderView[]> => invoke('modelProviders:list'),
  connectModelProvider: (input: import('../shared/modelSetup').ModelConnectionInput): Promise<import('../shared/modelSetup').ModelConnectionResult> => invoke('modelProviders:connect', input),
  evaniCloudStatus: (): Promise<import('../shared/evaniCloud').EvaniCloudStatus> => invoke('evaniCloud:status'),
  evaniCloudModels: (): Promise<import('../shared/evaniCloud').CloudModelManagement> => invoke('evaniCloud:models'),
  onEvaniCloudUpdate: (cb: (update: import('../shared/evaniCloud').CloudUpdate) => void) => listen('evaniCloud:updated', cb),
  evaniCloudSetMode: (modelId: string, mode: import('../shared/modelToggles').ModelMode): Promise<import('../shared/evaniCloud').CloudModelManagement> => invoke('evaniCloud:setMode', modelId, mode),
  evaniCloudSetEffort: (modelId: string, effort: string, enabled: boolean): Promise<import('../shared/evaniCloud').CloudModelManagement> => invoke('evaniCloud:setEffort', modelId, effort, enabled),
  evaniCloudSetActive: (modelId: string, active: boolean): Promise<import('../shared/evaniCloud').CloudModelManagement> => invoke('evaniCloud:setActive', modelId, active),
  evaniCloudConnect: (modelId: string, useForNewProjects = true): Promise<import('../shared/modelSetup').ModelConnectionResult> => invoke('evaniCloud:connect', modelId, useForNewProjects),
  evaniCloudQuote: (input: import('../shared/cloudPurchaseBoundary').AnyCloudQuoteRequest): Promise<import('../shared/cloudPurchaseBoundary').AnyCloudQuoteView> => invoke('evaniCloud:quote', input),
  evaniCloudPurchaseReceipt: (orderId: string): Promise<import('../shared/cloudPurchaseBoundary').AnyCloudPurchaseReceipt> => invoke('evaniCloud:receipt', orderId),
  evaniCloudCheckout: (quoteId: string, requestId: string): Promise<{ opened?: true; url?: string; orderId: string }> => invoke('evaniCloud:checkout', quoteId, requestId),
  onModelProviders: (cb: (list: import('../shared/modelProviders').ModelProviderView[]) => void) => listen('modelProviders:changed', cb),
  setProjectChatProvider: (projectId: string, providerId: string | null, model?: string | null): Promise<AppState> => invoke('project:setChatProvider', projectId, providerId, model ?? null),
  setProjectChatProviderModel: (projectId: string, model: string | null): Promise<AppState> => invoke('project:setChatProviderModel', projectId, model),
  // Local models and tools with a usage policy (src/main/localGenerators.ts): Settings › Local models and tools.
  listLocalTools: (): Promise<import('../shared/localGenerators').LocalToolsView> => invoke('localTools:list'),
  onLocalTools: (cb: (view: import('../shared/localGenerators').LocalToolsView) => void) => listen('localTools:changed', cb),
  setLocalToolPolicy: (
    id: string,
    policy: import('../shared/usagePolicy').UsagePolicy | null
  ): Promise<{ ok: true; view: import('../shared/localGenerators').LocalToolsView; warnings: string[] } | { ok: false; error: string }> => invoke('localTools:setPolicy', id, policy),
  refreshLocalToolPolicy: (id: string): Promise<{ ok: true; view: import('../shared/localGenerators').LocalToolsView } | { ok: false; error: string }> => invoke('localTools:refreshPolicy', id),
  setLocalToolEnabled: (id: string, on: boolean): Promise<import('../shared/localGenerators').LocalToolsView> => invoke('localTools:setEnabled', id, on),
  cancelLocalToolJob: (jobId: string): Promise<import('../shared/localGenerators').LocalToolsView> => invoke('localTools:cancelJob', jobId),
  onProviderLogin: (cb: (login: ProviderLogin) => void) => listen('providers:login', cb),

  // The chat: each project's one orchestrator conversation
  openChat: (id: string): Promise<ChatState> => invoke('chat:open', id),
  sendMessage: (id: string, text: string, images: ImageAttachment[]): Promise<void> => invoke('chat:send', id, text, images),
  interrupt: (id: string): Promise<void> => invoke('chat:interrupt', id),
  askWorkspaceQuestion: (projectId: string, requestId: string, mode: 'read' | 'text', prompt: string): Promise<string> =>
    invoke('chat:askWorkspaceQuestion', projectId, requestId, mode, prompt),
  cancelWorkspaceQuestion: (projectId: string, requestId: string): Promise<void> => invoke('chat:cancelWorkspaceQuestion', projectId, requestId),
  answerPermission: (id: string, itemId: string, allow: boolean): Promise<void> => invoke('chat:permission', id, itemId, allow),
  // "Allow edits in <folder>" on an edit card outside the project (src/shared/editGrant.ts).
  answerPermissionFolder: (id: string, itemId: string): Promise<void> => invoke('chat:permission-folder', id, itemId),
  // Stage 6 T4: an approval word in a card's own Comment box is its Allow (true: allowed; false: send it as a comment).
  cardCommentApprove: (id: string, cardKey: string, words: string): Promise<boolean> => invoke('cards:comment-approve', id, cardKey, words),
  // The owner's comment, once sent: a review card's "no visual review needed" turns it off for that job (true: the card closed).
  cardCommentNoted: (id: string, cardKey: string, words: string): Promise<boolean> => invoke('cards:comment-noted', id, cardKey, words),
  // A key card: "Use it freely in this project" / "Just this once" / "Don't use it" (src/shared/keyFolderKeys.ts).
  answerKeyChoice: (id: string, itemId: string, choice: 'freely' | 'once' | 'no' | 'app-wide'): Promise<void> => invoke('chat:key-choice', id, itemId, choice),
  setPermissionMode: (id: string, mode: PermissionChoice): Promise<void> => invoke('chat:mode', id, mode),
  setEffort: (id: string, effort: import('../shared/types').ChatEffort): Promise<AppState> => invoke('chat:effort', id, effort),
  // The chat's model picker (src/main/modelCatalog.ts): the list, asking Claude Code again (Settings), and a pick
  getModelCatalog: (): Promise<import('../shared/modelCatalog').CatalogList> => invoke('models:get'),
  refreshModelCatalog: (): Promise<{ ok: boolean; count: number; list: import('../shared/modelCatalog').CatalogList; error?: string }> => invoke('models:refresh'),
  // Settings > Models: switch one model or effort level on or off for everyone (src/shared/modelToggles.ts).
  setModelToggle: (kind: 'model' | 'effort' | 'modelEffort', key: string, on: boolean): Promise<AppState> => kind === 'effort' ? invoke('models:toggle', kind, key, on) : invoke('models:toggleProvider', kind, key, on),
  setModelMode: (model: string, mode: import('../shared/modelToggles').ModelMode): Promise<AppState> => invoke('models:setMode', model, mode),
  setDefaultOrchestrator: (providerId: string, model: string, engine?: import('../shared/accountOrchestrator').OrchestratorEngine, effort?: string): Promise<AppState> => invoke('models:setDefaultOrchestrator', providerId, model, engine, effort),
  getProviderModelGroups: (): Promise<import('../shared/providerModelSettings').ProviderModelGroup[]> => invoke('models:groups'),
  refreshProviderModelGroup: (id: string, engine?: import('../shared/accountOrchestrator').OrchestratorEngine): Promise<import('../shared/providerModelSettings').ProviderModelGroup[]> => invoke('models:refreshGroup', id, engine),
  onModelCatalog: (cb: (list: import('../shared/modelCatalog').CatalogList) => void) => listen('models:changed', cb),
  setChatModel: (id: string, model: string): Promise<{ state: AppState }> => invoke('chat:model', id, model),
  runningChats: (): Promise<string[]> => invoke('chat:running'),
  // `before`: a new item that goes ahead of this one, not at the end (chat.ts postItemAt).
  onChatItem: (cb: (id: string, item: ChatItem, before?: string) => void) => listen('chat:item', cb),
  onChatStatus: (cb: (id: string, status: ChatStatus) => void) => listen('chat:status', cb),
  // Start the orchestrator again (same conversation), e.g. after switching Chrome on or off
  restartChat: (id: string): Promise<ChatState> => invoke('chat:restart', id),
  stopChatRetry: (id: string): Promise<boolean> => invoke('chat:retryStop', id),
  restartChatForAddons: (id: string): Promise<ChatState> => invoke('chat:restartAddons', id),
  // A picture from a tool result (e.g. a Chrome screenshot) as a data: URL, or null once dropped
  getChatImage: (imageId: string): Promise<string | null> => invoke('chat:image', imageId),
  // Context window and prompt cache (the ring by the message box; workers' in Threads), and /compact
  getContextInfo: (id: string): Promise<ContextInfo | null> => invoke('context:get', id),
  getThreadContexts: (id: string, agentIds: string[]): Promise<Record<string, ContextInfo>> => invoke('context:threads', id, agentIds),
  compactChat: (id: string, focus: string): Promise<void> => invoke('chat:compact', id, focus),
  // The saved context has expired: shorten the chat into a summary before the message is sent (src/main/coldCompact.ts).
  // Resolves when it has finished; the message box sends the typed prompt itself only after that.
  coldCompact: (id: string): Promise<import('../shared/coldCompact').ColdCompactResult> => invoke('chat:coldCompact', id),
  // Keeping conversations short (src/main/autoTidy.ts) and the project map (src/main/projectMap.ts).
  setProjectTidyPercent: (id: string, value: number | null): Promise<AppState> => invoke('chat:tidyPercent', id, value),
  // Not started: why, in plain words (src/shared/handoffReasons.ts), with the open questions for the dialog's buttons.
  newConversationWithHandoff: (id: string, o?: { carryOver?: boolean }): Promise<import('../shared/handoffReasons').FreshHandoffResult> => invoke('chat:freshHandoff', id, o ?? {}),
  // What would stop it now (an open question first), or null: the dialog's check as it opens. Nothing is sent.
  newConversationBlocker: (id: string): Promise<import('../shared/handoffReasons').HandoffBlock | null> => invoke('chat:freshHandoffCheck', id),
  // Keep-warm pings for a project's chat (src/main/keepWarm.ts).
  setProjectKeepWarm: (id: string, on: boolean): Promise<AppState> => invoke('chat:keepWarm', id, on),
  keepWarmStatus: (id: string): Promise<import('../shared/cacheWarmth').KeepWarmStatus> => invoke('chat:keepWarmStatus', id),
  // The safety-check card's buttons (src/main/safeguardControl.ts).
  safeguardFresh: (id: string): Promise<{ chat: ChatState; state: AppState }> => invoke('safeguard:fresh', id),
  safeguardSwitchModel: (id: string, card: import('../shared/safeguardBlock').SafeguardCard, model: import('../shared/workers').WorkerModel): Promise<void> =>
    invoke('safeguard:switchModel', id, card, model),
  hasProjectMap: (id: string): Promise<boolean> => invoke('projectMap:has', id),
  createProjectMap: (id: string): Promise<{ mapPath: string; words: number; claudeMdUpdated: boolean; refreshed: boolean; costUsd?: number }> =>
    invoke('projectMap:create', id),

  // Web chats: also on claude.ai and the Claude phone app (src/main/webChats.ts). Stop,
  // permission answers and the mode picker use interrupt / answerPermission / setPermissionMode by its id.
  // A new chat in Chats (src/shared/quickChats.ts): its own folder in Evani Chats; selected and opened.
  createChat: (): Promise<AppState> => invoke('chats:create'),
  createWebChat: (projectId: string | null): Promise<AppState> => invoke('webchats:create', projectId),
  selectWebChat: (id: string | null): Promise<AppState> => invoke('webchats:select', id),
  renameWebChat: (id: string, title: string): Promise<AppState> => invoke('webchats:rename', id, title),
  removeWebChat: (id: string): Promise<AppState> => invoke('webchats:remove', id),
  openWebChat: (id: string): Promise<ChatState> => invoke('webchat:open', id),
  sendWebChat: (id: string, text: string, images: ImageAttachment[]): Promise<void> => invoke('webchat:send', id, text, images),
  restartWebChat: (id: string): Promise<ChatState> => invoke('webchat:restart', id),
  lobbyDir: (): Promise<string> => invoke('webchats:lobbyDir'),
  // The saved state changed in the main process (e.g. a web chat got its title).
  onStateChanged: (cb: () => void) => listen('state:changed', cb),

  // Claude in Chrome: per-project on/off (null follows Settings), connection status, who's driving it
  getChromeStatus: (id: string): Promise<ChromeStatus> => invoke('chrome:status', id),
  checkChrome: (id: string): Promise<ChromeStatus> => invoke('chrome:check', id),
  setProjectChrome: (id: string, value: boolean | null): Promise<AppState> => invoke('chrome:set', id, value),
  getChromeActivity: (): Promise<ChromeActivity> => invoke('chrome:activity'),
  onChromeStatus: (cb: (id: string, status: ChromeStatus) => void) => listen('chrome:status', cb),
  onChromeActivity: (cb: (activity: ChromeActivity) => void) => listen('chrome:activity', cb),

  // Queue and steer: while Claude works, steer (send now) or queue (send when its turn ends),
  // to the orchestrator or, relayed by it, to one thread
  getQueue: (id: string): Promise<MessageQueue> => invoke('queue:get', id),
  // `owner`: words the owner typed here (the box, a card comment, Tess for them): they carry the owner's
  // last word (src/shared/ownerWord.ts). Left out: Evani.App's own wording after a click (no authority).
  sendChat: (id: string, text: string, images: ImageAttachment[], mode: SendMode, owner = false): Promise<MessageQueue> =>
    invoke('queue:send', id, text, images, mode, owner),
  editQueued: (id: string, itemId: string, text: string): Promise<MessageQueue> => invoke('queue:edit', id, itemId, text),
  removeQueued: (id: string, itemId: string): Promise<MessageQueue> => invoke('queue:remove', id, itemId),
  reorderQueued: (id: string, ids: string[]): Promise<MessageQueue> => invoke('queue:reorder', id, ids),
  sendQueuedNow: (id: string, itemId: string): Promise<MessageQueue> => invoke('queue:sendNow', id, itemId),
  // Send now on a helper waiting for the update: it starts straight away.
  startHeldNow: (id: string, heldId: string): Promise<MessageQueue> => invoke('queue:startHeldNow', id, heldId),
  // A queued message held back as no longer needed: Send it anyway (queue.ts restoreSkipped).
  restoreSkipped: (id: string, skipId: string): Promise<MessageQueue> => invoke('queue:restoreSkipped', id, skipId),
  sendToThread: (id: string, agentId: string, text: string, mode: SendMode, images: ImageAttachment[] = [], owner = false): Promise<MessageQueue> =>
    invoke('queue:thread', id, agentId, text, mode, images, owner),
  removeThreadMessage: (id: string, messageId: string): Promise<MessageQueue> => invoke('queue:threadRemove', id, messageId),
  retryThreadMessage: (id: string, messageId: string, followUp = false): Promise<MessageQueue> => invoke('queue:threadRetry', id, messageId, followUp),
  onQueue: (cb: (id: string, queue: MessageQueue) => void) => listen('queue:update', cb),

  // MCP servers
  listMcp: (id: string): Promise<McpServer[]> => invoke('mcp:list', id),
  getMcpScope: (id: string, name: string): Promise<string> => invoke('mcp:scope', id, name),
  askFixMcp: (id: string, server: McpServer): Promise<{ sent: boolean; already: boolean }> => invoke('mcp:askFix', id, server),
  // Claude Code plugins (src/main/plugins.ts): the list, the switch, your own plugin folders
  pluginsView: (id: string): Promise<import('../shared/plugins').PluginsView> => invoke('plugins:view', id),
  setPluginScope: (id: string, key: string, scope: import('../shared/plugins').PluginScope): Promise<import('../shared/plugins').PluginsView> =>
    invoke('plugins:setScope', id, key, scope),
  addPluginFolder: (id: string): Promise<import('../shared/plugins').PluginsView> => invoke('plugins:addFolder', id),
  removePluginFolder: (id: string, key: string): Promise<import('../shared/plugins').PluginsView> => invoke('plugins:removeFolder', id, key),
  // Installed once for every project: install, this project's switch, uninstall (plugins.ts, mcpShared.ts)
  installPlugin: (id: string, key: string): Promise<import('../shared/plugins').PluginsView> => invoke('plugins:install', id, key),
  setPluginOn: (id: string, key: string, on: boolean): Promise<import('../shared/plugins').PluginsView> => invoke('plugins:setOn', id, key, on),
  uninstallPlugin: (id: string, key: string): Promise<import('../shared/plugins').PluginsView> => invoke('plugins:uninstall', id, key),
  mcpSharedView: (id: string): Promise<import('../shared/mcpShared').SharedMcpView> => invoke('mcpShared:view', id),
  slashRegistry: (id: string): Promise<import('../shared/slashPicker').SlashRegistry> => invoke('slash:registry', id),
  setMcpOn: (id: string, name: string, on: boolean): Promise<import('../shared/mcpShared').SharedMcpView> => invoke('mcpShared:setOn', id, name, on),
  uninstallMcp: (id: string, name: string): Promise<import('../shared/mcpShared').SharedMcpView> => invoke('mcpShared:uninstall', id, name),
  // Sign a server in on usage accounts, one after the other (TOOL-37, mcpSignIn.ts); no accounts: every one that needs it.
  signInMcp: (id: string, name: string, accounts?: string[]): Promise<import('../shared/mcpShared').McpSignInResult> => invoke('mcpShared:signIn', id, name, accounts),
  addMcp: (id: string, input: McpAddInput): Promise<string> => invoke('mcp:add', id, input),
  removeMcp: (id: string, name: string, scope: string): Promise<string> => invoke('mcp:remove', id, name, scope),

  // Git
  gitStatus: (id: string): Promise<GitStatus> => invoke('git:status', id),
  gitInit: (id: string): Promise<void> => invoke('git:init', id),
  gitDiff: (id: string, file: string, staged: boolean, untracked: boolean): Promise<string> =>
    invoke('git:diff', id, file, staged, untracked),
  gitStage: (id: string, files: string[]): Promise<void> => invoke('git:stage', id, files),
  gitUnstage: (id: string, files: string[]): Promise<void> => invoke('git:unstage', id, files),
  gitCommit: (id: string, message: string): Promise<string> => invoke('git:commit', id, message),
  gitPull: (id: string): Promise<string> => invoke('git:pull', id),
  gitPush: (id: string): Promise<string> => invoke('git:push', id),
  gitCheckout: (id: string, branch: string): Promise<void> => invoke('git:checkout', id, branch),
  gitCreateBranch: (id: string, branch: string): Promise<void> => invoke('git:createBranch', id, branch),
  describeChanges: (id: string, files: GitFile[]): Promise<ChangeDescription[]> => invoke('git:describe', id, files),
  gitLog: (id: string): Promise<GitCommit[]> => invoke('git:log', id),
  gitShow: (id: string, hash: string): Promise<string> => invoke('git:show', id, hash),
  describeGroups: (id: string, groups: ChangeGroupSummary[]): Promise<ChangeGroupDescription[]> => invoke('git:describeGroups', id, groups),
  // Archive: hide changes from Pending in Evani.App only (nothing in the repo changes)
  gitArchive: (id: string, files: string[]): Promise<string> => invoke('git:archive', id, files),
  gitUnarchive: (id: string, files: string[]): Promise<string> => invoke('git:unarchive', id, files),
  gitIgnore: (id: string, pattern: string): Promise<string> => invoke('git:ignore', id, pattern),

  // Threads: what the orchestrator's worker agents are doing
  getActivity: (id: string): Promise<ProjectActivity> => invoke('activity:get', id),
  setResolved: (id: string, runId: string, resolved: boolean): Promise<ProjectActivity> => invoke('activity:resolve', id, runId, resolved),
  onActivity: (cb: (id: string, activity: ProjectActivity) => void): (() => void) => {
    activityViews.add(cb)
    return () => void activityViews.delete(cb)
  },
  // Folder lock: allow a blocked folder, dismiss a blocked write, or remove an allowed folder
  allowWaiting: (id: string, waitingId: string): Promise<AppState> => invoke('activity:allow', id, waitingId),
  dismissWaiting: (id: string, waitingId: string): Promise<ProjectActivity> => invoke('activity:dismiss', id, waitingId),
  // Where each finished thread stands, and marking one verified or resolved (null clears)
  getThreadReviews: (id: string): Promise<ThreadReviews> => invoke('threads:reviews', id),
  markThread: (id: string, agentId: string, mark: ThreadMark | null): Promise<ThreadReviews> => invoke('threads:mark', id, agentId, mark),
  restoreThread: (id: string, agentId: string): Promise<number> => invoke('threads:restore', id, agentId),
  archivePrompt: (id:string,key:string,restore=false):Promise<AppState> => invoke('threads:archivePrompt',id,key,restore),
  // "Running or stuck?": a quick read-only look at jobs (src/shared/runStatus.ts), and Nudge / Restart on one
  checkThreadsNow: (id: string, ids: string[]): Promise<CheckFinding[]> => invoke('threads:checkNow', id, ids),
  // Stage 5 S2 (jobs.readers): what a view shows today beside the job record's answer (shadow: logged by the main
  // process), and a waiting job that showed a forbidden word (on: the switch trips off). Fixed labels only, no words.
  jobsSeen: (id: string, seen: { views: string[]; diffs: unknown[] }): Promise<boolean> => invoke('jobs:seen', id, seen),
  jobsWatch: (id: string, words: string[]): Promise<boolean> => invoke('jobs:watch', id, words),
  // Stage 5 S6 (switch jobs.plans): a row's job timeline, in plain words (src/main/jobPlans.ts timelineFor). Off and
  // shadow: no lines. `all`: every line, not only the newest.
  jobsTimeline: (id: string, ref: import('../shared/jobPlans').TimelineRef, all?: boolean): Promise<import('../shared/jobPlans').TimelineAnswer> => invoke('jobs:timeline', id, ref, !!all),
  // Stage 5 S8: the latest weekly "how we'll know" report for Settings (none unless jobs.weekly is on).
  jobsWeekly: (): Promise<import('../shared/weeklyReport').WeeklyAnswer> => invoke('jobs:weekly'),
  nudgeThread: (id: string, agentId: string, kind: 'nudge' | 'restart'): Promise<{ ok: boolean; text: string }> => invoke('threads:nudge', id, agentId, kind),
  // QQloop: change how many full review rounds this job gets (the handler is registered in main)
  setQQRounds: (id: string, agentId: string, cap: number): Promise<unknown> => invoke('qqloop:rounds', id, agentId, cap),
  // Retry on a prompt's blocked shared QQ review (key: the prompt group's id): what happened, in plain words
  retrySharedQQ: (id: string, key: string): Promise<{ started: boolean; text: string }> => invoke('qqloop:retry', id, key),
  // The task card's Research / QQ switch on a running task (taskFlagToggle.ts): a click opens a one-shot
  // ticket for its dialog; only the dialog's Confirm uses it (once); Cancel drops it.
  taskFlagPrepare: (id: string, key: string, flag: 'research' | 'qq'): Promise<{ ticket: string; flag: 'research' | 'qq'; copy: { title: string; body: string; confirm: string; cancel: string } }> => invoke('taskFlags:prepare', id, key, flag),
  taskFlagConfirm: (id: string, ticket: string): Promise<{ ok: true; flag: 'research' | 'qq'; interrupted: number; failed: number } | { ok: false; why: string }> => invoke('taskFlags:confirm', id, ticket),
  taskFlagCancel: (ticket: string): Promise<boolean> => invoke('taskFlags:cancel', ticket),
  // A worker that ended early (workerResume.ts): Try again after it gave up, or Stop it being picked back up
  threadTryAgain: (id: string, agentId: string): Promise<boolean> => invoke('thread:tryAgain', id, agentId),
  threadStopResume: (id: string, agentId: string): Promise<boolean> => invoke('thread:stopResume', id, agentId),
  removeAllowedPath: (id: string, folderPath: string): Promise<AppState> => invoke('projects:removeAllowed', id, folderPath),
  // Settings › Safety, "Things you've allowed": the permission register (ask once: REPO-23), every project's grants.
  permissionGrants: (): Promise<import('../shared/permissionRegister').PermissionGrantView[]> => invoke('permissions:list'),
  revokePermissionGrant: (grantId: string): Promise<import('../shared/permissionRegister').PermissionGrantView[]> => invoke('permissions:revoke', grantId),
  onPermissionGrantsChanged: (cb: () => void) => listen('permissions:changed', cb),
  // Settings › Safety, "Approve Windows admin prompts for jobs" (src/main/adminPrompts.ts, SAFE-33): its own channels.
  adminPromptsView: (): Promise<import('../shared/adminPrompts').AdminPromptsView> => invoke('adminPrompts:view'),
  adminPromptsSet: (on: boolean): Promise<{ ok: boolean; error?: string }> => invoke('adminPrompts:set', on),
  adminPromptsSetup: (remove = false): Promise<{ ok: boolean; error?: string; text?: string }> => invoke('adminPrompts:setup', remove),
  adminPromptsOpenLog: (): Promise<{ ok: boolean; error?: string }> => invoke('adminPrompts:openLog'),
  onAdminPromptsChanged: (cb: () => void) => listen('adminPrompts:changed', cb),
  // Owner-approved admin work, one yes per job (src/main/adminJobs.ts): the live yeses' thread lines, and Revoke.
  adminJobsLines: (): Promise<{ id: string; projectId: string; jobId: string; line: string }[]> => invoke('adminJobs:lines'),
  adminJobsRevoke: (id: string, where: 'thread' | 'settings'): Promise<{ ok: boolean }> => invoke('adminJobs:revoke', id, where),
  // Settings › Safety, "API keys projects may use freely" › Remove (src/shared/keyFolderKeys.ts).
  removeKeyUse: (id: string, key: { file: string; field: string }): Promise<AppState> => invoke('projects:removeKeyUse', id, key),

  // Next steps: suggested next steps, reviewed once work has finished
  getNextSteps: (id: string): Promise<NextStepsState> => invoke('nextsteps:get', id),
  reviewNextSteps: (id: string): Promise<NextStepsState> => invoke('nextsteps:review', id),
  addNextStep: (id: string, input: { title: string; detail?: string; size?: StepSize; effort?: Effort; model?: NextStep['model'] }, images: ImageAttachment[] = []): Promise<NextStepsState> =>
    invoke('nextsteps:add', id, input, images),
  // `images`: the step's pictures as they are now (left out: unchanged).
  editNextStep: (id: string, stepId: string, changes: Partial<Pick<NextStep, 'title' | 'detail' | 'size' | 'effort' | 'model'>>, images?: ImageAttachment[]): Promise<NextStepsState> =>
    invoke('nextsteps:edit', id, stepId, changes, images),
  nextStepImages: (id: string, stepId: string): Promise<ImageAttachment[]> => invoke('nextsteps:images', id, stepId),
  setNextStepStatus: (id: string, stepId: string, status: NextStep['status']): Promise<NextStepsState> =>
    invoke('nextsteps:status', id, stepId, status),
  reorderNextSteps: (id: string, ids: string[]): Promise<NextStepsState> => invoke('nextsteps:reorder', id, ids),
  markNextStepSent: (id: string, stepId: string): Promise<NextStepsState> => invoke('nextsteps:sent', id, stepId),
  unmarkNextStepSent: (id: string, stepId: string): Promise<NextStepsState> => invoke('nextsteps:unsent', id, stepId),
  // Send on a step: it waits its turn in the chat's line (one at a time, when the chat is idle); unqueue takes it back out.
  enqueueNextStep: (id: string, stepId: string): Promise<NextStepsState> => invoke('nextsteps:enqueue', id, stepId),
  unqueueNextStep: (id: string, stepId: string): Promise<NextStepsState> => invoke('nextsteps:unqueue', id, stepId),
  // A step's start trigger: set, clear, try again or run now (src/main/stepTriggers.ts).
  setNextStepTrigger: (id: string, stepId: string, change: import('../shared/stepTriggers').TriggerChange): Promise<NextStepsState> =>
    invoke('nextsteps:trigger', id, stepId, change),
  onNextSteps: (cb: (id: string, state: NextStepsState) => void) => listen('nextsteps:update', cb),
  // Burn mode (src/main/burn.ts): the Next steps list one at a time with spare usage, nothing committed.
  burnList: (): Promise<import('../shared/burn').BurnView[]> => invoke('burn:list'),
  // account: the account to burn (unset: the project's own); the project moves there first.
  burnPreview: (id: string, account?: string): Promise<import('../shared/burn').BurnPreview> => invoke('burn:preview', id, account),
  startBurn: (id: string, account?: string): Promise<import('../shared/burn').BurnView> => invoke('burn:start', id, account),
  stopBurn: (id: string, mode: 'after-step' | 'now'): Promise<import('../shared/burn').BurnView | null> => invoke('burn:stop', id, mode),
  // Pause / Resume a burn together with the project's work (src/main/workPause.ts).
  pauseBurn: (id: string): Promise<import('../shared/burn').BurnView[]> => invoke('burn:pause', id),
  resumeBurn: (id: string): Promise<import('../shared/burn').BurnView[]> => invoke('burn:resume', id),
  dismissBurn: (id: string): Promise<import('../shared/burn').BurnView[]> => invoke('burn:dismiss', id),
  onBurn: (cb: (views: import('../shared/burn').BurnView[]) => void) => listen('burn:update', cb),

  // Vibe prompt engineer: when it's on, every message you send (steer or queue, with pictures or not)
  // becomes a "Prompt engineer" card you confirm before the orchestrator gets it (shared/promptEngineerGate.ts).
  // engineerPrompt sends straight on (through the queue) when it's off, or for a slash command.
  engineerPrompt: (
    id: string,
    text: string,
    images: ImageAttachment[] = [],
    mode: SendMode = 'steer',
    source: EngineerSource = 'composer',
    // Your own typed words, nothing attached: if queued, checked that it's still needed before it goes.
    checkIfQueued = false,
    _phoneFiles?: import('../shared/remoteComposer').PhoneFile[],
    // The two send buttons (shared/twoSendButtons.ts): this message via the prompt engineer or straight, whatever the switch says.
    via?: 'engineer' | 'straight',
    // Reply on a synced job's answer: that job's id, so the message goes back to the PC that did the work.
    replyTo?: string,
    // The message box's menu set to CEO for this message: the job it starts runs in CEO mode, alone (OWN-13).
    jobCeo?: boolean
  ): Promise<{ action: 'card'; cardId: string } | { action: 'sent'; queue: MessageQueue }> => invoke('pe:engineer', id, text, images, mode, source, checkIfQueued, ...(via || replyTo || jobCeo ? [via ?? null] : []), ...(replyTo || jobCeo ? [replyTo ?? null] : []), ...(jobCeo ? [true] : [])),
  getEngineerCards: (id: string): Promise<EngineerCard[]> => invoke('pe:cards', id),
  // One running job's CEO mode (OWN-13, per job; jobCeoSwitch.ts): 'on', 'off', 'none' (follows the chat) or 'unread'.
  getJobCeo: (id: string, runId: string): Promise<import('../shared/jobPermission').JobModeView> => invoke('job:ceo', id, runId),
  setJobCeo: (id: string, runId: string, on: boolean): Promise<import('../shared/jobPermission').JobModeView> => invoke('job:setCeo', id, runId, on),
  getSentMessageEdits: (id: string): Promise<import('../shared/sentMessageEdits').SentMessageView[]> => invoke('message:edits', id),
  openSentMessageEdit: (id: string, submissionId: string): Promise<import('../shared/sentMessageEdits').SentEditDraft> => invoke('message:editOpen', id, submissionId),
  saveSentMessageEdit: (id: string, input: import('../shared/sentMessageEdits').SaveSentEdit): Promise<import('../shared/sentMessageEdits').SentMessageView> => invoke('message:editSave', id, input),
  editSentMessageWithEngineer: (id: string, input: import('../shared/sentMessageEdits').SaveSentEdit): Promise<{ action: 'card'; cardId: string }> => invoke('message:editEngineer', id, input),
  cancelSentMessageEdit: (id: string, token: string): Promise<void> => invoke('message:editCancel', id, token),
  onSentMessageEdits: (cb: (id: string, edits: import('../shared/sentMessageEdits').SentMessageView[]) => void) => listen('message:edits', cb),
  engineerAskAgain: (id: string, cardId: string, answers: EngineerAnswers): Promise<EngineerCard[]> => invoke('pe:askAgain', id, cardId, answers),
  engineerConfirm: (id: string, cardId: string, answers: EngineerAnswers): Promise<MessageQueue> => invoke('pe:confirm', id, cardId, answers),
  engineerSendOriginal: (id: string, cardId: string): Promise<MessageQueue> => invoke('pe:original', id, cardId),
  // "Add to next steps": keep the finished brief as a Next steps entry; nothing is sent (src/main/savedPlan.ts).
  engineerSaveForLater: (id: string, cardId: string, answers: EngineerAnswers): Promise<{ title: string; stepId?: string }> => invoke('pe:saveForLater', id, cardId, answers),
  // Returns your original words (to put back in the message box)
  engineerCancel: (id: string, cardId: string): Promise<string> => invoke('pe:cancel', id, cardId),
  // Per-project on/off (null follows Settings)
  setProjectPromptEngineer: (id: string, value: boolean | null): Promise<AppState> => invoke('pe:setProject', id, value),
  getGlossaries: (): Promise<Record<string, GlossaryEntry[]>> => invoke('pe:glossary'),
  setGlossary: (id: string, entries: GlossaryEntry[]): Promise<Record<string, GlossaryEntry[]>> => invoke('pe:setGlossary', id, entries),
  getEngineerCalls: (): Promise<{ calls: number; costUsd: number; tokens: number; unpricedCalls?: number }> => invoke('pe:calls'),
  // The model and effort the prompt engineer runs on (Settings > General); setEngineerRun validates and saves.
  getEngineerRun: (): Promise<{ model: string; effort: EngineerEffort; providerId?: string }> => invoke('pe:run'),
  setEngineerRun: (change: { model?: string | null; providerId?: string; effort?: EngineerEffort }): Promise<{ model: string; effort: EngineerEffort; providerId?: string }> => invoke('pe:setRun', change),
  // The models to pick from: the saved list (refresh: ask Claude Code again if it's old).
  getEngineerModels: (refresh = false): Promise<EngineerModelList> => invoke('pe:models', refresh),
  onEngineerCards: (cb: (id: string, cards: EngineerCard[]) => void) => listen('pe:cards', cb),

  // Schedules: prompts sent to a project's orchestrator at a time, on a repeat, on a usage reset...
  getSchedules: (): Promise<SchedulesView> => invoke('schedules:get'),
  saveSchedule: (input: ScheduleInput, id?: string): Promise<SchedulesView> => invoke('schedules:save', input, id),
  deleteSchedule: (id: string): Promise<SchedulesView> => invoke('schedules:delete', id),
  setScheduleEnabled: (id: string, on: boolean): Promise<SchedulesView> => invoke('schedules:enable', id, on),
  runScheduleNow: (id: string): Promise<SchedulesView> => invoke('schedules:runNow', id),
  // Tess's create_schedule / change_schedule (checked and filled in by src/shared/tessSchedule.ts in main).
  tessCreateSchedule: (projectId: string, args: Record<string, unknown>): Promise<SchedulesView> => invoke('schedules:tessCreate', projectId, args),
  tessChangeSchedule: (id: string, args: Record<string, unknown>): Promise<SchedulesView> => invoke('schedules:tessChange', id, args),
  // A run missed while Evani.App was closed: run it now (true) or skip it
  answerMissedRun: (runId: string, run: boolean): Promise<SchedulesView> => invoke('schedules:answer', runId, run),
  cancelScheduleRun: (runId: string): Promise<SchedulesView> => invoke('schedules:cancelRun', runId),
  onSchedules: (cb: (view: SchedulesView) => void) => listen('schedules:update', cb),
  // A schedule notification was clicked
  onShowSchedules: (cb: () => void) => listen('schedules:show', cb),

  // Files
  listDir: (id: string, rel: string): Promise<FileEntry[]> => invoke('files:list', id, rel),
  readFile: (id: string, rel: string): Promise<FileContent> => invoke('files:read', id, rel),
  writeFile: (id: string, rel: string, content: string): Promise<void> => invoke('files:write', id, rel, content),
  watchFiles: (id: string): Promise<void> => invoke('files:watch', id),
  onFilesChanged: (cb: (id: string, paths: string[]) => void) => listen('files:changed', cb),
  // The Files tab's live picture: what Claude reads and edits, git changes, committed files (src/main/fileActivity.ts).
  fileActivityWatch: (id: string): Promise<FileActivityView> => invoke('fileactivity:watch', id),
  fileActivityUnwatch: (id: string): Promise<void> => invoke('fileactivity:unwatch', id),
  fileActivityRefresh: (id: string): Promise<FileActivityView> => invoke('fileactivity:refresh', id),
  findFiles: (id: string, query: string): Promise<{ paths: string[]; partial: boolean }> => invoke('fileactivity:find', id, query),
  onFileActivity: (cb: (id: string, view: FileActivityView) => void) => listen('fileactivity:update', cb),
  // The top bar's process manager: heavy things projects left running, with Close (src/main/procManager.ts).
  procsList: (): Promise<import('../shared/procs').ProcView> => invoke('procs:list'),
  liveWorkers: (): Promise<import('../shared/workerMonitor').WorkerSnapshot[]> => invoke('procs:workers'),
  procsClose: (projectId: string, itemId: string): Promise<import('../shared/procs').ProcCloseResult> => invoke('procs:close', projectId, itemId),
  procsCloseProject: (projectId: string): Promise<import('../shared/procs').ProcCloseResult> => invoke('procs:closeProject', projectId),
  procsStopSession: (id: string): Promise<import('../shared/procs').ProcCloseResult> => invoke('procs:stopSession', id),
  procsStopAll: (): Promise<import('../shared/procs').ProcCloseResult> => invoke('procs:stopAll'),
  procsSessionLog: (id: string): Promise<import('../shared/procs').ProcCloseResult> => invoke('procs:sessionLog', id),
  onProcs: (cb: (view: import('../shared/procs').ProcView) => void) => listen('procs:update', cb),
  // A job paused to bring the load down: Resume now (src/main/jobFreeze.ts).
  procsResumePaused: (id: string): Promise<import('../shared/procs').ProcCloseResult> => invoke('freeze:resume', id),

  // Watching an agent at work (src/main/watch.ts)
  watchList: (): Promise<import('../shared/watch').WatchTarget[]> => invoke('watch:list'),
  watchSource: (targetId: string): Promise<import('../shared/watch').WatchSource> => invoke('watch:source', targetId),
  watchProcs: (items: { pid: number; kind: string; label: string; detail: string }[]): Promise<Record<number, import('../shared/watch').ProcWatch>> =>
    invoke('watch:procs', items),
  watchProcSource: (pid: number, label: string): Promise<import('../shared/watch').WatchSource> => invoke('watch:procSource', pid, label),
  onWatchTargets: (cb: (targets: import('../shared/watch').WatchTarget[]) => void) => listen('watch:targets', cb),
  // Unhide a hidden test browser (src/main/reveal.ts)
  revealLook: (pids: number[]): Promise<Record<number, import('../shared/reveal').RevealInfo>> => invoke('reveal:look', pids),
  revealAskInfo: (projectId: string, startedAt: number): Promise<import('../shared/unhideAsk').AskInfo | null> => invoke('reveal:askInfo', projectId, startedAt),
  revealShow: (pid: number): Promise<import('../shared/reveal').RevealResult> => invoke('reveal:show', pid),
  revealHide: (pid: number): Promise<import('../shared/reveal').RevealResult> => invoke('reveal:hide', pid),
  revealLiveStart: (pid: number, box?: { width: number; height: number }): Promise<{ ok: true; title: string } | { ok: false; message: string }> => invoke('reveal:liveStart', pid, box),
  revealLiveSize: (pid: number, box: { width: number; height: number }): Promise<void> => invoke('reveal:liveSize', pid, box),
  revealLiveStop: (pid: number): Promise<void> => invoke('reveal:liveStop', pid),
  onRevealFrame: (cb: (f: import('../shared/reveal').RevealFrame) => void) => listen('reveal:frame', cb),
  onRevealChanged: (cb: () => void) => listen('reveal:changed', cb),
  // Test devices (phones, tablets over USB) and their planners (src/main/devices.ts).
  devicesList: (): Promise<import('../shared/devices').DevicesView> => invoke('devices:list'),
  devicesRefresh: (): Promise<import('../shared/devices').DevicesView> => invoke('devices:refresh'),
  devicesAdd: (serial: string, name?: string): Promise<import('../shared/devices').DevicesView> => invoke('devices:add', serial, name),
  devicesRelease: (serial: string): Promise<import('../shared/devices').DevicesView> => invoke('devices:release', serial),
  devicesRemoveRequest: (serial: string, projectId: string): Promise<import('../shared/devices').DevicesView> => invoke('devices:removeRequest', serial, projectId),
  devicesSetPermission: (serial: string, mode: import('../shared/devices').DevicePermission): Promise<import('../shared/devices').DevicesView> => invoke('devices:setPermission', serial, mode),
  devicesResetApprovals: (serial: string): Promise<import('../shared/devices').DevicesView> => invoke('devices:resetApprovals', serial),
  // The unlock PIN goes in only; it's never read back (the view says only whether one is saved).
  devicesSetPin: (serial: string, pin: string): Promise<import('../shared/devices').DevicesView> => invoke('devices:setPin', serial, pin),
  devicesClearPin: (serial: string): Promise<import('../shared/devices').DevicesView> => invoke('devices:clearPin', serial),
  // The Meta Quest set-up guide's "Try again": what's plugged in now, and whether Windows sees a headset at all.
  devicesQuestCheck: (): Promise<import('../shared/devices').QuestCheck> => invoke('devices:questCheck'),
  onDevices: (cb: (view: import('../shared/devices').DevicesView) => void) => listen('devices:update', cb),

  // Viewer: the project's models, textures and scenery, with reviews and approvals.
  // Files themselves come through the asset protocol at `base` (see src/main/assetProtocol.ts).
  viewerInfo: (): Promise<{ base: string }> => invoke('viewer:info'),
  viewerList: (id: string, force?: boolean): Promise<AssetIndex> => invoke('viewer:list', id, force),
  // A file to show although the list leaves it out (a finished model's card): listed where it is (src/main/viewerPinsCore.ts).
  viewerPin: (id: string, target: { rel?: string; embed?: { id: string; key: string } }): Promise<{ ok: true; path: string } | { ok: false; message: string }> =>
    invoke('viewer:pin', id, target),
  viewerSummary: (id: string): Promise<ReviewSummary> => invoke('viewer:summary', id),
  viewerReview: (id: string, input: ReviewInput): Promise<ReviewResult> => invoke('viewer:review', id, input),
  viewerSaveThumb: (id: string, rel: string, mtimeMs: number, size: number, data: Uint8Array): Promise<string> =>
    invoke('viewer:saveThumb', id, rel, mtimeMs, size, data),
  viewerSettings: (id: string): Promise<ViewerSettings> => invoke('viewer:settings', id),
  viewerSetSettings: (id: string, changes: { thresholds?: Partial<ViewerThresholds>; liveUrl?: string }): Promise<ViewerSettings> =>
    invoke('viewer:setSettings', id, changes),
  viewerSaveLiveView: (id: string, input: { name: string; url: string; screenshot?: string }): Promise<LiveView> =>
    invoke('viewer:saveLiveView', id, input),
  viewerRemoveLiveView: (id: string, viewId: string): Promise<ViewerSettings> => invoke('viewer:removeLiveView', id, viewId),
  viewerDevServers: (id: string): Promise<DevServer[]> => invoke('viewer:devServers', id),
  // A PNG (base64) of part of the window, e.g. the Live scene frame
  viewerCapture: (rect: { x: number; y: number; width: number; height: number }): Promise<string> => invoke('viewer:capture', rect),
  // The approval log as Markdown or CSV; returns the file written, or null if cancelled
  viewerExport: (id: string, format: 'md' | 'csv'): Promise<string | null> => invoke('viewer:export', id, format),
  // "What you're reviewing": a plain-language note about an asset (one cheap Claude call, cached by content)
  viewerBrief: (id: string, request: BriefRequest): Promise<AssetBrief> => invoke('viewer:brief', id, request),
  // Notes already written for these paths; never writes one
  viewerBriefs: (id: string, paths: string[]): Promise<Record<string, AssetBrief>> => invoke('viewer:briefs', id, paths),

  // Design tab (src/main/design.ts): the linked claude.ai/design design system, the local
  // component library (cards are previewed at view.previewBase + '/' + path) and past syncs.
  designView: (id: string): Promise<DesignView> => invoke('design:view', id),
  designSummary: (id: string): Promise<DesignSummary> => invoke('design:summary', id),
  designLink: (id: string, input: string, name?: string): Promise<DesignView> => invoke('design:link', id, input, name),
  designUnlink: (id: string): Promise<DesignView> => invoke('design:unlink', id),
  // Opens the linked project (or the one with this id) on claude.ai in your browser
  designOpen: (id: string, designProjectId?: string): Promise<void> => invoke('design:open', id, designProjectId),
  // A Claude Code terminal in the project folder with /design-login (Windows)
  // (as the project's account, or the account picked in the tab's account list).
  designLoginTerminal: (id: string, accountId?: string): Promise<void> => invoke('design:login', id, accountId),
  // Every Claude account's sign-in and Claude Design permission (status values only; src/main/designAccessCore.ts).
  designAccess: (id?: string): Promise<AccountDesignAccess[]> => invoke('design:access', id),
  // Master design system and the projects that follow it (src/shared/designLink.ts).
  // Push writes into the linked projects' .design-sync folders: only when you press it.
  designMakeMaster: (id: string): Promise<DesignView> => invoke('design:makeMaster', id),
  designUnsetMaster: (id: string): Promise<DesignView> => invoke('design:unsetMaster', id),
  designLinkProjects: (id: string, subIds: string[]): Promise<DesignView> => invoke('design:linkProjects', id, subIds),
  // The "Link a design system…" dropdown: this project follows the picked one (it becomes a master if it wasn't).
  designFollow: (id: string, masterId: string): Promise<DesignView> => invoke('design:follow', id, masterId),
  designPush: (id: string): Promise<DesignPushResult> => invoke('design:push', id),
  designBreakLink: (id: string, subId?: string): Promise<DesignView> => invoke('design:breakLink', id, subId),

  // App Studio (src/main/appStudio.ts): mobile app designs in a device frame (each design's own
  // dev server, shown in a sandboxed frame), voice/text edits with undo, and Android builds.
  // Nothing is uploaded to Google Play without studioPrepareUpload + studioUpload (two confirmations).
  studioList: (id: string): Promise<StudioList> => invoke('studio:list', id),
  studioSetFolder: (id: string, rel: string): Promise<StudioList> => invoke('studio:setFolder', id, rel),
  studioCreate: (id: string, input: { name: string; description?: string }): Promise<StudioDesign> => invoke('studio:create', id, input),
  studioOpen: (id: string, designId: string): Promise<{ url: string; design: StudioDesign }> => invoke('studio:open', id, designId),
  studioClose: (id: string, designId: string): Promise<void> => invoke('studio:close', id, designId),
  studioSetStage: (id: string, designId: string, stage: StudioStage): Promise<StudioDesign> => invoke('studio:setStage', id, designId, stage),
  studioEdit: (id: string, designId: string, request: EditRequest): Promise<EditStatus> => invoke('studio:edit', id, designId, request),
  studioCancelEdits: (id: string, designId: string): Promise<void> => invoke('studio:cancelEdits', id, designId),
  studioHistory: (id: string, designId: string): Promise<StudioHistory> => invoke('studio:history', id, designId),
  studioUndo: (id: string, designId: string): Promise<{ history: StudioHistory; label: string | null }> => invoke('studio:undo', id, designId),
  studioRedo: (id: string, designId: string): Promise<{ history: StudioHistory; label: string | null }> => invoke('studio:redo', id, designId),
  studioGoTo: (id: string, designId: string, entryId: string | null): Promise<StudioHistory> => invoke('studio:goTo', id, designId, entryId),
  studioSaveThumb: (id: string, designId: string, entryId: string, png: string): Promise<void> => invoke('studio:saveThumb', id, designId, entryId, png),
  studioToolchain: (refresh?: boolean): Promise<ToolchainStatus> => invoke('studio:toolchain', refresh),
  studioPlan: (id: string, designId: string): Promise<ShipPlan> => invoke('studio:plan', id, designId),
  studioBuild: (id: string, designId: string): Promise<{ state: BuildState | null; log: string[] }> => invoke('studio:build', id, designId),
  // `kind`: the build you confirmed (the plan's kind when you said yes)
  studioShip: (id: string, designId: string, kind: string): Promise<BuildState> => invoke('studio:ship', id, designId, kind),
  studioCancelBuild: (id: string, designId: string): Promise<void> => invoke('studio:cancelBuild', id, designId),
  studioShowArtifact: (id: string, designId: string): Promise<void> => invoke('studio:showArtifact', id, designId),
  studioSigning: (id: string, designId: string): Promise<StudioSigning> => invoke('studio:signing', id, designId),
  studioCreateKey: (id: string, designId: string): Promise<StudioSigning> => invoke('studio:createKey', id, designId),
  studioShowKey: (id: string, designId: string): Promise<void> => invoke('studio:showKey', id, designId),
  studioRevealKeyPassword: (id: string, designId: string): Promise<string> => invoke('studio:revealKeyPassword', id, designId),
  studioPlay: (): Promise<{ configured: boolean; email?: string }> => invoke('studio:play'),
  studioSetPlay: (): Promise<{ configured: boolean; email?: string }> => invoke('studio:setPlay'),
  studioRemovePlay: (): Promise<{ configured: boolean }> => invoke('studio:removePlay'),
  studioPrepareUpload: (id: string, designId: string, track: PlayTrack): Promise<{ ticket: string; summary: string; track: PlayTrack; file: string; email: string }> =>
    invoke('studio:prepareUpload', id, designId, track),
  studioUpload: (ticket: string): Promise<BuildState> => invoke('studio:upload', ticket),
  onStudioEdit: (cb: (id: string, designId: string, status: EditStatus) => void) => listen('studio:edit', cb),
  onStudioHistory: (cb: (id: string, designId: string, history: StudioHistory) => void) => listen('studio:history', cb),
  onStudioInstall: (cb: (id: string, designId: string, progress: { phase: 'running' | 'done' | 'failed'; line: string }) => void) => listen('studio:install', cb),
  onStudioServer: (cb: (id: string, designId: string, info: { running: boolean; code: number | null; log: string[] }) => void) => listen('studio:server', cb),
  onStudioBuild: (cb: (id: string, designId: string, state: BuildState) => void) => listen('studio:build', cb),
  onStudioBuildLog: (cb: (id: string, designId: string, lines: string[]) => void) => listen('studio:buildLog', cb),

  // App Studio for existing apps (src/main/appStudioReview.ts): attach an app that's already in the
  // project (Evani.App keeps a note; the project isn't changed), review its live version against the
  // changed one side by side, approve, then publish/build it with the project's own commands. Shipping
  // needs appShipPrepare (the plan, confirmed) and then appShip with its ticket (the second confirmation).
  studioApps: (id: string): Promise<StudioAppView[]> => invoke('studio:apps', id),
  studioSuggestApps: (id: string, all?: boolean): Promise<AppCandidate[]> => invoke('studio:suggestApps', id, all),
  studioAttachApp: (id: string, rel: string, edit?: AppEdit): Promise<StudioApp> => invoke('studio:attachApp', id, rel, edit),
  studioUpdateApp: (id: string, appId: string, edit: AppEdit): Promise<StudioApp> => invoke('studio:updateApp', id, appId, edit),
  studioRemoveApp: (id: string, appId: string): Promise<void> => invoke('studio:removeApp', id, appId),
  studioDismissApp: (id: string, rel: string): Promise<void> => invoke('studio:dismissApp', id, rel),
  studioBeforeOptions: (id: string, appId: string): Promise<BeforeOptions> => invoke('studio:beforeOptions', id, appId),
  // The side-by-sides an app has (its screens and devices; src/shared/previewManifest.ts)
  studioComparisons: (id: string, appId: string): Promise<Comparisons> => invoke('studio:comparisons', id, appId),
  studioOpenReview: (id: string, appId: string, o?: { before?: string; after?: string }): Promise<AppReview> => invoke('studio:openReview', id, appId, o),
  studioSetReviewSource: (id: string, reviewId: string, o: { before?: string; after?: string }): Promise<AppReview> => invoke('studio:setReviewSource', id, reviewId, o),
  studioStartReview: (id: string, reviewId: string): Promise<ReviewRun> => invoke('studio:startReview', id, reviewId),
  studioReviewAfterUrl: (id: string, reviewId: string): Promise<string> => invoke('studio:reviewAfterUrl', id, reviewId),
  studioStopReview: (id: string, reviewId: string): Promise<void> => invoke('studio:stopReview', id, reviewId),
  studioCloseReview: (id: string, reviewId: string): Promise<void> => invoke('studio:closeReview', id, reviewId),
  // You opened a review card in the Browser or App Studio: the card is handled and never comes back for the same changes.
  studioReviewCardHandled: (id: string, reviewId: string, how: 'browser' | 'studio', call?: string): Promise<boolean> => invoke('studio:reviewCardHandled', id, reviewId, how, call),
  studioReviewChanges: (id: string, reviewId: string, make?: boolean): Promise<ReviewChanges> => invoke('studio:reviewChanges', id, reviewId, make),
  studioDecide: (
    id: string,
    reviewId: string,
    input: { status: 'approved' | 'changes' | 'rejected'; comment?: string; screenshot?: string; send?: boolean; page?: string; images?: ImageAttachment[] }
  ): Promise<{ state: ReviewState; sent: boolean; queued: boolean }> => invoke('studio:decide', id, reviewId, input),
  studioAppShipView: (id: string, appId: string): Promise<AppShipView> => invoke('studio:appShipView', id, appId),
  studioAppShipPrepare: (id: string, appId: string, target: ReleaseTarget, override?: boolean): Promise<{ ticket: string; confirm: string; command: string }> =>
    invoke('studio:appShipPrepare', id, appId, target, override),
  studioAppShip: (ticket: string): Promise<AppShipState> => invoke('studio:appShip', ticket),
  studioAppShipCancel: (id: string, appId: string): Promise<void> => invoke('studio:appShipCancel', id, appId),
  // The before/after frames (src/main/appStudioPanes.ts): isolated web views drawn over the window
  studioPaneSet: (
    id: string,
    side: 'before' | 'after',
    input: {
      url: string | null
      reload?: number
      rect: { x: number; y: number; width: number; height: number } | null
      scale: number
      device: { width: number; height: number; kind: 'phone' | 'tablet' }
      prep?: PanePrep | null
    }
  ): Promise<PaneState | null> => invoke('studio:paneSet', id, side, input),
  studioPaneGo: (id: string, side: 'before' | 'after', action: 'back' | 'forward' | 'reload' | 'home' | 'retry' | 'reveal'): Promise<void> => invoke('studio:paneGo', id, side, action),
  studioPaneCapture: (id: string, side: 'before' | 'after'): Promise<string> => invoke('studio:paneCapture', id, side),
  studioPaneSync: (id: string, on: boolean): Promise<void> => invoke('studio:paneSync', id, on),
  studioPaneClose: (id: string): Promise<void> => invoke('studio:paneClose', id),
  onStudioPane: (cb: (id: string, side: 'before' | 'after', state: PaneState) => void) => listen('studio:pane', cb),
  // Or two Android phones (src/main/appStudioAndroid.ts). The pictures come
  // through a message port to the phones' process (see the 'studio:phonePort' note below).
  studioPhoneStart: (id: string, reviewId: string, o?: { screen?: string }): Promise<Record<'before' | 'after', PhoneState>> => invoke('studio:phoneStart', id, reviewId, o),
  studioPhoneScreen: (id: string, screen: string): Promise<void> => invoke('studio:phoneScreen', id, screen),
  studioPhoneAction: (id: string, side: 'before' | 'after', action: 'retry' | 'screen' | 'restart'): Promise<void> => invoke('studio:phoneAction', id, side, action),
  studioPhoneCapture: (id: string, side: 'before' | 'after'): Promise<string> => invoke('studio:phoneCapture', id, side),
  studioPhoneConnect: (id: string): Promise<void> => invoke('studio:phoneConnect', id),
  studioPhoneStop: (id: string): Promise<void> => invoke('studio:phoneStop', id),
  onStudioPhone: (cb: (id: string, side: 'before' | 'after', state: PhoneState) => void) => listen('studio:phone', cb),
  onStudioAppsChanged: (cb: (id: string) => void) => listen('studio:appsChanged', cb),
  onStudioReviewRequested: (cb: (id: string, reviewId: string) => void) => listen('studio:reviewRequested', cb),
  onStudioReviewProgress: (cb: (id: string, reviewId: string, p: ReviewProgress) => void) => listen('studio:reviewProgress', cb),
  onStudioReviewServer: (cb: (id: string, reviewId: string, side: 'before' | 'after', info: { running: boolean; log: string[] }) => void) => listen('studio:reviewServer', cb),
  onStudioAppShip: (cb: (id: string, appId: string, state: AppShipState) => void) => listen('studio:appShip', cb),
  onStudioAppShipLog: (cb: (id: string, appId: string, lines: string[]) => void) => listen('studio:appShipLog', cb),

  // Transcripts: everything in a conversation or a worker's run, from Claude Code's own files
  listSessions: (id: string): Promise<TranscriptSession[]> => invoke('transcript:sessions', id),
  listWorkers: (id: string, sessionId: string): Promise<TranscriptWorker[]> => invoke('transcript:workers', id, sessionId),
  openTranscript: (id: string, ref: TranscriptRef): Promise<TranscriptInfo> => invoke('transcript:open', id, ref),
  transcriptEntry: (key: string, index: number): Promise<TranscriptEntry | null> => invoke('transcript:entry', key, index),
  // The nth picture a worker's tool got back with no file (a screenshot), for its thread view.
  transcriptImage: (key: string, index: number, n: number): Promise<{ src: string } | null> => invoke('transcript:image', key, index, n),
  searchTranscript: (key: string, query: string): Promise<TranscriptMatch[]> => invoke('transcript:search', key, query),
  closeTranscript: (key: string): Promise<void> => invoke('transcript:close', key),
  exportTranscript: (key: string, options: TranscriptExportOptions): Promise<string | null> => invoke('transcript:export', key, options),
  revealExport: (file: string): Promise<void> => invoke('transcript:reveal', file),
  onTranscriptUpdate: (cb: (update: TranscriptUpdate) => void) => listen('transcript:update', cb),

  // Restart & update
  getUpdateStatus: (): Promise<UpdateStatus> => invoke('update:status'),
  // The version label at the bottom of the window (src/shared/buildLabel.ts).
  getBuildLabel: (): Promise<import('../shared/buildLabel').BuildLabel> => invoke('app:buildLabel'),
  // Two PCs, one version (src/main/pcSync.ts): the version stamp and where this PC stands against the other.
  getPcSync: (): Promise<PcSyncView> => invoke('pcSync:view'),
  checkPcSync: (): Promise<PcSyncView> => invoke('pcSync:check'),
  setPcSync: (on: boolean): Promise<PcSyncView> => invoke('pcSync:set', on),
  // Restart & update's window: "Save to GitHub, then restart & update" here? And the loose changes it leaves out.
  getShipPlan: (): Promise<import('../shared/shipPipeline').ShipPlan> => invoke('pcSync:shipPlan'),
  // Pause work, then update: now at a safe point ('now'), or once everything is idle ('idle').
  getWorkSummary: (): Promise<WorkSummary> => invoke('update:workSummary'),
  getPauseState: (): Promise<PauseState> => invoke('update:pauseState'),
  beginUpdate: (mode: PauseMode, resumeWork: boolean, source?: 'voice'): Promise<void> => invoke('update:begin', mode, resumeWork, ...(source ? [source] : [])),
  // Settings › Recover: the one earlier version kept, and going back to it (the same safe pause).
  getRecoverInfo: (): Promise<import('../shared/types').RecoverInfo> => invoke('update:recoverInfo'),
  beginRecover: (): Promise<void> => invoke('update:recover'),
  cancelUpdate: (): Promise<void> => invoke('update:cancel'),
  // Something hasn't stopped in time: stop it anyway, or give it another minute.
  forceUpdate: (): Promise<void> => invoke('update:force'),
  keepWaitingForUpdate: (): Promise<void> => invoke('update:keepWaiting'),
  stopProjectForUpdate: (projectId: string): Promise<boolean> => invoke('update:stopNow', projectId),
  // The update is on hold (it failed; work stays paused): carry on without it. Resolves to the messages sent.
  resumeHeldWork: (): Promise<number> => invoke('update:resumeHeld'),
  // Work paused near an account's plan limit, until it resets (src/main/usagePause.ts).
  getUsagePauses: (): Promise<UsagePauseView[]> => invoke('usagePause:list'),
  resumeUsagePause: (account: string): Promise<void> => invoke('usagePause:resume', account),
  keepUsagePaused: (account: string): Promise<void> => invoke('usagePause:keep', account),
  onUsagePauses: (cb: (views: UsagePauseView[]) => void) => listen('usagePause:update', cb),
  // Pause / Resume / Stop one project's work, and removing what stopped work did (src/main/stopWork.ts).
  pauseWork: (projectId: string): Promise<WorkPauseView> => invoke('work:pause', projectId),
  resumeWork: (projectId: string): Promise<WorkPauseView> => invoke('work:resume', projectId),
  getWorkPauses: (): Promise<WorkPauseView[]> => invoke('work:pauses'),
  onWorkPauses: (cb: (views: WorkPauseView[]) => void) => listen('workPause:update', cb),
  stopWork: (projectId: string, options?: { since?: number }): Promise<StopOffer | null> => invoke('work:stop', projectId, options),
  // One job (thread) only: the orchestrator and the other jobs carry on (src/main/jobPause.ts).
  pauseJob: (projectId: string, agentId: string): Promise<JobPauseView | null> => invoke('job:pause', projectId, agentId),
  resumeJob: (projectId: string, agentId: string): Promise<JobPauseView> => invoke('job:resume', projectId, agentId),
  getJobPauses: (): Promise<JobPauseView[]> => invoke('job:pauses'),
  onJobPauses: (cb: (views: JobPauseView[]) => void) => listen('jobPause:update', cb),
  stopJob: (projectId: string, agentId: string): Promise<StopOffer | null> => invoke('job:stop', projectId, agentId),
  // Undo a Stop for a minute, and Carry on for a thread the owner stopped (src/shared/stopUndo.ts; REPO-25). His clicks only.
  stopPreview: (projectId: string, agentId?: string): Promise<import('../shared/stopUndo').StopConfirm | null> => invoke('work:stopPreview', projectId, agentId),
  getStopUndos: (): Promise<import('../shared/stopUndo').StopUndoView[]> => invoke('stopUndo:list'),
  onStopUndos: (cb: (views: import('../shared/stopUndo').StopUndoView[]) => void) => listen('stopUndo:update', cb),
  undoStop: (undoId: string): Promise<import('../shared/stopUndo').StopUndoView> => invoke('stopUndo:undo', undoId),
  dismissStopUndo: (undoId: string): Promise<void> => invoke('stopUndo:dismiss', undoId),
  carryOnThread: (projectId: string, agentId: string): Promise<void> => invoke('threads:carryOn', projectId, agentId),
  // Switch the worker on a running job: it hands over to the one you chose, same thread (src/main/workerSwitch.ts).
  switchWorker: (projectId: string, agentId: string, to: string): Promise<{ ok: boolean; reason?: string }> => invoke('worker:switch', projectId, agentId, to),
  cancelWorkerSwitch: (projectId: string, agentId: string): Promise<{ ok: boolean; reason?: string }> => invoke('worker:switchCancel', projectId, agentId),
  // The usage account a worker's thread starts on (an account id; null: automatic). workerAccount.ts
  setWorkerAccount: (projectId: string, runId: string, accountId: string | null): Promise<import('../shared/types').ProjectActivity> => invoke('worker:setAccount', projectId, runId, accountId),
  // "Run this project on <an OpenAI account>": its workers run there as Codex agents, the chat stays on Claude (null: back on Claude),
  // and the Codex model they use (null: the account's newest). workerAccount.ts, src/shared/projectAccounts.ts
  setProjectWorkerAccount: (projectId: string, accountId: string | null): Promise<AppState> => invoke('project:setWorkerAccount', projectId, accountId),
  setProjectChatAccount: (projectId: string, accountId: string | null): Promise<AppState> => invoke('project:setChatAccount', projectId, accountId),
  setProjectChatCodexModel: (projectId: string, model: string): Promise<AppState> => invoke('project:setChatCodexModel', projectId, model),
  setProjectWorkerModel: (projectId: string, model: string | null): Promise<AppState> => invoke('project:setWorkerModel', projectId, model),
  getStopOffers: (): Promise<StopOffer[]> => invoke('work:offers'),
  keepStoppedWork: (offerId: string): Promise<StopOffer | null> => invoke('work:keep', offerId),
  removeStoppedWork: (offerId: string, itemIds: string[]): Promise<StopOffer> => invoke('work:remove', offerId, itemIds),
  undoRemoval: (offerId: string): Promise<StopOffer> => invoke('work:undo', offerId),
  onStopOffers: (cb: (offers: StopOffer[]) => void) => listen('workStop:update', cb),
  // Pause all and quit: the same safe pause, then Evani.App closes (resumes next start).
  beginQuit: (resumeWork: boolean): Promise<void> => invoke('update:beginQuit', resumeWork),
  onPauseState: (cb: (state: PauseState) => void) => listen('update:pauseState', cb),
  // After a restart, once the chats in the plan are open: pick up paused work.
  resumeAfterRestart: (): Promise<void> => invoke('update:resume'),
  dismissUpdateResult: (id: string): Promise<void> => invoke('update:dismiss', id),
  readUpdateReport: (id: string): Promise<string> => invoke('update:readReport', id),
  openUpdateReport: (id: string): Promise<void> => invoke('update:openReport', id),
  // What's in this update: plain bullets (one cheap call, cached), and those of the update that just happened.
  // The plain list straight away (the commit titles, or cached bullets), with no model call.
  getUpdateSummaryQuick: (): Promise<UpdateSummaryView> => invoke('update:summaryQuick'),
  // retry: the panel's Retry (starts the summary call again even if one just failed).
  getUpdateSummary: (opts?: { retry?: boolean }): Promise<UpdateSummaryView> => invoke('update:summary', opts),
  // Just the live part: is a change still being made in Evani.App's own project?
  getUpdateSummaryWork: (): Promise<Pick<UpdateSummaryView, 'inProgress' | 'warning' | 'finished' | 'github'>> => invoke('update:summaryWork'),
  // Finished work that isn't in the installed build yet (the chat's list; same as the box above).
  getPendingWork: (): Promise<PendingWorkItem[]> => invoke('pendingwork:list'),
  dismissPendingWork: (key: string): Promise<void> => invoke('pendingwork:dismiss', key),
  getInstalledSummary: (): Promise<UpdateSummary | null> => invoke('update:installedSummary'),
  onRestartRequest: (cb: (request: RestartRequest) => void) => listen('update:confirm', cb),
  // The tray's "Restart & update…": open the same dialog as the sidebar button.
  onOpenRestart: (cb: () => void) => listen('app:openRestart', cb),
  // The tray's "Pause all and quit…": open its confirmation.
  onOpenPauseAndQuit: (cb: () => void) => listen('app:openPauseAndQuit', cb),
  // Is there anything to install? The button shows only then (src/main/updatePending.ts).
  getUpdatePending: (): Promise<UpdatePendingState> => invoke('update:pending'),
  checkUpdatePending: (): Promise<UpdatePendingState> => invoke('update:checkPending'),
  // Settings › Check for updates (an installed copy also asks the download site: src/main/appUpdate.ts).
  checkUpdateNow: (): Promise<UpdatePendingState> => invoke('update:checkNow'),
  // A Mac copy that can't update itself: open the new version's download.
  openUpdateDownload: (): Promise<void> => invoke('update:openDownload'),
  onUpdatePending: (cb: (state: UpdatePendingState) => void) => listen('update:pending', cb),
  // The "Update now" notice at launch, before any AI session starts (src/main/startupGateCore.ts).
  getStartupNotice: (): Promise<import('../shared/startupNotice').StartupNotice | null> => invoke('startup:notice'),
  startupUpdateNow: (): Promise<boolean> => invoke('startup:updateNow'),
  onStartupNotice: (cb: (notice: import('../shared/startupNotice').StartupNotice) => void) => listen('startup:notice', cb),
  onStartupNoticeEnd: (cb: (why: import('../shared/startupNotice').StartupNoticeEnd) => void) => listen('startup:noticeGone', cb),
  // First-time setup (src/main/firstRun.ts, components/FirstRun.tsx).
  firstRunView: (fresh?: boolean): Promise<import('../shared/firstRun').FirstRunView> => invoke('firstRun:view', fresh),
  firstRunAdvance: (from: import('../shared/firstRun').FirstRunStep): Promise<import('../shared/firstRun').FirstRunView> => invoke('firstRun:advance', from),
  firstRunRunUpdate: (): Promise<import('../shared/firstRun').FirstRunView> => invoke('firstRun:runUpdate'),
  firstRunUpdateProgress: (): Promise<import('../shared/firstRun').UpdateProgress | null> => invoke('firstRun:updateProgress'),
  firstRunSkipUpdate: (): Promise<import('../shared/firstRun').FirstRunView> => invoke('firstRun:skipUpdate'),
  firstRunProjectsUse: (folder: string): Promise<{ ok: boolean; problem?: string; view?: import('../shared/firstRun').FirstRunView }> => invoke('firstRun:projectsUse', folder),
  firstRunProjectsCheck: (folder: string): Promise<{ ok: boolean; problem?: string }> => invoke('firstRun:projectsCheck', folder),
  firstRunProjectsPick: (current: string): Promise<string | null> => invoke('firstRun:projectsPick', current),
  firstRunEvaniSignIn: (createAccount: boolean): Promise<{ ok: boolean; error?: string }> => invoke('firstRun:evaniSignIn', createAccount),
  firstRunEvaniCancel: (): Promise<void> => invoke('firstRun:evaniCancel'),
  firstRunConnect: (provider: import('../shared/firstRun').AiProvider): Promise<{ ok: boolean; error?: string }> => invoke('firstRun:connect', provider),
  firstRunCancelConnect: (provider: import('../shared/firstRun').AiProvider): Promise<void> => invoke('firstRun:cancelConnect', provider),
  firstRunToolStatus: (): Promise<import('../shared/firstRun').ToolStatus[]> => invoke('firstRun:toolStatus'),
  firstRunTools: (): Promise<import('../shared/firstRun').ToolStatus[]> => invoke('firstRun:tools'),
  firstRunSkipAi: (): Promise<import('../shared/firstRun').FirstRunView> => invoke('firstRun:skipAi'),
  firstRunRestart: (): Promise<import('../shared/firstRun').FirstRunView> => invoke('firstRun:restart'),
  onFirstRun: (cb: (view: import('../shared/firstRun').FirstRunView) => void) => listen('firstRun:changed', cb),
  onFirstRunUpdate: (cb: (p: import('../shared/firstRun').UpdateProgress) => void) => listen('firstRun:update', cb),
  onFirstRunTool: (cb: (s: import('../shared/firstRun').ToolStatus) => void) => listen('firstRun:tool', cb),
  // Google's Antigravity CLI (src/main/googleAgy.ts, components/GoogleSetup.tsx).
  googleStatus: (): Promise<import('../shared/googleAgy').AgyStatus> => invoke('google:status'),
  googleCheck: (): Promise<import('../shared/googleAgy').AgyStatus> => invoke('google:check'),
  googleInstall: (): Promise<import('../shared/googleAgy').AgyStatus> => invoke('google:install'),
  googleSignIn: (): Promise<import('../shared/googleAgy').AgyStatus> => invoke('google:signIn'),
  googleCancelSignIn: (): Promise<boolean> => invoke('google:cancelSignIn'),
  googleSignInWindow: (): Promise<{ ok: boolean; error?: string }> => invoke('google:signInWindow'),
  googleOpenLoginPage: (): Promise<boolean> => invoke('google:openLoginPage'),
  googleSetProjectGemini: (projectId: string, on: boolean, model?: string): Promise<{ ok: boolean; error?: string }> => invoke('google:setProjectGemini', projectId, on, model),
  onGoogle: (cb: (s: import('../shared/googleAgy').AgyStatus) => void) => listen('google:changed', cb),
  onFirstRunLogin: (cb: (l: { provider: import('../shared/firstRun').AiProvider; phase: string; message: string }) => void) => listen('firstRun:login', cb),
  // "Update (no pause needed)": only the window changed, so only it is rebuilt and reloaded (src/main/liveUpdate.ts).
  startLiveUpdate: (): Promise<import('../shared/updateKind').LiveUpdateState> => invoke('update:live'),
  getLiveUpdate: (): Promise<import('../shared/updateKind').LiveUpdateState> => invoke('update:liveState'),
  onLiveUpdate: (cb: (state: import('../shared/updateKind').LiveUpdateState) => void) => listen('update:liveState', cb),
  // Just before that reload: save what's on screen (src/renderer/src/reloadMemory.ts), then say so.
  onLiveReloadSave: (cb: () => void) => listen('app:liveReloadSave', cb),
  liveReloadSaved: (): void => ipcRenderer.send('app:liveReloadSaved'),
  // The taskbar shortcut (Settings > General; src/main/shortcut.ts): is it there, and make it.
  shortcutStatus: (): Promise<ShortcutStatus> => invoke('shortcut:status'),
  createShortcut: (desktop: boolean): Promise<ShortcutStatus> => invoke('shortcut:create', desktop),

  // Share to X (see src/main/xShare.ts). Only xPost publishes, and the Share
  // panel calls it after you click Post and confirm the account.
  xStatus: (projectId?: string): Promise<XStatus> => invoke('x:status', projectId),
  xSetConfig: (changes: { clientId?: string; clientSecret?: string | null; port?: number; mcpEnabled?: boolean }, projectId?: string): Promise<XStatus> =>
    invoke('x:setConfig', changes, projectId),
  xFindCredentials: (): Promise<XFoundCredentials[]> => invoke('x:findCredentials'),
  xUseCredentials: (id: string, projectId?: string): Promise<XStatus> => invoke('x:useCredentials', id, projectId),
  // Each project connects its own X account, approved in an Evani.App window in its X session.
  xConnect: (projectId: string): Promise<XStatus> => invoke('x:connect', projectId),
  xCancelConnect: (projectId: string): Promise<XStatus> => invoke('x:cancelConnect', projectId),
  xDisconnect: (projectId: string): Promise<XStatus> => invoke('x:disconnect', projectId),
  xRefreshAccount: (projectId: string): Promise<XStatus> => invoke('x:refreshAccount', projectId),
  xPickMedia: (): Promise<string[]> => invoke('x:pickMedia'),
  xInspect: (paths: string[]): Promise<(XMediaInfo | { path: string; error: string })[]> => invoke('x:inspect', paths),
  xFix: (file: string, options: XFixOptions): Promise<XMediaInfo> => invoke('x:fix', file, options),
  xEngines: (projectId?: string): Promise<XEngine[]> => invoke('x:engines', projectId),
  xHistory: (): Promise<XPostRecord[]> => invoke('x:history'),
  xDrafts: (): Promise<XDraft[]> => invoke('x:drafts'),
  xDiscardDraft: (id: string): Promise<XDraft[]> => invoke('x:discardDraft', id),
  xOpenPost: (url: string, projectId: string): Promise<void> => invoke('x:openPost', url, projectId),
  xPost: (input: XPostInput, confirmedHandle: string): Promise<XPostResult> => invoke('x:post', input, confirmedHandle),
  onXStatus: (cb: (status: XStatus) => void) => listen('x:status', cb),
  onXProgress: (cb: (progress: XProgress) => void) => listen('x:progress', cb),
  onXDraft: (cb: (draft: XDraft) => void) => listen('x:draft', cb),
  onXDrafts: (cb: (drafts: XDraft[]) => void) => listen('x:drafts', cb),
  // The full path of a file dropped on the window (for Share to X).
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  // The + button: Windows' Open box with every file; small pictures come back with their bytes, everything else by path (attachPick.ts).
  attachPick: (): Promise<import('../shared/attachRule').AttachItem[]> => invoke('attach:pick'),
  // Dropped files sorted by size and name; nothing is read (attachPick.ts).
  attachClassify: (paths: string[]): Promise<import('../shared/attachRule').AttachItem[]> => invoke('attach:classify', paths),

  // Voice: "Hey Tess" (src/main/voice.ts). Audio never leaves the window; these are
  // the downloaded models, push-to-talk, the taskbar hint, routing and the history.
  voiceModels: (): Promise<Record<VoiceModelId, VoiceModelStatus>> => invoke('voice:models'),
  // Whether this is a test start (the speech model's background warm-up is skipped there).
  voiceKeepReady: (): Promise<{ testStart: boolean }> => invoke('voice:keepReady'),
  // Windows' own mute and level for each recording device (the "no sound" notice; main/micWindowsCore.ts).
  voiceMicWindows: (): Promise<WindowsMic[]> => invoke('voice:micWindows'),
  voiceDownload: (model: VoiceModelId): Promise<VoiceModelStatus> => invoke('voice:download', model),
  voiceRemoveModels: (): Promise<Record<VoiceModelId, VoiceModelStatus>> => invoke('voice:removeModels'),
  onVoiceModelStatus: (cb: (status: VoiceModelStatus) => void) => listen('voice:modelStatus', cb),
  // One downloaded model file for the speech worker ("<repo>/<file>"), or null.
  voiceFile: (rel: string): Promise<Uint8Array | null> => invoke('voice:file', rel),
  voiceClassify: (command: string, currentProjectId: string | null): Promise<ClassifyResult> =>
    invoke('voice:classify', command, currentProjectId),
  // The Tess agent (src/main/tess.ts): understands a command and returns app actions;
  // each action is also announced as soon as the agent picks it.
  voiceAgent: (request: TessRequest): Promise<TessPlan> => invoke('voice:agent', request),
  voiceAgentForget: (): Promise<void> => invoke('voice:agentForget'),
  // Global Tess's own conversation (src/main/tessHome.ts): her chat, what the window
  // adds to it (what an action did, "Do it?" cards), Stop and New conversation.
  tessHome: (): Promise<TessHomeState> => invoke('tess:home'),
  onTessHome: (cb: (event: TessHomeEvent) => void) => listen('tess:home', cb),
  tessHomeNote: (item: ChatItem): Promise<void> => invoke('tess:homeNote', item),
  tessHomeDecide: (id: string, allow: boolean): Promise<void> => invoke('tess:homeDecide', id, allow),
  // Dismiss on a card in EVANI AI's chat (src/shared/cardDismiss.ts): a Do it? card is Not now, any other just closes.
  tessHomeDismiss: (id: string): Promise<void> => invoke('tess:homeDismiss', id),
  tessHomeStop: (): Promise<void> => invoke('tess:homeStop'),
  tessHomeNew: (): Promise<void> => invoke('tess:homeNew'),
  // EVANI AI as a project of her own (src/main/assistant.ts): her folder is made when her view
  // opens; her orchestrator's actions across every project are done by the window, which answers.
  assistantPrepare: (): Promise<void> => invoke('assistant:prepare'),
  onAssistantAction: (cb: (id: string, action: TessAction) => void) => listen('assistant:action', cb),
  assistantActionDone: (id: string, ok: boolean, message: string): Promise<void> => invoke('assistant:actionDone', id, ok, message),
  onVoiceAgentAction: (cb: (requestId: string, action: TessAction) => void) => listen('voice:agentAction', cb),
  // "Running git status in Gauntlet…": the agent is busy with a command (wait longer).
  onVoiceAgentProgress: (cb: (requestId: string, progress: TessProgress) => void) => listen('voice:agentProgress', cb),
  // Tess's commands (src/main/tessCommands.ts): Run on her card (by its token), Stop, and the history.
  voiceCommandRun: (token: string): Promise<TessCommandResult> => invoke('voice:commandRun', token),
  voiceCommandStop: (): Promise<number> => invoke('voice:commandStop'),
  voiceCommandLog: (): Promise<TessCommandLogEntry[]> => invoke('voice:commandLog'),
  voiceCommandLogClear: (): Promise<TessCommandLogEntry[]> => invoke('voice:commandLogClear'),
  voiceCommandLogShow: (): Promise<void> => invoke('voice:commandLogShow'),
  voiceSetHotkey: (accelerator: string): Promise<{ ok: boolean; error?: string }> => invoke('voice:hotkey', accelerator),
  onVoicePushToTalk: (cb: () => void) => listen('voice:pushToTalk', cb),
  voiceIndicator: (state: 'off' | 'live' | 'awake'): Promise<void> => invoke('voice:indicator', state),
  voiceHistory: (): Promise<VoiceHistoryEntry[]> => invoke('voice:history'),
  voiceLog: (entry: Omit<VoiceHistoryEntry, 'id' | 'at'>): Promise<VoiceHistoryEntry[]> => invoke('voice:log', entry),
  voiceClearHistory: (): Promise<VoiceHistoryEntry[]> => invoke('voice:clearHistory'),
  // Tess's voice (src/main/tts.ts): the Kokoro download, and one sentence at a time
  // turned into samples by the speech process (played by the window).
  ttsStatus: (): Promise<KokoroStatus> => invoke('tts:status'),
  ttsDownload: (): Promise<KokoroStatus> => invoke('tts:download'),
  ttsRemove: (): Promise<KokoroStatus> => invoke('tts:remove'),
  ttsRetry: (): Promise<KokoroStatus> => invoke('tts:retry'),
  onTtsStatus: (cb: (status: KokoroStatus) => void) => listen('tts:status', cb),
  ttsSynth: (text: string, voice: KokoroVoiceMix, speed: number): Promise<{ samples: Float32Array; sampleRate: number } | null> =>
    invoke('tts:synth', text, voice, speed),
  ttsCancel: (): Promise<void> => invoke('tts:cancel'),
  // Voice control is on: keep Kokoro loaded (null: it's off).
  ttsWarm: (voice: KokoroVoiceMix | null, speed: number): Promise<void> => invoke('tts:warm', voice, speed),

  // "Needs you" requests from threads and orchestrators (ask_user, see src/main/askUserControl.ts).
  askList: (): Promise<AskRequest[]> => invoke('ask:list'),
  // `option`: the index of one of its options; `text`: your own words (or a note with the option).
  askReviewPicture: (id: string, index: number): Promise<import('../main/qqReviewDetailCore').ReviewPictureResult | null> => invoke('ask:reviewPicture', id, index),
  // The review dialog's choice on findings by key (src/shared/qqFindings.ts): the card's decisions as saved.
  askReviewDecide: (id: string, keys: string[], choice: 'apply' | 'keep' | null): Promise<Record<string, 'apply' | 'keep'>> => invoke('ask:reviewDecide', { id, keys, choice }),
  // The review dialog's one final send once every decision is made (QQ-19): what was sent and kept.
  askReviewSend: (id: string): Promise<import('../shared/qqReviewDetail').QQReviewSent> => invoke('ask:reviewSend', id),
  askAnswer: (id: string, value: { text?: string; option?: number; options?: number[]; images?: ImageAttachment[] }): Promise<AskRequest[]> => invoke('ask:answer', id, value),
  askDismiss: (id: string): Promise<AskRequest[]> => invoke('ask:dismiss', id),
  // ASK-19: a decision card's "Open <name>" (the document it depends on), and telling its maker a click failed.
  askOpenReading: (id: string): Promise<import('../shared/artifacts').ArtifactOpenResult> => invoke('ask:openReading', id),
  askReadingFailed: (id: string, why: string): Promise<void> => invoke('ask:readingFailed', id, why),
  // Can it still open (when the card is shown and again on click)? A gone document greys the button out.
  askReadingStatus: (id: string): Promise<{ ok: true } | { ok: false; why: string }> => invoke('ask:readingStatus', id),
  // A thread's work, checked on its card: Looks good, or Needs changes with your words.
  // `png`: a picture taken elsewhere (base64, e.g. Compare before & after) instead of the Browser tab's.
  askCheck: (id: string, value: { verdict: 'good' | 'changes'; feedback?: string; screenshot?: boolean; png?: string; images?: ImageAttachment[] }): Promise<AskRequest[]> =>
    invoke('ask:check', id, value),
  // "Check after restart" on a ready card: it waits, and comes back once the change is running.
  askLater: (id: string): Promise<AskRequest[]> => invoke('ask:later', id),
  // "Compare before & after" on a ready card: the thread's own web-page changes, side by side (src/main/visualReview.ts).
  visualOpen: (projectId: string, agentId: string): Promise<VisualOpenResult> => invoke('visual:open', projectId, agentId),
  visualClose: (sessionId: string): Promise<void> => invoke('visual:close', sessionId),
  // Is there still something to compare (asked when the card is shown and again on click; nothing starts)?
  visualStatus: (projectId: string, agentId: string): Promise<import('../shared/visualReview').VisualStatus> => invoke('visual:status', projectId, agentId),
  onAskUpdate: (cb: (requests: AskRequest[]) => void) => listen('ask:update', cb),
  // "What to check" on a card (only files a card lists, inside the project): open with the
  // system's app (documents and media only), show in its folder, or open the folder.
  cardFileOpen: (projectId: string, rel: string): Promise<void> => invoke('cardfiles:open', projectId, rel),
  cardFileReveal: (projectId: string, rel: string): Promise<void> => invoke('cardfiles:reveal', projectId, rel),
  cardFolderOpen: (projectId: string, rel: string): Promise<void> => invoke('cardfiles:folder', projectId, rel),
  // Where a card's files are now, and its page or preview address opened from there (src/shared/cardTarget.ts).
  cardTargets: (askId: string): Promise<import('../shared/cardTarget').CardTargets | null> => invoke('cardfiles:targets', askId),
  cardPageOpen: (projectId: string, rel: string): Promise<import('../shared/cardTarget').CardOpenResult> => invoke('cardfiles:page', projectId, rel),
  cardUrlOpen: (projectId: string, url: string): Promise<import('../shared/cardTarget').CardUrlResult> => invoke('cardurl:open', projectId, url),
  // The run video on a report card: make sure there is a saved MP4 and a poster in the project, then
  // open it with the computer's own video player (a video file inside the project only).
  kitVideoPrepare: (projectId: string, dir: string, file: string, seconds: number | null): Promise<import('../shared/kitVideo').KitVideoInfo> => invoke('kitvideo:prepare', projectId, dir, file, seconds),
  kitVideoOpen: (projectId: string, rel: string): Promise<void> => invoke('kitvideo:open', projectId, rel),
  // "Open" on things an agent made (src/main/artifactsControl.ts): checked again in the main process.
  // Something the orchestrator showed in its chat (show_in_chat, src/main/chatEmbeds.ts): what its viewer loads, and a plain
  // file opened with the computer's app ('open') or shown in File Explorer ('folder').
  chatEmbedOpen: (projectId: string, embedId: string, key: string): Promise<import('../shared/chatEmbeds').EmbedOpen> => invoke('chatEmbed:open', projectId, embedId, key),
  chatEmbedSystem: (projectId: string, embedId: string, key: string, how: 'open' | 'folder'): Promise<{ ok: boolean; message?: string }> => invoke('chatEmbed:system', projectId, embedId, key, how),
  chatEmbedPlace: (projectId: string, embedId: string, key: string): Promise<import('../shared/chatEmbeds').EmbedPlaceInfo> => invoke('chatEmbed:place', projectId, embedId, key),
  // A chat web page shown full screen: the window goes full screen with it, and back as it was (src/main/chatEmbeds.ts).
  chatEmbedFullscreen: (on: boolean): Promise<boolean> => invoke('chatEmbed:fullscreen', on),
  artifactOpen: (projectId: string, req: { path?: string; url?: string }): Promise<ArtifactOpenResult> => invoke('artifact:open', projectId, req),
  localArtifactResolve: (projectId: string, path: string, mode: 'image' | 'open' = 'image'): Promise<import('../shared/localArtifactUrl').LocalArtifactResult> => invoke('artifact:local', projectId, path, mode),
  // A picture or video for the worker thread view; the main process checks the path (threadMediaCore.ts).
  // `from`: the worker transcript entry that names it (a helper's own picture also loads from its work folder or kept copy).
  threadMediaResolve: (projectId: string, path: string, from?: { key: string; entry: number }): Promise<import('../shared/threadMedia').ThreadMediaResult> => invoke('artifact:threadMedia', projectId, path, from),
  // The picture tiles in view, in one call: each one's small preview when there is one (src/main/chatThumbsCore.ts).
  threadMediaPreviews: (projectId: string, transcriptKey: string, requests: import('../shared/chatPreview').PreviewRequest[]): Promise<import('../shared/chatPreview').PreviewResult[]> =>
    invoke('artifact:threadMediaPreviews', projectId, transcriptKey, requests),
  // A preview the window drew for a key the main process gave out (kept in Evani.App's own cache folder).
  saveThreadThumb: (key: string, bytes: Uint8Array): Promise<boolean> => invoke('artifact:saveThreadThumb', key, bytes),
  // A web page (.html/.htm: project-relative, absolute or file://) served over a local server, as an address for the Browser tab.
  htmlServe: (req: { projectId?: string; path: string; worker?: string }): Promise<{ ok: true; url: string; root: string; inProject: boolean } | { ok: false; message: string }> => invoke('html:serve', req),
  // Which of these files are there (read only): the chip strip under a row of steps shows only those.
  artifactsPresent: (projectId: string, paths: string[]): Promise<boolean[]> => invoke('artifact:present', projectId, paths),
  artifactsOfWorker: (projectId: string, agentId: string): Promise<{ artifacts: Artifact[]; running: boolean }> => invoke('artifact:worker', projectId, agentId),
  // The locked-down viewer for pages and React components (src/main/artifactViewer.ts).
  artifactView: (req: import('../shared/artifactViewer').ArtifactViewRequest): Promise<import('../shared/artifactViewer').ArtifactViewResult> =>
    invoke('artifact:view', req),
  // A notification was clicked: show that request.
  onAskShow: (cb: (id: string) => void) => listen('ask:show', cb),
  // "I'm away" (src/shared/away.ts): the setting (saved straight away), marking decisions made
  // while you were away as seen (no ids: all), and "Answer differently" (your words to whoever asked).
  awayGet: (): Promise<import('../shared/away').AwaySettings> => invoke('away:get'),
  awaySet: (change: Partial<import('../shared/away').AwaySettings>): Promise<import('../shared/away').AwaySettings> => invoke('away:set', change),
  awaySeen: (ids?: string[]): Promise<AskRequest[]> => invoke('away:seen', ids),
  // The notification list: these rows were opened (the phone's bell shows the same mark).
  askNoticed: (ids?: string[]): Promise<AskRequest[]> => invoke('ask:noticed', ids),
  // Put a waiting request's card back in its chat when the chat doesn't hold it (the Threads tab's Answer button).
  askEnsureCard: (id: string): Promise<boolean> => invoke('ask:ensureCard', id),
  awayFollowUp: (id: string, text: string, images: ImageAttachment[] = []): Promise<AskRequest[]> => invoke('away:followUp', id, text, images),
  // "Recall & apply new answer" (OWN-14, src/shared/awayRecall.ts): another of the original choices (its place), your own
  // instruction, or both, sent to the job that asked: into its live session, or starting it again if it had finished.
  awayRecall: (id: string, input: import('../shared/awayRecall').RecallInput, images: ImageAttachment[] = []): Promise<AskRequest[]> =>
    invoke('away:recall', id, input, images),
  onAwayUpdate: (cb: (away: import('../shared/away').AwaySettings) => void) => listen('away:update', cb),
  // Teaching it (src/shared/awayLessons.ts): "Right call" / "I'd have done it differently" (feedback
  // only), then Yes ('project' / 'all') or "Just this once" (null); the lessons list in Settings.
  awayFeedback: (id: string, input: { verdict: 'right' | 'different'; option?: number; wait?: boolean; text?: string }): Promise<AskRequest[]> =>
    invoke('away:feedback', id, input),
  awayTeach: (id: string, scope: import('../shared/awayLessons').LessonScope | null): Promise<AskRequest[]> => invoke('away:teach', id, scope),
  awayLessons: (): Promise<import('../shared/awayLessons').AwayLessonsView> => invoke('away:lessons'),
  awayForgetLesson: (id: string): Promise<import('../shared/awayLessons').AwayLessonsView> => invoke('away:forgetLesson', id),

  // "Send to <project>" cards (offer_handoff, see src/main/handoffControl.ts): Send or Dismiss,
  // and (Settings: wait for me to press send) a message to put in that project's message box.
  handoffSend: (id: string): Promise<HandoffCard> => invoke('handoff:send', id),
  handoffDismiss: (id: string): Promise<HandoffCard> => invoke('handoff:dismiss', id),
  // Dismiss on every card (src/main/cardDismiss.ts): Not now for one that asks, else just closes it; kept dismissed.
  dismissCard: (projectId: string, itemId: string): Promise<{ ok: boolean; why?: string; already?: true }> => invoke('card:dismiss', projectId, itemId),
  onChatDismissed: (cb: (projectId: string, itemId: string) => void) => listen('chat:dismissed', cb),
  // A delivery card (deliver_file, ASK-21; src/main/deliveryCardCore.ts): where its file stands, and "Open folder"
  // (Explorer with it selected). Only the card's id goes; main keeps the path.
  deliveryStatus: (projectId: string, cardId: string): Promise<import('../shared/deliveryCard').DeliveryStatus> => invoke('delivery:status', projectId, cardId),
  deliveryReveal: (projectId: string, cardId: string): Promise<import('../shared/deliveryCard').DeliveryReveal> => invoke('delivery:reveal', projectId, cardId),
  onHandoffDraft: (cb: (projectId: string, text: string, images: ImageAttachment[]) => void) => listen('handoff:draft', cb),

  // Research first (src/main/research.ts): a Prior art card's buttons, and the go-to sources
  researchChoose: (cardId: string, choice: import('../shared/research').PriorArtChoice): Promise<import('../shared/research').PriorArtCard> =>
    invoke('research:choose', cardId, choice),
  // "Dismiss" / "OK, close": closes the card as your own choice, picking nothing
  researchDismiss: (cardId: string): Promise<import('../shared/research').PriorArtCard> => invoke('research:dismiss', cardId),
  // option: the 1-based place of the finding the question is about (none: the whole report)
  researchAsk: (cardId: string, question: string, option?: number, images: ImageAttachment[] = []): Promise<import('../shared/research').PriorArtCard> =>
    invoke('research:ask', cardId, question, option, images),
  // Per-project lessons (src/main/lessonMemory.ts): the project's lessons, and the owner's delete.
  lessonsList: (projectId: string): Promise<import('../shared/lessonMemory').LessonsView> => invoke('lessons:list', projectId),
  lessonsDelete: (projectId: string, id: string): Promise<import('../shared/lessonMemory').LessonsView> => invoke('lessons:delete', projectId, id),
  researchSources: (projectId?: string): Promise<import('../shared/research').ResearchSourcesView> => invoke('research:sources', projectId),
  // scope: 'general' (null: back to the defaults) or a project id
  researchSetSources: (scope: string, topics: import('../shared/research').SourceTopic[] | null): Promise<import('../shared/research').ResearchSourcesView> =>
    invoke('research:setSources', scope, topics),

  // Browser tab (src/main/browser.ts): each project has its own web page, in one locked-down
  // session, drawn over that project's tab at `bounds` (CSS pixels; null hides it), with mark-up
  // (element, area, text) and sending the marks to the orchestrator (through the queue, never the
  // prompt engineer). Every call names the project.
  browserBounds: (projectId: string, bounds: { x: number; y: number; width: number; height: number } | null): Promise<void> =>
    invoke('browser:bounds', projectId, bounds),
  browserNavigate: (projectId: string, url: string): Promise<BrowserPageState> => invoke('browser:navigate', projectId, url),
  browserGo: (projectId: string, action: 'back' | 'forward' | 'reload' | 'stop'): Promise<void> => invoke('browser:go', projectId, action),
  browserState: (projectId: string): Promise<BrowserPageState> => invoke('browser:state', projectId),
  // The axe: stop the project's page now and free its memory and graphics (even if it's stuck).
  browserKill: (projectId: string): Promise<void> => invoke('browser:kill', projectId),
  // How heavy the project's page is (CPU, memory, graphics), or null.
  browserLoad: (projectId: string): Promise<PageLoad | null> => invoke('browser:load', projectId),
  browserMode: (projectId: string, mode: MarkupMode): Promise<void> => invoke('browser:mode', projectId, mode),
  // The marks you still have on the project's page, in order (the page numbers them 1, 2, 3...)
  browserMarks: (projectId: string, ids: string[]): Promise<void> => invoke('browser:marks', projectId, ids),
  browserReveal: (projectId: string, id: string): Promise<void> => invoke('browser:reveal', projectId, id),
  browserCapture: (projectId: string): Promise<BrowserCapture | null> => invoke('browser:capture', projectId),
  browserSend: (projectId: string, text: string, image: ImageAttachment | null, extra: ImageAttachment[] = []): Promise<{ queued: boolean }> => invoke('browser:send', projectId, text, image, extra),
  browserOpenExternal: (url: string): Promise<void> => invoke('browser:openExternal', url),
  browserShowDownload: (file: string): Promise<void> => invoke('browser:showDownload', file),
  // The project's screen size: fit to the panel, a phone or tablet (emulated), or a custom size.
  browserViewport: (projectId: string, viewport: BrowserViewport): Promise<void> => invoke('browser:viewport', projectId, viewport),
  // Monitor: on/off (deep: a Deep record too); its status comes as 'monitor' browser events.
  browserMonitor: (projectId: string, on: boolean, deep: boolean): Promise<void> => invoke('browser:monitor', projectId, on, deep),
  browserMonitorOpen: (projectId: string, name: string): Promise<boolean> => invoke('browser:monitorOpen', projectId, name),
  onBrowserState: (cb: (message: BrowserStateMessage) => void) => listen('browser:state', cb),
  onBrowserEvent: (cb: (message: BrowserUiMessage) => void) => listen('browser:event', cb),
  // The Browser tab's own tabs (src/shared/browserTabs.ts): page-level calls above take
  // "<projectId>" (its active tab) or "<projectId>~<tabId>".
  browserTabs: (projectId: string): Promise<BrowserTabsMessage | null> => invoke('browser:tabs', projectId),
  browserTabNew: (projectId: string, url?: string): Promise<string | null> => invoke('browser:tabNew', projectId, url ?? null),
  browserTabClose: (projectId: string, tabId: string): Promise<boolean> => invoke('browser:tabClose', projectId, tabId),
  browserTabSelect: (projectId: string, tabId: string): Promise<boolean> => invoke('browser:tabSelect', projectId, tabId),
  browserTabCycle: (projectId: string, dir: 1 | -1): Promise<void> => invoke('browser:tabCycle', projectId, dir),
  // An address from elsewhere (Open in Browser): the active tab if it's blank, else a new tab.
  browserOpenFromElsewhere: (projectId: string, url: string): Promise<BrowserPageState> => invoke('browser:openFromElsewhere', projectId, url),
  onBrowserTabs: (cb: (message: BrowserTabsMessage) => void) => listen('browser:tabs', cb),

  // X tab (src/main/xWeb.ts): each project's own X account through the X website, in an
  // isolated page drawn over the tab at `bounds` (null hides it). A saved login goes in once
  // (xwebSaveLogin) and never comes back out. Only xwebDecide(…, 'approve') posts anything.
  xwebView: (projectId: string): Promise<XWebView> => invoke('xweb:view', projectId),
  xwebBounds: (projectId: string, bounds: { x: number; y: number; width: number; height: number } | null): Promise<void> => invoke('xweb:bounds', projectId, bounds),
  xwebOpen: (projectId: string): Promise<XWebView> => invoke('xweb:open', projectId),
  xwebGo: (projectId: string, action: 'back' | 'forward' | 'reload' | 'stop' | 'home' | 'notifications' | 'profile'): Promise<string | null> => invoke('xweb:go', projectId, action), // a plain note while Evani.App is using the page
  xwebOpenPost: (projectId: string, url: string): Promise<string | null> => invoke('xweb:openPost', projectId, url),
  xwebSetMode: (projectId: string, mode: XRunMode): Promise<XWebView> => invoke('xweb:setMode', projectId, mode),
  xwebSaveLogin: (projectId: string, username: string, password: string): Promise<XWebView> => invoke('xweb:saveLogin', projectId, username, password),
  xwebForgetLogin: (projectId: string): Promise<XWebView> => invoke('xweb:forgetLogin', projectId),
  xwebSignIn: (projectId: string): Promise<XWebView> => invoke('xweb:signIn', projectId),
  xwebSignOut: (projectId: string): Promise<XWebView> => invoke('xweb:signOut', projectId),
  xwebSwitchAccount: (projectId: string): Promise<XWebView> => invoke('xweb:switchAccount', projectId),
  // `seen`: what the window showed you; Approve covers exactly that.
  xwebDecide: (projectId: string, postId: string, decision: 'approve' | 'reject', text?: string, seen?: XApprovalSeen): Promise<XWebView> =>
    invoke('xweb:decide', projectId, postId, decision, text, seen),
  xwebCancel: (projectId: string, postId: string): Promise<XWebView> => invoke('xweb:cancel', projectId, postId),
  // Which graphics card (src/main/gpuGuard.ts, src/shared/gpuPick.ts): 'auto', 'all', 'card:<id>' or 'software'.
  // `fresh`: wait for this start's look at the PC's cards.
  gpuStatus: (fresh?: boolean): Promise<GpuStatusView> => invoke('gpu:status', fresh === true),
  gpuSet: (choice: string): Promise<GpuStatusView> => invoke('gpu:set', choice),
  rtxStatus: (fresh?: boolean): Promise<RtxStatusView> => invoke('rtx:status', fresh === true),
  // The computer queue (src/main/computerQueue.ts): heavy helper jobs take turns; the Threads panel and Settings.
  computerQueueGet: (): Promise<QueueView> => invoke('computerQueue:get'),
  computerQueueSetLimit: (n: number): Promise<QueueView> => invoke('computerQueue:setLimit', n),
  computerQueueResetLimit: (): Promise<QueueView> => invoke('computerQueue:resetLimit'),
  computerQueueSetPaused: (on: boolean): Promise<QueueView> => invoke('computerQueue:setPaused', on),
  computerQueueSetHolding: (on: boolean): Promise<QueueView> => invoke('computerQueue:setHolding', on),
  computerQueueSetMode: (mode: 'task' | 'project'): Promise<QueueView> => invoke('computerQueue:setMode', mode),
  computerQueueSetBoost: (projectId: string, row: string, on: boolean, noCard?: boolean): Promise<QueueView> => invoke('computerQueue:setBoost', projectId, row, on, noCard),
  computerQueueRemoveProject: (projectId: string): Promise<QueueView> => invoke('computerQueue:removeProject', projectId),
  computerQueueMoveProject: (projectId: string, dir: -1 | 1): Promise<QueueView> => invoke('computerQueue:moveProject', projectId, dir),
  computerQueueMove: (id: string, dir: -1 | 1): Promise<QueueView> => invoke('computerQueue:move', id, dir),
  computerQueueMoveTo: (id: string, beforeId: string | null): Promise<QueueView> => invoke('computerQueue:moveTo', id, beforeId),
  computerQueueSetPriority: (id: string, priority: QueuePriority): Promise<QueueView> => invoke('computerQueue:setPriority', id, priority),
  computerQueueStop: (id: string): Promise<QueueView> => invoke('computerQueue:stop', id),
  computerQueueStartNow: (id: string): Promise<QueueView> => invoke('computerQueue:startNow', id),
  onComputerQueue: (cb: (view: QueueView) => void) => listen('computerQueue:update', cb),
  // Its live CPU, RAM and GPU numbers (src/main/queueUsage.ts): measured only while the panel watches (renewed every 10 s).
  computerQueueWatchUsage: (on: boolean): Promise<QueueUsageView | null> => invoke('computerQueue:watchUsage', on === true),
  onComputerQueueUsage: (cb: (view: QueueUsageView) => void) => listen('computerQueue:usage', cb),
  // Who uses this PC, by plain name (src/main/namedUse.ts, SAFE-32): asked when the panel opens, then once a minute.
  computerQueueNamedUse: (): Promise<NamedUse | null> => invoke('computerQueue:namedUse'),
  // Your safety level and guide (src/main/safety.ts): read and changed only here, in Settings.
  safetyGet: (): Promise<SafetyView> => invoke('safety:get'),
  previewSafety: (projectId: string, tool: string, value: string): Promise<ReturnType<typeof import('../shared/safety').previewSafety>> =>
    invoke('safety:preview', projectId, tool, value),
  safetySetLevel: (level: SafetyLevel): Promise<SafetyView> => invoke('safety:setLevel', level),
  // projectId null: the general guide; empty text clears it.
  safetySetGuide: (projectId: string | null, text: string): Promise<SafetyView> => invoke('safety:setGuide', projectId, text),
  // Desktop control through Cua Driver (src/main/desktopControl.ts): Settings, the bar and its cards.
  desktopStatus: (): Promise<import('../shared/desktopControl').DesktopView> => invoke('desktop:status'),
  desktopSetup: (): Promise<import('../shared/desktopControl').DesktopView> => invoke('desktop:setup'),
  desktopSetEnabled: (on: boolean): Promise<import('../shared/desktopControl').DesktopView> => invoke('desktop:setEnabled', on),
  desktopRemoveApproval: (key: string): Promise<import('../shared/desktopControl').DesktopView> => invoke('desktop:removeApproval', key),
  desktopSetRemember: (on: boolean): Promise<import('../shared/desktopControl').DesktopView> => invoke('desktop:setRemember', on),
  desktopStop: (): Promise<import('../shared/desktopControl').DesktopView> => invoke('desktop:stop'),
  desktopResume: (): Promise<import('../shared/desktopControl').DesktopView> => invoke('desktop:resume'),
  desktopAnswer: (id: string, choice: import('../shared/desktopControl').DesktopChoice): Promise<import('../shared/desktopControl').DesktopView> => invoke('desktop:answer', id, choice),
  desktopOpenLogs: (): Promise<string> => invoke('desktop:openLogs'),
  onDesktopUpdate: (cb: (s: import('../shared/desktopControl').DesktopStatus) => void) => listen('desktop:update', cb),
  onDesktopSetup: (cb: (s: import('../shared/desktopControl').DesktopView['setup']) => void) => listen('desktop:setupStatus', cb),
  // Your real mouse and keyboard (src/main/freeMouse.ts): the "Using your mouse and keyboard" banner and "Free my mouse".
  realInputStatus: (): Promise<import('../shared/realInput').RealInputStatus> => invoke('realInput:status'),
  freeMouse: (): Promise<import('../shared/realInput').MouseFreed> => invoke('realInput:freeMouse'),
  onRealInputUpdate: (cb: (s: import('../shared/realInput').RealInputStatus) => void) => listen('realInput:update', cb),
  onMouseFreed: (cb: (r: import('../shared/realInput').MouseFreed) => void) => listen('realInput:freed', cb),
  // The Drafts list: your edit of a waiting draft (nothing is posted), and Undo for Discard.
  xwebEditDraft: (projectId: string, postId: string, text: string): Promise<XWebView> => invoke('xweb:editDraft', projectId, postId, text),
  xwebRestoreDraft: (projectId: string, postId: string): Promise<XWebView> => invoke('xweb:restoreDraft', projectId, postId),
  // Show draft: the draft typed into X's post box in the project's page; you press Post there yourself.
  xwebShowDraft: (projectId: string, postId: string): Promise<XShowDraftResult> => invoke('xweb:showDraft', projectId, postId),
  xwebShowMedia: (projectId: string, postId: string, index: number): Promise<void> => invoke('xweb:showMedia', projectId, postId, index),
  onXwebUpdate: (cb: (update: XWebUpdate) => void) => listen('xweb:update', cb),

  // Key vault (Settings > Keys; src/main/keyVault.ts): masked views only. keysReveal is the one
  // way a value reaches the window (you clicked Reveal); keysCopy puts it on the clipboard from main.
  keysList: (): Promise<import('../shared/keyVault').KeyVaultView> => invoke('keys:list'),
  keysAdd: (input: import('../shared/keyVault').KeyInput): Promise<import('../shared/keyVault').KeyVaultView> => invoke('keys:add', input),
  keysEdit: (id: string, changes: Partial<import('../shared/keyVault').KeyInput>): Promise<import('../shared/keyVault').KeyVaultView> =>
    invoke('keys:edit', id, changes),
  keysRemove: (id: string): Promise<import('../shared/keyVault').KeyVaultView> => invoke('keys:remove', id),
  keysReveal: (id: string): Promise<string> => invoke('keys:reveal', id),
  keysCopy: (id: string): Promise<void> => invoke('keys:copy', id),
  keysGrant: (projectId: string, id: string, on: boolean, confirmMoney?: boolean): Promise<import('../shared/keyVault').KeyVaultView> =>
    invoke('keys:grant', projectId, id, on, confirmMoney),
  keysPickFile: (): Promise<import('../shared/keyVault').KeyImportScan | null> => invoke('keys:pickFile'),
  keysImportFolder: (): Promise<import('../shared/keyVault').KeyImportScan | null> => invoke('keys:importFolder'),
  keysImport: (scanId: string, choices: import('../shared/keyVault').KeyImportChoice[]): Promise<import('../shared/keyVault').KeyImportResult> =>
    invoke('keys:import', scanId, choices),
  keysMoveFolder: (scanId: string, confirmed: boolean): Promise<string | null> => invoke('keys:moveFolder', scanId, confirmed),
  keysEnvPlan: (projectId: string): Promise<import('../shared/keyVault').EnvFilePlan> => invoke('keys:envPlan', projectId),
  keysWriteEnv: (projectId: string, addToGitignore: boolean): Promise<import('../shared/keyVault').EnvFileResult> => invoke('keys:writeEnv', projectId, addToGitignore),
  onKeys: (cb: (view: import('../shared/keyVault').KeyVaultView) => void) => listen('keys:changed', cb),

  // Saved passwords (src/main/passwordVault.ts): Settings > Passwords, and the Browser tab's save offer.
  passwordsList: (): Promise<import('../shared/passwords').PasswordVaultView> => invoke('passwords:list'),
  passwordsAdd: (input: import('../shared/passwords').PasswordInput): Promise<import('../shared/passwords').PasswordVaultView> => invoke('passwords:add', input),
  passwordsEdit: (id: string, changes: Partial<import('../shared/passwords').PasswordInput>): Promise<import('../shared/passwords').PasswordVaultView> =>
    invoke('passwords:edit', id, changes),
  passwordsRemove: (id: string): Promise<import('../shared/passwords').PasswordVaultView> => invoke('passwords:remove', id),
  passwordsReveal: (id: string): Promise<string> => invoke('passwords:reveal', id),
  passwordsNever: (site: string): Promise<import('../shared/passwords').PasswordVaultView> => invoke('passwords:never', site),
  passwordsAllowSite: (site: string): Promise<import('../shared/passwords').PasswordVaultView> => invoke('passwords:allowSite', site),
  passwordsSetOffer: (on: boolean): Promise<import('../shared/passwords').PasswordVaultView> => invoke('passwords:setOffer', on),
  passwordsOffers: (): Promise<import('../shared/passwords').PasswordOffer[]> => invoke('passwords:offers'),
  passwordsAnswer: (offerId: string, answer: import('../shared/passwords').PasswordOfferAnswer, username?: string): Promise<import('../shared/passwords').PasswordVaultView> =>
    invoke('passwords:answer', offerId, answer, username),
  onPasswords: (cb: (view: import('../shared/passwords').PasswordVaultView) => void) => listen('passwords:changed', cb),
  onPasswordOffer: (cb: (message: { projectId: string; offer: import('../shared/passwords').PasswordOffer | null }) => void) => listen('passwords:offer', cb),

  // The Mail tab (src/main/mail.ts): each project's own email accounts. Passwords go to
  // main once (add or sign in again) and never come back; sending needs your click.
  mailSettings: (): Promise<import('../shared/mail').MailSettingsView> => invoke('mail:settings'),
  mailSetSettings: (s: { microsoftClientId?: string; googleClientId?: string; googleClientSecret?: string }): Promise<import('../shared/mail').MailSettingsView> =>
    invoke('mail:setSettings', s),
  mailAccounts: (projectId: string): Promise<import('../shared/mail').MailAccountView[]> => invoke('mail:accounts', projectId),
  mailAddAccount: (projectId: string, input: import('../shared/mail').MailAccountInput): Promise<import('../shared/mail').MailAccountView> =>
    invoke('mail:addAccount', projectId, input),
  mailSignInAgain: (projectId: string, accountId: string, password?: string): Promise<import('../shared/mail').MailAccountView> =>
    invoke('mail:signInAgain', projectId, accountId, password),
  // Finishing an account or domain an agent added (its "needs you" card or the Mail tab):
  // the password or token goes to main once and never comes back.
  mailFinishSetup: (projectId: string, accountId: string, secret?: string): Promise<import('../shared/mail').MailAccountView> =>
    invoke('mail:finishSetup', projectId, accountId, secret),
  mailFinishDomain: (projectId: string, domainId: string, token: string): Promise<import('../shared/mail').CloudflareDomainView> =>
    invoke('mail:finishDomain', projectId, domainId, token),
  mailUpdateAccount: (projectId: string, accountId: string, patch: { name?: string; sendAs?: string[]; saveSent?: boolean }): Promise<import('../shared/mail').MailAccountView> =>
    invoke('mail:updateAccount', projectId, accountId, patch),
  mailRemoveAccount: (projectId: string, accountId: string): Promise<import('../shared/mail').MailAccountView[]> => invoke('mail:removeAccount', projectId, accountId),
  mailMoveAccount: (projectId: string, accountId: string, to: string): Promise<{ ok: boolean; message: string }> => invoke('mail:moveAccount', projectId, accountId, to),
  mailFolders: (projectId: string, accountId: string): Promise<import('../shared/mail').MailFolder[]> => invoke('mail:folders', projectId, accountId),
  // A small token about the open folder that changes when anything in it changed (src/shared/mailLive.ts).
  mailPoll: (projectId: string, accountId: string, folder?: string): Promise<string> => invoke('mail:poll', projectId, accountId, folder),
  // box: the Inbox's Focus or Other half (Focus / Other); left out, the whole folder.
  mailList: (
    projectId: string,
    accountId: string,
    folder: string,
    query: string,
    offset: number,
    box?: 'focus' | 'other',
    filter?: import('../shared/mailFilter').MailSearchFilter,
    opts?: { showSnoozed?: boolean }
  ): Promise<import('../shared/mail').MailListPage> => invoke('mail:list', projectId, accountId, folder, query, offset, box, filter, opts),
  // Evani.Mail: the unified Inbox (every account), a search of every folder, and the marks kept on this
  // computer (categories, Pin to top, Snooze: src/main/mailOrganizeCore.ts). rows: [{ uid, messageId }].
  mailListUnified: (projectId: string, next: Record<string, number> | null, opts?: { showSnoozed?: boolean }): Promise<import('../shared/mail').MailMultiPage> =>
    invoke('mail:listUnified', projectId, next, opts),
  mailSearchAll: (projectId: string, accountId: string, query: string, filter: import('../shared/mailFilter').MailSearchFilter, offset: number): Promise<import('../shared/mail').MailMultiPage> =>
    invoke('mail:searchAll', projectId, accountId, query, filter, offset),
  mailOrganize: (projectId: string, accountId: string): Promise<{ categories: import('../shared/mailOrganize').MailCategory[]; signature: { html: string; onNew: boolean; onReply: boolean } }> =>
    invoke('mail:organize', projectId, accountId),
  mailSetCategories: (projectId: string, accountId: string, list: import('../shared/mailOrganize').MailCategory[]): Promise<import('../shared/mailOrganize').MailCategory[]> =>
    invoke('mail:setCategories', projectId, accountId, list),
  mailCategorize: (projectId: string, accountId: string, folder: string, rows: { uid: number; messageId?: string }[], category: string | null, on: boolean): Promise<{ ok: true }> =>
    invoke('mail:categorize', projectId, accountId, folder, rows, category, on),
  mailPinTop: (projectId: string, accountId: string, folder: string, rows: { uid: number; messageId?: string }[], pinned: boolean): Promise<{ ok: true }> =>
    invoke('mail:pinTop', projectId, accountId, folder, rows, pinned),
  mailSnooze: (projectId: string, accountId: string, folder: string, rows: { uid: number; messageId?: string }[], until: number): Promise<{ ok: true }> =>
    invoke('mail:snooze', projectId, accountId, folder, rows, until),
  mailFocusChoose: (projectId: string, accountId: string, sender: string, box: 'focus' | 'other' | null, scope: 'sender' | 'domain'): Promise<{ moved: number }> =>
    invoke('mail:focusChoose', projectId, accountId, sender, box, scope),
  // The email, or { gone: true } when the mailbox says it has left that folder (src/shared/mailOpen.ts).
  // edition (last, here and on the actions below): the folder's edition the list was read under (src/shared/mailIdentity.ts).
  mailMessage: (projectId: string, accountId: string, folder: string, uid: number, withImages: boolean, edition?: number): Promise<import('../shared/mailOpen').MailOpened> =>
    invoke('mail:message', projectId, accountId, folder, uid, withImages, edition),
  // Read / unread, flag, move, archive and delete (to Trash): done, or, when the mailbox couldn't be reached,
  // kept and tried again until done; the answer then says { pending: true } (src/shared/mailOutbox.ts).
  mailSetSeen: (projectId: string, accountId: string, folder: string, uids: number[], seen: boolean, edition?: number): Promise<void | import('../shared/mailOutbox').MailPendingAnswer> =>
    invoke('mail:setSeen', projectId, accountId, folder, uids, seen, edition),
  mailSetFlagged: (projectId: string, accountId: string, folder: string, uids: number[], flagged: boolean, edition?: number): Promise<void | import('../shared/mailOutbox').MailPendingAnswer> =>
    invoke('mail:setFlagged', projectId, accountId, folder, uids, flagged, edition),
  mailMove: (projectId: string, accountId: string, folder: string, uids: number[], dest: string, edition?: number): Promise<void | import('../shared/mailOutbox').MailPendingAnswer> =>
    invoke('mail:move', projectId, accountId, folder, uids, dest, edition),
  // Archive, delete and folders. Ones that can't be undone reply { confirm } until confirmed = true.
  mailArchive: (projectId: string, accountId: string, folder: string, uids: number[], edition?: number): Promise<import('../shared/mail').MailActionResult | import('../shared/mailOutbox').MailPendingAnswer> =>
    invoke('mail:archive', projectId, accountId, folder, uids, edition),
  mailTrash: (projectId: string, accountId: string, folder: string, uids: number[], confirmed?: boolean, edition?: number): Promise<import('../shared/mail').MailActionResult | import('../shared/mailOutbox').MailPendingAnswer> =>
    invoke('mail:trash', projectId, accountId, folder, uids, confirmed === true, edition),
  // What is kept for an account: how many, the marks of one folder's rows, lines to show once. Try again
  // and "leave it" are for a row that says "couldn't …"; both answer the new state.
  mailOutboxState: (projectId: string, accountId: string, folder?: string): Promise<import('../shared/mailOutbox').MailOutboxState> => invoke('mail:outboxState', projectId, accountId, folder),
  mailOutboxRetry: (projectId: string, accountId: string, id: string, folder?: string): Promise<import('../shared/mailOutbox').MailOutboxState> =>
    invoke('mail:outboxRetry', projectId, accountId, id, folder),
  mailOutboxForget: (projectId: string, accountId: string, id: string, folder?: string): Promise<import('../shared/mailOutbox').MailOutboxState> =>
    invoke('mail:outboxForget', projectId, accountId, id, folder),
  mailDeleteForever: (projectId: string, accountId: string, folder: string, uids: number[], confirmed?: boolean, edition?: number): Promise<import('../shared/mail').MailActionResult> =>
    invoke('mail:deleteForever', projectId, accountId, folder, uids, confirmed === true, edition),
  mailEmptyFolder: (projectId: string, accountId: string, folder: string, confirmed?: boolean): Promise<import('../shared/mail').MailActionResult> =>
    invoke('mail:emptyFolder', projectId, accountId, folder, confirmed === true),
  mailCreateFolder: (projectId: string, accountId: string, name: string, parent?: string): Promise<import('../shared/mail').MailActionResult> =>
    invoke('mail:createFolder', projectId, accountId, name, parent),
  mailRenameFolder: (projectId: string, accountId: string, folder: string, name: string): Promise<import('../shared/mail').MailActionResult> =>
    invoke('mail:renameFolder', projectId, accountId, folder, name),
  mailDeleteFolder: (projectId: string, accountId: string, folder: string, confirmed?: boolean): Promise<import('../shared/mail').MailActionResult> =>
    invoke('mail:deleteFolder', projectId, accountId, folder, confirmed === true),
  mailArchiveFolder: (projectId: string, accountId: string, folder: string): Promise<import('../shared/mail').MailActionResult> =>
    invoke('mail:archiveFolder', projectId, accountId, folder),
  // { confirm: true }: say yes to the first send from this account, then call again with confirmed.
  mailSend: (
    projectId: string,
    accountId: string,
    draft: import('../shared/mail').MailDraft,
    confirmed: boolean
  ): Promise<{ confirm: true } | import('../shared/mail').MailSendResult> => invoke('mail:send', projectId, accountId, draft, confirmed),
  mailPickFiles: (): Promise<{ path: string; name: string; size: number }[]> => invoke('mail:pickFiles'),
  // Evani.Mail's composer (src/shared/mailCompose.ts): dropped files, Undo send / Send later, drafts, signature.
  mailDropFiles: (files: File[]): Promise<{ path: string; name: string; size: number }[]> =>
    invoke('mail:dropFiles', files.map((f) => webUtils.getPathForFile(f)).filter(Boolean)),
  mailQueueSend: (
    projectId: string,
    accountId: string,
    draft: import('../shared/mail').MailDraft,
    confirmed: boolean,
    at: number | null,
    undoSeconds: number
  ): Promise<{ confirm: true } | { queued: import('../shared/mailCompose').MailQueuedView } | import('../shared/mail').MailSendResult> =>
    invoke('mail:queueSend', projectId, accountId, draft, confirmed, at, undoSeconds),
  mailTakeBack: (projectId: string, accountId: string, id: string): Promise<{ draft: import('../shared/mail').MailDraft } | null> =>
    invoke('mail:takeBack', projectId, accountId, id),
  mailSendNow: (projectId: string, accountId: string, id: string): Promise<{ sent: boolean; queue: import('../shared/mailCompose').MailQueuedView[] }> =>
    invoke('mail:sendNow', projectId, accountId, id),
  mailQueue: (projectId: string, accountId: string): Promise<import('../shared/mailCompose').MailQueuedView[]> => invoke('mail:queue', projectId, accountId),
  onMailQueue: (cb: (e: { projectId: string; accountId: string; id: string; outcome: 'sent' | 'failed'; subject: string; savedToSent?: boolean; problem?: string }) => void): (() => void) =>
    listen('mail:queue', cb),
  mailSaveDraft: (projectId: string, accountId: string, draft: import('../shared/mail').MailDraft): Promise<{ messageId: string; folder: string; uid: number | null }> =>
    invoke('mail:saveDraft', projectId, accountId, draft),
  mailDiscardDraft: (projectId: string, accountId: string, messageId: string): Promise<number> => invoke('mail:discardDraft', projectId, accountId, messageId),
  mailOpenDraft: (
    projectId: string,
    accountId: string,
    folder: string,
    uid: number
  ): Promise<{ from: string; to: string; cc: string; subject: string; html: string; text: string; messageId: string; files: string[] }> =>
    invoke('mail:openDraft', projectId, accountId, folder, uid),
  mailSetSignature: (projectId: string, accountId: string, sig: { text: string; onNew: boolean; onReply: boolean }): Promise<{ html: string; onNew: boolean; onReply: boolean }> =>
    invoke('mail:setSignature', projectId, accountId, sig),
  mailSaveAttachment: (projectId: string, accountId: string, folder: string, uid: number, partId: string): Promise<string | null> =>
    invoke('mail:saveAttachment', projectId, accountId, folder, uid, partId),
  mailScanAttachment: (projectId: string, accountId: string, folder: string, uid: number, partId: string): Promise<import('../shared/mailScan').ScanResult> =>
    invoke('mail:scanAttachment', projectId, accountId, folder, uid, partId), // mail safety
  mailOpenAttachment: (
    projectId: string,
    accountId: string,
    folder: string,
    uid: number,
    partId: string,
    force: boolean
  ): Promise<{ opened: boolean; scan?: import('../shared/mailScan').ScanResult; message?: string; needsConfirm?: boolean; risky?: boolean }> =>
    invoke('mail:openAttachment', projectId, accountId, folder, uid, partId, force), // mail safety
  mailOpenLink: (url: string): Promise<boolean> => invoke('mail:openLink', url),
  mailRules: (projectId: string, accountId: string): Promise<import('../shared/mail').MailRule[]> => invoke('mail:rules', projectId, accountId),
  mailSetRules: (projectId: string, accountId: string, rules: Partial<import('../shared/mail').MailRule>[]): Promise<import('../shared/mail').MailRule[]> =>
    invoke('mail:setRules', projectId, accountId, rules),
  mailRunRules: (projectId: string, accountId: string): Promise<import('../shared/mail').MailRulesResult> => invoke('mail:runRules', projectId, accountId),
  mailSweep: (
    projectId: string,
    accountId: string,
    folder: string,
    sender: string,
    mode: import('../shared/mail').SweepMode,
    action: import('../shared/mail').SweepAction,
    target?: string
  ): Promise<{ count: number; rule?: import('../shared/mail').MailRule; note: string }> => invoke('mail:sweep', projectId, accountId, folder, sender, mode, action, target),
  mailChatText: (projectId: string, accountId: string, folder: string, uid: number, folderName: string): Promise<{ title: string; text: string }> =>
    invoke('mail:chatText', projectId, accountId, folder, uid, folderName),
  // Pin to chat: the email and what the agent can read of its attachments (src/main/mailPinCore.ts).
  mailPinData: (
    projectId: string,
    accountId: string,
    folder: string,
    uid: number,
    folderName: string
  ): Promise<{ key: string; ref: string; title: string; text: string; images: ImageAttachment[]; notes: string[] }> =>
    invoke('mail:pinData', projectId, accountId, folder, uid, folderName),
  mailDomains: (projectId: string): Promise<import('../shared/mail').CloudflareDomainView[]> => invoke('mail:domains', projectId),
  mailAddDomain: (projectId: string, domain: string, token: string): Promise<import('../shared/mail').CloudflareDomainView> => invoke('mail:addDomain', projectId, domain, token),
  mailRemoveDomain: (projectId: string, domainId: string): Promise<import('../shared/mail').CloudflareDomainView[]> => invoke('mail:removeDomain', projectId, domainId),
  mailRouting: (projectId: string, domainId: string): Promise<import('../shared/mail').CloudflareRouting> => invoke('mail:routing', projectId, domainId),
  mailSaveRoute: (projectId: string, domainId: string, input: import('../shared/mail').CloudflareRuleInput): Promise<import('../shared/mail').CloudflareRouting> =>
    invoke('mail:saveRoute', projectId, domainId, input),
  mailSetRouteEnabled: (projectId: string, domainId: string, ruleId: string, enabled: boolean): Promise<import('../shared/mail').CloudflareRouting> =>
    invoke('mail:setRouteEnabled', projectId, domainId, ruleId, enabled),
  mailSetCatchAll: (projectId: string, domainId: string, input: { enabled: boolean; forwardTo: string }): Promise<import('../shared/mail').CloudflareRouting> =>
    invoke('mail:setCatchAll', projectId, domainId, input),
  // A link clicked in an email: the Mail tab asks you before opening it.
  onMailLink: (cb: (e: { url: string }) => void) => listen('mail:link', cb),
  // A project's accounts changed (an agent added or removed one, a card finished it).
  onMailChanged: (cb: (e: { projectId: string }) => void) => listen('mail:changed', cb),
  // What is kept for an account changed (an action was kept, went through or was refused).
  onMailOutbox: (cb: (e: { projectId: string; accountId: string }) => void) => listen('mail:outbox', cb),
  // Settings › Evani Remote (src/main/remote.ts): the switch, pairing a phone, approving and revoking devices.
  remoteState: (): Promise<import('../shared/remoteView').RemoteView> => invoke('remote:state'),
  remoteSetEnabled: (on: boolean): Promise<import('../shared/remoteView').RemoteView> => invoke('remote:setEnabled', on),
  remotePair: (): Promise<import('../shared/remoteView').RemoteView> => invoke('remote:pair'),
  remoteCancelPair: (): Promise<import('../shared/remoteView').RemoteView> => invoke('remote:cancelPair'),
  remoteApprove: (pendingId: string, name: string, scope: import('../shared/remoteProtocol').RemoteScope): Promise<import('../shared/remoteView').RemoteView> =>
    invoke('remote:approve', pendingId, name, scope),
  remoteReject: (pendingId: string): Promise<import('../shared/remoteView').RemoteView> => invoke('remote:reject', pendingId),
  remoteRevoke: (deviceId: string): Promise<import('../shared/remoteView').RemoteView> => invoke('remote:revoke', deviceId),
  remoteUpdatePages: (): Promise<import('../shared/phonePages').PagesState> => invoke('remote:updatePages'), // "Update phone screens" (after the Yes/No)
  remoteRelayPageSeen:(): Promise<import('../shared/remoteView').RemoteView> => invoke('remote:relayPageSeen'), // the phone screens notice's OK
  onRemoteUpdate: (cb: (view: import('../shared/remoteView').RemoteView) => void) => listen('remote:update', cb),
  // Premium (src/main/entitlement.ts): Mail, Evani Remote and desktop app control. The Upgrade
  // button opens a Stripe-hosted page in the browser; no payment or card details pass through here.
  premiumState: (): Promise<import('../shared/entitlement').PremiumView> => invoke('premium:state'),
  premiumUpgrade: (plan: 'monthly' | 'yearly'): Promise<{ opened: boolean; comingSoon: boolean; needsSignIn?: boolean; trial?: boolean }> => invoke('premium:upgrade', plan),
  premiumManage: (): Promise<{ opened: boolean }> => invoke('premium:manage'),
  premiumStartTrial: (): Promise<{ started: boolean; comingSoon: boolean; needsSignIn?: boolean }> => invoke('premium:startTrial'),
  premiumRefresh: (): Promise<import('../shared/entitlement').PremiumView> => invoke('premium:refresh'),
  // A promo code (Settings › Evani Plus): the main process checks it and decides (src/shared/promoIpc.ts).
  premiumApplyPromo: (code: string): Promise<import('../shared/promoIpc').PromoApplyResult> => invoke('premium:applyPromo', code),
  premiumSetPlaceholder: (on: boolean): Promise<import('../shared/entitlement').PremiumView> => invoke('premium:setPlaceholder', on),
  premiumSetDeveloperOverride: (on: boolean): Promise<import('../shared/entitlement').PremiumView> => invoke('premium:setDeveloperOverride', on),
  onPremiumChanged: (cb: (view: import('../shared/entitlement').PremiumView) => void) => listen('premium:changed', cb),
  // Import old mail and the local archive (src/main/mailImport.ts, types in src/shared/mailArchive.ts).
  mailImportPlan: (projectId: string, accountId: string): Promise<import('../shared/mailArchive').ImportPlanView> => invoke('mail:importPlan', projectId, accountId),
  // From a file: an Outlook data file (.pst) on this computer (start it with options.file).
  mailImportPickFile: (projectId: string, accountId: string): Promise<string | null> => invoke('mail:importPickFile', projectId, accountId),
  mailImportPlanFile: (projectId: string, accountId: string, file: string): Promise<import('../shared/mailArchive').ImportPlanView> =>
    invoke('mail:importPlanFile', projectId, accountId, file),
  mailImportStart: (projectId: string, accountId: string, options: import('../shared/mailArchive').ImportOptions): Promise<import('../shared/mailArchive').ImportProgress> =>
    invoke('mail:importStart', projectId, accountId, options),
  mailImportPause: (projectId: string, accountId: string): Promise<import('../shared/mailArchive').ImportProgress | null> => invoke('mail:importPause', projectId, accountId),
  mailImportResume: (projectId: string, accountId: string): Promise<import('../shared/mailArchive').ImportProgress> => invoke('mail:importResume', projectId, accountId),
  mailImportCancel: (projectId: string, accountId: string): Promise<import('../shared/mailArchive').ImportProgress | null> => invoke('mail:importCancel', projectId, accountId),
  mailImportStatus: (projectId: string, accountId: string): Promise<import('../shared/mailArchive').ImportProgress | null> => invoke('mail:importStatus', projectId, accountId),
  mailArchiveFolders: (projectId: string, accountId: string): Promise<import('../shared/mailArchive').ArchiveFolder[]> => invoke('mail:archiveFolders', projectId, accountId),
  mailArchiveList: (projectId: string, accountId: string, folder: string, query: string, offset: number): Promise<import('../shared/mailArchive').ArchiveListPage> =>
    invoke('mail:archiveList', projectId, accountId, folder, query, offset),
  mailArchiveMessage: (projectId: string, accountId: string, id: number): Promise<import('../shared/mailArchive').ArchiveMessageView> => invoke('mail:archiveMessage', projectId, accountId, id),
  mailArchiveSaveAttachment: (projectId: string, accountId: string, id: number, attachmentId: string): Promise<string | null> =>
    invoke('mail:archiveSaveAttachment', projectId, accountId, id, attachmentId),
  onMailImportProgress: (cb: (p: import('../shared/mailArchive').ImportProgress) => void) => listen('mail:importProgress', cb),
  // Evani.Mail's calendar (src/main/calendar.ts): each account's calendars, events in a range, invites in mail.
  calCalendars: (projectId: string): Promise<{ accounts: { id: string; address: string; name: string }[]; calendars: import('../shared/calendar').CalendarInfo[] }> => invoke('cal:calendars', projectId),
  calRange: (projectId: string, from: number, to: number, keys?: string[]): Promise<import('../shared/calendar').CalOccurrence[]> => invoke('cal:range', projectId, from, to, keys),
  calEvent: (projectId: string, calendarKey: string, eventId: number, recurrenceId?: string): Promise<import('../shared/calendar').CalEventView> => invoke('cal:event', projectId, calendarKey, eventId, recurrenceId),
  calSave: (projectId: string, input: { calendarKey: string; eventId?: number; recurrenceId?: string; scope?: import('../shared/calendar').CalScope; data: import('../shared/calendar').CalEventData }): Promise<{ eventId: number; calendarKey: string }> =>
    invoke('cal:save', projectId, input),
  calMove: (projectId: string, input: { calendarKey: string; eventId: number; recurrenceId?: string; start: number; end: number; allDay?: boolean }): Promise<{ eventId: number }> => invoke('cal:move', projectId, input),
  calDelete: (projectId: string, input: { calendarKey: string; eventId: number; recurrenceId?: string; scope?: import('../shared/calendar').CalScope }): Promise<void> => invoke('cal:delete', projectId, input),
  calAddCalendar: (projectId: string, accountId: string, input: { name: string; color?: string }): Promise<import('../shared/calendar').CalendarInfo> => invoke('cal:addCalendar', projectId, accountId, input),
  calUpdateCalendar: (projectId: string, key: string, patch: { name?: string; color?: string; visible?: boolean }): Promise<import('../shared/calendar').CalendarInfo> => invoke('cal:updateCalendar', projectId, key, patch),
  calRemoveCalendar: (projectId: string, key: string): Promise<void> => invoke('cal:removeCalendar', projectId, key),
  calSubscribe: (projectId: string, accountId: string, url: string, name?: string): Promise<import('../shared/calendar').CalendarInfo> => invoke('cal:subscribe', projectId, accountId, url, name),
  calRefresh: (projectId: string, key: string): Promise<number> => invoke('cal:refresh', projectId, key),
  calImport: (projectId: string, key: string): Promise<import('../shared/calendar').CalImportResult | null> => invoke('cal:import', projectId, key),
  calExport: (projectId: string, key: string): Promise<string | null> => invoke('cal:export', projectId, key),
  calInvite: (projectId: string, accountId: string, folder: string, uid: number, partId: string): Promise<(import('../shared/calendar').CalInviteView & { occurrences: { recurrenceId: string; start: number }[] }) | null> =>
    invoke('cal:invite', projectId, accountId, folder, uid, partId),
  calRespond: (
    projectId: string,
    accountId: string,
    folder: string,
    uid: number,
    partId: string,
    input: { response: import('../shared/calendar').CalResponse | null; recurrenceId?: string; sendReply?: boolean; comment?: string },
    confirmed: boolean
  ): Promise<{ confirm: true } | { ok: true; sent: boolean; eventId?: number; calendarKey: string }> => invoke('cal:respond', projectId, accountId, folder, uid, partId, input, confirmed),
  calCancelled: (projectId: string, accountId: string, folder: string, uid: number, partId: string, removeIt: boolean): Promise<number> => invoke('cal:cancelled', projectId, accountId, folder, uid, partId, removeIt),
  calReminders: (): Promise<import('../shared/calendar').CalReminder[]> => invoke('cal:reminders'),
  calReminderAction: (key: string, action: 'dismiss' | 'snooze', minutes?: number): Promise<void> => invoke('cal:reminderAction', key, action, minutes),
  onCalChanged: (cb: (e: { projectId: string }) => void) => listen('cal:changed', cb),
  onCalReminders: (cb: (e: { reminders: import('../shared/calendar').CalReminder[] }) => void) => listen('cal:reminders', cb),
  onCalOpen: (cb: (e: { calendarKey: string; eventId: number; recurrenceId: string }) => void) => listen('cal:open', cb),
  // The mail assistant (src/main/mailAssist.ts): prompt rules, the important-mail memory and the
  // orchestrator's send / delete permissions. Rules, memory and the Important list are per Mail tab.
  mailAssistGet: (projectId: string): Promise<import('../shared/mailAgent').MailAssistView> => invoke('mailAssist:get', projectId),
  mailAssistSetSettings: (patch: Partial<import('../shared/mailAgent').MailAssistSettings>): Promise<import('../shared/mailAgent').MailAssistSettings> =>
    invoke('mailAssist:setSettings', patch),
  mailAssistSaveRule: (projectId: string, rule: Partial<import('../shared/mailAgent').PromptRule>): Promise<import('../shared/mailAgent').MailAssistView> =>
    invoke('mailAssist:saveRule', projectId, rule),
  mailAssistDeleteRule: (projectId: string, ruleId: string): Promise<import('../shared/mailAgent').MailAssistView> => invoke('mailAssist:deleteRule', projectId, ruleId),
  mailAssistApplyExisting: (
    projectId: string,
    ruleId?: string
  ): Promise<{ checked: number; applied: number; waiting: number; problems: string[]; view: import('../shared/mailAgent').MailAssistView }> =>
    invoke('mailAssist:applyExisting', projectId, ruleId),
  mailAssistEditMemory: (
    projectId: string,
    kind: import('../shared/mailAgent').MemoryEntry['kind'],
    key: string,
    patch: { note?: string; remove?: boolean }
  ): Promise<import('../shared/mailAgent').MailAssistView> => invoke('mailAssist:editMemory', projectId, kind, key, patch),
  mailAssistClearMemory: (projectId: string): Promise<import('../shared/mailAgent').MailAssistView> => invoke('mailAssist:clearMemory', projectId),
  mailAssistSetImportant: (projectId: string, ids: string[], state: 'opened' | 'dismissed'): Promise<import('../shared/mailAgent').MailAssistView> =>
    invoke('mailAssist:setImportant', projectId, ids, state),
  onMailAssistChanged: (cb: (e: { projectId: string }) => void) => listen('mailAssist:changed', cb),
  // Open on a "While you were away" card: the Mail tab's Important list.
  onMailAssistOpenImportant: (cb: (e: { projectId: string }) => void) => listen('mailAssist:openImportant', cb),

  // The GitHub tab (src/main/github.ts): the sign-in's status (never its token), and
  // publishing or uploading a project, each only on a click.
  githubStatus: (): Promise<import('../shared/github').GitHubStatus> => invoke('github:status'),
  githubSetClientId: (clientId: string): Promise<import('../shared/github').GitHubStatus> => invoke('github:setClientId', clientId),
  githubSignIn: (): Promise<import('../shared/github').GitHubStatus> => invoke('github:signIn'),
  githubCancelSignIn: (): Promise<import('../shared/github').GitHubStatus> => invoke('github:cancelSignIn'),
  githubUseToken: (token: string): Promise<import('../shared/github').GitHubStatus> => invoke('github:useToken', token),
  githubSignOut: (): Promise<import('../shared/github').GitHubStatus> => invoke('github:signOut'),
  githubProject: (projectId: string): Promise<import('../shared/github').GitHubProjectView> => invoke('github:project', projectId),
  githubPrepare: (projectId: string): Promise<import('../shared/github').PublishCheck> => invoke('github:prepare', projectId),
  githubTrackPreview: (projectId: string): Promise<import('../shared/github').TrackPreview> => invoke('github:trackPreview', projectId),
  githubTrack: (projectId: string, leaveOut: string[]): Promise<string> => invoke('github:track', projectId, leaveOut),
  githubStopTracking: (projectId: string, files: string[]): Promise<string> => invoke('github:stopTracking', projectId, files),
  githubPublish: (projectId: string, form: import('../shared/github').PublishForm): Promise<import('../shared/github').PublishProgress> =>
    invoke('github:publish', projectId, form),
  githubPush: (projectId: string, confirmed: boolean): Promise<import('../shared/github').PushResult> => invoke('github:push', projectId, confirmed),
  githubRefresh: (projectId: string): Promise<import('../shared/github').PushResult> => invoke('github:refresh', projectId),
  githubOpen: (url: string): Promise<boolean> => invoke('github:open', url),
  onGitHub: (cb: (status: import('../shared/github').GitHubStatus) => void) => listen('github:changed', cb),
  onGitHubProgress: (cb: (e: { projectId: string; progress: import('../shared/github').PublishProgress }) => void) => listen('github:progress', cb),

  // Crash and error reports (src/main/crashReport.ts): the card's answer, Settings' switch and
  // report address, and "Save report to file". Nothing is sent without one of those answers.
  crashStatus: (): Promise<import('../shared/crashReports').CrashView> => invoke('crash:status'),
  crashSet: (change: { send?: boolean; detail?: import('../shared/crashReports').CrashDetail; endpoint?: string }): Promise<import('../shared/crashReports').CrashView> =>
    invoke('crash:set', change),
  crashAnswer: (choice: import('../shared/crashReports').CrashChoice, detail: import('../shared/crashReports').CrashDetail): Promise<import('../shared/crashReports').CrashView> =>
    invoke('crash:answer', choice, detail),
  crashSave: (): Promise<string | null> => invoke('crash:save'),
  onCrashUpdate: (cb: (view: import('../shared/crashReports').CrashView) => void) => listen('crash:update', cb),

  // The failure popup (src/main/supportReport.ts): nothing is sent except by supportSend (its Send button).
  supportPending: (): Promise<import('../shared/supportReport').SupportItem[]> => invoke('support:pending'),
  supportPreview: (source: import('../shared/supportReport').SupportSource): Promise<import('../shared/supportReport').SupportPreview | null> => invoke('support:preview', source),
  supportSend: (source: import('../shared/supportReport').SupportSource): Promise<import('../shared/supportReport').SupportSendResult> => invoke('support:send', source),
  supportDone: (source: import('../shared/supportReport').SupportSource, outcome: 'sent' | 'dismissed'): Promise<void> => invoke('support:done', source, outcome),

  // Feedback form (src/main/feedback.ts): nothing is built or sent until feedbackSubmit (the Send button).
  feedbackStatus: (): Promise<import('../shared/crashReports').FeedbackView> => invoke('feedback:status'),
  feedbackCapture: (): Promise<import('../shared/crashReports').FeedbackShot> => invoke('feedback:capture'),
  feedbackDropShot: (): Promise<boolean> => invoke('feedback:dropShot'),
  feedbackPreview: (draft: import('../shared/crashReports').FeedbackDraft): Promise<import('../shared/crashReports').FeedbackPreview> => invoke('feedback:preview', draft),
  feedbackSubmit: (draft: import('../shared/crashReports').FeedbackDraft): Promise<import('../shared/crashReports').FeedbackResult> => invoke('feedback:submit', draft),
  feedbackSave: (id: string, target?: string): Promise<string | null> => invoke('feedback:save', id, target), // target: test instances only (no dialogs there)
  feedbackRetry: (): Promise<boolean> => invoke('feedback:retry'),

  // Settings > Evani library (src/main/evaniPlatform.ts): plain answers only, never the sign-in itself.
  evaniStatus: (): Promise<import('../shared/evaniPlatform').EvaniResult<import('../shared/evaniPlatform').EvaniStatus>> => invoke('evaniPlatform:status'),
  evaniSetServer: (url: string): Promise<import('../shared/evaniPlatform').EvaniResult<import('../shared/evaniPlatform').EvaniStatus>> => invoke('evaniPlatform:setServer', url),
  evaniSignIn: (opts?: { createAccount?: boolean }): Promise<import('../shared/evaniPlatform').EvaniResult<import('../shared/evaniPlatform').EvaniStatus>> =>
    invoke('evaniPlatform:signIn', opts ?? {}),
  // The account gate (AccountGate.tsx): the saved sign-in only, no network; and when it changes.
  evaniGate: (): Promise<import('../shared/evaniPlatform').EvaniResult<import('../shared/evaniPlatform').EvaniGate>> => invoke('evaniPlatform:gate'),
  onEvaniChanged: (cb: () => void) => listen('evaniPlatform:changed', cb),
  evaniCancelSignIn: (): Promise<{ ok: boolean }> => invoke('evaniPlatform:cancelSignIn'),
  // browsers: also sign out the browsers signed in together with this app (Settings › Evani account).
  evaniSignOut: (opts?: { browsers?: boolean }): Promise<import('../shared/evaniPlatform').EvaniResult<import('../shared/evaniPlatform').EvaniStatus & { revoked?: boolean; browsers?: number }>> =>
    invoke('evaniPlatform:signOut', opts?.browsers === true ? { browsers: true } : {}),
  // Open evani.app in your normal browser, already signed in (a one-time link the window never sees).
  evaniOpenWebsite: (where: 'account' | 'home'): Promise<{ ok: boolean; error?: string }> => invoke('evaniPlatform:openWebsite', where),
  // The website's "Open in Evani.App" card (EvaniLinkAsk.tsx): only the handle and state reach here.
  evaniLinkView: (): Promise<import('../shared/evaniPlatform').EvaniResult<{ ok: true; ask: import('../shared/evaniPlatform').EvaniLinkAsk | null }>> => invoke('evaniPlatform:linkView'),
  evaniLinkAnswer: (id: string, yes: boolean): Promise<import('../shared/evaniPlatform').EvaniResult<{ ok: true; ask: import('../shared/evaniPlatform').EvaniLinkAsk | null }>> => invoke('evaniPlatform:linkAnswer', id, yes),
  evaniMyItems: (): Promise<import('../shared/evaniPlatform').EvaniResult<{ ok: true; items: import('../shared/evaniPlatform').EvaniItem[]; standing: import('../shared/evaniPlatform').EvaniStanding | null }>> => invoke('evaniPlatform:myItems'),
  evaniLibrary: (opts?: { q?: string; kind?: string }): Promise<import('../shared/evaniPlatform').EvaniResult<{ ok: true; items: import('../shared/evaniPlatform').EvaniItem[] }>> =>
    invoke('evaniPlatform:library', opts ?? {}),
  evaniDownload: (itemId: string, projectId: string, version?: number): Promise<import('../shared/evaniPlatform').EvaniResult<import('../shared/evaniPlatform').EvaniDownloadDone>> =>
    invoke('evaniPlatform:download', itemId, projectId, version),
  evaniFork: (itemId: string): Promise<import('../shared/evaniPlatform').EvaniResult<{ ok: true; item: import('../shared/evaniPlatform').EvaniItem }>> => invoke('evaniPlatform:fork', itemId),

  // The Website tab (src/main/evaniSite.ts): one shared page of the Evani site; the confirm is answered here.
  // The publish card's Preview (src/main/evaniPreviewCore.ts): a demo page's local address, or the picture and README. Looks only.
  evaniPreview: (askId: string): Promise<import('../shared/evaniPreview').EvaniPreviewInfo> => invoke('evani:preview', askId),
  evaniSiteView: (): Promise<import('../shared/evaniSite').EvaniSiteView> => invoke('evaniSite:view'),
  evaniSiteOpen: (projectId: string): Promise<import('../shared/evaniSite').EvaniSiteView> => invoke('evaniSite:open', projectId),
  evaniSiteBounds: (projectId: string, bounds: { x: number; y: number; width: number; height: number } | null): Promise<void> => invoke('evaniSite:bounds', projectId, bounds),
  evaniSiteGo: (action: 'back' | 'forward' | 'reload' | 'home'): Promise<void> => invoke('evaniSite:go', action),
  evaniSiteRetry: (): Promise<import('../shared/evaniSite').EvaniSiteView> => invoke('evaniSite:retry'),
  evaniSiteStartLocal: (): Promise<import('../shared/evaniSite').EvaniSiteView> => invoke('evaniSite:startLocal'),
  evaniSiteAnswer: (id: string, yes: boolean): Promise<boolean> => invoke('evaniSite:answer', id, yes),
  evaniSiteTheme: (theme: 'dark' | 'light'): Promise<void> => invoke('evaniSite:theme', theme),
  onEvaniSiteUpdate: (cb: (view: import('../shared/evaniSite').EvaniSiteView) => void) => listen('evaniSite:update', cb),
  // evani://item/<id> links (src/main/evaniLink.ts): the item to open in the Website tab. Ready asks for one that came in early.
  evaniLinkReady: (): Promise<string | null> => invoke('evaniLink:ready'),
  evaniSiteOpenItem: (projectId: string, itemId: string): Promise<boolean> => invoke('evaniSite:openItem', projectId, itemId),
  onEvaniLink: (cb: (itemId: string) => void) => listen('evaniLink:open', cb),
  // An evani://mcp/install link's consent card (src/main/mcpInstallDesk.ts).
  mcpInstallView: (): Promise<import('../shared/mcpInstallLink').McpInstallView | null> => invoke('mcpInstall:view'),
  mcpInstallAnswer: (id: string, add: boolean, trust?: boolean): Promise<import('../shared/mcpInstallLink').McpInstallView | null> => invoke('mcpInstall:answer', id, add, trust === true),
  onMcpInstallChanged: (cb: () => void) => listen('mcpInstall:changed', cb),

  // The Evani.dev tab (src/main/evaniDev.ts): the live engine page and its chat strip to the orchestrator.
  evaniDevView: (projectId: string): Promise<import('../shared/evaniDev').DevView> => invoke('evaniDev:view', projectId),
  evaniDevOpen: (projectId: string, settings: import('../shared/evaniDev').DevSettings): Promise<import('../shared/evaniDev').DevView> => invoke('evaniDev:open', projectId, settings),
  evaniDevBounds: (projectId: string, bounds: { x: number; y: number; width: number; height: number } | null): Promise<void> => invoke('evaniDev:bounds', projectId, bounds),
  evaniDevSettings: (settings: import('../shared/evaniDev').DevSettings): Promise<import('../shared/evaniDev').DevView> => invoke('evaniDev:settings', settings),
  evaniDevRetry: (): Promise<import('../shared/evaniDev').DevView> => invoke('evaniDev:retry'),
  // The engine installed with Evani.App: the requirements card, the upgrade offer, a failed placement's Try again.
  evaniDevEngine: (action: import('../shared/enginePack').EngineAction, arg?: string): Promise<import('../shared/evaniDev').DevView> => invoke('evaniDev:engine', action, arg ?? null),
  evaniDevReload: (): Promise<void> => invoke('evaniDev:reload'),
  // The toolbar's Kill Dev-server (stops Evani.App's own live server and its processes) and Load (the picked environment).
  evaniDevKill: (projectId: string): Promise<{ ok: true; view: import('../shared/evaniDev').DevView } | { ok: false; error: string; view: import('../shared/evaniDev').DevView }> => invoke('evaniDev:kill', projectId),
  evaniDevLoad: (projectId: string, game: string): Promise<{ ok: true; view: import('../shared/evaniDev').DevView } | { ok: false; error: string; view: import('../shared/evaniDev').DevView }> => invoke('evaniDev:load', projectId, game),
  // The toolbar's Open / Close material library (src/main/evaniDevMaterials.ts): Close unloads it completely.
  evaniDevMaterials: (projectId: string, action: 'open' | 'close'): Promise<import('../shared/evaniDev').DevView> => invoke('evaniDev:materials', projectId, action),
  // The Evani Library (src/main/evaniLibrary.ts): its state in plain words, Refresh (checks at once, downloads in the
  // foreground) and its updates while it checks and downloads.
  evaniLibraryGet: (): Promise<import('../shared/evaniLibrary').LibraryView> => invoke('evaniLibrary:get'),
  evaniLibraryRefresh: (): Promise<import('../shared/evaniLibrary').LibraryView> => invoke('evaniLibrary:refresh'),
  onEvaniLibrary: (cb: (view: import('../shared/evaniLibrary').LibraryView) => void) => listen('evaniLibrary:update', cb),
  evaniDevSend: (projectId: string, text: string, worker?: string | null, images?: import('../shared/types').ImageAttachment[]): Promise<{ ok: true; queued: boolean; dropped?: string[] } | { ok: false; error: string }> =>
    invoke('evaniDev:send', projectId, text, worker ?? undefined, images ?? []),
  // Talk to the AI: a direct Claude session of its own (no orchestrator; src/main/evaniDevAiCore.ts).
  evaniDevAiOpen: (projectId: string, worker?: string | null): Promise<import('../shared/evaniDev').DevView> => invoke('evaniDev:aiOpen', projectId, worker ?? undefined),
  evaniDevAiSend: (projectId: string, text: string, worker?: string | null, images?: import('../shared/types').ImageAttachment[]): Promise<{ ok: true; queued: boolean; dropped?: string[] } | { ok: false; error: string }> =>
    invoke('evaniDev:aiSend', projectId, text, worker ?? undefined, images ?? []),
  evaniDevAiClose: (projectId: string, why?: 'closed' | 'project'): Promise<void> => invoke('evaniDev:aiClose', projectId, why ?? 'closed'),
  // Its Screenshot button and asset view (src/shared/evaniDevAssets.ts).
  evaniDevScreenshot: (): Promise<{ ok: true; image: import('../shared/types').ImageAttachment; width: number; height: number; file: string | null; asset: string | null } | { ok: false; error: string }> => invoke('evaniDev:screenshot'),
  evaniDevAssets: (): Promise<{ ok: true; assets: import('../shared/evaniDevAssets').DevAsset[]; focused: string | null; view: import('../shared/evaniDev').DevView } | { ok: false; error: string; stale?: boolean; view: import('../shared/evaniDev').DevView }> => invoke('evaniDev:assets'),
  evaniDevFocusAsset: (id: string, mode: import('../shared/evaniDevAssets').AssetViewMode): Promise<{ ok: true; focus: import('../shared/evaniDevAssets').DevAssetFocus; view: import('../shared/evaniDev').DevView } | { ok: false; error: string; stale?: boolean; view: import('../shared/evaniDev').DevView }> => invoke('evaniDev:focusAsset', id, mode),
  evaniDevClearAsset: (): Promise<{ ok: true; view: import('../shared/evaniDev').DevView } | { ok: false; error: string; stale?: boolean; view: import('../shared/evaniDev').DevView }> => invoke('evaniDev:clearAsset'),
  evaniDevDropDraft: (projectId: string): Promise<void> => invoke('evaniDev:dropDraft', projectId),
  evaniDevFocusGame: (): Promise<void> => invoke('evaniDev:focusGame'),
  // Full screen (src/shared/evaniDevFullscreen.ts): the toolbar's button, F11 or Esc in the tab.
  evaniDevFullscreen: (projectId: string, action: import('../shared/evaniDevFullscreen').FullscreenAction): Promise<import('../shared/evaniDev').DevView> => invoke('evaniDev:fullscreen', projectId, action),
  // The tab left the screen: stop looking for the engine (opening it again starts that again).
  evaniDevClosed: (projectId: string): Promise<void> => invoke('evaniDev:closed', projectId),
  onEvaniDevUpdate: (cb: (view: import('../shared/evaniDev').DevView) => void) => listen('evaniDev:update', cb),
  // The shared game server's Loaded / Running panel (src/main/gameServer.ts, docs/shared-game-server.md).
  gameServerView: (): Promise<import('../shared/gameServer').GameServerView> => invoke('gameServer:view'),
  gameServerStop: (name: string): Promise<{ ok: boolean; error?: string; view: import('../shared/gameServer').GameServerView }> => invoke('gameServer:stop', name),
  gameServerStopAll: (): Promise<{ ok: boolean; stopped: string[]; left: string[]; view: import('../shared/gameServer').GameServerView }> => invoke('gameServer:stopAll'),
  gameServerOpen: (name: string): Promise<{ ok: boolean; error?: string; view: import('../shared/gameServer').GameServerView }> => invoke('gameServer:open', name),
  onGameServerUpdate: (cb: (view: import('../shared/gameServer').GameServerView) => void) => listen('gameServer:update', cb),
  onEvaniDevEvent: (cb: (projectId: string | null, event: import('../shared/evaniDev').DevUiEvent) => void) => listen('evaniDev:event', cb),
  // Its Look Lab (src/main/evaniDevControl.ts): the live session's state and the engine's commands.
  evaniDevLab: (): Promise<import('../shared/evaniDevLab').LabState> => invoke('evaniDev:lab'),
  evaniDevLabCall: (cmd: import('../shared/evaniDevLab').LabCommand, params?: Record<string, unknown>, opts?: { note?: string; telemetry_ms?: number }): Promise<import('../shared/evaniDevLab').LabReply> => invoke('evaniDev:labCall', cmd, params ?? {}, opts ?? {}),
  onEvaniDevLab: (cb: (state: import('../shared/evaniDevLab').LabState) => void) => listen('evaniDev:labUpdate', cb),
  // Its Publish button (docs/one-click-publish.md): the engine's games, and Publish / Check only / Stop / Dismiss.
  // The engine is the tab's own; only the owner's Publish click on the card that follows uploads.
  evaniDevListGames: (projectId: string): Promise<import('../shared/evaniDev').DevGames> => invoke('evaniDev:listGames', projectId),
  evaniDevPublishGame: (projectId: string, game: string, mode: 'publish' | 'check' | 'cancel' | 'dismiss'): Promise<{ ok: true } | { ok: false; message: string }> =>
    invoke('evaniDev:publishGame', projectId, game, mode),

  // The Motion tab (src/main/motion.ts): a motion graphic built live as code, its checkpoints,
  // timeline prompts and exports. The panel calls these; MotionHost (mounted once) answers main's
  // requests (hidden checks, frames, exports) and uploads the export bytes.
  motionView: (projectId: string): Promise<import('../shared/motion').MotionView> => invoke('motion:view', projectId),
  motionOpen: (projectId: string, slug: string | null): Promise<import('../shared/motion').MotionView> => invoke('motion:open', projectId, slug),
  // targetSeconds: the Duration box's length in whole seconds (required)
  // brief: the user's words, which also choose the motion's music
  motionCreate: (projectId: string, title: string, targetSeconds: number, brief?: string, model?: string): Promise<import('../shared/motion').MotionResult> => invoke('motion:create', projectId, title, targetSeconds, brief, model),
  // The music controls: what plays and why, "Not this music" / like, and the optional custom-track maker
  // (Install runs only from the user's own click).
  motionMusic: (projectId: string, slug: string): Promise<import('../shared/motion').MotionMusicInfo> => invoke('motion:music', projectId, slug),
  motionMusicVerdict: (projectId: string, slug: string, verdict: 'like' | 'reject'): Promise<{ ok: true; message: string; info: import('../shared/motion').MotionMusicInfo } | { ok: false; error: string }> =>
    invoke('motion:musicVerdict', projectId, slug, verdict),
  motionDucking: (
    projectId: string,
    slug: string,
    change: { targets: string[]; ducking: import('../shared/motionDucking').DuckSettings | null; keepOff?: boolean; clear?: string[] }
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> => invoke('motion:ducking', projectId, slug, change),
  // The Music editor (Evani.motion Audio): add the example song, or save / clear a live DJ take.
  motionSong: (
    projectId: string,
    slug: string,
    change: { action: 'example' } | { action: 'take'; id: string; take: import('../shared/motionSong').SongTakeEvent[] | null }
  ): Promise<{ ok: true; message: string } | { ok: false; error: string }> => invoke('motion:song', projectId, slug, change),
  motionMusicInstall: (): Promise<{ ok: true } | { ok: false; error: string }> => invoke('motion:musicInstall'),
  motionMusicMake: (projectId: string, slug: string): Promise<{ ok: true; message: string; info: import('../shared/motion').MotionMusicInfo } | { ok: false; error: string }> => invoke('motion:musicMake', projectId, slug),
  motionArchive: (projectId: string, slug: string, archived: boolean): Promise<import('../shared/motion').MotionResult> => invoke('motion:archive', projectId, slug, archived),
  motionSend: (projectId: string, text: string, at: number | null, worker?: string | null, images?: ImageAttachment[], slug?: string): Promise<import('../shared/motion').MotionSendResult> =>
    invoke('motion:send', projectId, text, at, worker ?? undefined, images?.length ? images : undefined, slug),
  motionStop: (projectId: string): Promise<{ ok: true } | { ok: false; error: string }> => invoke('motion:stop', projectId),
  motionUndo: (projectId: string): Promise<import('../shared/motion').MotionResult> => invoke('motion:undo', projectId),
  motionRedo: (projectId: string): Promise<import('../shared/motion').MotionResult> => invoke('motion:redo', projectId),
  motionRestore: (projectId: string, id: number): Promise<import('../shared/motion').MotionResult> => invoke('motion:restore', projectId, id),
  motionDriver: (projectId: string, driver: string): Promise<import('../shared/motion').MotionView> => invoke('motion:driver', projectId, driver),
  motionStage: (projectId: string, report: import('../shared/motion').MotionStageReport, slug?: string): Promise<void> => invoke('motion:stage', projectId, report, slug),
  motionFile: (projectId: string, rel: string, entryId?: number | null): Promise<import('../shared/motion').MotionFileResult> => invoke('motion:file', projectId, rel, entryId ?? null),
  motionExport: (projectId: string, format: import('../shared/motion').MotionFormat): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> => invoke('motion:export', projectId, format),
  motionCancelExport: (projectId: string): Promise<void> => invoke('motion:cancelExport', projectId),
  // A place in the computer queue for making a motion's sound (Play), and giving it back.
  motionSoundBegin: (projectId: string, title: string): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> => invoke('motion:soundBegin', projectId, title),
  motionSoundEnd: (jobId: string): Promise<void> => invoke('motion:soundEnd', jobId),
  motionReveal: (projectId: string, file: string): Promise<void> => invoke('motion:reveal', projectId, file),
  onMotionUpdate: (cb: (view: import('../shared/motion').MotionView) => void) => listen('motion:update', cb),
  onMotionRequest: (cb: (req: import('../shared/motion').MotionRequest) => void) => listen('motion:request', cb),
  // Evani.Collaborate (Labs; src/main/collab.ts): the tab's view, its actions, a file's history, and a
  // nudge when something changed (the tab asks for the view again).
  collabView: (projectId: string): Promise<import('../shared/collab').CollabView> => invoke('collab:view', projectId),
  collabAct: (projectId: string, action: import('../shared/collab').CollabAction): Promise<import('../shared/collab').CollabActResult> => invoke('collab:act', projectId, action),
  collabHistory: (projectId: string, path: string): Promise<import('../shared/collab').CollabRevisionView[]> => invoke('collab:history', projectId, path),
  collabAttachmentPreview: (projectId: string, messageId: string, hash: string): Promise<import('../shared/collab').CollabPreviewResult> => invoke('collab:att-preview', projectId, messageId, hash),
  collabAttachmentOpen: (projectId: string, messageId: string, hash: string, confirmed: boolean): Promise<import('../shared/collab').CollabAttachmentResult> => invoke('collab:att-open', projectId, messageId, hash, confirmed),
  collabAttachmentSave: (projectId: string, messageId: string, hash: string): Promise<import('../shared/collab').CollabAttachmentResult> => invoke('collab:att-save', projectId, messageId, hash),
  onCollabChanged: (cb: (projectId: string) => void) => listen('collab:changed', cb),
  motionReply: (requestId: string, reply: import('../shared/motion').MotionReply): Promise<void> => invoke('motion:reply', requestId, reply),
  motionProgress: (p: import('../shared/motion').MotionProgress): Promise<void> => invoke('motion:progress', p),
  motionUploadBegin: (jobId: string): Promise<{ ok: true; uploadId: string } | { ok: false; error: string }> => invoke('motion:uploadBegin', jobId),
  motionUploadChunk: (uploadId: string, bytes: Uint8Array): Promise<{ ok: true } | { ok: false; error: string }> => invoke('motion:uploadChunk', uploadId, bytes),

  // The Evani.Live Stream tab (src/main/liveStream.ts): what to share, the stream to YouTube Live,
  // the owner's yes-or-no questions and the tab's AI. Going live and changing a live broadcast's
  // title or thumbnail only happen after liveAnswer(…, true) from the owner's click.
  liveView: (projectId: string): Promise<import('../shared/liveStream').LiveView> => invoke('live:view', projectId),
  liveVisible: (projectId: string, on: boolean): Promise<void> => invoke('live:visible', projectId, on),
  liveRefresh: (projectId: string): Promise<import('../shared/liveStream').LiveView> => invoke('live:refresh', projectId),
  liveSetSource: (projectId: string, id: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:setSource', projectId, id),
  // Receive from Evani.Link (src/shared/liveLink.ts): 'retry' (look again)
  liveLink: (projectId: string, action: 'retry'): Promise<import('../shared/liveStream').LiveResult> => invoke('live:link', projectId, action),
  liveSetSettings: (projectId: string, settings: Partial<import('../shared/liveStream').LiveSettings>): Promise<import('../shared/liveStream').LiveResult> =>
    invoke('live:settings', projectId, settings),
  // "Restore my screen": the panels' strip given back now (src/main/liveStripCore.ts)
  liveStripRestore: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:stripRestore', projectId),
  // "Reset dynamic display" while live: the side panel kept and opened again, the capture following it (src/main/liveStream.ts resetStripNow)
  liveStripReset: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:stripReset', projectId),
  // The last stream's saved chat log, as a marked attachment for the orchestrator's message box (src/main/liveChatLogCore.ts)
  liveChatLog: (projectId: string): Promise<import('../shared/liveStream').LiveChatLogResult> => invoke('live:chatLog', projectId),
  liveSetMeta: (projectId: string, meta: { title?: string; description?: string; tagline?: string }): Promise<import('../shared/liveStream').LiveResult> =>
    invoke('live:meta', projectId, meta),
  liveIntro: (op: Record<string, unknown>): Promise<unknown> => invoke('live:intro', op),
  // "Save as default" / "Reset to defaults" (the Live tab's top right; src/main/liveStudioCore.ts LiveDefaults)
  liveDefaults: (projectId: string, op: 'save' | 'reset'): Promise<{ ok: true; words: string } | { ok: false; error: string }> => invoke('live:defaults', projectId, op),
  // Live Studio's music player (src/shared/liveMusicPlayer.ts): its playlist (op.kind get, pick, remove,
  // move, clear), what it is doing (for the panels and the stream deck), its sound for the stream while
  // viewers hear it down the music pipe (16-bit stereo, 48 kHz), and the panels' play and stop.
  liveMusic: (projectId: string, op: Record<string, unknown>): Promise<import('../shared/liveMusicPlayer').MusicPlayerView | { ok: false; error: string }> => invoke('live:music', projectId, op),
  liveMusicState: (projectId: string, state: import('../shared/liveMusicPlayer').MusicPlayState): Promise<{ ok: true }> => invoke('live:musicState', projectId, state),
  liveMusicPcm: (projectId: string, pcm: ArrayBuffer): void => ipcRenderer.send('live:musicPcm', projectId, pcm),
  onLiveMusicCmd: (cb: (projectId: string, kind: 'play' | 'stop') => void) => listen('live:musicCmd', cb),
  livePickThumbnail: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:pickThumbnail', projectId),
  liveGoLive: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:goLive', projectId),
  liveStop: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:stop', projectId),
  liveAnswer: (projectId: string, id: string, yes: boolean): Promise<import('../shared/liveStream').LiveResult> => invoke('live:answer', projectId, id, yes),
  liveSend: (projectId: string, text: string, worker?: string | null): Promise<import('../shared/liveStream').LiveResult> =>
    invoke('live:send', projectId, text, worker ?? undefined),
  liveAiStop: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:aiStop', projectId),
  liveDownloadTool: (): Promise<import('../shared/liveStream').LiveResult> => invoke('live:downloadTool'),
  liveCheckTool: (): Promise<{ ok: boolean }> => invoke('live:checkTool'),
  livePickClient: (): Promise<import('../shared/liveStream').LiveResult> => invoke('live:pickClient'),
  liveSignIn: (): Promise<import('../shared/liveStream').LiveResult> => invoke('live:signIn'),
  liveSignOut: (): Promise<import('../shared/liveStream').LiveResult> => invoke('live:signOut'),
  // Quick connect: the key goes to main once (checked there with YouTube, kept encrypted); it never comes back.
  liveApiKeyConnect: (key: string): Promise<import('../shared/liveStream').LiveKeyResult> => invoke('live:apiKeyConnect', key),
  liveApiKeyRemove: (): Promise<import('../shared/liveStream').LiveResult> => invoke('live:apiKeyRemove'),
  liveApiKeyGuide: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:apiKeyGuide', projectId),
  liveCheckDelay: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:checkDelay', projectId),
  liveOpen: (projectId: string, which: 'watch' | 'studio' | 'setup' | 'keyPage' | 'enableApi'): Promise<import('../shared/liveStream').LiveResult> => invoke('live:open', projectId, which),
  liveBreak: (projectId: string, on: boolean): Promise<import('../shared/liveStream').LiveResult> => invoke('live:break', projectId, on),
  liveRecover: (projectId: string, what: 'retry' | 'last' | 'card'): Promise<import('../shared/liveStream').LiveResult> => invoke('live:recover', projectId, what),
  liveTestEncode: (projectId: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:testEncode', projectId),
  // Its Camera panel (src/main/phoneCam.ts): a phone over USB or a webcam, hotkeys, the test video.
  // Cameras on a Mac (src/shared/macCamera.ts): the access state, ask for it, open System Settings.
  liveMacCamera: (action: 'status' | 'ask' | 'settings'): Promise<import('../shared/macCamera').MacCameraState> => invoke('live:macCamera', action),
  liveCamPreview: (projectId: string, on: boolean): Promise<import('../shared/liveStream').LiveResult> => invoke('live:camPreview', projectId, on),
  liveStagePreview: (projectId: string, on: boolean, big: boolean): Promise<{ ok: true; url: string | null } | { ok: false; error: string }> => invoke('live:stagePreview', projectId, on, big),
  liveCamRecheck: (serial: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:camRecheck', serial),
  liveCamTest: (projectId: string, seconds: number, sourceId?: string): Promise<import('../shared/liveStream').LiveResult> => invoke('live:camTest', projectId, seconds, sourceId),
  liveCamControl: (projectId: string, patch: { awb?: number; focus?: 'auto' | 'locked' }): Promise<import('../shared/liveStream').LiveResult> => invoke('live:camControl', projectId, patch),
  liveHotkey: (projectId: string, action: string, combo: string | null): Promise<import('../shared/liveStream').LiveResult> => invoke('live:hotkey', projectId, action, combo),
  // A text box has the keyboard: the camera and microphone shortcuts wait (src/shared/liveDevices.ts).
  liveTyping: (on: boolean): Promise<{ ok: true }> => invoke('live:typing', on),
  // The Layout panel (src/main/liveStream.ts): the scene's layout, the scenes, the banner.
  liveSetLayout: (projectId: string, patch: { layout?: unknown; preset?: 'full' | 'cameraLeft' | 'cameraRight' } | Record<string, unknown>): Promise<{ ok: true; words: string } | { ok: false; error: string }> => invoke('live:layout', projectId, patch),
  liveScene: (projectId: string, op: { op: 'pick' | 'add' | 'rename' | 'remove' | 'key' | 'hold' | 'standard'; id?: string; name?: string; key?: string | null; on?: boolean }): Promise<{ ok: true; words: string } | { ok: false; error: string }> => invoke('live:scene', projectId, op),
  liveBanner: (
    projectId: string,
    patch: {
      optIn?: { subscribers?: boolean; viewers?: boolean }
      templateId?: string
      options?: Record<string, string | number>
      lock?: { templateId: string; part: string; level: 'locked' | 'position' | 'free' }
      slot?: { templateId: string; name: string; key?: string; format?: 'number' | 'compact'; fallback?: string }
      own?: { bump?: 'number' | 'goal'; number?: { value?: number; label?: string }; goal?: { value?: number; target?: number; label?: string } }
      // a banner that plays with chat: its game stopped (the kill switch) or started again; its "Let it post in chat" switch
      game?: { templateId: string; op: 'stop' | 'start' }
      chatPost?: { templateId: string; on: boolean }
    }
  ): Promise<{ ok: true; words: string } | { ok: false; error: string }> => invoke('live:banner', projectId, patch),
  liveBannerImport: (projectId: string): Promise<{ ok: true; words: string } | { ok: false; error: string }> => invoke('live:bannerImport', projectId),
  // "Make a banner with AI": a request in, a draft (preview picture, plain words) out; then approve, change (make again from the draft) or cancel; undo.
  liveBannerAiMake: (projectId: string, req: { request: string; changeOf?: string | null; copyOf?: string | null; fromDraft?: string | null }): Promise<{ ok: true; draft: import('../shared/liveStream').LiveBannerDraft } | { ok: false; error: string }> => invoke('live:bannerAiMake', projectId, req),
  liveBannerAiApprove: (projectId: string, draftId: string): Promise<{ ok: true; words: string; id: string } | { ok: false; error: string }> => invoke('live:bannerAiApprove', projectId, { draftId }),
  liveBannerAiCancel: (projectId: string, draftId?: string | null): Promise<{ ok: true }> => invoke('live:bannerAiCancel', projectId, { draftId: draftId ?? null }),
  liveBannerAiUndo: (projectId: string, templateId: string): Promise<{ ok: true; words: string } | { ok: false; error: string }> => invoke('live:bannerAiUndo', projectId, { templateId }),
  // (onLiveUpdate above is Restart & update's live-update state; this one is the Live Stream tab's view.)
  onLiveStreamUpdate: (cb: (view: import('../shared/liveStream').LiveView) => void) => listen('live:update', cb),
  // The phone stream deck (src/main/streamDeck.ts): its grid and buttons, the size picker, and its changes.
  liveDeckView: (): Promise<{ deck: import('../shared/streamDeck').Deck; state: import('../shared/streamDeck').DeckState; project: string | null; images: Record<string, string> }> => invoke('deck:view'),
  liveDeckGrid: (rows: number, cols: number): Promise<{ ok: true } | { ok: false; error: string }> => invoke('deck:grid', rows, cols),
  // Project Setup › Edit stream deck: add, change, move or remove a button (src/main/streamDeckCore.ts applyDeckEdit).
  liveDeckEdit: (edit: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> => invoke('deck:edit', edit),
  // Evani Live redesign, step 2 (src/shared/liveShow.ts): polls, branding, the planner, scripts, this stream's extras.
  liveShow: (projectId: string, op: { op: string; [k: string]: unknown }): Promise<any> => invoke('live:show', projectId, op),
  // The live chat from the tab: post as the channel, remove, time out or ban (only when the channel may).
  liveChat: (projectId: string, op: { op: 'post' | 'delete' | 'timeout' | 'ban'; text?: string; id?: string }): Promise<import('../shared/liveStream').LiveResult> => invoke('live:chat', projectId, op),
  onDeckState: (cb: (state: import('../shared/streamDeck').DeckState) => void) => listen('deck:state', cb),
  onDeckConfig: (cb: (revision: number) => void) => listen('deck:config', cb),

  // True when the window's top bar is drawn by the page itself (shared/titleBar.ts).
  customTitleBar: customTitleBarOn(process.platform),

  // True only in a headless test run (VIBEDECK_HEADLESS=1): lets the error-guard check make one area fail.
  testHeadless: process.env.VIBEDECK_HEADLESS === '1',

  // Startup health (the updater's checks; see src/main/health.ts)
  rendererReady: (): void => ipcRenderer.send('app:rendererReady'),
  // `context`: what the window knew (shared/errorContext.ts); main checks it again (cleanContext).
  reportError: (kind: 'error' | 'rejection', message: string, context?: object): void => ipcRenderer.send('app:rendererError', kind, message, context),
  // The window's long frames, for the health log only (src/main/lagWatch.ts).
  // Tab usage (shared/tabUsage.ts): whole-number counts per tab, nothing else; no reply is waited for.
  reportTabUsage: (rows: { tab: string; activations: number; seconds: number }[]): void => ipcRenderer.send('tabUsage:report', rows),
  reportLag: (report: { ms: number; count: number; blockingMs?: number; scripts?: { source: string; ms: number }[]; shellMs?: number; visible?: boolean }): void =>
    ipcRenderer.send('lag:report', report),
  // The safety net's screen checks (src/main/safetyGate.ts), asked only in the hidden smoke test:
  // the window looks for a chat or the Threads tab and says what it found (renderer smokeProbe.ts).
  onSmokeProbe: (cb: (req: { id: string; step: 'chat' | 'threads'; name?: string }) => void) => listen('app:smokeProbe', cb),
  smokeProbeResult: (result: { id: string; ok: boolean; detail: string }): void => ipcRenderer.send('app:smokeProbeResult', result)
}

contextBridge.exposeInMainWorld('api', api)

// A message port can't cross the bridge as an argument: the phones' port is
// handed to the page with a window message ({ vibedeckPhonePort: projectId }, port).
ipcRenderer.on('studio:phonePort', (event, projectId: string) => {
  window.postMessage({ vibedeckPhonePort: String(projectId) }, window.location.origin === 'null' ? '*' : window.location.origin, event.ports)
})

export type Api = typeof api
