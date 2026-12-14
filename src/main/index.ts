// Electron main process: creates the window and answers the UI's requests.
//
// Launching, the tray and quitting (see tray.ts, quitRequest.ts, launcherCore.ts):
//   - The taskbar launcher is a Start Menu shortcut you pin (Settings > General >
//     "Create Evani.App shortcut", shortcut.ts). It carries APP_USER_MODEL_ID, set
//     below, so it and the window share one taskbar button. Starting Evani.App
//     again shows this window (one instance per profile, health.ts).
//   - On start, the project you were last on gets its orchestrator started
//     (its conversation resumed), so Claude is ready for your first message;
//     the chat header, sidebar and tray say when it is (chat.ts readiness).
//     Never in headless mode.
//   - Closing the window hides it to the tray. Quit Evani.App (tray), app.quit()
//     (Restart & update), Windows shutting down, and a bare WM_CLOSE (taskkill
//     without /F) really quit.
//   - Updaters: write <userData>/update/quit-request ({"by", "pid", "time"});
//     Evani.App sees it within a second and quits (requestQuitForUpdate in
//     quitRequest.ts, which main-process code can also call directly).

// First, so its error handlers catch anything that goes wrong loading the rest.
import { headless, registeredChannels, setOwnWindowCheck, setSmokeGate, smokeTest, startupNoticeEligible, startupNoticeTest, untrustedSenders, watchWindow, whenHealthy } from './health'
// Before anything loads its records: what the app saved again about a shredded project goes too (shredLeftovers.ts).
import './shredLeftovers'
import { flagsInit } from './featureFlags'
// First-time setup: early, so it sees whether settings were saved before this start (firstRun.ts).
import { registerGoogleAgyHandlers } from './googleAgy'
import { firstRunFactsChanged, firstRunUnderWay, firstRunUpdaterDecided, registerFirstRunHandlers, settingsExisted, updateCodex } from './firstRun'
import { cliPathSetupAtInstall, registerCliPathHandlers } from './cliPathSetup'
import { linkAgentOnQuit, registerLinkAgentHandlers, startLinkAgent } from './linkAgent'
import { linkPairOnQuit, registerLinkPairHandlers } from './linkPair'
import { projectSyncOnQuit, projectSyncRemoved, registerProjectSync } from './projectSync'
import { mailSyncOnQuit, registerMailSync } from './mailSync'
import { registerJobHandoff } from './jobHandoff'
// Graphics card or not for this start: decided before Electron is ready (gpuGuard.ts).
import { gpuStatus, gpuStatusFresh, setGpu, setGpuCardBusy, watchGpu } from './gpuGuard'
import { rtxStatusNow, setRtxNow } from './rtxRenderNow'
import { normalizeRtxSetting, rtxSettingOf } from '../shared/rtxRender'
import { cardBusyTracker } from './gpuGuardCore'
import type { QueueView } from '../shared/computerQueue'
// Crash and error reports: the crash reporter starts here, before Electron is ready (crashReport.ts).
import './crashReport'
import { haiku55, setHaiku55, workerPolicyOf } from '../shared/workers'
import { detectHaiku55 } from './modelSupportCore'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell, type IpcMainInvokeEvent } from 'electron'
import { externalWebLink } from '../shared/browser'
import { MIN_WINDOW, START_WINDOW } from '../shared/windowSize'
import { checkImages, MAX_SENT_IMAGES } from '../shared/imageAttach'
import { setContextMenuUi } from './contextMenu'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ChangeGroupSummary, ChatEffort, Effort, GitFile, ImageAttachment, McpAddInput, McpServer, PermissionChoice, PermissionModeName, Settings } from '../shared/types'
import { claudeProgram, fixPathOnMac } from './claude'
import { cliSetting } from './cliOnly'
import { findProject, flushState, getState, setProjectGoal, switchProject, updateState } from './store'
import { cleanSwitchTiming } from '../shared/projectSwitch'
import * as chat from './chat'
import { noteChatReadiness } from './runModel'
import * as webChats from './webChats'
import * as quickChats from './quickChats'
import { pauseGate } from './pauseGateCore'
import { addMcp, getMcpScope, listMcp, removeMcp } from './mcp'
import { registerPluginsIpc } from './plugins'
import { noteMcpCheck, registerMcpSharedIpc } from './mcpShared'
import { registerMcpInstallLinks } from './mcpInstallDesk'
import { slashRegistryFor } from './slashRegistry'
import { buildFixMessage, createFixGate, needsFix, redactMcpText, safeServers } from './mcpFixCore'
import * as git from './git'
import { listDir, readFile, stopWatching, watchProject, writeFile } from './files'
import { describeChanges, describeGroups } from './describe'
import { ensureSiteDefaults, forgetProjectGrants, onRegisterChanged, registerViews, revokeGrant } from './permissionRegister'
import { allowWaiting, dismissWaiting, activityForViews, flushActivity, getActivity, removeAllowedPath, resyncActivity, setActivityMirror, setActivityUi, setRecordsChatOpen, setRecordsNote, setResolved, setTicketReader, takeOlderCopyNote } from './activity'
import { onSlowSave } from './saveThreadCore'
import { keysFolder, migrateKeyGrants, removeKeyUse } from './keyFolderGate'
import { createBuildStorage, installBuildStorage } from './buildStorageCore'
import * as chrome from './chrome'
import { imageUrl } from './chatImages'
import { getUsage, startUsageStore } from './usage'
import { getProjectUsage, startAgentUsage } from './agentUsage'
import { getUsageForecast, setUsageForecastUi } from './usageForecast'
import { cacheToday, getUsageValue, saveUsageHistory, startUsageHistory } from './usageHistory'
import { flushProjectCosts, getProjectCosts, setCostsUi, startProjectCosts } from './projectCosts'
import { flushTimeSplit, setTimeSplitUi, startTimeSplit, threadJobs, threadSplits, timeSplitReport } from './timeSplit'
import { computerQueueView, onComputerQueue, queueControls, setComputerQueueUi, setQueueOutsideSource, setupComputerQueue } from './computerQueue'
import { mergeLineOnQuit, startMergeLines } from './mergeLine'
import { setQueueUsageUi, setupQueueUsage, watchQueueUsage } from './queueUsage'
import { namedUseNow, setupNamedUse } from './namedUse'
import { wireTimeSplit } from './timeSplitWire'
import { exportUsageCsv } from './usageExport'
import * as transcripts from './transcript'
import type { TranscriptExportOptions, TranscriptRef } from '../shared/transcript'
import * as update from './update'
import { startCommonsSavePoint } from './commonsSavePoint'
import * as pcSync from './pcSync'
import * as pauseControl from './pauseControl'
import { recoverInfo } from './recover'
import * as usagePause from './usagePauseControl'
import * as updateSummary from './updateSummary'
import * as pendingWork from './pendingWork'
import { inShell, selfBuilt } from './shellSelfBuild'
import { startBrowserCookieImport } from './browserCookieImport'
import * as liveUpdate from './liveUpdate'
import { checkUpdatePending, getUpdatePending, onUpdatePendingChange, setUpdatePendingUi, startUpdatePending, stopUpdatePending, updatePendingNow, updateReadyAtLaunch, usePackagedUpdates } from './updatePending'
import { startupGate } from './startupGateCore'
import { STARTUP_CHECK_TIMEOUT_MS } from '../shared/startupNotice'
import { RECOVERY_CLEAR_MS, clearRecovery, readRecovery, recoveryFile, recoveryHoldLine } from './crashRestartCore'
import { appUpdatePending, appUpdateState, checkNow as checkAppUpdateNow, openUpdateDownload, startAppUpdate, watchAppUpdate } from './appUpdate'
import * as nextSteps from './nextsteps'
import * as burn from './burn'
import * as promptEngineer from './promptEngineer'
import { jobCeoNow, setJobCeo, setJobCeoSwitchDeps } from './jobCeoSwitch'
import { syncSetJobMode } from './syncJobLookup'
import { onHookEvent, runOnAccountRecently } from './activity'
import type { Effort as StepEffort, NextStep, StepSize } from '../shared/types'
import type { AppState, PauseMode } from '../shared/types'
import type { ThreadMark } from '../shared/types'
import { getThreadReviews, markThread } from './threadReview'
import { restoreArchivedThread, setupThreadTidy, setPromptArchived } from './threadTidy'
import { setupClosingArchive } from './closingArchive'
import { setupThreadRepair } from './threadRepair'
import { setupThreadCheck } from './threadCheck'
import { setupThreadOverview } from './threadOverview'
import { flushJobShadow, jobRecordsLater, jobRecordsOf, recordJobEvent, setupJobShadow } from './jobShadow'
import { setupJobReaders } from './jobReaders'
import { flushFileDesk, linkFileDeskTab, setupFileDesk } from './fileDesk'
import { resumeStop, resumeTryAgain, setupWorkerResume } from './workerResume'
import { setupJobWaits } from './jobWaits'
import { setupJobResume } from './jobResume'
import { setupJobEndings } from './jobEndings'
import { jobPlanCall, setupJobPlans, timelineFor } from './jobPlans'
import { setupJobPhone } from './jobPhone'
import { setupWeeklyReport, weeklyForWindow } from './weeklyReport'
import { setJobPlanHandler } from './jobPlanTool'
import type { SendMode } from '../shared/types'
import { onQueueEvent, queue, setQueueUi } from './queueControl'
import { enqueueStep, unqueueStep } from './stepSendQueue'
import { registerSavedPlanIpc } from './savedPlan'
import { stepPictures } from './stepPictures'
import { setScheduleUi, setupSchedules, stopSchedules } from './scheduleControl'
import { setupStepTriggers, stopStepTriggers } from './stepTriggers'
import * as xShare from './xShare'
import { stopMediaTools } from './xMedia'
import { getContextInfo, getThreadContexts } from './contextInfo'
import * as viewer from './viewer'
import * as voice from './voice'
import * as tts from './tts'
import * as accounts from './accounts'
import { DEFAULT_ACCOUNT } from './accountDirs'
import { registerAccountAutoHandlers } from './accountAuto'
import { registerPendingSwitchHandlers } from './pendingSwitch'
import { registerProjectPathHandlers } from './projectMove'
import { cancelProviderLogin, codexProgram, forgetCodexPath, listProviderAccounts, registerProviderHandlers, setCodexUpdater, setProviderUi, signInChatGPT, stopProviderLogins } from './providerAccounts'
import { allowedChatEffort, registerModelCatalogIpc, setModelCatalogUi } from './modelCatalog'
import { rememberChatEffort, resolveOrchestrator } from '../shared/accountOrchestrator'
import { getProviderModelGroups, registerProviderModelSettings } from './providerModelSettings'
import * as design from './design'
import * as askUser from './askUserControl'
import { closeArtifactServer, closeHtmlServerFor, registerArtifacts } from './artifactsControl'
import { registerChatEmbeds } from './chatEmbeds'
import * as handoff from './handoffControl'
import { registerDelivery } from './deliveryCard'
import { registerCardDismiss } from './cardDismiss'
import * as research from './research'
import { registerLessonMemory } from './lessonMemory'
import { registerMascots } from './projectMascot'
import { registerTabAccess } from './tabAccess'
import { onTabsInstalledChanged, registerTabCatalog } from './tabCatalog'
import { createLiveServices } from './liveServicesCore'
import { isTabInstalled } from '../shared/tabCatalog'
import { cleanWorkspaces } from '../shared/tabWorkspaces'
import { registerBrowserSites } from './browserSites'
// The paid-model gate: request_model_use's card, and the grants paid Evani model calls need.
import './modelUse'
// CEO mode (OWN-13): the money block's facts, the spend request card's answer and the CEO log (ceoWiring.ts).
import './ceoWiring'
import { registerCustomTabs, watchWindowPage } from './customTabs'
import { registerDiskClean, setDiskUi } from './diskClean'
import { registerEvaniMap, setEvaniMapUi } from './evaniMap'
import { registerEvaniMapWhat } from './evaniMapWhat'
import { emeshServiceOnQuit, registerEmeshService } from './emeshService'
import { registerAntivirusHealth } from './antivirusHealth'
import { setupPictureKeeper } from './pictureKeeper'
import { diskSettingsOf } from '../shared/diskRetention'
import { cleanRegisterSettings } from '../shared/fileRegister'
import { cloudMediaPreferredOf } from '../shared/cloudMediaPreference'
import { registerProjectGroups } from './projectGroups'
// The usage and quality add-ins' chat side (handovers to a fresh worker; addinHooks.ts has the hooks).
import './addinsControl'
// QQloop: every builder's review loop (request_review, its reviewer, the stage in Threads; docs/qqloop.md).
import { ownerCommentOnReviewCard, retryQQReview, setQQRounds, stopQQAutoReview } from './qqLoopControl'
import { registerTaskFlags } from './taskFlagToggle'
import './phoneApproval' // phone approvals: always on, no switch (Bible TOOL-21)
// Kit review cards from Evani.Dev engine folders: QQ's gate, then Chris's card or back to the builder (kitReview.ts).
import './kitReview'
// The Files tab's live picture: what Claude reads and edits, and what's committed (no model calls).
import { linkFileDeskView, nudgeFileActivity, watchedFileTabs } from './fileActivity'
// The top bar's process manager: what projects left running, with Close (procManager.ts).
import { onProcView, procView } from './procManager'
// Test devices (phones, tablets over USB) with a planner each, and the agents' device tools (devices.ts).
import './devices'
// Each agent's milestone plan, live on its thread (submit_plan / plan_update; no model calls).
import './planControl'
// Stage 6 T10: submit_report's handler and the reports shadow (reportDesk.ts; switch tools.reports).
import './reportDesk'
// Workers ask their orchestrator for support (ask_orchestrator / answer_worker; no model calls while waiting).
import './askOrchestrator'
// The message hub between agents in any project, account or chat (agentHub.ts; docs/agent-hub.md; no model calls).
import './agentHub'
// Problem requests: the worker's 5 Whys card in the chat, its launch rule and edit nudge (rootCause.ts; src/shared/fiveWhys.ts).
import './rootCause'
// Agents' key_list / key_get see the key vault too; a key not given yet asks on one card (keyVaultAgent.ts).
import './keyVaultAgent'
import './mcpAdd' // mcp_add (TOOL-27)
import { registerMcpSignInIpc } from './mcpSignIn' // MCP sign-in per usage account (TOOL-37)
import { setupAdminPrompts } from './adminPrompts' // run_as_admin and its Settings switch (SAFE-33)
import { keepAdminSwitch } from '../shared/adminPrompts'
import { keepEmeshDir, keepEmeshFresh } from '../shared/emeshService'
// Watching an agent at work: Open beside a thread driving Chrome, Blender or a desktop app (watch.ts; no model calls).
import './watch'
import './reveal'
import * as workControls from './stopWork'
import { registerWorkerSwitch } from './workerSwitch'
import { registerWorkerAccount } from './workerAccount'
import { askWorkspaceQuestion, cancelWorkspaceQuestion, startWorkspaceCli } from './workspaceCli'
import { investigationOnly } from '../shared/workspaceQuestion'
import { registerCodexChat } from './codexChatControl'
import { registerCodexSharedTools } from './codexSharedTools'
import { registerToolsShadowLog } from './toolsShadowLog'
import { registerModelProviders, listModelProviders, connectEvaniCloudModel, refreshModelProviderList, releaseBareCloudChats } from './modelProviders'
import { createEvaniCloudConnections, setEvaniCloudConnections } from './evaniCloudConnection'
import { modelMode as cloudModelMode, togglesOf as cloudModelToggles } from '../shared/modelToggles'
import { registerLocalGenerators } from './localGenerators'
import { registerGenerateImage } from './generateImageDesk'
import { registerEgm } from './egmDesk'
import { registerGooglePictures } from './googlePictureDesk'
import { registerCloudMediaRuntime } from './cloudMedia'
import { setupAttention } from './attention'
import * as appStudio from './appStudio'
import * as appReviews from './appStudioReview'
import * as visualReview from './visualReview'
import * as appPanes from './appStudioPanes'
import * as appPhones from './appStudioAndroid'
import * as browser from './browser'
import * as xWeb from './xWeb'
import { replyDetailOf } from '../shared/replyDetail'
import { normalizeBudgetPercent } from '../shared/resourceBudget'
import { helperLimits } from '../shared/helperLimits'
import { normalizeTidyPercent } from '../shared/autoTidy'
import { qqRoundsOf } from '../shared/qqLoop'
import { cleanReviewSettings } from '../shared/qqReviewKinds'
import { creditGuardOf } from '../shared/codexCreditGuard'
import { creditGuardChanged, setOpenAiWorkCheck } from './codexCreditGuard'
import { dailyCreditLimitsOf } from '../shared/dailyCreditLimits'
import { noteEvaniWallet, evaniSpentToday } from './evaniDailyCredits'
// A fall in an OpenAI balance is Evani.App's own while any of its runs is on that account (or ended in the last
// ten minutes); otherwise the daily count says it was used outside Evani.App (codexCreditGuard.ts).
setOpenAiWorkCheck((account, now) => runOnAccountRecently(account, now, 10 * 60_000))
import { browserAgentPolicyOf } from '../shared/browserAgentPolicy'
import * as autoTidy from './autoTidy'
import { shortenBeforeSend } from './coldCompact'
import * as keepWarm from './keepWarm'
import { startChatIdle } from './chatIdle'
import * as safeguard from './safeguardControl'
import type { SafeguardCard } from '../shared/safeguardBlock'
import type { WorkerModel } from '../shared/workers'
import { createProjectMap } from './projectMap'
import { planProjectFolder } from './projectFolderCore'
import { createProject, newProjectPlacement, setCreateNotice } from './projectCreate'
import { hasProjectMap } from './projectMapCore'
import { APP_USER_MODEL_ID, pickLaunchProject } from './launcherCore'
import { closeToTray, destroyTray, markQuitting, refreshTray, setupTray, showWindow } from './tray'
import * as evaniLink from './evaniLink'
import { stopWatchingQuitRequests, watchQuitRequests } from './quitRequest'
import { appIcon, applyTaskbarIdentity, createShortcut, getShortcutStatus, refreshShortcutIcons } from './shortcut'
import { cleanupKeyFiles, forgetProjectKeys, initKeyVault, registerKeyVault, setKeyVaultUi } from './keyVault'
import { initPasswordVault, registerPasswordVault, setPasswordVaultUi } from './passwordVault'
import { registerAccountWeb } from './accountWebWindow'
import { registerAttachPick } from './attachPick'
import { initGitHub, registerGitHub, setGitHubUi } from './github'
import { forgetMailProject, initMail, registerMail, setMailUi } from './mail'
import { registerEntitlement } from './entitlement' // Premium: Mail, Remote and desktop app control
import { registerRemote, remoteDevicePaired, remoteForward, setRemoteUi } from './remote'
import { initStreamDeck, registerStreamDeck } from './streamDeck'
import { assistantProject, isAssistant, userProjects } from '../shared/assistant'
import { actionDone as assistantActionDone, ensureAssistantHome, initAssistant, setAssistantUi } from './assistant'
import { evaniCall, onEvaniSignedInChange, registerEvaniPlatform, getClient as evaniClient, openCloudCheckout } from './evaniPlatform'
import { registerSupportReport } from './supportReport'
import { registerWorkflows, setWorkflowNotice, setWorkflowsUi, startWorkflows } from './workflow'
import * as evaniSite from './evaniSite'
import * as evaniDev from './evaniDev'
import { registerEvaniLibrary, startEvaniLibrary } from './evaniLibrary'
import * as motion from './motion'
import { setKeepRunningWindow } from './keepRunning'
import { registerCollab, setCollabUi, stopCollab, syncCollab } from './collab'
import * as liveStream from './liveStream'
import { protectWebContents, redactDeep, redactsResult, patternsFor, setRedactionSecrets } from './secretRedact'
import { healthLog, noteActivity, noteStep, startFreezeWatch, watchWindowFreezes } from './freezeWatch'
import { startLagWatch } from './lagWatch'
import { track, trackRequest } from './lagWatchCore'
import { onSessionsLowered } from './workPriority'
import { quitWorkJob, startWorkJob } from './processJob'
import { locateOwner, setAccountNames } from './procOwner'
import { setSmoothDesktop } from './smoothDesktop'
import { registerSavePower, syncSavePower } from './savePower'
import { smoothDesktopOn } from '../shared/smoothDesktop'
import { setStrayConsoles } from './strayConsole'
import { strayConsolesOn } from '../shared/strayConsoles'
import { openPageUrls } from './browser'
import { paneUrls } from './appStudioPanes'
import { startHelperLeftovers } from './helperLeftovers'
import { forgetSafetyProject, registerSafety, sealWithSafetyKey } from './safety'
import { setOwnerCode } from '../shared/ownerWord'
import { registerDesktopControl, setDesktopUi, stopDesktopControl } from './desktopControl'
import { registerFreeMouse } from './freeMouse'
import { isSideBySide } from './sideBySide'
import { isSafeStart } from './safeStart'

fixPathOnMac()

// The taskbar shortcut has the same ID (shortcut.ts), so they share a button.
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID)
// Light or dark: the user's choice, else Windows' own setting. It sets the title
// bar, menus and scrollbars, and the window's prefers-color-scheme, which the
// window follows (main.tsx). Set when the app is ready, before the window opens.
// Sticker Shop (shared/themeChoice.ts) is light underneath.
import { isThemeChoice, themeSourceOf, windowBackgroundOf } from '../shared/themeChoice'
import { customTitleBarOn, titleBarOverlayOf } from '../shared/titleBar'
import { commentApproves, ownerThreadMessage, setupOwnerWordIntake } from './ownerWordIntake'
import { setOwnerWordJobRecord } from './ownerGrants'
import { registerCapabilitySessions } from './capabilitySessions'
import { setCapabilityJobRecord } from './capabilityStart'
import { setPictureDescriber } from './pictureWords'
import { describePictureWithModel } from './pictureDescriber'
import { registerShred } from './shred'
import { closePopoutsFor, focusPopout, forwardToPopouts, isPopoutSender, isProjectShown, listPopouts, openPopout, popoutOfSender, setPopoutHost, setPopoutProject } from './popoutWindows'
import { POPOUT_MIN } from '../shared/popoutWindows'

// The Viewer tab's asset protocol has to be registered before the app is ready (see viewer.ts).
viewer.setupViewerProtocol()

// Next steps are reviewed once work has finished (see nextsteps.ts).
onHookEvent(nextSteps.onWorkEvent)
// The freeze watch's marker: what every orchestrator and worker is running
// (freezeWatch.ts; after a freeze or power-off the next start logs it).
onHookEvent((project, event, _activity, input) => {
  const agent = input?.agent_type || (input?.agent_id ? 'worker' : 'orchestrator')
  if (event === 'PreToolUse') noteStep(project.name, agent, input?.tool_name, input?.tool_input)
  else if (event === 'SubagentStop') noteActivity(`${project.name} › ${agent} finished`)
})
// Chats' Claude Code runs at below-normal priority (workPriority.ts, from chat.ts).
onSessionsLowered((pids) => noteActivity(`Claude Code session(s) ${pids.join(', ')} set to below-normal priority`))
// A step sent to the orchestrator (any way: a message naming it, queued or
// sent) leaves the list; it comes back if the queued message is removed or the
// turn that took it errors or is stopped (see nextStepsCore.ts). Turns stopped
// to pause for Restart & update don't count: that work is picked up again.
chat.onMessageSent((projectId, text, options) => options.thread === undefined && nextSteps.noteSentMessage(projectId, text, true))
onQueueEvent((projectId, text, event) => (event === 'queued' ? nextSteps.noteSentMessage(projectId, text, false) : nextSteps.noteQueuedRemoved(projectId, text)))
chat.onTurnEnd((projectId, outcome) => {
  const pausing = pauseControl.pauseState().phase !== 'none'
  nextSteps.noteTurn(projectId, pausing ? 'ok' : outcome)
})

// The profile (VIBEDECK_PROFILE), one instance per profile, and headless test
// mode (VIBEDECK_HEADLESS=1, --smoke-test) are settled in health.ts.

let win: BrowserWindow | null = null

// Every web page Evani.App makes starts locked: no <webview> inside it, and no
// new windows. The pages that do open links or windows (this window, the
// Browser tab, App Studio panes, the X tab and its sign-in windows) set their
// own rule right after, which replaces this one.
app.on('web-contents-created', (_event, wc) => {
  wc.on('will-attach-webview', (event) => event.preventDefault())
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
})

// The top bar's buttons take the theme's colours (shared/titleBar.ts); also when
// "follow Windows" changes with Windows' own light or dark.
function updateTitleBar(): void {
  if (!customTitleBarOn(process.platform) || !win || win.isDestroyed()) return
  try {
    win.setTitleBarOverlay(titleBarOverlayOf(getState().settings.theme, nativeTheme.shouldUseDarkColors))
  } catch {
    /* no overlay on this window: nothing to colour */
  }
}
nativeTheme.on('updated', updateTitleBar)

// Once: a second start of the app that arrives while this one is starting (the taskbar icon pressed
// again, common after a crash when the window is slow to show) is replayed just before the start-up
// handler runs, so 'second-instance' made the window first and start-up made it again. The Rust shell
// keeps the first as the main page and hands back a secondary window for the second, so `win` no
// longer matched the page and its requests were refused ("only Evani.App's own window can ask for
// this": state:get, evaniPlatform:linkView; report 15b51570, 2026-10-25). Under Electron it made a
// second main window. A live window is kept; only a closed one is made again.
function createWindow(): void {
  if (win && !win.isDestroyed()) return
  win = new BrowserWindow({
    // The size it opens at and the smallest it goes (shared/windowSize.ts: about a 13-inch laptop's
    // screen); the shell fits the window inside a smaller screen's work area.
    width: START_WINDOW.width,
    height: START_WINDOW.height,
    minWidth: MIN_WINDOW.width,
    minHeight: MIN_WINDOW.height,
    title: 'Evani.App',
    backgroundColor: windowBackgroundOf(getState().settings.theme, nativeTheme.shouldUseDarkColors),
    ...(fs.existsSync(appIcon()) ? { icon: appIcon() } : {}),
    autoHideMenuBar: true,
    // Windows: the page draws the top bar (so Sticker Shop can colour it) and the
    // system only draws the three buttons on top; the colours follow the theme (shared/titleBar.ts).
    ...(customTitleBarOn(process.platform)
      ? { titleBarStyle: 'hidden' as const, titleBarOverlay: titleBarOverlayOf(getState().settings.theme, nativeTheme.shouldUseDarkColors) }
      : {}),
    // Headless (tests, the updater's smoke test): never on screen or in the taskbar.
    show: !headless,
    skipTaskbar: headless,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !headless
    }
  })
  applyTaskbarIdentity(win) // the taskbar button shows the Evani.App icon, pinned or not (shortcut.ts)
  setContextMenuUi(win) // spelling suggestions and edit actions in text boxes (contextMenu.ts)
  watchWindow(win)
  watchWindowPage(win) // custom tabs' calls refused at once while a crashed page is down or reloading (windowPageCore.ts)
  watchWindowFreezes(win) // not responding, Windows ending the session (freezeWatch.ts)
  // Windows shutting down or signing out in the middle of a pause (e.g. Pause
  // all and quit): save the resume plan first (see pause.ts, saveOnExit).
  win.on('session-end', () => pauseControl.saveResumePlanOnExit())
  // Closing hides it to the tray (tray.ts); headless test windows just close.
  if (!headless) closeToTray(win)

  // Links open in your normal browser, never inside the app (real web addresses only).
  win.webContents.setWindowOpenHandler(({ url }) => {
    const link = externalWebLink(url)
    if (link) void shell.openExternal(link)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  // Key-vault secrets are masked in everything sent to the window (secretRedact.ts).
  protectWebContents(win.webContents)
  // Evani Remote (remote.ts): connected phones get the few events on its list, picked and masked there.
  const toWindow = win.webContents.send.bind(win.webContents)
  win.webContents.send = (channel: string, ...args: unknown[]) => {
    toWindow(channel, ...args)
    remoteForward(channel, args)
    // Pop-out windows (popoutWindows.ts) hear what the main window hears, so their tabs and chats stay live.
    forwardToPopouts(channel, args)
  }
  setRemoteUi(win.webContents)
  setKeyVaultUi(win.webContents)
  setPasswordVaultUi(win.webContents)
  setGitHubUi(win.webContents) // the GitHub tab (github.ts)
  setMailUi(win.webContents) // the Mail tab, and its email links (mail.ts)
  setActivityUi(win.webContents)
  // The window gets activity as what changed (activityDelta.ts); connected phones still get it whole.
  setActivityMirror((id, a) => remoteForward('activity:update', [id, a]))
  chat.setChatUi(win.webContents)
  setAssistantUi(win.webContents) // EVANI AI's orchestrator: her actions are done by the window (assistant.ts)
  webChats.setWebChatsUi(win.webContents)
  chrome.setChromeUi(win.webContents)
  update.setUpdateUi(win.webContents)
  liveUpdate.setLiveUpdateUi(win) // "Update (no pause needed)" reloads this window (liveUpdate.ts)
  setUpdatePendingUi(win.webContents)
  pauseControl.setPauseUi(win.webContents)
  usagePause.setUsagePauseUi(win.webContents)
  workControls.setWorkUi(win.webContents) // Pause / Resume / Stop, and removing stopped work (stopWork.ts)
  setQueueUi(win.webContents)
  nextSteps.setNextStepsUi(win.webContents)
  burn.setBurnUi(win.webContents)
  setCostsUi(win.webContents)
  setWorkflowsUi(win.webContents)
  setTimeSplitUi(win.webContents) // "Where time goes" (timeSplit.ts)
  setComputerQueueUi(win.webContents) // the computer queue's panel, rows and Settings (computerQueue.ts)
  setQueueUsageUi(win.webContents) // and its live CPU, RAM and GPU numbers while the panel is open (queueUsage.ts)
  setDiskUi(win.webContents) // the Disk clean-up tab (diskClean.ts)
  setEvaniMapUi(win.webContents) // the Evani.Map tab (evaniMap.ts)
  promptEngineer.setPromptEngineerUi(win.webContents)
  setScheduleUi(win.webContents)
  xShare.setXUi(win.webContents, () => win)
  voice.setVoiceUi(win) // also: only this page may use the microphone
  accounts.setAccountsUi(win.webContents)
  setProviderUi(win.webContents) // OpenAI accounts (providerAccounts.ts)
  setModelCatalogUi(win.webContents) // the chat's model list (modelCatalog.ts)
  askUser.setAskUi(win.webContents)
  setDesktopUi(win.webContents) // desktop control's bar, cards and Settings (desktopControl.ts)
  handoff.setHandoffUi(win.webContents)
  appStudio.setAppStudioUi(win.webContents) // also: preview servers stop when the window goes
  appReviews.setReviewUi(win.webContents) // App Studio reviews of existing apps (the same)
  appPanes.setPanesUi(win) // their before/after frames
  appPhones.setPhonesUi(win) // or two Android phones (appStudioAndroid.ts)
  browser.setBrowserUi(win) // the Browser tab's page is drawn in this window (browser.ts)
  xWeb.setXWebUi(win) // and each project's X page (xWeb.ts)
  evaniSite.setEvaniSiteUi(win) // and the Website tab's one shared page (evaniSite.ts)
  evaniDev.setEvaniDevUi(win) // and the Evani.dev tab's engine page (evaniDev.ts)
  motion.setMotionUi(win) // the Motion tab's updates and its hidden host's requests (motion.ts)
  setKeepRunningWindow(win) // long jobs (an export) keep full speed while it's minimised or covered (keepRunning.ts)
  setCollabUi(win) // Evani.Collaborate's updates (Labs; collab.ts)
  liveServices.setWindow(win) // the Live Stream tab's updates (liveStream.ts), only while the tab is installed
  if (!headless) setUsageForecastUi(win.webContents, win) // the predicted part of the usage bars (paused while the window is hidden)

  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL)
  // The first-use tours (renderer/src/tours*.ts) start by themselves in a real start. A headless test
  // copy has none (so the scripts/*-check.mjs harnesses keep their windows clear) unless EVANI_TOURS=on.
  else win.loadFile(path.join(__dirname, '../renderer/index.html'), headless && process.env.EVANI_TOURS !== 'on' ? { query: { tours: 'off' } } : undefined)
}

// A pop-out window (popoutWindows.ts, a tab's "Open in new window"): the same page and preload as the main
// window, at its own address, with a normal title bar; its requests are Evani.App's own (appWindowSender).
function makePopoutWindow(bounds: { x: number; y: number; width: number; height: number }, query: Record<string, string>): BrowserWindow {
  const w = new BrowserWindow({
    ...bounds,
    minWidth: POPOUT_MIN.width,
    minHeight: POPOUT_MIN.height,
    title: 'Evani.App',
    backgroundColor: windowBackgroundOf(getState().settings.theme, nativeTheme.shouldUseDarkColors),
    ...(fs.existsSync(appIcon()) ? { icon: appIcon() } : {}),
    autoHideMenuBar: true,
    // Shown once its page has drawn (no white flash); a test copy's never is.
    show: false,
    skipTaskbar: headless,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !headless
    }
  })
  applyTaskbarIdentity(w)
  setContextMenuUi(w)
  w.webContents.setWindowOpenHandler(({ url }) => {
    const link = externalWebLink(url)
    if (link) void shell.openExternal(link)
    return { action: 'deny' }
  })
  w.webContents.on('will-navigate', (event) => event.preventDefault())
  protectWebContents(w.webContents)
  // Shown in front with the focus, the first time as every later time: show alone left it behind the main
  // window (owner, 19 Nov 2026: "it is also not coming to the front when it pops out first time"). On the Rust
  // shell a test copy asks too: the shell keeps its windows hidden itself (window.rs app_window_op), and says so.
  if (!headless || inShell())
    w.once('ready-to-show', () => {
      w.show()
      w.focus()
    })
  const q = { ...query, ...(headless && process.env.EVANI_TOURS !== 'on' ? { tours: 'off' } : {}) }
  if (process.env.ELECTRON_RENDERER_URL) void w.loadURL(`${process.env.ELECTRON_RENDERER_URL}?${new URLSearchParams(q)}`)
  else void w.loadFile(path.join(__dirname, '../renderer/index.html'), { query: q })
  return w
}
setPopoutHost({
  mainWindow: () => win,
  make: makePopoutWindow,
  projectExists: (id) => getState().projects.some((p) => p.id === id),
  mainSelected: () => getState().selectedProjectId ?? null,
  // Hidden test copies: only Electron's must never be asked to show or focus a window (the shell refuses itself).
  headless: headless && !inShell()
})

// Evani.App's own windows: the main window and its pop-outs (popoutWindows.ts). Never a web page in the
// Browser or X tab, an App Studio pane or a sign-in window.
function appWindowSender(sender: Electron.WebContents | null | undefined): boolean {
  if (!sender || untrustedSenders.has(sender)) return false
  if (win && !win.isDestroyed() && sender === win.webContents) return true
  return isPopoutSender(sender)
}

// Requests are answered for Evani.App's own windows only: never a web page in the
// Browser or X tab, an App Studio pane or a sign-in window, even if one found a
// way to call (those pages have no bridge to Evani.App in the first place).
function ownWindowOnly<A extends unknown[], R>(fn: (event: IpcMainInvokeEvent, ...args: A) => R): (event: IpcMainInvokeEvent, ...args: A) => R {
  return (event, ...args) => {
    if (!appWindowSender(event.sender)) throw new Error("Not allowed: only Evani.App's own window can ask for this.")
    return fn(event, ...args)
  }
}

// A request whose answer depends on which window asked (the window's own project: popoutWindows.ts).
function handleFrom(channel: string, fn: (sender: Electron.WebContents, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, ownWindowOnly((event, ...args) => trackRequest(channel, () => fn(event.sender, ...args))))
  registeredChannels.add(channel)
}

// Register a request handler. Each takes a project id (not a raw path),
// so the UI can only touch folders you've added.
function handle(channel: string, fn: (...args: any[]) => unknown): void {
  // Answers that show what agents wrote (chats, transcripts, Threads...) have
  // key-vault secrets masked (secretRedact.ts).
  // Labelled for the lag watch (lagWatch.ts): a slow answer is named in the health log.
  const masked = (result: unknown) => track(`${channel} (masking)`, () => redactDeep(result))
  if (redactsResult(channel)) ipcMain.handle(channel, ownWindowOnly(async (_event, ...args) => masked(await trackRequest(channel, () => fn(...args)))))
  else ipcMain.handle(channel, ownWindowOnly((_event, ...args) => trackRequest(channel, () => fn(...args))))
  registeredChannels.add(channel) // checked by the updater's smoke test
}
const folder = (projectId: string) => findProject(projectId).path

// Evani.Live Stream is an optional tab (Settings › Tabs › Optional): its services (the window link
// that stream, helper and AI updates ride on, and its requests) run only while it is installed, start
// on install and end on uninstall. Its saved YouTube sign-in and settings are never touched here.
const liveServices = createLiveServices<BrowserWindow>({
  installed: () => isTabInstalled(getState().settings, 'live'),
  start: (w) => liveStream.setLiveUi(w),
  stop: () => liveStream.stopLive()
})
onTabsInstalledChanged(() => liveServices.sync())

// ---- Projects and settings ----

handle('state:get', () => getState())
// Settings › Chat & agents › Safety (safety.ts): only Evani.App's own window may change it.
registerSafety((sender) => !!win && !win.isDestroyed() && sender === win.webContents)
// The owner-message code (src/shared/ownerWord.ts): from this install's safety key, so it stays the same
// across restarts and resumed conversations keep their owner messages. Before any session starts.
app.whenReady().then(() => { try { setOwnerCode(sealWithSafetyKey('evani-owner-code-v1')) } catch { /* a random code for this run */ } })
// Request handlers registered outside handle() (viewer.ts, fileActivity.ts) ask the same.
setOwnWindowCheck((sender) => appWindowSender(sender))
// Settings › Computer & browser › Desktop apps, its bar and cards (desktopControl.ts): Evani.App's own window only.
registerDesktopControl((sender) => !!win && !win.isDestroyed() && sender === win.webContents)
// "Free my mouse" (Ctrl+Alt+Shift+F) and the "Using your mouse and keyboard" banner (freeMouse.ts).
registerFreeMouse(() => win)
// Settings › Computer & browser › Graphics card (gpuGuard.ts): the window at the next start, helpers at once.
// `fresh`: after this start's look at the PC's graphics cards.
handle('gpu:status', (fresh: unknown) => (fresh === true ? gpuStatusFresh() : gpuStatus()))
handle('rtx:status', async (fresh: unknown) => (fresh === true && (await setRtxNow({ fresh: true })), rtxStatusNow()))
handle('gpu:set', (choice: unknown) => setGpu(choice))
// The computer queue (computerQueue.ts): heavy helper jobs take turns for a slot. The Threads list's panel and
// Settings › Computer & browser › Heavy jobs read and change it; every change comes back as computerQueue:update.
setupComputerQueue()
// Heavy programs helpers started outside the queue count in it too: the processes panel's own list (computerQueueOutsideCore.ts).
setQueueOutsideSource(procView, onProcView)
handle('computerQueue:get', () => queueControls.view())
handle('computerQueue:setLimit', (n: unknown) => queueControls.setLimit(n))
handle('computerQueue:resetLimit', () => queueControls.resetLimit())
handle('computerQueue:setPaused', (on: unknown) => queueControls.setPaused(on))
handle('computerQueue:setHolding', (on: unknown) => queueControls.setHolding(on))
handle('computerQueue:setMode', (mode: unknown) => queueControls.setMode(mode))
handle('computerQueue:startNow', (id: unknown) => queueControls.startNow(id))
handle('computerQueue:setBoost', (projectId: unknown, row: unknown, on: unknown, noCard?: unknown) => queueControls.setBoost(projectId, row, on, noCard))
handle('computerQueue:removeProject', (id: unknown) => queueControls.removeProject(id))
handle('computerQueue:moveProject', (id: unknown, dir: unknown) => queueControls.moveProject(id, dir))
handle('computerQueue:move', (id: unknown, dir: unknown) => queueControls.move(id, dir))
handle('computerQueue:moveTo', (id: unknown, beforeId: unknown) => queueControls.moveTo(id, beforeId))
handle('computerQueue:setPriority', (id: unknown, p: unknown) => queueControls.setPriority(id, p))
handle('computerQueue:stop', (id: unknown) => queueControls.stop(id))
// Its live numbers (queueUsage.ts): sampled only while the panel is open (renewed every 10 s), sent as computerQueue:usage.
setupQueueUsage()
handle('computerQueue:watchUsage', (on: unknown) => watchQueueUsage(on))
// Who uses this PC, by plain name (namedUse.ts, SAFE-32): from the footprint's own looks, worked out when the panel asks.
setupNamedUse()
handle('computerQueue:namedUse', () => namedUseNow(60_000).catch(() => null))

// Haiku workers run Haiku 5.5 once the bundled Claude Code knows it, else Haiku 4.5
// as before (src/main/modelSupportCore.ts). Checked once here, before any roster is built;
// the window asks for the answer so its labels match.
setHaiku55(detectHaiku55(path.join(app.getAppPath(), 'node_modules', '@anthropic-ai', 'claude-agent-sdk')))
handle('app:haiku55', () => haiku55())

// Connected phones (Evani Remote) look at the project list again when it changes on the PC: a project added, removed or renamed.
const tellPhones = <T>(state: T): T => {
  remoteForward('state:changed', [])
  return state
}

// New project: a new folder in the projects folder (C:VibeArea by default), with git, made by the one create path
// (projectCreate.ts) the paired phone's New project and Sync with… use too. `select` false: it joins the list
// without becoming the open project (projectSync.ts: a project another PC asked to sync, after the Yes).
setCreateNotice(() => remoteForward('state:changed', []))
handle('projects:create', async (name: string, more?: { goal?: unknown; place?: unknown }) => {
  const extra = more && typeof more === 'object' ? more : {}
  const { projectId: _id, ...state } = await createProject({ name: String(name ?? ''), ...(typeof extra.goal === 'string' ? { goal: extra.goal } : {}), ...(typeof extra.place === 'string' ? { place: extra.place } : {}) }, { select: true, from: 'desktop' })
  return state
})

// New chat (the sidebar's Chats, src/shared/quickChats.ts): its own folder in "Evani Chats" next to
// the project folders, on what a new project would start on; the window then sets its agent.
handle('chats:create', () => tellPhones(quickChats.createQuickChat(newProjectPlacement())))
// A chat named after its first message: the window and phones read the list again.
quickChats.initQuickChats(() => {
  if (win && !win.isDestroyed()) win.webContents.send('state:changed')
  remoteForward('state:changed', [])
})

handle('projects:add', async () => {
  const result = await dialog.showOpenDialog(win!, {
    title: 'Add existing folder',
    defaultPath: getState().settings.projectsRoot,
    properties: ['openDirectory']
  })
  if (result.canceled || !result.filePaths[0]) return getState()
  const chosen = result.filePaths[0]
  // The folder of a project already in the list: this one gets its own new folder inside it.
  const name = path.basename(chosen) || chosen
  const plan = planProjectFolder(getState().projects, chosen, name, fs.existsSync)
  if (plan.nested) {
    fs.mkdirSync(plan.folder, { recursive: true })
    await git.gitInit(plan.folder)
  }
  const placed = newProjectPlacement()
  const state = updateState((s) => {
    const project = { id: randomUUID(), name, path: plan.folder, ...placed }
    s.projects.push(project)
    s.selectedProjectId = project.id
    s.lastActiveProjectId = project.id
  })
  return tellPhones(plan.note ? { ...state, folderNote: plan.note } : state)
})

// EVANI AI's view opens: her folder exists (test copies only when asked, so they never touch the real one).
handle('assistant:prepare', async () => {
  if (!headless || process.env.VIBEDECK_ASSISTANT_HOME === '1') await ensureAssistantHome()
})
// The window did one of her orchestrator's actions (assistant.ts).
handle('assistant:actionDone', (id: string, ok: boolean, message: string) => assistantActionDone(id, ok, message))

// Remove from list (and the last step of Shred project, shred.ts): its chat, pages and records of it go; the folder stays.
async function removeProjectFromList(id: string): Promise<AppState> {
  // EVANI AI's own project is always there (src/shared/assistant.ts).
  if (isAssistant(String(id))) throw new Error('EVANI AI can’t be removed.')
  chat.forgetChat(id)
  closePopoutsFor(id) // and the windows of its own it had (popoutWindows.ts)
  browser.closeBrowser(id) // its Browser tab page (browser.ts)
  const removed = getState().projects.find((p) => p.id === id)
  if (removed) closeHtmlServerFor(removed.path) // and the local server that showed its pages (htmlServeCore.ts)
  await xWeb.removeXWeb(id) // its X page, cookies, saved X login and drafts (xWeb.ts)
  await xShare.removeXShareProject(id) // and its X API connection (xShare.ts)
  forgetProjectKeys(id) // and the keys it was given (keyVault.ts)
  forgetMailProject(id) // and its email accounts (mail.ts)
  forgetSafetyProject(id) // and its own safety guide (safety.ts)
  forgetProjectGrants(id) // and what it was allowed (the permission register: permissionRegister.ts)
  projectSyncRemoved(id) // and its syncs with other PCs end (projectSync.ts)
  // Its web chats go too (they work in its folder).
  const its = webChats.webChats().filter((w) => w.projectId === id).map((w) => w.id)
  await Promise.all(its.map((webId) => chat.closeWebChat(webId)))
  if (its.length) webChats.removeWebChats(its)
  return tellPhones(
    updateState((s) => {
      s.projects = s.projects.filter((p) => p.id !== id)
      if (s.selectedProjectId === id) s.selectedProjectId = userProjects(s.projects)[0]?.id ?? null
    })
  )
}
handle('projects:remove', (id: string) => removeProjectFromList(id))

// Shred project (shred.ts, shredCore.ts; the Evani Bible's SAFE-28): first its chat, web chats and pages stop, as
// Remove from list stops them; at the end Remove from list's own steps take it off the list.
registerShred(handle, {
  stopProject: async (id) => {
    chat.forgetChat(id)
    browser.closeBrowser(id)
    const p = getState().projects.find((x) => x.id === id)
    if (p) closeHtmlServerFor(p.path)
    await Promise.all(webChats.webChats().filter((w) => w.projectId === id).map((w) => chat.closeWebChat(w.id)))
  },
  removeFromList: removeProjectFromList,
  webChatsOf: (id) => webChats.webChats().filter((w) => w.projectId === id),
  // The background shred's progress and result (SAFE-50): to the window, and its state reloaded when one finishes.
  send: (channel, ...args) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, ...args)
  },
  changed: () => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('state:changed')
  }
})

handle('projects:rename', (id: string, name: string) =>
  tellPhones(
    updateState((s) => {
      const project = s.projects.find((p) => p.id === id)
      if (project && name.trim()) project.name = name.trim()
    })
  )
)

// The project's optional goal (src/shared/projectGoal.ts); empty clears it. A running
// orchestrator gets the new goal as a one-off note with your next message (chat.ts).
handle('projects:setGoal', (id: string, goal: string) => {
  findProject(String(id))
  setProjectGoal(String(id), goal)
  return getState()
})

// Which models the project's workers may use (Settings > Chat & agents > Worker models,
// src/shared/workers.ts); the default (the orchestrator chooses) clears it. New chats use it.
handle('projects:setWorkerModels', (id: string, policy: unknown) => {
  findProject(String(id))
  const clean = workerPolicyOf({ workerModels: policy })
  return updateState((s) => {
    const p = s.projects.find((x) => x.id === String(id))
    if (!p) return
    if (clean.mode === 'auto') delete p.workerModels
    else p.workerModels = clean
  })
})

// The project you switch to is the one whose Claude starts with Evani.App next time.
// A switch never rewrites the settings file or waits for the drive (store.ts switchProject), and the tray's
// menu is rebuilt after the answer has gone (src/shared/projectSwitch.ts).
// The active project is each window's own (popoutWindows.ts): a switch asked for by a pop-out rebinds that
// window only and leaves the main window's selected project (and every other window) as it was.
handleFrom('projects:select', (sender, id: string) => {
  if (popoutOfSender(sender)) {
    setPopoutProject(sender, String(id))
    return getState()
  }
  const state = switchProject(String(id))
  setImmediate(refreshTray)
  return state
})
// The window's own switch: it already shows the project; main only needs to know. A small answer (which switch
// this was), never the whole state.
handleFrom('projects:switch', (sender, id: string, seq: number) => {
  if (popoutOfSender(sender)) setPopoutProject(sender, String(id))
  else {
    switchProject(String(id))
    setImmediate(refreshTray)
  }
  return { seq: Number(seq) || 0 }
})
// Pop-out windows (popoutWindows.ts): a tab's "Open in new window", the list every window draws from, the
// placeholder's "Bring to front", and a pop-out's own project picker.
handle('popout:open', (projectId: unknown, tab: unknown) => openPopout(projectId, tab))
handle('popout:list', () => listPopouts())
handle('popout:focus', (id: unknown) => focusPopout(id))
handleFrom('popout:setProject', (sender, projectId: unknown) => setPopoutProject(sender, projectId))
handleFrom('popout:whoAmI', (sender) => popoutOfSender(sender))
// The window's timing of each switch, from the click to the view taking input: one `project-switch` line in the
// health log (logs/health.log), with the steps in between.
ipcMain.on('switch:report', (event, x) => {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return
  const timing = cleanSwitchTiming(x)
  if (timing) healthLog('project-switch', timing)
})

handle('settings:set', (changes: Partial<Settings>) => {
  const before = { ...getState().settings }
  const state = updateState((s) => {
    s.settings = { ...s.settings, ...changes }
    // "Continue until usage runs out (all jobs)" (bundleRunOut.ts): a window may only turn it off; only the owner's
    // own click on the bundle card turns it on (bundleFallback.ts).
    if ('bundleRunOut' in changes) {
      if (!changes.bundleRunOut || !before.bundleRunOut) delete s.settings.bundleRunOut
      else s.settings.bundleRunOut = before.bundleRunOut
    }
    // The Claude Code CLI only: a path into a desktop app's folders is not kept (cliOnlyCore.ts).
    if ('claudePath' in changes) s.settings.claudePath = cliSetting(s.settings.claudePath)
    // Reply detail applies to the next orchestrator reply (chat.ts); anything invalid is Brief.
    if ('replyDetail' in changes) s.settings.replyDetail = replyDetailOf(s.settings)
    // Light or dark; anything else (or none) follows Windows.
    if ('theme' in changes && !isThemeChoice(s.settings.theme)) delete s.settings.theme
    // The computer-use budget (resourceBudget.ts): 30-95, anything else is 70.
    if ('resourceBudgetPercent' in changes) s.settings.resourceBudgetPercent = normalizeBudgetPercent(changes.resourceBudgetPercent)
    if ('helperLimits' in changes) s.settings.helperLimits = helperLimits(changes.helperLimits)
    // Tidying long conversations (autoTidy.ts): 0 (off) or 30-90; anything else is the default.
    if ('tidyPercent' in changes) {
      const tidy = normalizeTidyPercent(changes.tidyPercent)
      if (tidy === undefined) delete s.settings.tidyPercent
      else s.settings.tidyPercent = tidy
    }
    // QQloop rounds (src/shared/qqLoop.ts): 1-10, anything else is the default 3.
    if ('qqRounds' in changes) s.settings.qqRounds = qqRoundsOf(changes.qqRounds)
    if ('qqReview' in changes) s.settings.qqReview = cleanReviewSettings(changes.qqReview)
    // The OpenAI credit guard (codexCreditGuard.ts): whole credits from 0 up; anything else is its default.
    if ('openAiCreditGuard' in changes) s.settings.openAiCreditGuard = creditGuardOf(changes.openAiCreditGuard)
    // The optional daily credit limits (dailyCreditLimits.ts): a switch and a whole figure per kind; off unless saved on.
    if ('dailyCreditLimits' in changes) s.settings.dailyCreditLimits = dailyCreditLimitsOf(changes.dailyCreditLimits)
    // The AI's Browser tab policy (browserAgentPolicy.ts): on/off, mode and blocked sites, normalised.
    if ('browserAgent' in changes) s.settings.browserAgent = browserAgentPolicyOf(changes)
    // Disk clean-up (diskRetention.ts): each value kept in range, anything else is its default.
    if ('diskClean' in changes) s.settings.diskClean = diskSettingsOf(s.settings)
    // The file register (fileRegister.ts, WORK-23): both values whole and in range; read live, so no restart.
    if ('fileRegister' in changes) s.settings.fileRegister = cleanRegisterSettings(s.settings)
    // Preferred Evani Cloud media models: known types and plain ids only. "Credits added" is the app's own
    // note (cloudCredits.ts); a settings change from a window never sets or clears it.
    if ('cloudMediaPreferred' in changes) s.settings.cloudMediaPreferred = cloudMediaPreferredOf(changes.cloudMediaPreferred)
    // The lane's workspaces and pins (tabWorkspaces.ts): cleaned; anything that isn't one is dropped (made again on next use).
    if ('tabWorkspaces' in changes) {
      const ws = cleanWorkspaces(changes.tabWorkspaces)
      if (ws) s.settings.tabWorkspaces = ws
      else delete s.settings.tabWorkspaces
    }
    if ('rtxAcceleration' in changes) { const v = normalizeRtxSetting(changes.rtxAcceleration); if (v) s.settings.rtxAcceleration = v; else delete s.settings.rtxAcceleration }
    if ('cloudCreditsAdded' in changes) { if (before.cloudCreditsAdded === true) s.settings.cloudCreditsAdded = true; else delete s.settings.cloudCreditsAdded }
    // "Approve Windows admin prompts for jobs" (SAFE-33) changes only through its own channel (adminPrompts.ts):
    // a general save never turns it on, off or onto another PC.
    if ('adminPrompts' in changes) keepAdminSwitch(before, s.settings)
    // E.Mesh's folder (TOOL-47): only its own channel changes it (emeshService.ts); a general save keeps it as it was.
    if ('emeshDir' in changes) keepEmeshDir(before, s.settings)
    if ('emeshFresh' in changes) keepEmeshFresh(before, s.settings)
  })
  // Projects that follow Settings > Computer & browser > Chrome browser change with it.
  if ('computerUse' in changes) chrome.emitAllChromeStatus()
  // The OpenAI cards show the guard's new figures (and whether it stops credits) at once.
  if ('openAiCreditGuard' in changes || 'dailyCreditLimits' in changes) creditGuardChanged()
  // "Keep my mouse and apps smooth": the work job's cap follows at once (smoothDesktop.ts).
  if ('smoothDesktop' in changes) setSmoothDesktop(smoothDesktopOn(state.settings))
  // Save power, or Evani.Live's "Save power while I'm live" (savePower.ts): every window follows at once.
  if ('savePower' in changes || 'liveSavePower' in changes) syncSavePower()
  // RTX acceleration (rtxRenderNow.ts): the environment and every agent's graphics-card line follow at once.
  if ('rtxAcceleration' in changes) void setRtxNow({ setting: rtxSettingOf(state.settings) })
  // "Hide empty project console windows" (strayConsole.ts): the watcher starts or stops at once.
  if ('hideStrayConsoles' in changes && (!headless || process.env.EVANI_STRAY_CONSOLES === '1')) setStrayConsoles(strayConsolesOn(state.settings))
  // Settings › Tabs › Labs: Evani.Collaborate's workspaces start or stop with its switch (collab.ts).
  if ('labsTabs' in changes) void syncCollab()
  // Light or dark (unset: follow Windows).
  if ('theme' in changes) {
    nativeTheme.themeSource = themeSourceOf(state.settings.theme)
    updateTitleBar() // the three buttons' colours change with the theme, no restart
  }
  return state
})

registerSavePower(handle)
// The sent-message lists are built for projects on screen, the pop-outs' included (sentEditsAudienceCore.ts).
promptEngineer.setProjectShown(isProjectShown)

// ---- The chat: each project's one orchestrator conversation ----

// A project left on the bare Evani Cloud account runs on its Claude account (modelProviders.ts releaseBareCloudChats).
handle('chat:open', (id: string) => { releaseBareCloudChats(String(id)); return chat.openChat(findProject(id)) })
handle('chat:send', (id: string, text: string, images: ImageAttachment[]) => { releaseBareCloudChats(String(id)); quickChats.nameChatFrom(String(id), String(text ?? '')); return promptEngineer.sendDirectHumanMessage(id, text, images) })
handle('chat:interrupt', (id: string) => chat.interrupt(id))
handle('chat:askWorkspaceQuestion', askWorkspaceQuestion)
handle('chat:cancelWorkspaceQuestion', cancelWorkspaceQuestion)
// A card's buttons: a card nothing waits on any more says so instead of taking the click silently (chat.ts cardStillWaiting).
handle('chat:permission', (id: string, itemId: string, allow: boolean) => {
  if (chat.cardStillWaiting(String(id), String(itemId))) chat.answerPermission(id, itemId, allow)
})
handle('chat:permission-folder', (id: string, itemId: string) => {
  if (chat.cardStillWaiting(String(id), String(itemId))) chat.answerPermissionFolder(String(id), String(itemId))
})
// A key card's three buttons (src/shared/keyFolderKeys.ts): only a choice it knows; anything else is "don't".
handle('chat:key-choice', (id: string, itemId: string, choice: string) => {
  if (chat.cardStillWaiting(String(id), String(itemId))) chat.answerKeyChoice(String(id), String(itemId), choice === 'freely' || choice === 'once' || choice === 'app-wide' ? choice : 'no')
})
handle('chat:mode', (id: string, mode: PermissionChoice) => chat.setPermissionMode(id, mode))
// CEO mode for one running job, switched by the owner in its thread box (jobCeoSwitch.ts, OWN-13): only that job changes.
setJobCeoSwitchDeps({ chatMode: (id) => chat.chatPermissionMode(id), setRequestCeo: promptEngineer.setRequestCeo, syncSetJobMode, picked: chat.jobCeoPicked })
handle('job:ceo', (id: string, runId: string) => jobCeoNow(String(id), String(runId)))
handle('job:setCeo', (id: string, runId: string, on: boolean) => setJobCeo(String(id), String(runId), on === true))
handle('chat:effort', async (id: string, asked: ChatEffort) => {
  // A level switched off in Settings > Models (the picker doesn't offer it): the nearest that's on.
  const effort = allowedChatEffort(asked, id)
  await chat.setEffort(id, effort)
  return updateState((s) => {
    const project = s.projects.find(p => p.id === id)
    if (project) rememberChatEffort(project, resolveOrchestrator(s.settings, project, getProviderModelGroups()), effort)
  })
})
handle('chat:running', () => chat.runningChats())
// Start the orchestrator again (same conversation), e.g. after switching Chrome on or off.
handle('chat:restart', (id: string) => chat.restartChat(findProject(id)))
// The Stop on the chat's retry line (REPO-46).
handle('chat:retryStop', (id: string) => chat.stopChatRetry(id))
// "Restart chat" (the chat's ⋯ menu, the MCP & plugins tab): the same, only when no turn or in-session work would be cut off, with a line in the chat (src/shared/chatRestart.ts).
handle('chat:restartAddons', (id: string) => chat.restartChatForAddons(findProject(id)))
// A picture from a tool result (e.g. a Chrome screenshot), as a data: URL; null once dropped.
handle('chat:image', (imageId: string) => imageUrl(String(imageId)))
// Context window, prompt cache and compaction (see contextInfo.ts).
handle('context:get', (id: string) => getContextInfo(findProject(id)))
handle('context:threads', (id: string, agentIds: string[]) => getThreadContexts(findProject(id), Array.isArray(agentIds) ? agentIds.map(String) : []))
handle('chat:compact', (id: string, focus: string) => chat.compactChat(findProject(id).id, String(focus ?? '')))
// The message box, just before it sends into a chat whose saved context has expired: shorten the chat first (src/main/coldCompact.ts).
handle('chat:coldCompact', (id: string) => shortenBeforeSend(findProject(id).id))
// Keeping conversations short (autoTidy.ts): a project's own tidy threshold, and a new conversation from a handoff note.
handle('chat:tidyPercent', (id: string, value: number | null) => autoTidy.setProjectTidyPercent(findProject(id).id, value === null ? null : Number(value)))
handle('chat:freshHandoff', (id: string, o?: { carryOver?: boolean }) => autoTidy.newConversationWithHandoff(findProject(id).id, { carryOver: !!o?.carryOver }))
handle('chat:freshHandoffCheck', (id: string) => autoTidy.newConversationBlocker(findProject(id).id))
// Keep-warm pings for a project's chat (keepWarm.ts): the switch and the readout.
handle('chat:keepWarm', (id: string, on: boolean) => keepWarm.setProjectKeepWarm(findProject(id).id, !!on))
handle('chat:keepWarmStatus', (id: string) => keepWarm.keepWarmStatus(findProject(id).id))
// The safety-check card's buttons (safeguardControl.ts): only when you press them.
handle('safeguard:fresh', (id: string) => safeguard.freshAfterSafeguard(findProject(id).id))
handle('safeguard:switchModel', (id: string, card: SafeguardCard, model: WorkerModel) => safeguard.switchModelAfterSafeguard(findProject(id).id, card, model))
// The project map (projectMap.ts): whether there is one, and making or refreshing it.
handle('projectMap:has', (id: string) => hasProjectMap(findProject(id).path))
handle('projectMap:create', (id: string) => createProjectMap(findProject(id)))

// ---- Web chats: on claude.ai and the Claude phone app too (see webChats.ts) ----
// Stop, permission answers and the permission mode use the chat:* handlers above, by the web chat's id.

handle('webchats:create', (projectId: string | null) => webChats.createWebChat(projectId ? String(projectId) : null))
handle('webchats:select', (id: string | null) => webChats.selectWebChat(id ? String(id) : null))
handle('webchats:rename', async (id: string, title: string) => {
  const state = webChats.renameWebChat(String(id), String(title ?? ''))
  await chat.retitleWebChat(String(id), webChats.findWebChat(String(id)).title)
  return state
})
handle('webchats:remove', async (id: string) => {
  await chat.closeWebChat(String(id))
  return webChats.removeWebChats([String(id)])
})
handle('webchat:open', (id: string) => {
  const web = webChats.findWebChat(String(id))
  return chat.openChat(webChats.chatProject(web), web)
})
handle('webchat:send', (id: string, text: string, images: ImageAttachment[]) =>
  chat.sendMessage(webChats.chatProject(webChats.findWebChat(String(id))), text, checkImages(images))
)
// A web chat message the update pause queued (ResumePlan.starts): sent once Evani.App is back.
pauseGate.setRunner('webChat', async (s) => {
  const web = webChats.webChats().find((w) => w.id === s.projectId)
  if (!web) return
  const project = webChats.chatProject(web)
  await chat.openChat(project, web)
  chat.sendMessage(project, s.text, [], { resume: true, ...(s.shown !== undefined ? { shown: s.shown } : {}), ...(s.auto ? { auto: true } : {}) })
})
handle('webchats:lobbyDir', () => webChats.lobbyDir())
// Start it again (same conversation, same claude.ai session).
handle('webchat:restart', (id: string) => {
  const web = webChats.findWebChat(String(id))
  chat.stopChat(web.id)
  return chat.openChat(webChats.chatProject(web), web, { start: true })
})

// ---- Claude in Chrome (see chrome.ts) ----
// Per-project on/off (null follows Settings), connection status, and who is driving it.

handle('chrome:status', (id: string) => chrome.getChromeStatus(findProject(id).id))
handle('chrome:check', (id: string) => chrome.checkChrome(findProject(id).id, true))
handle('chrome:set', (id: string, value: boolean | null) => chrome.setProjectChrome(findProject(id).id, value))
handle('chrome:activity', () => chrome.getChromeActivity())

// ---- Queue and steer (see queue.ts) ----
// Messages you write while Claude is working: steer now or queue for later,
// to the orchestrator or (relayed by it) to one thread.

handle('queue:get', (id: string) => queue.getQueue(findProject(id).id))
// `owner`: the owner typed these words here (the renderer says so only for its own boxes; never a web page:
// ownWindowOnly). Only they carry the owner's last word (src/shared/ownerWord.ts, docs/owner-last-word.md).
handle('queue:send', (id: string, text: string, images: ImageAttachment[], mode: SendMode, owner?: boolean) => queue.send(findProject(id).id, text, checkImages(images, MAX_SENT_IMAGES), mode, { byYou: true, ...(owner === true ? { owner: 'chat' as const } : {}) }))
handle('queue:edit', (id: string, itemId: string, text: string) => queue.edit(findProject(id).id, itemId, text))
handle('queue:remove', (id: string, itemId: string) => queue.remove(findProject(id).id, itemId))
handle('queue:reorder', (id: string, ids: string[]) => queue.reorder(findProject(id).id, ids))
handle('queue:sendNow', (id: string, itemId: string) => queue.sendNow(findProject(id).id, itemId))
handle('queue:startHeldNow', (id: string, heldId: string) => queue.startHeldNow(findProject(id).id, heldId))
handle('queue:restoreSkipped', (id: string, skipId: string) => queue.restoreSkipped(findProject(id).id, skipId))
handle('queue:thread', async (id: string, agentId: string, text: string, mode: SendMode, images?: ImageAttachment[], owner?: boolean) => {
  if (owner && typeof text === 'string' && investigationOnly(text)) {
    throw Error('Open Investigate only from the project chat to run this separately from a worker with write access.')
  }
  const projectId = findProject(id).id
  // The box under a thread always works: an archived thread is restored first (as More › Restore does).
  if (getActivity(projectId).runs.some((r) => r.id === agentId && r.archived)) restoreArchivedThread(projectId, agentId)
  // Stage 6 T4: the owner's own words in a thread's box are read for approvals (ownerWordIntake.ts; tools.ownerWord).
  if (owner === true && typeof text === 'string') ownerThreadMessage(projectId, agentId, text)
  return queue.sendToThread(projectId, agentId, text, mode, checkImages(images), true, owner === true ? 'thread' : undefined)
})
// Stage 6 T4: an approval word typed in a card's own Comment box ("allow", "yes", "ok", "approve") is that card's Allow.
handle('cards:comment-approve', (id: string, cardKey: string, words: string) => commentApproves(findProject(id).id, String(cardKey ?? ''), String(words ?? '')))
// The owner's comment on a card, after it went to the orchestrator: a review card's "no visual review needed" turns
// Visual review off for that job (qqLoopControl.ts). Only this window sends it; true: the card was settled by it.
handle('cards:comment-noted', (_id: string, cardKey: string, words: string) => {
  const key = String(cardKey ?? '')
  return key.startsWith('ask:') ? ownerCommentOnReviewCard(key.slice(4), String(words ?? '').slice(0, 2000)) : false
})
handle('queue:threadRemove', (id: string, messageId: string) => queue.removeThreadMessage(findProject(id).id, messageId))
// `followUp` (the thread box's "Start a follow-up job"): a fresh helper of its type takes the owner's message on (queue.ts).
handle('queue:threadRetry', (id: string, messageId: string, followUp?: boolean) => queue.retryThreadMessage(findProject(id).id, messageId, followUp === true))

// ---- MCP servers ----

// Secrets are taken out of what the MCP tab shows (mcpFixCore.ts).
const mcpFixGate = createFixGate()
handle('mcp:list', async (id: string) => {
  const servers = safeServers(await listMcp(folder(id)))
  mcpFixGate.observe(id, servers)
  noteMcpCheck(findProject(id).id, servers) // connection statuses for the shared list (mcpShared.ts)
  return servers
})
// "Ask Claude to fix": straight to this project's orchestrator, as the composer does (queue:send); once per failure.
handle('mcp:askFix', async (id: string, server: McpServer) => {
  const s: McpServer = { name: String(server?.name ?? ''), target: String(server?.target ?? ''), status: String(server?.status ?? ''), scope: server?.scope ? String(server.scope) : undefined }
  if (!s.name || !needsFix(s.status)) throw new Error('That server is not failing')
  const project = findProject(id)
  if (!mcpFixGate.claim(project.id, s.name, redactMcpText(s.status))) return { sent: false, already: true }
  try {
    await queue.send(project.id, buildFixMessage(s), [], 'queue')
  } catch (e) {
    mcpFixGate.release(project.id, s.name)
    throw e
  }
  return { sent: true, already: false }
})
handle('mcp:scope', (id: string, name: string) => getMcpScope(folder(id), name))
handle('mcp:add', (id: string, input: McpAddInput) => addMcp(folder(id), input))
handle('mcp:remove', (id: string, name: string, scope: string) => removeMcp(folder(id), name, scope))

// ---- Git ----

handle('git:status', (id: string) => git.gitStatus(folder(id), id))
handle('git:init', (id: string) => git.gitInit(folder(id)))
handle('git:diff', (id: string, file: string, staged: boolean, untracked: boolean) => git.gitDiff(folder(id), file, staged, untracked))
handle('git:stage', (id: string, files: string[]) => git.gitStage(folder(id), files))
handle('git:unstage', (id: string, files: string[]) => git.gitUnstage(folder(id), files))
handle('git:commit', (id: string, message: string) => git.gitCommit(folder(id), message))
handle('git:pull', (id: string) => git.gitPull(folder(id)))
handle('git:push', (id: string) => git.gitPush(folder(id)))
handle('git:checkout', (id: string, branch: string) => git.gitCheckout(folder(id), branch))
handle('git:createBranch', (id: string, branch: string) => git.gitCreateBranch(folder(id), branch))
handle('git:describe', (id: string, files: GitFile[]) => describeChanges(folder(id), files))
handle('git:log', (id: string) => git.gitLog(folder(id)))
handle('git:show', (id: string, hash: string) => git.gitShow(folder(id), hash))
handle('git:describeGroups', (id: string, groups: ChangeGroupSummary[]) => describeGroups(folder(id), groups))
// Archive hides changes in Evani.App only; nothing in the repo changes.
handle('git:archive', (id: string, files: string[]) => git.gitArchive(folder(id), id, files))
handle('git:unarchive', (id: string, files: string[]) => git.gitUnarchive(id, files))
handle('git:ignore', (id: string, pattern: string) => git.gitIgnore(folder(id), pattern))

// ---- Plan usage ----

// Each Claude account has its own limits (see accounts.ts); left out, Account 1.
handle('usage:get', (account?: string) => getUsage(account))
// Each account's last reading is kept (userData/usage-last.json) so the meter has numbers after a
// restart; each failed read is logged with the account's name (logs/usage.log; never a token).
// A hidden test copy keeps no readings, unless its check asks (VIBEDECK_USAGE_STORE_TEST=1): then it loads the made-up
// reading the check wrote into its own profile, so work that needs a fresh reading (the Prompt engineer) can run.
if (!headless || process.env.VIBEDECK_USAGE_STORE_TEST === '1') startUsageStore(app.getPath('userData'), (id) => accounts.accountLabel(id))
// Each agent's estimated share of the plan limits (see agentUsage.ts).
handle('usage:agents', (id: string) => getProjectUsage(findProject(id)))
// Where the usage bars are expected to get to once current work finishes (usageForecast.ts).
handle('usage:forecast', () => (headless ? [] : getUsageForecast()))
if (!headless) startAgentUsage() // not in test instances (health.ts)
// Value for money week by week: per-model token history and plan readings (Settings > Usage value).
handle('usage:value', (account?: string) => getUsageValue(account))
// The usage meter's cache line: today's prompt-cache reuse and roughly what misses cost (shared/cacheAware.ts).
handle('usage:cache', () => cacheToday())
ipcMain.handle('usage:exportCsv', ownWindowOnly((event, account?: string) => exportUsageCsv(BrowserWindow.fromWebContents(event.sender), account)))
registeredChannels.add('usage:exportCsv')
if (!headless) startUsageHistory(app.getPath('userData')).catch(() => {})
// The Costs tab (Project Cost Tracker): token counts and estimated cost per project, from the shared transcript scan (projectCosts.ts).
startProjectCosts(app.getPath('userData'))
handle('costs:get', (id: string) => getProjectCosts(findProject(id)))
// "Where time goes" (timeSplit.ts): each job's time split into model, tools, waiting on you, waiting in
// Evani.App and other, kept 30 days in <userData>/time-split. The line on each thread, a job's timeline
// and the 7/30-day page (one project, or every project from EVANI AI's view: id null).
startTimeSplit(app.getPath('userData'), path.join)
wireTimeSplit()
handle('timeSplit:threads', (id: string) => threadSplits(findProject(id).id))
handle('timeSplit:jobs', (id: string, runIds: unknown) => threadJobs(findProject(id).id, Array.isArray(runIds) ? runIds.map(String) : []))
handle('timeSplit:report', (id: string | null, days: number) => timeSplitReport(id ? findProject(id).id : null, Number(days)))

// ---- Claude accounts: add and sign in, per-project account, failover (see accounts.ts) ----

accounts.registerAccountHandlers(handle)
// Manual or Automatic accounts, and pinning a project to its account (accountAuto.ts).
registerAccountAutoHandlers(handle)
// "Move as soon as it's free" and moving the orchestrator or its workers on their own (pendingSwitch.ts).
registerPendingSwitchHandlers(handle)
// "Change path…" (right-click a project): move, relink or link a second folder (src/main/projectMove.ts).
registerProjectPathHandlers(handle)
// OpenAI accounts: API keys and ChatGPT sign-in (providerAccounts.ts).
registerProviderHandlers(handle)
// First-time setup (firstRun.ts, components/FirstRun.tsx): update, Evani account, AI accounts,
// their programs, then the tour. Everything it does goes through the usual pieces.
// Settings › Refresh models updates an out-of-date Codex with first-time setup's installer (providerAccounts.ts refreshCodexModels).
setCodexUpdater(updateCodex)
// Google's Antigravity CLI (agy): found, installed on the person's click, signed in and checked (googleAgy.ts).
registerGoogleAgyHandlers(handle)
registerFirstRunHandlers(handle, {
  userProjects: () => userProjects(getState().projects).length,
  evani: async () => {
    const r = (await evaniCall('gate')) as { ok?: boolean; signedIn?: boolean; displayName?: string; handle?: string }
    return r?.ok ? { signedIn: r.signedIn === true, name: r.displayName || r.handle } : { signedIn: false }
  },
  evaniSignIn: async (createAccount) => {
    const r = (await evaniCall('signIn', { createAccount })) as { ok?: boolean; error?: string }
    return r?.ok === false ? { ok: false, error: r.error } : { ok: true }
  },
  evaniCancel: () => void evaniCall('cancelSignIn'),
  claudeSignedIn: () => accounts.claudeSignedIn(),
  claudeSignIn: () => void accounts.startLogin(DEFAULT_ACCOUNT, { firstRun: true }),
  claudeCancel: () => accounts.cancelLogin(DEFAULT_ACCOUNT),
  openaiLinked: () => {
    const a = listProviderAccounts().find((x) => x.provider === 'openai' && x.state === 'connected')
    return a ? { linked: true, as: a.plan || a.label } : { linked: false }
  },
  customLinked: () => { const p = listModelProviders().find(p => !p.chatOnly); return { linked: !!p, name: p?.name } },
  openaiSignIn: () => signInChatGPT().accountId,
  openaiCancel: (id) => cancelProviderLogin(id),
  projectsRoot: () => getState().settings.projectsRoot,
  setProjectsRoot: (folder) =>
    void updateState((s) => {
      s.settings.projectsRoot = folder
      // EVANI AI's folder moves along if it was never made (first-time setup: nothing is there yet).
      const tess = s.projects.find((p) => isAssistant(p))
      if (tess && !fs.existsSync(tess.path)) tess.path = assistantProject(folder, path.join).path
    }),
  pickFolder: async (defaultPath) => {
    const r = await dialog.showOpenDialog(win!, { title: 'Where should your projects live?', defaultPath, properties: ['openDirectory', 'createDirectory'] })
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
  },
  claudeProgram: () => claudeProgram(),
  codexProgram: () => codexProgram(),
  forgetCodex: () => forgetCodexPath(),
  updater: {
    view: () => appUpdateState(),
    check: () => checkAppUpdateNow(),
    watch: watchAppUpdate,
    // The same flow as Restart & update (pause safely, install, reopen); nothing is running yet.
    install: async () => {
      await pauseControl.beginUpdate('now', false, { starter: 'app-updater' })
      const failed = pauseControl.pauseState().error
      if (failed) throw new Error(failed)
    }
  }
})
onEvaniSignedInChange(() => firstRunFactsChanged())
// "Install finds the AI command tools" (cliPathSetup.ts, docs/cli-path-setup.md): only at install time
// (the first start of a fresh install, and first-time setup's tools step), Claude Code and Codex found in
// their usual folders are made visible to new terminal windows, with a short note.
registerCliPathHandlers(handle, { firstRunCovers: () => firstRunUnderWay() })

// Evani.Link built in (linkAgent.ts, docs/evani-link-built-in.md): Evani.App starts the agent it carries, keeps it
// running (through Restart & update too) and shows it in Settings › Evani Plus › Evani.Link and screen share.
registerLinkAgentHandlers(handle)
// Its "Link my other PC" screen (linkPair.ts): Evani.App's own window only; the agent's token stays in this process.
registerLinkPairHandlers({ log: (l) => console.log(l) })
// "Sync with…" (projectSync.ts, docs/sync-with.md): a project's chat and jobs on several of the owner's PCs, over
// Evani.Link. Own window only; syncing waits for this process's own Windows box on both PCs. A project the other PC
// has and this one doesn't is made empty here, after that Yes, under a name a folder can have.
registerProjectSync(handle, {
  createProject: async (name) => {
    const safe = name.replace(/[\\/:*?"<>|]/g, '-').replace(/[. ]+$/, '').trim().slice(0, 80) || 'Synced project'
    const before = new Set(getState().projects.map((p) => p.id))
    const state = await createProject({ name: safe }, { select: false, from: 'sync' }).catch(() => createProject({ name: `${safe} (synced)` }, { select: false, from: 'sync' }))
    const made = state.projects.find((p) => !before.has(p.id))
    return made ? { id: made.id, name: made.name, folder: made.path } : null
  }
})
// A synced project's mail domains and their sign-ins go with it (SAFE-45, mailSync.ts).
registerMailSync()
// Moving a running job to the owner's other PC (docs/job-handoff.md): the Agenda's icon, over the same link.
registerJobHandoff(handle, { headless })
// Evani.commons saves into a project's repository: told if the last run cut one off, and every quit waits briefly for one in flight (REPO-16).
app.whenReady().then(() => startCommonsSavePoint(update.appendUpdateLog)).catch(() => {})
app.whenReady().then(() => startLinkAgent({ headless, log: (l) => console.log(l) })).catch(() => {})
app.whenReady().then(() => setTimeout(() => cliPathSetupAtInstall({ settingsExisted, firstRunUnderWay: firstRunUnderWay() }), 3000)).catch(() => {})

// ---- Threads (what the orchestrator's agents are doing) ----

handle('activity:resync', (id: string) => resyncActivity(String(id))) // the window's copy no longer fits an update: send it whole
handle('activity:get', (id: string) => activityForViews(id)) // Stage 5 S2: with the job record's views when they ride along (jobReaders.ts)
handle('activity:resolve', (id: string, runId: string, resolved: boolean) => setResolved(id, runId, resolved))
handle('activity:allow', (id: string, waitingId: string) => allowWaiting(id, waitingId))
handle('activity:dismiss', (id: string, waitingId: string) => dismissWaiting(id, waitingId))
// Where each finished thread stands (review, verified, committed...; see threadReview.ts)
handle('threads:reviews', (id: string) => getThreadReviews(findProject(id)))
handle('threads:mark', (id: string, agentId: string, mark: ThreadMark | null) => markThread(findProject(id), agentId, mark))
// Restore on an Archived thread (threadTidy.ts): back in the list, with its history.
handle('threads:restore', (id: string, agentId: string) => restoreArchivedThread(findProject(id).id, String(agentId)))
// The owner's own Archive click (the Threads tab): absolute, never refused (src/shared/ownerArchive.ts).
handle('threads:archivePrompt', async (id:string,key:string,restore:boolean) => setPromptArchived(findProject(id).id,String(key),await promptEngineer.getSentMessageViews(id),restore===true,true))
// "Running or stuck?" on a Threads row (threadCheckNow.ts): Check now only reads; Nudge / Restart reuse the repair desk.
handle('threads:checkNow', async (id: string, ids: string[]) => (await import('./threadCheckNow')).checkNow(findProject(id).id, (Array.isArray(ids) ? ids : []).map(String).slice(0, 50)))
handle('threads:nudge', async (id: string, agentId: string, kind: string) => (await import('./threadCheckNow')).nudgeThread(findProject(id).id, String(agentId), kind === 'restart' ? 'restart' : 'nudge'))
// A worker that ended early (workerResume.ts): Try again after three tries, or Stop it being picked back up.
handle('thread:tryAgain', (id: string, agentId: string) => resumeTryAgain(findProject(id).id, String(agentId)))
// The − / + on a thread's QQloop stage: that job's own round cap.
handle('qqloop:rounds', (id: string, agentId: string, cap: number) => setQQRounds(findProject(id).id, String(agentId), cap) ?? null)
// Retry on a prompt's blocked shared QQ review (Threads, Pending action): it starts again now.
handle('qqloop:retry', (id: string, key: string) => retryQQReview(findProject(id).id, String(key)))
handle('thread:stopResume', (id: string, agentId: string) => resumeStop(findProject(id).id, String(agentId)))
handle('projects:removeAllowed', (id: string, folderPath: string) => removeAllowedPath(id, folderPath))
// Settings › Safety, "API keys projects may use freely" › Remove (src/shared/keyFolderKeys.ts).
handle('projects:removeKeyUse', (id: string, key: { file?: string; field?: string }) => removeKeyUse(String(id), { file: String(key?.file ?? ''), field: String(key?.field ?? '') }))
// Settings › Safety, "Things you've allowed" (ask once: REPO-23, permissionRegister.ts): every project's grants, and Revoke.
const projectNameOf = (pid: string) => getState().projects.find((p) => p.id === pid)?.name
handle('permissions:list', () => {
  // The site permissions the owner's own word allowed (the AI account windows' microphone) show here from the start.
  ensureSiteDefaults()
  return registerViews(projectNameOf)
})
handle('permissions:revoke', (grantId: string) => {
  revokeGrant(String(grantId))
  return registerViews(projectNameOf)
})
onRegisterChanged(() => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('permissions:changed')
})
// Grants saved per key file, before keys were counted one by one, become the keys in those files.
app.whenReady().then(() => migrateKeyGrants())

// ---- Vibe prompt engineer (see promptEngineer.ts) ----
// Casual requests become a brief you confirm before the orchestrator starts.

promptEngineer.registerPromptEngineerIpc(handle)
registerSavedPlanIpc(handle) // the card's "Add to next steps" (savedPlan.ts)
// The chat's model picker and Settings > Refresh models (modelCatalog.ts).
registerModelCatalogIpc(handle, chat)
registerProviderModelSettings(handle)

// ---- Claude Code plugins (see plugins.ts): the MCP & plugins tab ----

registerPluginsIpc(handle)
registerMcpSharedIpc(handle)
registerMcpSignInIpc(handle)
// evani://mcp/install links (a partner's "Add to Evani.App"): one consent card, then MCP & plugins for every project (mcpInstallDesk.ts, TOOL-28).
registerMcpInstallLinks(handle)
// "/" in a message box lists what those two views show as on, plus Claude Code's commands (slashRegistry.ts; waits at most 1 s for the commands).
handle('slash:registry', async (projectId: string) => {
  const id = String(projectId ?? '')
  const commands = await Promise.race([chat.chatSlashCommands(id).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1000))])
  return slashRegistryFor(id, commands ?? [])
})

// ---- Next steps (see nextsteps.ts) ----

handle('nextsteps:get', (id: string) => nextSteps.getNextStepsView(findProject(id).id))
handle('nextsteps:review', (id: string) => nextSteps.reviewNextSteps(findProject(id).id, 'manual'))
handle('nextsteps:add', (id: string, input: { title: string; detail?: string; size?: StepSize; effort?: StepEffort; model?: NextStep['model'] }, images?: ImageAttachment[]) =>
  nextSteps.addStep(findProject(id).id, input, checkImages(images))
)
// `images`: the step's pictures as they are now (left out: unchanged).
handle('nextsteps:edit', (id: string, stepId: string, changes: Partial<Pick<NextStep, 'title' | 'detail' | 'size' | 'effort' | 'model'>>, images?: ImageAttachment[]) =>
  nextSteps.editStep(findProject(id).id, stepId, changes, images === undefined || images === null ? undefined : checkImages(images))
)
// A step's pictures (Edit shows them; Put in chat box takes them along).
handle('nextsteps:images', (id: string, stepId: string) => stepPictures(findProject(id).id, String(stepId)))
handle('nextsteps:status', (id: string, stepId: string, status: NextStep['status']) => nextSteps.setStepStatus(id, stepId, status))
handle('nextsteps:reorder', (id: string, ids: string[]) => nextSteps.reorderSteps(findProject(id).id, ids))
handle('nextsteps:sent', (id: string, stepId: string) => nextSteps.markSent(findProject(id).id, stepId))
handle('nextsteps:unsent', (id: string, stepId: string) => nextSteps.unmarkSent(findProject(id).id, stepId))
// Send on a step: it waits in its chat's line and goes when the chat is idle (stepSendQueue.ts).
handle('nextsteps:enqueue', (id: string, stepId: string) => enqueueStep(findProject(id).id, stepId))
handle('nextsteps:unqueue', (id: string, stepId: string) => unqueueStep(findProject(id).id, stepId))
// Start triggers: at a time, after threads, after other steps (stepTriggers.ts).
setupStepTriggers(handle)
// Burn mode (see burn.ts): the Next steps list one step at a time with spare usage; nothing committed.
burn.registerBurn(handle)

// ---- Schedules (see scheduler.ts and scheduleControl.ts) ----

setupSchedules(handle)

// ---- Viewer: models, textures, scenery and approvals (see viewer.ts) ----

viewer.registerViewer(handle)

// ---- Files ----

handle('files:list', (id: string, rel: string) => listDir(folder(id), rel))
handle('files:read', (id: string, rel: string) => readFile(folder(id), rel))
handle('files:write', (id: string, rel: string, content: string) => writeFile(folder(id), rel, content))
ipcMain.handle('files:watch', ownWindowOnly((event, id: string) => watchProject(event.sender, id, folder(id))))
registeredChannels.add('files:watch')

// ---- Transcripts (see transcript.ts) ----
// Opened by project and session/agent id, then referred to by the key it returns.

handle('transcript:sessions', (id: string) => transcripts.listProjectSessions(findProject(id)))
handle('transcript:workers', (id: string, sessionId: string) => transcripts.listWorkers(findProject(id), sessionId))
ipcMain.handle(
  'transcript:open',
  ownWindowOnly(async (event, id: string, ref: TranscriptRef) => {
    protectWebContents(event.sender) // its later updates are masked too
    return redactDeep(await transcripts.openTranscript(event.sender, findProject(id), ref))
  })
)
registeredChannels.add('transcript:open')
handle('transcript:entry', (key: string, index: number) => transcripts.getEntry(key, index))
// A screenshot a worker's tool got back with no file, for its thread view (checked PNG/JPEG/WebP, size-capped).
handle('transcript:image', (key: unknown, index: unknown, n: unknown) => transcripts.transcriptImage(key, index, n))
handle('transcript:search', (key: string, query: string) => transcripts.searchTranscript(key, query))
handle('transcript:close', (key: string) => transcripts.closeTranscript(key))
ipcMain.handle(
  'transcript:export',
  ownWindowOnly((event, key: string, options: TranscriptExportOptions) => transcripts.exportTranscript(BrowserWindow.fromWebContents(event.sender), key, options))
)
registeredChannels.add('transcript:export')
handle('transcript:reveal', (file: string) => transcripts.revealExport(file))

// ---- Restart & update (see update.ts and scripts/updater.mjs) ----

handle('update:status', () => update.getUpdateStatus())
handle('app:buildLabel', () => update.buildLabel())
handle('update:dismiss', (id: string) => update.dismissUpdateResult(id))
handle('update:readReport', (id: string) => update.readUpdateReport(id))
handle('update:openReport', (id: string) => update.openUpdateReport(id))
// Two PCs, one version (pcSync.ts, docs/two-pcs.md): the version stamp and the other PC's version in Settings › Updates.
handle('pcSync:view', () => pcSync.pcSyncView())
handle('pcSync:check', () => pcSync.checkPcSync({ manual: true }))
handle('pcSync:set', (on: boolean) => pcSync.setPcSync(on === true))
// "Save to GitHub, then restart & update" (shipPipelineCore.ts): does Restart & update send to GitHub first here, and
// which loose changes would be left out (read only).
handle('pcSync:shipPlan', () => pcSync.shipPlan())
app.whenReady().then(() => pcSync.startPcSync()).catch(() => {})
// The failure popup's "Send to Evani support" (supportReport.ts): only on its Send.
registerSupportReport(handle)
// Evani Workflow (docs/evani-workflow.md): the recipes and runs, the tools' desk, the Workflows tab.
startWorkflows()
setWorkflowNotice((projectId, text) => chat.postNotice(projectId, text, 'error'))
registerWorkflows(handle)
// Pausing work first (pause.ts): what's running, start (pause safely / when idle),
// cancel, and when something won't stop in time: force it, or keep waiting.
handle('update:workSummary', () => pauseControl.workSummary())
handle('update:pauseState', () => pauseControl.pauseState())
// The window's Restart & update button (or a voice request through the same call: `source` 'voice').
handle('update:begin', (mode: PauseMode, resumeWork: boolean, source?: unknown) => pauseControl.beginUpdate(mode, resumeWork, { starter: source === 'voice' ? 'voice' : 'window' }))
// Settings › Recover (recover.ts): not for the phone (remoteApiCore.ts doesn't list them).
handle('update:recoverInfo', () => recoverInfo())
handle('update:recover', () => pauseControl.beginRecover())
handle('update:cancel', () => pauseControl.cancelUpdate())
handle('update:force', () => pauseControl.forceUpdate())
handle('update:keepWaiting', () => pauseControl.keepWaiting())
// A project's Stop now in the pause window (redo after restart): never a publish or upload half-way.
handle('update:stopNow', (_e, projectId: string) => pauseControl.stopProjectNow(String(projectId)))
// The update is on hold (it failed): "Resume work anyway" carries on without it.
handle('update:resumeHeld', () => pauseControl.resumeHeldWork())
// Pausing an account's work near its plan limit, until it resets (usagePauseControl.ts).
handle('usagePause:list', () => usagePause.usagePauses())
handle('usagePause:resume', (account: string) => usagePause.resumeUsagePause(account))
handle('usagePause:keep', (account: string) => usagePause.keepUsagePaused(account))
// Pause all and quit: the same safe pause, then Evani.App closes; the next start resumes.
handle('update:beginQuit', (resumeWork: boolean) => pauseControl.beginQuit(resumeWork))
// After a restart: the window has opened the chats; pick up the paused work.
handle('update:resume', () => pauseControl.resumeAfterRestart())
// Is there anything to install? (updatePending.ts) The button shows only then.
handle('update:pending', () => getUpdatePending())
handle('update:checkPending', () => checkUpdatePending())
// Settings › Check for updates: an installed copy also asks the download site (appUpdate.ts).
handle('update:checkNow', async () => {
  if (app.isPackaged && !selfBuilt()) await checkAppUpdateNow()
  return checkUpdatePending()
})
// A Mac copy that can't update itself: open the new version's download (its address comes from the update feed).
handle('update:openDownload', () => openUpdateDownload())
// What's in this update (updateSummary.ts): the bullets, and the ones for the update that just happened.
// The plain list first (no call), then the plain-words summary; each within a time limit (updateSummaryFlowCore.ts).
handle('update:summaryQuick', () => updateSummary.quickUpdateSummaryView())
handle('update:summary', (opts?: { retry?: boolean }) => updateSummary.getUpdateSummary({ retry: !!opts?.retry }))
handle('update:summaryWork', () => updateSummary.workInProgressView())
// Finished work not in the installed build yet: the chat's "waiting for Restart & update" list (src/main/pendingWork.ts).
handle('pendingwork:list', () => pendingWork.listPendingWork())
handle('pendingwork:dismiss', (key: string) => pendingWork.dismissPendingWork(String(key)))
handle('update:installedSummary', () => updateSummary.installedSummary(update.getUpdateStatus().lastResult))
update.onBeforeUpdate(() => updateSummary.snapshotForUpdate())
// Updates without a pause (liveUpdate.ts): when only the window changed, it's
// rebuilt, checked and reloaded; every chat and agent keeps running. The pages
// drawn over the window hide for the reload; the reloaded window shows them again.
// The "Update now" notice at launch (startupGateCore.ts): what is up now (a window that
// opens while it is up asks), and the click. Clicking starts Restart & update's own
// flow and no AI session starts.
handle('startup:notice', () => startupGate.notice())
handle('startup:updateNow', () => startupGate.click())
handle('update:live', () => liveUpdate.startLiveUpdate())
handle('update:liveState', () => liveUpdate.liveUpdateState())
liveUpdate.onBeforeWindowReload(() => {
  browser.hideForReload()
  xWeb.hideForReload()
  evaniSite.hideForReload()
  evaniDev.hideForReload()
  appPanes.hideForReload()
})

// ---- Share to X (see xShare.ts) ----
// Your X account, media checks and posting (only after you click Post and
// confirm), plus drafts Claude writes with the x-share MCP server.

xShare.registerXShare(handle)
// Its X API sign-in and post links use each project's own X session (xWeb.ts), never your browser.
xShare.setXSessionWindows({ authorizeUrl: xWeb.X_OAUTH_AUTHORIZE_URL, authorize: xWeb.authorizeInProjectWindow, openPost: xWeb.openPost })
// Claude's Share to X drafts go into the project's X tab › Drafts list (no dialog pops up).
xShare.setXDraftImporter(xWeb.importShareDraft)
app.whenReady().then(() => xShare.startXDrafts())

// ---- Voice: "Hey Evani" (see voice.ts; listening runs in the window, off by default) ----
// Model downloads, model files for the speech worker, push-to-talk, the
// taskbar hint, routing a command to a project, and the command history.

voice.registerVoice(handle)

// EVANI AI's spoken voice (see tts.ts): the Kokoro download, and the speech process
// that turns her replies into audio for the window to play.
tts.registerTts(handle)

// ---- Design (see design.ts) ----
// The linked claude.ai/design design system, the local component library with
// live previews, and past /design-sync runs.

design.registerDesign(handle)

// ---- "Needs you" requests (see askUserCore.ts and askUserControl.ts) ----
// Questions threads and orchestrators ask you with ask_user: the list, your
// answer (sent back to whoever asked) and Dismiss. attention.ts adds the other
// things waiting on you (permission prompts, blocked writes, reports and
// replies that ask you something, missed scheduled runs) to the same list.

askUser.registerAskUser(handle)
registerArtifacts(handle) // "Open" on things agents made (artifactsControl.ts)
registerChatEmbeds(handle, () => (win && !win.isDestroyed() ? win : null)) // what the orchestrator shows inside its chat (show_in_chat, chatEmbeds.ts)
setupAttention()
setupOwnerWordIntake() // Stage 6 T4: the owner's own messages read for approvals (ownerWordIntake.ts; switch tools.ownerWord)
setOwnerWordJobRecord({ jobs: jobRecordsOf, record: recordJobEvent, later: jobRecordsLater }) // the owner's words on the job's timeline (owner.instruction)
registerCapabilitySessions() // Stage 6 T6: every session's tools sized to its model (capabilitySessions.ts; switch tools.capabilities)
setCapabilityJobRecord({ jobs: jobRecordsOf, record: recordJobEvent, later: jobRecordsLater }) // a start moved to a capable model, a hand-off, on the job's timeline
setPictureDescriber(describePictureWithModel) // a picture in words for a model that can't see (pictureWords.ts)
setupThreadTidy() // leftover threads tidied on close-off events (threadTidy.ts)
setupClosingArchive() // threads closed while a helper worked archive once it stops (closingArchive.ts)
setupThreadOverview() // the orchestrator's read-only list_threads and get_thread (threadOverview.ts)
setupJobShadow() // Stage 5 S0: one saved record per job, kept beside today's records and compared (jobShadow.ts; switch jobs.shadow)
setupJobReaders() // Stage 5 S2: every view reads one job record; it rides on each activity update (jobReaders.ts; switch jobs.readers)
// A project's thread list falling behind on disk, catching up, or loading an older copy at start: said in its chat
// (activity.ts). A save the drive held for 10 s or more goes in the health log (saveThreadCore.ts).
setRecordsNote((projectId, text, tone) => chat.postNotice(projectId, text, tone))
setRecordsChatOpen((projectId) => chat.chatStatus(projectId).open)
chat.onChatOpened((projectId) => {
  const text = takeOlderCopyNote(projectId)
  if (text) setTimeout(() => chat.postNotice(projectId, text, 'error'), 1500)
})
onSlowSave((file, ms) => healthLog('slow-save', { file: path.basename(file), ms, note: `The drive held a save of ${path.basename(file)} for ${Math.round(ms / 1000)} s; Evani.App kept working meanwhile.` }))
setTicketReader(transcripts.agentFirstText) // Stage 5 S3: an Agent helper's start ticket, read from its first message (activity.ts confirmTicket)
setupFileDesk() // Stage 5b C0: the shared record of every file and its change register, watch-only (fileDesk.ts; switch files.shadow)
linkFileDeskTab({ show: linkFileDeskView, nudge: nudgeFileActivity, watched: watchedFileTabs }) // Stage 5b C6: who has each file, on the Files tab (switch files.view)
setupPictureKeeper() // picture copies for a job are deleted when the job ends (pictureKeeper.ts)
setupThreadRepair() // Needs help goes to the orchestrator first, and its thread repair tools (threadRepair.ts)
setupThreadCheck() // "Check threads regularly": a no-model heartbeat while workers run (threadCheck.ts)
setupWorkerResume() // workers that ended early: stopped ones archived, failed ones picked back up (workerResume.ts)
setupJobWaits() // Stage 5 S1: every wait recorded with what it waits for; it carries on by itself when that arrives (jobWaits.ts; switch jobs.waits)
setupJobResume() // Stage 5 S4: paused or interrupted work picks up as the same job from its last checkpoint (jobResume.ts; switch jobs.resume)
setupJobEndings() // Stage 5 S5: Evani.App decides how each job ended from its record, whatever engine its report came from (jobEndings.ts; switch jobs.endings)
setupJobPlans() // Stage 5 S6: living plans on each job's timeline, shown on its row (jobPlans.ts; switch jobs.plans)
setupJobPhone() // Stage 5 S7: the phone draws the PC's own record, timeline and card decisions (jobPhone.ts; switch jobs.phone)
setJobPlanHandler(jobPlanCall) // the orchestrator's job_plan (jobPlanTool.ts), offered while jobs.plans is on
// A row's job timeline (ThreadsPanel.tsx JobTimeline). Registered on every start whatever the switch says, so the
// preload's call always has its handler (the updater's smoke test checks it); off and shadow it answers with no lines.
handle('jobs:timeline', (projectId: unknown, ref: unknown, all: unknown) => timelineFor(projectId, ref, all))
setupWeeklyReport() // Stage 5 S8: the weekly "how we'll know" report, counted from the job records each week (weeklyReport.ts; switch jobs.weekly)
// Settings' "How we'll know" card. Registered on every start whatever the switch says; off and shadow it answers with no report.
handle('jobs:weekly', () => weeklyForWindow())
keepWarm.startKeepWarm() // keep-warm pings, for projects that turned them on (keepWarm.ts)
startChatIdle() // idle project chats let their session go, the 2 used most recently stay warm (chatIdle.ts, SAFE-20)

// ---- "Send to <project>" (see handoffCore.ts and handoffControl.ts) ----
// An orchestrator's offer_handoff card: Send (your message and pictures go to
// that project's orchestrator, or into its message box) and Dismiss.

handoff.registerHandoff(handle)

// ---- Delivery cards (deliver_file, ASK-21; see deliveryCard.ts): "Open folder" shows the finished file in Explorer ----

registerDelivery(handle)

// ---- Dismiss on every card (cardDismiss.ts): the window's and the phone's one "close this card" call ----

registerCardDismiss(handle)

// ---- Research first (see research.ts): Prior art cards and the go-to sources ----

research.registerResearch(handle)
registerLessonMemory(handle) // per-project lessons (lessonMemory.ts): off unless switched on
// The task card's Research / QQ switches on a running task, after the owner's confirm (taskFlagToggle.ts).
registerTaskFlags(handle)

// ---- Project pets: each project's pet in the sidebar, Choose pet…, and Open folder (projectMascot.ts) ----

registerMascots(handle)
registerProjectGroups(handle, () => remoteForward('state:changed', []))
// Customize tabs (right-click a project) and request_tab's Show / Keep hidden card (tabAccess.ts)
registerTabAccess(handle)
registerTabCatalog(handle) // Settings › Tabs › Optional, and the one-time upgrade check (keeps a used X tab)
registerBrowserSites(handle)
// Custom tabs: user-made tabs in custom-tabs/, their sandboxed pages, bridge and custom_tab_* tools (customTabs.ts)
registerCustomTabs(handle)
// Disk clean-up: the tab, the screenshot clear-out and the "time to check" card (diskClean.ts)
// Per-PC output destination. Only the local folder chooser can supply a
// location. The renderer cannot send paths through settings:set.
const buildStorage = createBuildStorage({
  file: path.join(app.getPath('userData'), 'build-location.json'),
  projects: () => userProjects(getState().projects),
  protectedRoots: () => [
    app.getPath('userData'), path.dirname(process.execPath), keysFolder(),
    ...['.ssh', '.aws', '.codex', '.claude', '.config', '.gnupg'].map(n => path.join(app.getPath('home'), n))
  ]
})
if (!headless) installBuildStorage(buildStorage)
handle('disk:build-location', async (action: unknown) => {
  if (action === 'status') return buildStorage.status()
  if (headless || !win || win.isDestroyed()) throw new Error('Choose the build folder from the desktop app.')
  if (action === 'reset') return buildStorage.reset()
  if (action !== 'choose') throw new Error('Unknown build storage action.')
  const result = await dialog.showOpenDialog(win, { title: 'Choose where Evani should store reusable builds', properties: ['openDirectory', 'createDirectory'] })
  return result.canceled || !result.filePaths[0] ? buildStorage.status() : buildStorage.choose(result.filePaths[0])
})
registerDiskClean(handle, update.buildInfo()?.commit)
// Evani.Map: the project knowledge graph's desk for the evani_map tool, its tab and the notes beside Disk clean-up's list; its process starts on first need, not here (evaniMap.ts)
registerEvaniMap(handle)
// Evani.Map's "What is this?": a one-off plain-words answer about a group or a file, and the owner's "Look into it" (evaniMapWhat.ts)
registerEvaniMapWhat(handle)
// Antivirus: Windows Defender blocks against Evani.App's own files, and the Dev Drive offer (antivirusHealth.ts)
registerAntivirusHealth(handle)

// ---- Pause, Resume and Stop for a project's work, and removing what stopped work did (stopWork.ts) ----

workControls.registerWorkControls(handle)
// Switch the worker on a running job from its Threads row (workerSwitch.ts)
registerWorkerSwitch(handle)
// Workers on a usage account of their own: the account control in Threads, and their own sessions (workerAccount.ts)
registerWorkerAccount(handle)
if (!headless) app.whenReady().then(startWorkspaceCli).catch((e) => healthLog('workspace-runner', { error: (e as Error).message }))
registerCodexChat(handle)
// Codex workers' tools endpoint serves the project's shared Evani.App tools too (codexSharedTools.ts).
registerCodexSharedTools()
// The one tool list in the shadow (Stage 6 T0): each served tool list noted in logs/tools-shadow.jsonl, names only.
registerToolsShadowLog()
// Models of your own (a local or custom model provider): the model_provider_* tools and "Run this project on <your own model>" (modelProviders.ts)
registerModelProviders(handle)
const cloudConnections = createEvaniCloudConnections({
  dataDir: app.getPath('userData'),
  owner: () => evaniClient().signedInUserId(),
  ready: async () => { await evaniClient().localStatus() },
  status: () => evaniClient().cloudStatus(),
  updated: (update) => {
    noteEvaniWallet(update.status)
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('evaniCloud:updated', update)
  },
  job: (action, body, owner) => evaniClient().cloudJob(action, body, owner),
  mode: id => cloudModelMode(id, cloudModelToggles(getState().settings)),
  disabledEfforts: id => { const t = cloudModelToggles(getState().settings); return [...new Set([...t.offEfforts, ...(t.offModelEfforts?.[id] ?? [])])] },
  changed: () => refreshModelProviderList(),
  mask: tokens => setRedactionSecrets(tokens.flatMap(patternsFor), 'evani-cloud-proxy')
})
setEvaniCloudConnections(cloudConnections)
app.whenReady().then(() => {
  cloudConnections.startAutoUpdate()
  return cloudConnections.restore()
}).catch(() => {})
onEvaniSignedInChange(() => { void cloudConnections.reset().then(() => cloudConnections.restore()).catch(() => {}) })
app.on('before-quit', () => { void cloudConnections.close() })
handle('evaniCloud:connect', (modelId: string, useForNewProjects: boolean) => connectEvaniCloudModel(String(modelId), useForNewProjects === true))
// Each reading also counts today's Evani credit spend (evaniDailyCredits.ts); spentToday rides along for Settings.
handle('evaniCloud:status', async () => { const status = await evaniClient().cloudStatus(); noteEvaniWallet(status); return { ...status, spentToday: evaniSpentToday() } })
handle('evaniCloud:models', () => cloudConnections.management())
handle('evaniCloud:setMode', (modelId: string, mode: unknown) => cloudConnections.setMode(modelId, mode))
handle('evaniCloud:setEffort', (modelId: string, effort: string, enabled: boolean) => cloudConnections.setEffort(modelId, effort, enabled))
handle('evaniCloud:setActive', (modelId: string, active: boolean) => cloudConnections.setActive(modelId, active))
handle('evaniCloud:quote', (input: import('../shared/cloudPurchaseBoundary').AnyCloudQuoteRequest) => evaniClient().cloudQuote(input))
handle('evaniCloud:receipt', (orderId: string) => evaniClient().cloudPurchaseReceipt(orderId))
handle('evaniCloud:checkout', (quoteId: string, requestId: string) => openCloudCheckout(String(quoteId), String(requestId)))
// Local models and tools with a usage policy (LTX video clips), and Settings › Local models and tools (localGenerators.ts)
registerLocalGenerators(handle)
// generate_image: Claude threads ask ChatGPT for a picture (generateImageDesk.ts), no window calls of its own.
registerGenerateImage()
registerEgm()
// E.Mesh in the prompt engine (TOOL-46): the graphics cards the GPU guard found.
promptEngineer.setEmeshGpus(() => gpuStatus().cards.map((c) => ({ vendor: c.vendor, ...(c.memoryMb ? { memoryMb: c.memoryMb } : {}) })))
// The E.Mesh tab's service (emeshService.ts, TOOL-47): Settings › Tabs › E.Mesh's state, Install and folder.
registerEmeshService(handle)
registerGooglePictures()
registerCloudMediaRuntime()

// ---- App Studio (see appStudio.ts) ----
// Mobile app designs: the device-frame preview (each design's own dev server),
// voice/text edits with undo, and Android builds; Play uploads only after two confirmations.

appStudio.registerAppStudio(handle)

// Existing apps (see appStudioReview.ts): attach an app that's already in the
// project, review its live version against the changed one side by side
// (appStudioPanes.ts: isolated views), approve, then publish or build it with
// the project's own commands after two confirmations. The orchestrator's
// studio_review tool opens a review and shows a "Ready to review" card.

appReviews.registerReviews(handle)
// "Compare before & after" on a ready card (see visualReview.ts): a thread's own web-page changes side by side.
visualReview.registerVisualReview(handle)
appPanes.registerPanes(handle)
appPhones.registerPhones(handle) // the "Android phone (emulator)" device: two emulated phones
appReviews.setupReviews()
appPhones.setupPhones() // phones a crashed Evani.App left behind

// ---- Browser tab (see browser.ts) ----
// Any web page in its own locked-down session, drawn over the tab; mark it up
// (element, area, text) and send the notes and an annotated screenshot to the orchestrator.

browser.registerBrowser(handle, handleFrom)

// ---- X tab (see xWeb.ts) ----
// Each project's own X account through the X website, in an isolated page;
// a saved login Evani.App can sign in with; Claude's reads and drafts; your
// Approve / Edit / Reject (the only way anything is posted) and the activity log.

xWeb.registerXWeb(handle)
app.whenReady().then(() => xWeb.startXWeb())

// ---- Key vault (see keyVault.ts) ----
// API keys and other secrets, encrypted on this computer (Settings > Keys);
// each project gets the ones you choose as environment variables. Its channels
// answer this window only.

registerKeyVault()

// ---- Saved passwords (see passwordVault.ts) ----
// Website logins, encrypted on this computer (Settings > Passwords); the Browser
// tab offers to save a login you submit. Agents see sites and usernames only.

registerPasswordVault()

// ---- Account windows (see accountWebWindow.ts) ----
// Each AI account's own provider website in a window with its own remembered sign-in, opened from the
// AI Capacity panel; the vault's fill and save there happen only on the user's click in that window.

registerAccountWeb(handle)

// ---- Attach files (see attachPick.ts) ----
// The + picker shows every file; all but small pictures go by their path.

registerAttachPick(handle)

// ---- GitHub (see github.ts) ----
// The GitHub tab: one GitHub sign-in for Evani.App (token encrypted, never in
// the window), publishing a project and uploading its changes on your click.

registerGitHub()

// ---- Mail (see mail.ts) ----
// The Mail tab: each project's own email accounts (passwords encrypted, never
// in the window); mail is sent only from your click there.

registerEntitlement()
registerMail()

// ---- Evani Remote (see remote.ts, docs/remote.md) ----
// Settings > Evani Remote: pair a phone, approve and revoke devices. A paid
// feature, off by default; it listens on the private LAN address only.

registerRemote()

// ---- The safety net (Stage 2: docs/spec/update.md UPDATE-050…) ----
// The switches are read at start (a switched-on feature that crashed the last run in its first
// minutes switches itself off: featureFlags.ts). The hidden smoke test also runs the automatic
// checks a new version must pass (safetyGate.ts, rust-shell/safety/checks.json).

flagsInit()
if (smokeTest) {
  setSmokeGate(async (startDetail) =>
    (await import('./safetyGate')).runSafetyGate({
      win: () => win,
      notifyState: () => {
        if (win && !win.isDestroyed()) win.webContents.send('state:changed')
      },
      startDetail
    })
  )
}

// ---- Evani library (see evaniPlatform.ts) ----
// Settings > Evani library: sign-in (device key and tokens encrypted, never in
// the window), test upload of a folder, My items, the library and downloads.

registerEvaniPlatform()

// ---- Website tab (see evaniSite.ts) ----
// The Evani site in one page shared by every project; its Download, Fork and
// Save go through the harness after your yes, into the project on screen.

evaniSite.registerEvaniSite(handle)

// ---- Evani.dev tab (see evaniDev.ts) ----
// The live game engine in one page; its chat strip talks to the project's orchestrator.

evaniDev.registerEvaniDev(handle)
// ---- Evani Library (see evaniLibrary.ts) ----
// The library downloaded from evani.app into one copy shared by every project; checked a minute after start, every
// 30 minutes, on Open and on Refresh.
registerEvaniLibrary(handle)
app.whenReady().then(() => startEvaniLibrary()).catch(() => {})
// ---- Motion tab (see motion.ts) ----
motion.registerMotion(handle)

// ---- Evani.Collaborate (Labs; see collab.ts) ----
registerCollab(handle)

// ---- Evani.Live Stream tab (see liveStream.ts) ----
// The channels always exist (the updater's smoke test counts them); each answers only while the tab is installed.
liveStream.registerLive((channel, fn) => handle(channel, liveServices.guard(fn)))
// The phone stream deck for Evani.Live (streamDeck.ts): its state and changes go out on the window's channel, which Evani
// Remote forwards to connected phones; the tab's grid size and preview.
initStreamDeck({ send: (channel, ...args) => (win && !win.isDestroyed() ? win.webContents.send(channel, ...args) : remoteForward(channel, args)), paired: remoteDevicePaired })
registerStreamDeck((channel, fn) => handle(channel, liveServices.guard(fn)))

// "Approve Windows admin prompts for jobs" (adminPrompts.ts, SAFE-33): its own channels, from this window only.
setupAdminPrompts({ send: (channel) => { if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel) } })

// evani://item/<id> links from the website open that item in the Website tab (see evaniLink.ts).
evaniLink.setupEvaniLinks({ headless, window: () => win, show: () => showWindow() })
handle('evaniLink:ready', () => evaniLink.linkReady())

// ---- The taskbar shortcut (see shortcut.ts) ----

handle('shortcut:status', () => getShortcutStatus())
handle('shortcut:create', (desktop?: boolean) => createShortcut(!!desktop))

// ---- App lifecycle ----

// Claude ready at launch: start the orchestrator of the project you were last
// on, continuing its conversation, so a message typed straight away is
// received (anything sent before it's ready waits in the queue; chat.ts).
// Other projects start when you open them.
function startLaunchProject(): void {
  const project = pickLaunchProject(getState())
  if (!project) return
  chat.openChat(project).catch((e) => console.error(`[launch] couldn't start ${project.name}'s orchestrator: ${(e as Error).message}`))
}

// Web chats start with Evani.App, so claude.ai and the phone can reach them.
function startWebChats(): void {
  for (const web of webChats.webChats()) {
    chat.openChat(webChats.chatProject(web), web).catch((e) => console.error(`[launch] couldn't start web chat "${web.title}": ${(e as Error).message}`))
  }
}

// Launch: check whether an update is ready (in parallel with the rest of start-up) and, if it
// is, show "Update now" before anything starts an AI session (startupGateCore.ts, health.ts
// arms it). Not clicked in 5 seconds: it goes away and start-up goes on. Clicked: the
// usual pause-and-update flow, and no session starts. Test instances only with a made-up
// update (VIBEDECK_STARTUP_NOTICE_TEST=1 + VIBEDECK_STARTUP_NOTICE_FAKE), whose "update"
// writes a marker file instead of updating anything.
function beginStartupGate(): void {
  if (!startupNoticeEligible) return
  const fake = startupNoticeTest ? process.env.VIBEDECK_STARTUP_NOTICE_FAKE || 'available' : ''
  const tell = (channel: string, ...args: unknown[]) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, ...args)
  }
  // Test instances: stand-ins for what start-up launches, going through the same whenHealthy
  // as the real ones (scripts/startup-notice-check.mjs reads when each ran).
  const probe: { beganAt: number; shownAt: number; started: { name: string; at: number }[] } = { beganAt: Date.now(), shownAt: 0, started: [] }
  // The "reopened after closing unexpectedly" note goes once this launch's work has run a while
  // (a launch that ends sooner leaves it for the next one).
  const recovery = recoveryFile(path.join(app.getPath('userData'), 'update'))
  if (!fake) startupGate.whenOpen(() => setTimeout(() => clearRecovery(recovery), RECOVERY_CLEAR_MS).unref())
  if (startupNoticeTest) {
    ;(globalThis as { __startupGateProbe?: unknown }).__startupGateProbe = probe
    for (const name of ['orchestrator', 'web chats', 'worker resume', 'schedules']) whenHealthy(() => probe.started.push({ name, at: Date.now() }))
  }
  startupGate.begin({
    check: async () => {
      if (fake === 'error') throw new Error('made-up failure')
      if (fake === 'slow') return new Promise<boolean>(() => {}) // never answers: the timeout decides
      if (fake) return fake === 'available'
      // Work an earlier update paused is picked up first: a new pause would replace its plan.
      if (fs.existsSync(update.resumePlanFile())) return false
      // Reopened after closing unexpectedly: the interrupted work comes first (crashRestartCore.ts).
      const recovering = readRecovery(recovery)
      if (recovering) {
        update.appendUpdateLog(recoveryHoldLine(recovering))
        return false
      }
      return updateReadyAtLaunch({ unavailable: update.updateUnavailable, timeoutMs: STARTUP_CHECK_TIMEOUT_MS })
    },
    show: (notice) => {
      if (!win || win.isDestroyed()) return false
      probe.shownAt = Date.now()
      tell('startup:notice', notice)
      return true
    },
    hide: (why) => tell('startup:noticeGone', why),
    startUpdate: async () => {
      if (fake) {
        fs.writeFileSync(path.join(app.getPath('userData'), 'startup-notice-update.json'), JSON.stringify({ started: true, at: new Date().toISOString() }))
        return
      }
      // The same flow as Restart & update's confirm: pause safely, build, install, reopen.
      await pauseControl.beginUpdate('now', false, { starter: 'startup-notice' })
      const failed = pauseControl.pauseState().error
      if (failed) throw new Error(failed)
    },
    log: (line) => {
      console.log(line)
      update.appendUpdateLog(line)
    }
  })
}

app.whenReady().then(() => {
  // The key vault: no copies of file keys left from before, and what's masked set (keyVault.ts).
  initKeyVault()
  initPasswordVault() // saved passwords masked, and the agents' password tools set (passwordVault.ts)
  initGitHub() // the GitHub sign-in's token is masked too (github.ts)
  initMail() // and the Mail tab's passwords and sign-ins (mail.ts)
  // EVANI AI's orchestrator gets her cross-project tools; her folder is made if it's missing (assistant.ts).
  initAssistant()
  if (!headless) void ensureAssistantHome().catch((e) => console.error(`[assistant] couldn't make her folder: ${(e as Error).message}`))
  // The old Lobby's web chats move into Chats once, before any chat opens (copied and checked
  // first, nothing deleted, a backup kept; quickChatsCore.ts). Test instances never touch a projects folder.
  if (!headless) quickChats.moveLobbyIntoChats((line) => noteActivity(`[chats] ${line}`))
  // Light or dark, before the window opens (no flash of the other one).
  nativeTheme.themeSource = themeSourceOf(getState().settings.theme)
  // A small always-on health record, so a PC freeze can be pinned down (freezeWatch.ts).
  startFreezeWatch()
  // Stalls of the main process and the window, with what was running, quietly to the same log (lagWatch.ts).
  startLagWatch((sender) => appWindowSender(sender))
  // The graphics process failing again and again: the next start draws without the card (gpuGuard.ts).
  watchGpu((text) => noteActivity(text))
  // RTX acceleration for Blender Cycles renders: its tools in the data folder, one look at nvidia-smi (rtxRenderNow.ts).
  void setRtxNow({ dir: app.getPath('userData'), setting: rtxSettingOf(getState().settings) })
  // ...unless helpers' renders were saturating the card at the time (load, not a broken driver: gpuGuardCore.ts cardBusy).
  {
    const busy = cardBusyTracker()
    const gpuLabels = (v: QueueView): string[] => [
      ...v.running.filter((j) => j.gpu).map((j) => `${j.projectName ? `${j.projectName}: ` : ''}${j.label}`),
      ...(v.outside ?? []).filter((o) => o.gpu).map((o) => `${o.projectName ? `${o.projectName}: ` : ''}${o.label}`)
    ]
    onComputerQueue((v) => busy.see(gpuLabels(v), Date.now()))
    setGpuCardBusy(() => {
      busy.see(gpuLabels(computerQueueView()), Date.now())
      return busy.busy(Date.now())
    })
  }
  // Workers' cap and quiet priorities ("Keep my mouse and apps smooth", smoothDesktop.ts).
  setSmoothDesktop(smoothDesktopOn(getState().settings), (line) => noteActivity(line))
  // Empty console windows a project's background program left on the screen are hidden, never closed (strayConsole.ts, SAFE-16).
  if (!headless || process.env.EVANI_STRAY_CONSOLES === '1') setStrayConsoles(strayConsolesOn(getState().settings), (line) => noteActivity(line))
  // The merge line (MERGE-04, mergeLine.ts): the merge hook learns of it, and a line with branches waiting carries on
  // where it stopped. It does nothing in a headless test copy.
  try { startMergeLines() } catch (e) { console.error(`[merge line] not started: ${(e as Error).message}`) }
  // Claude Code sessions, and everything they start, end with Evani.App: a crash
  // or a hang ended in Task Manager can't leave them running (processJob.ts).
  // Test instances only with VIBEDECK_WORK_JOB=1.
  if (!headless || process.env.VIBEDECK_WORK_JOB === '1') {
    const custom = getState().settings.claudePath.trim()
    // ... and desktop control's Cua Driver (cuaDriver.ts), for the older helper.
    const names = ['claude.exe', 'cua-driver.exe', ...(/.exe$/i.test(custom) ? [path.basename(custom)] : [])]
    // evani-owner when it's there (procOwner.ts: sessions start inside its jobs);
    // otherwise the older helper, with a warning in the processes list.
    const owner = locateOwner({ appPath: app.getAppPath(), resourcesPath: app.isPackaged ? process.resourcesPath : undefined, dataDir: app.getPath('userData') })
    // Each session's row says which account it runs on: its email, else its name in Settings.
    setAccountNames((id) => accounts.accountEmail(id) || accounts.accountLabel(id))
    void startWorkJob({
      dataDir: app.getPath('userData'),
      names,
      owner: owner.launch,
      ownerMissing: owner.missing,
      log: (line) => noteActivity(line),
      // A session that ended: what it left running is stopped after a short wait,
      // except dev servers of pages open in the Browser tab or App Studio.
      keepUrls: () => [...openPageUrls(), ...paneUrls()]
    })
    // A helper that finished: what it left running on the helper host is shut down unless in use (SAFE-15).
    startHelperLeftovers()
  }
  createWindow()
  beginStartupGate()
  // An updater's quit request (quitRequest.ts); tray.ts must then let the window close.
  watchQuitRequests(markQuitting)
  // The Rust app, once after the switch-over: the web tabs' sign-ins from the Electron app (browserCookieImport.ts).
  startBrowserCookieImport()
  if (headless) {
    firstRunUpdaterDecided() // no download updater in a test copy
    return
  }
  void refreshShortcutIcons().catch((e) => console.error(`[shortcut] icon refresh failed: ${(e as Error).message}`)) // every shortcut of this app shows the Evani.App icon (shortcut.ts)
  // An installed copy: new versions come from the download site (appUpdate.ts),
  // offered through the same Restart & update button. (Not the Rust app built
  // from this repo: it updates from that folder, shellSelfBuild.ts.)
  if (app.isPackaged && !selfBuilt()) {
    usePackagedUpdates(appUpdatePending)
    void startAppUpdate({ headless, onChange: () => void checkUpdatePending() })
      .finally(firstRunUpdaterDecided)
      .catch((e) => console.error('[app-update] start failed:', e))
  } else {
    firstRunUpdaterDecided() // source / Rust-shell updates are already decided
  }
  // Watch Evani.App's own folder for changes to install (not in headless runs).
  startUpdatePending({ unavailable: update.updateUnavailable })
  onUpdatePendingChange(() => refreshTray())
  setupTray({
    window: () => win,
    updatePending: () => updatePendingNow(),
    readiness: (projectId) => chat.chatReadiness(projectId),
    restart: () => win && !win.isDestroyed() && win.webContents.send('app:openRestart'),
    pauseAndQuit: () => win && !win.isDestroyed() && win.webContents.send('app:openPauseAndQuit')
  })
  chat.onReadinessChange(() => refreshTray())
  // Helpers see which Claude accounts the chats found signed in or out (runModel.ts).
  chat.onReadinessChange((projectId, r) => noteChatReadiness(projectId, r))
  // Not in a version the updater is still checking (it might be rolled back).
  // A side-by-side copy (the Beta) starts nothing by itself (sideBySide.ts),
  // nor does a start from the recovery screen without the last session (safeStart.ts).
  if (isSafeStart()) noteActivity('Started without restoring the last session (from the recovery screen): nothing was reopened by itself')
  else if (!isSideBySide()) {
    whenHealthy(startLaunchProject)
    whenHealthy(startWebChats)
  }
})

// Someone started Evani.App again with this profile (e.g. the taskbar icon):
// show this window, also from the tray (that second start exits by itself;
// see health.ts).
app.on('second-instance', (_event, argv) => {
  if (headless) return
  if (!win || win.isDestroyed()) createWindow()
  showWindow()
  evaniLink.openLinkFromArgv(argv) // started by an evani:// link: open that item
})

// A test copy (headless) still takes evani://mcp/install links from a second start: its card shows in its hidden window (TOOL-28).
app.on('second-instance', (_event, argv) => {
  if (headless) evaniLink.openMcpInstallFromArgv(argv)
})

app.on('window-all-closed', () => app.quit())

app.on('before-quit', () => {
  // Really quitting (Quit, Restart & update, shutdown): the window closes, not hides.
  markQuitting()
  // Quitting in the middle of a pause: keep a resume plan (before the chats stop).
  pauseControl.saveResumePlanOnExit()
  stopWatchingQuitRequests()
  stopSchedules()
  stopStepTriggers()
  keepWarm.stopKeepWarm() // no more keep-warm pings (and one on its way is cancelled)
  chat.stopAllChats()
  stopQQAutoReview() // the shared QQ review's retry and look timers (qqAutoReviewCore.ts)
  quitWorkJob() // evani-owner stops every session it holds, then exits (procOwner.ts)
  liveUpdate.stopLiveUpdate() // a window update's build or test start
  stopWatching()
  stopUpdatePending()
  flushActivity()
  flushJobShadow() // the job records' indexes (every event is already saved: jobShadow.ts)
  flushFileDesk() // the file record's database closed (every change is already saved: fileDesk.ts)
  saveUsageHistory()
  flushProjectCosts()
  flushTimeSplit()
  accounts.stopAccountLogins()
  stopProviderLogins()
  xShare.stopXDrafts()
  stopMediaTools() // Share to X's ffmpeg, if a video is still converting
  xWeb.stopXWeb()
  evaniSite.stopEvaniSite() // the local test site, if Evani.App started it
  evaniDev.stopEvaniDev() // the engine's live server, if Evani.App started it
  motion.stopMotion() // the Motion tab's AI sessions, watchers and stage server
  void stopCollab() // Evani.Collaborate's links and its local port
  liveStream.stopLive() // the Live Stream tab's stream, helpers and AI sessions (every child by PID)
  browser.stopBrowser() // the browser host (it would also go when Evani.App does)
  void appStudio.stopAllStudio()
  void appReviews.stopAllReviews()
  appPhones.killPhonesNow() // App Studio's Android phones
  cleanupKeyFiles() // the copies of file keys sessions used (keyVault.ts)
  linkPairOnQuit() // a pairing still under way is cancelled (linkPair.ts)
  projectSyncOnQuit() // and project sync stops listening (projectSync.ts)
  mailSyncOnQuit() // and so does its mail (mailSync.ts)
  linkAgentOnQuit() // a real Quit stops the built-in Evani.Link; Restart & update leaves it running (linkAgent.ts)
  mergeLineOnQuit() // and the merge line's check: a real Quit ends it, Restart & update leaves it running (mergeLine.ts)
  emeshServiceOnQuit() // and an E.Mesh Evani.App started from its tab; one the owner started himself keeps running (emeshService.ts)
  // Last: the settings saved in the background (store.ts) are written now and waited for; later changes go straight to disk.
  flushState({ quitting: true })
})

// Ctrl+C in a terminal, or a stop signal: the same clean quit, sessions first.
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    quitWorkJob()
    app.quit()
  })
}

app.on('will-quit', () => {
  stopDesktopControl()
  closeArtifactServer()
  destroyTray()
})
