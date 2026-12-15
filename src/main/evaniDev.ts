// The Evani.dev tab (every project, right after Evani.app): the live game
// engine (Evani.Dev; its docs/LIVE_API.md is the contract) in ONE page shared by every
// project, with Evani.App's chat strip under it for the project on screen.
//
//   - The page: a WebContentsView drawn over the tab (like the Website tab), in
//     its own session (persist:evani-dev). contextIsolation, sandbox, no Node, no
//     downloads, no file:// or Evani.App asset requests, no camera, microphone,
//     location or devices. Evani.App's own channels refuse it (lockDown). It may
//     only show the engine's own address (localhost); links elsewhere do nothing.
//     The mouse lock only after your own click in it, as in the Browser tab, and
//     it always lets go: Esc, the window losing focus, a tab switch, an error, a
//     crash, minimising (the Browser tab's page script, browserLockGuard.ts).
//   - Hidden (another tab on screen), the page keeps running and answering agents'
//     live commands (until unused for a while, below), silent, and is told it's hidden; if Windows pauses it anyway
//     (window minimised or covered), commands say "paused (...)" at once
//     (shared/evaniDevHidden.ts).
//   - Its preload is the Browser tab's (browserGuest.ts): the mouse lock guard,
//     and the chat key and mouse button (browserDevKeys.ts), which only report
//     that you pressed them. No text ever comes from the page.
//   - Finding the engine: the folder in the tab's settings if one is set (a manual
//     override), else the project on screen when it is an Evani.Dev game project
//     (an evani.toml under an engine root with the live launcher), else any project
//     that is one, else C:\VibeArea\Evani.Dev (resolveEngine in evaniDevCore.ts).
//   - Loading: if the engine's address answers with this engine's /live/status, it
//     opens; else Evani.App starts the engine's live server (.vibedeck/dev-harness/
//     live.mjs in the engine root, with --game for a game's own project) in the
//     background, below normal priority, and stops it when Evani.App quits. When
//     it can't, the real reason and one fix; while the tab is on screen it keeps
//     looking (1 s growing to 30 s; starting the server again 20 s growing to 5 min
//     apart), so an engine that starts late, stops or restarts connects by itself.
//   - Only when needed (evaniDevIdleCore.ts): nothing starts the engine by itself (no auto-open
//     with a project); opening the tab or a worker's evani_dev_tab_status start: true does. Unused
//     for a while with the tab off screen, the page goes blank and the live server Evani.App started
//     stops (its own process tree, by PID); the next caller starts it again.
//   - The Live API handshake: /live/status's `protocol` ("evani-live/1") says which
//     version the engine speaks; a newer or older one gets a plain "update" message.
//   - The Look Lab (EvaniDevLab.tsx): the controls beside the game, through the
//     engine's control API with the dev token (evaniDevControl.ts, LIVE_API.md).
//   - Talking to the AI: the chat key (default `) or mouse button (default Mouse 4)
//     opens the strip under the game; what you type there goes to this project's
//     orchestrator through the queue, as the Browser tab's "Send to orchestrator"
//     does (at most one message every 2 s, 6 a minute). Its reply shows in the
//     strip, in the project's chat, and in the engine's own chat panel.
//   - Live updates (docs/evani-live-builds.md): the engine page swaps to each new
//     build in place itself (?live=1, the engine's live-session.js), but only once
//     Evani.App has started that build in a hidden copy (evaniDevShadow.ts) and seen
//     it start cleanly. Until then the page's gate (evaniDevLiveCore.ts) holds the
//     engine's build news; a broken build never reaches the visible game, and the
//     note says so with "Send to <project> to fix". Evani.App never reloads the page
//     after a build; one that can't be swapped in place shows a note with a Reload
//     button you press.
//   - Full screen (shared/evaniDevFullscreen.ts): F11 (in the tab or in the game) or
//     the toolbar's button: the window goes full screen and the tab's page slot covers
//     the whole window, so the game fills the screen; F11 again or Esc (with the mouse
//     free) puts the window and the layout back. It also ends by itself when the tab
//     leaves the screen, the page goes, or an error; each end frees the mouse.
//   - The engine's own chat panel (if you open it another way) talks to the
//     live server's relay; what you type there comes back here only as a draft
//     in the strip, sent only when you press Enter in Evani.App.

import { app, BrowserWindow, screen, session as sessions, WebContentsView, type Session, type WebContents } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { killTree } from './killTree'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GUEST_COMMAND, GUEST_EVENT, type GuestCommand, type PageBox } from '../shared/browser'
import { ASSET_SCHEME } from '../shared/viewer'
import { lockRequestAllowed, type LockReleaseWhy } from '../shared/realInput'
import { audible, syncAudio } from '../shared/hiddenAudio'
import { devProject, gamePause, hostScript, hostState, pausedMessage, pausedText, placePage, viewTargets, type PauseWhy, type TabProjects } from '../shared/evaniDevHidden'
import { FULLSCREEN_HINT, createDevFullscreen, isFullscreenAction, lockHeld, type FullscreenAction, type FullscreenWindow, type LeaveWhy } from '../shared/evaniDevFullscreen'
import {
  DEFAULT_DEV_SETTINGS,
  DEFAULT_ENGINE_FOLDER,
  DEV_EVENT,
  DEV_UPDATE,
  cleanTyped,
  createSendGate,
  devMessage,
  nextBuildIssue,
  type BuildIssue,
  devWorkerChoice,
  devWorkerOptions,
  findEngineProject,
  NO_ENGINE_PROJECT,
  sameFolder,
  sameFolderSetting,
  devWorkerLabel,
  parseDevSettings,
  sameEngine,
  compareLiveApi,
  liveApiMessage,
  liveApiOf,
  lookApprovalsNote,
  LIVE_API_LEGACY_NOTE,
  LIVE_API_SUPPORTED,
  type DevSettings,
  type DevState,
  type DevUiEvent,
  type DevView,
  type DevGames
} from '../shared/evaniDev'
import { nextShown, parseBounds, parseGuestEvent, parseProjectId, toViewBounds } from './browserCore'
import { headless, registeredChannels, untrustedSenders } from './health'
import { findProject, getState } from './store'
import * as chat from './chat'
import { queue } from './queueControl'
import { createDevChats, createEngineWatch, engineOfProject, relayHello, sessionStamp, engineLaunch, gameFromStatus, gameMismatch, isEvaniStatus, launchFailure, launcherFromStatus, launcherRefusal, settleAddress, HELD_FIX, type AddressStart, parseRelay, portOf, relayFromStatus, relayReply, resolveEngine, rootFromStatus, appDirFromStatus, foreignServer, bundledLaunch, sessionFileOf, isOutsideSource, outsideGamesOf, launcherTakesAppDir, bridgePlan, spareBridgeDir, BRIDGE_SOURCES, SPARE_BUILD_NOTE, LIVE_SCRIPT, type EngineTarget } from './evaniDevCore'
import { checkRequirements, dismissRequirements, dismissUpgrade, downloadedEngine, engineDataDir, enginePackStatus, enginePacks, setLocalEngine, onEnginePackChange, openRequirement, preparePack, requirementsOnFocus, requirementsState, retentionQuestion, retryEnginePack, runRetention, runUpgrade, setGameFolders, startEnginePack, stopEnginePack, upgradeState } from './enginePack'
import { RUNTIME_MISSING_LAUNCH, isRuntimeMissing, packProgressText, requirementsNeedCard, upgradeQuestion, type EngineAction } from '../shared/enginePack'
import { createLabClient, type LabClient } from './evaniDevControl'
import { EMPTY_LAB, LAB_UPDATE, isLabCommand, labErrorText, type LabReply, type LabState } from '../shared/evaniDevLab'
import type { ShowRequest } from './commonsLoadCore'
import type { LoadStage } from '../shared/loadingScreen'
import { MAX_DEV_IMAGES, SCREENSHOT_DIR, cleanDevImages, screenshotName, sendTag, type DevAsset, type DevAssetFocus } from '../shared/evaniDevAssets'
import { createAssetView, type AssetFail } from './evaniDevAssetsCore'
import type { ImageAttachment, Project } from '../shared/types'
import { checkingNote, createLiveGate, dropCall, failedText, gateScript, liveTargetOf, pageDropText, passedNote, pinFromStatus, releaseCall, type GateAction, type Pin } from './evaniDevLiveCore'
import { addPageScript, startShadow, type ShadowResult, type ShadowRun } from './evaniDevShadow'
import { devStatusTools, setDevStatusDesk } from './evaniDevStatusTool'
import { setShowGameDesk, showGameTools } from './evaniDevShowGameTool'
import { loadabilityOf, type Loadable } from './evaniDevShowGameCore'
import { hiddenTabsFor } from '../shared/projectTabs'
import { createIdleStop } from './evaniDevIdleCore'
import { createMaterials } from './evaniDevMaterials'
import { librarySynced } from './evaniLibrary'
import { panelPicture } from './evaniDevPicture'
import { cancelGamePublish, dismissGamePublish, gamePublishState, gamesOf, onGamePublishChange, startGamePublish } from './evaniDevPublish'
import { validGameName } from './evaniDevPublishCore'
import { kitLogPath, lastKitLog } from './kitReviewLogCore'
import { lookGuardEnded, lookGuardRelay, lookGuardStart, stopLookGuard } from './lookGuard'
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import { aiModeOf, createGameAi, gameContext, gameDirOf, listLayout, liveApiHeadings, nowLine, type AiPlace, type AiRun, type AiTurnLog, type GameAi } from './evaniDevAiCore'
import { accountName, ownSession } from './procOwner'
import { accountOf } from './accountDirs'
import { projectClaudeEnv } from './accounts'
import { pauseGate } from './pauseGateCore'
import { rosterFor, workerByName, workerPolicyOf, workerRunOf } from '../shared/workers'
import { GAME_SERVER_UPDATE, coiOf, loaderOf, foreignBackend, freeBackendPort, gameServer, gameServerView, ownBackend, portAnswers, refreshFinishedGames, setGameServerSink, setLiveStarter, type OwnBackend } from './gameServer'
import { gameHostName } from '../shared/gameServer'

const PARTITION = 'persist:evani-dev'
const DEFAULT_BOUNDS = { x: 0, y: 0, width: 1200, height: 860 }
const PROBE_MS = 2000
const START_WAIT_MS = 60_000

let win: BrowserWindow | null = null
let view: WebContentsView | null = null
let shown: string | null = null // the project whose Evani.dev tab is on screen
let opened: string | null = null // the project whose Evani.dev tab opened last (before its page is placed)
let wanted: PageBox | null = null
let state: DevState = 'idle'
let error: string | undefined
let fix: string | undefined
let action: DevView['action']
let errorKind: DevView['errorKind']
let tabOpen: string | null = null // the project whose Evani.dev tab is on screen (open() .. closed()): the watch runs only then
let workerFor: string | null = null // the project a worker started the engine for (evani_dev_tab_status start: true), no tab open
let engineApi: number | null | undefined // the Live API the engine said it speaks (null = not reported, undefined = not heard yet)
let lost = false // the engine went away while the page was up: reconnecting
let wentDown = false // ... and its address stopped answering meanwhile (it restarted)
let stamp: string | null = null // the live server's run (session file pid + start), to tell a restart
let engine: EngineTarget | null = null // the engine found for the tab (Auto or the settings)
let lab: LabClient | null = null // the Look Lab's control connection
let labState: LabState = EMPTY_LAB
let engineNote: string | undefined
let preparing: string | undefined // "Starting <game>…" while the launcher prepares the game (the panel's waiting line)
let settings: DevSettings = DEFAULT_DEV_SETTINGS
let server: ChildProcess | null = null
// The shared game server (gameServer.ts, docs/shared-game-server.md): each game's engine has its own port, so a
// switch of game keeps the other one loaded instead of stopping it. livePort: the port of the tab's game now
// (null: the tab's address); serverKey: the game Evani.App's own live server runs; pageName: the tab's game's
// address name on the shared server, when its page is shown through it.
let livePort: number | null = null
let serverKey: string | null = null
let pageName: string | null = null
// The Kill Dev-server button (evaniDevToolbar.ts): the owner stopped Evani.App's live server, so nothing
// starts it again (the tab opening, the watch) until Load, or a worker or the AI needs the engine.
let stoppedByUser = false
let killEpoch = 0 // a start that began before a kill drops its result
// The environment Load picked: only for the project it was picked in, on the same engine folder.
let gamePick: { projectId: string; root: string; game: string } | null = null
let serverLog = ''
let hardened = false
let locked = false
let lockEndedAt = 0 // when the game last let go of the mouse (an Esc that freed it doesn't also leave full screen)
// The game keeps running while its tab is hidden (shared/evaniDevHidden.ts); Windows can still pause it.
const KEEP_ALIVE = true
let pageHidden: boolean | null = null // what the page last said about its own visibility (null: not heard)
let hostSent = '' // what the page was last told (hostScript)
// The asset view (src/shared/evaniDevAssets.ts, docs/evani-dev-asset-view.md).
const assets = createAssetView({
  call: () => (lab && state === 'up' ? lab.call : null),
  onChange: () => emit()
})

const alive = (v: WebContentsView | null): v is WebContentsView => !!v && !v.webContents.isDestroyed()
// The material library (evaniDevMaterials.ts): opened only by the toolbar's button, shown in the
// game's place while open (the game's page hides meanwhile), fully unloaded by Close.
const materials = createMaterials({
  win: () => win,
  session: () => sessionOf(),
  box: () => (shown && wanted && win && !win.isDestroyed() ? toViewBounds(wanted, win.webContents.getZoomFactor()) : null),
  roots: () => [engine?.root ?? '', settings.folder, DEFAULT_ENGINE_FOLDER, downloadedEngine() ?? ''].filter(Boolean),
  changed: () => {
    applyBounds()
    emit()
  },
  lockDown: (wc) => {
    untrustedSenders.add(wc)
    for (const channel of registeredChannels) {
      wc.ipc.handle(channel, () => {
        throw new Error('Not available to web pages')
      })
    }
  },
  makeView: (webPreferences) => new WebContentsView({ webPreferences }),
  library: () => librarySynced(), // the one shared copy (evaniLibrary.ts), the same for every project
  headless
})

// Full screen (shared/evaniDevFullscreen.ts): the window's state is kept and put back.
const RELEASE_OF: Partial<Record<LeaveWhy, LockReleaseWhy>> = { tabSwitch: 'tabSwitch', closed: 'tabSwitch', error: 'error', crash: 'crash' }
// A test copy never changes its window (it stays off every screen): its full screen is only pretended.
let pretendFull = false
const fullWindow = (): FullscreenWindow | null =>
  !win || !headless
    ? win
    : { isDestroyed: () => !win || win.isDestroyed(), isFullScreen: () => pretendFull, isMaximized: () => false, getBounds: () => win?.getBounds() ?? DEFAULT_BOUNDS, setFullScreen: (on) => void (pretendFull = on), maximize: () => {} }
const full = createDevFullscreen({
  window: fullWindow,
  canEnter: () => !!shown && alive(view) && view.getVisible() && state === 'up',
  changed: (on, why) => {
    if (on) {
      sendGuest({ type: 'devHint', text: FULLSCREEN_HINT })
      // The keyboard goes to the game (F11 and Esc work there too).
      if (alive(view)) view.webContents.focus()
    } else {
      sendGuest({ type: 'devHint', text: null })
      unlock(RELEASE_OF[why as LeaveWhy] ?? 'escape')
    }
    emit()
  },
  later: (fn, ms) => void setTimeout(fn, ms)
})
let lastToggleAt = 0
function fullscreen(action: FullscreenAction, why: LeaveWhy = 'key'): void {
  if (action === 'leave') return void full.leave(why)
  const now = Date.now()
  if (now - lastToggleAt < 250) return // one press, one change (the app and the game both heard it)
  lastToggleAt = now
  if (action === 'enter') full.enter()
  else full.toggle(why)
}
const chats = createDevChats({ now: Date.now, newId: randomUUID })
const sendGate = createSendGate({ now: Date.now })
const draftGate = createSendGate({ now: Date.now, gapMs: 2000, perMinute: 10 })
const drafts = new Map<string, { text: string; at: number }>()
// A message that went to an orchestrator from the strip, waiting for its reply.
const awaiting = new Map<string, { text: string; sent: boolean }>()
// The strip's lines are one conversation: Evani.dev always talks to the orchestrator of the
// project whose folder is the engine folder, whichever project the tab is open in.
const CHAT_KEY = 'evani.dev'

// The engine's project: the one whose folder is the engine root (found, or set in the tab's
// settings), else the project the engine was found from. None = nothing is sent (the window says so).
function engineProject() {
  const projects = getState().projects
  const root = engine?.root ?? (settings.folder || DEFAULT_ENGINE_FOLDER)
  return findEngineProject(root, projects) ?? (engine?.projectId ? (projects.find((p) => p.id === engine?.projectId) ?? null) : null)
}

// Which engine the tab uses now, for the project on screen.
function findEngine(projectId: string | null) {
  const found = findEngineBase(projectId)
  if (found.ok && gamePick && projectId === gamePick.projectId && sameFolder(found.target.root, gamePick.root)) return { ok: true as const, target: { ...found.target, game: gamePick.game } }
  return found
}

function findEngineBase(projectId: string | null, o: { downloaded?: boolean } = {}) {
  return resolveEngine({
    setting: settings.folder,
    projectId,
    projects: getState().projects,
    defaultFolder: DEFAULT_ENGINE_FOLDER,
    exists: (f) => fs.existsSync(f),
    list: (dir) => {
      try {
        return fs.readdirSync(dir).slice(0, 200)
      } catch {
        return []
      }
    },
    read: (f) => {
      try {
        return fs.readFileSync(f, 'utf8').slice(0, 200_000)
      } catch {
        return null
      }
    },
    // The engine installed with Evani.App (docs/evani-engine-in-app.md): after the owner's own checkout.
    packs: enginePacks(),
    // Last: the copy fetched from the engine's public source (docs/evani-engine-from-github.md).
    downloaded: o.downloaded === false ? null : downloadedEngine()
  })
}

const sameTarget = (a: EngineTarget | null, b: EngineTarget | null) => !!a && !!b && sameFolder(a.root, b.root) && a.game === b.game && (a.appDir ?? '') === (b.appDir ?? '')
// The live session file of the engine the tab uses (a bundled engine's is in the state folder).
const sessionFile = (t: Pick<EngineTarget, 'root' | 'via'> & { appDir?: string }) => sessionFileOf(t, engineDataDir())
// With several engines (the shared game server keeps another game loaded), each has its own session file per
// port (Evani.Dev's LIVE_API.md 2.6; a bundled engine's is given with --session): the tab reads its own port's.
// A game kept outside an engine source folder always gets the tab's own one per port (given with --session).
function sessionPath(t: Pick<EngineTarget, 'root' | 'via'> & { appDir?: string }, port = livePort ?? basePort()): string {
  const base = sessionFile(t)
  const perPort = path.join(path.dirname(base), 'sessions', `${port}.json`)
  if (isOutsideSource(t)) return perPort
  if (t.via === 'bundled') return port === basePort() ? base : perPort
  return fs.existsSync(perPort) ? perPort : base
}

export function setEvaniDevUi(window: BrowserWindow): void {
  win = window
  window.on('resize', () => win === window && applyBounds())
  window.on('minimize', () => {
    unlock('minimise')
    if (win === window) applyBounds() // the game goes quiet (applyBounds: its sound)
  })
  window.on('restore', () => win === window && applyBounds())
  window.on('show', () => win === window && applyBounds())
  window.on('hide', () => win === window && applyBounds())
  window.on('blur', () => locked && unlock('blur'))
  // Back from installing the build tools (the requirements card): check again, never on a timer.
  window.on('focus', () => requirementsOnFocus())
  window.on('closed', () => {
    if (win !== window) return
    materials.windowClosed()
    full.leave('window')
    win = null
    view = null
    shown = null
    wanted = null
  })
}

// ---- What the window sees ----

function targetInfo(): DevView['target'] {
  const t = engineProject()
  return t ? { name: t.name, options: devWorkerOptions(t) } : null
}

// Who the tab is about now (shared/evaniDevHidden.ts devProject): never a project whose tab has gone.
const tabProjects = (): TabProjects => ({ shown, wanted: !!wanted, tabOpen, opened })

export function devView(projectId: string | null = devProject(tabProjects())): DevView {
  const draft = projectId ? drafts.get(projectId) : undefined
  const ai = aiView()
  const direct = ai.mode === 'direct'
  // Direct: the AI's own conversation (with any orchestrator lines from the build-fix buttons, in time order).
  const orchestratorLines = chats.of(projectId ? CHAT_KEY : null)
  const chatLines = direct && projectId ? [...orchestratorLines, ...(gameAi?.lines ?? [])].sort((a, b) => a.at - b.at).slice(-40) : orchestratorLines
  return {
    state,
    ...(error ? { error } : {}),
    ...(error && fix ? { fix } : {}),
    ...(error && action ? { action } : {}),
    ...(error && errorKind ? { errorKind } : {}),
    ...(engineApi !== undefined ? { liveApi: { app: [...LIVE_API_SUPPORTED], engine: engineApi, ...(engineApi === null ? { note: LIVE_API_LEGACY_NOTE } : {}) } } : {}),
    ...(lookNote ? { lookGuard: lookNote } : {}),
    url: settings.url,
    ...(engineNote ? { engineNote } : {}),
    ...(preparing ? { preparing } : {}),
    started: !!server,
    ...(stoppedByUser && state === 'idle' ? { stopped: true } : {}),
    engine: engine ? { root: engine.root, game: engine.game, via: engine.via, ...(engine.pack ? { version: engine.pack.version } : {}) } : null,
    ...engineInstallView(),
    projectId,
    chat: chatLines,
    buildIssue,
    waiting: !!projectId && (awaiting.size > 0 || (direct && !!gameAi?.busy)),
    target: targetInfo(),
    ...(draft ? { draft } : {}),
    assets: assets.support(),
    focus: assets.focus(),
    fullscreen: full.on,
    materials: materials.view(),
    ...publishView(projectId),
    ai
  }
}

// The engine installed with Evani.App (enginePack.ts): its first-start progress, the requirements
// card, the upgrade offer and the retention question, for the tab.
function engineInstallView(): Pick<DevView, 'enginePack' | 'requirements' | 'upgrade' | 'retention'> {
  const pack = enginePackStatus()
  const req = requirementsState()
  const up = upgradeState()
  const ask = retentionQuestion()
  const bundled = engine?.via === 'bundled'
  return {
    ...(pack.phase !== 'none' && pack.phase !== 'ready' ? { enginePack: { ...pack, text: packProgressText(pack) ?? '' } } : {}),
    ...(bundled && req.view && requirementsNeedCard(req.view) && !req.dismissed ? { requirements: req.view } : {}),
    ...(engine?.upgrade || up ? { upgrade: { offer: engine?.upgrade ?? (up ? { game: path.basename(up.appDir), appDir: up.appDir, from: up.from, to: up.to } : null), run: up } } : {}),
    ...(ask ? { retention: { packs: ask.packs.filter((p) => !p.live).map((p) => ({ version: p.version, games: p.games.length, bytes: p.bytes })) } } : {})
  }
}

// The tab's engine buttons (EvaniDevPanel.tsx): Check again / Install build tools / Not now on the
// requirements card, See the change / Upgrade / Not now on the upgrade offer, Try again on a failed placement.
async function engineAction(rawAction: unknown, arg: unknown): Promise<DevView> {
  const act = String(rawAction ?? '') as EngineAction
  const projectId = devProject(tabProjects())
  if (act === 'reqcheck') await checkRequirements(engine?.pack?.dir ?? null)
  else if (act === 'reqopen') await openRequirement(String(arg ?? ''))
  else if (act === 'reqdismiss') dismissRequirements()
  else if (act === 'upgrade-dry' || act === 'upgrade') {
    const offer = engine?.upgrade ?? (upgradeState() ? { appDir: upgradeState()!.appDir, from: upgradeState()!.from, to: upgradeState()!.to } : null)
    if (offer) {
      await runUpgrade({ appDir: offer.appDir, from: offer.from, to: offer.to, dry: act === 'upgrade-dry' })
      if (act === 'upgrade' && upgradeState()?.state === 'done') {
        dismissUpgrade()
        await check({ reload: true })
      }
    }
  } else if (act === 'upgrade-dismiss') dismissUpgrade()
  else if (act === 'retention-check') await runRetention()
  else if (act === 'pack-retry') {
    await retryEnginePack()
    await check()
  }
  emit()
  return devView(projectId)
}

// The Publish build shows (with Stop and its result) only in tabs on the same engine folder;
// elsewhere a running one is one quiet line.
function publishView(projectId: string | null): Pick<DevView, 'publish' | 'publishBusy'> {
  const p = gamePublishState()
  if (!p) return {}
  if (onPublishEngine(projectId, p.root)) return { publish: p }
  return p.state === 'running' ? { publishBusy: `A build for another project (${p.game}${p.projectName ? ` in ${p.projectName}` : ''}) is running right now.` } : {}
}
function onPublishEngine(projectId: string | null, root: string): boolean {
  const found = findEngine(projectId)
  return found.ok && sameFolder(found.target.root, root)
}

let emitTimer: NodeJS.Timeout | null = null
function emit(): void {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    if (!win || win.isDestroyed()) return
    // Each project's panel takes only its own: every one that may be on screen gets a copy.
    const ids = viewTargets(tabProjects())
    if (!ids.length) return win.webContents.send(DEV_UPDATE, devView(null))
    for (const id of ids) win.webContents.send(DEV_UPDATE, devView(id))
  }, 30)
}

function tell(event: DevUiEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send(DEV_EVENT, shown, event)
}

function setState(next: DevState, why?: string, fixIt?: string, extra: { action?: DevView['action']; kind?: DevView['errorKind'] } = {}): void {
  state = next
  error = next === 'error' ? why : undefined
  fix = next === 'error' ? fixIt : undefined
  action = next === 'error' ? extra.action : undefined
  errorKind = next === 'error' ? extra.kind : undefined
  if (next !== 'up') lost = false
  if (next !== 'up' && full.on) full.leave(next === 'error' ? 'error' : 'closed')
  applyBounds()
  emit()
  syncWatch()
  // Running (or our live server is): the idle stop counts from here (evaniDevIdleCore.ts).
  idle.running(next !== 'idle' || !!server)
}

// ---- The Look Lab's connection (evaniDevControl.ts) ----

let labTimer: NodeJS.Timeout | null = null
let labHead: number | null = null // the live game's history head last seen (a change = in use)
function emitLab(): void {
  if (labTimer) return
  labTimer = setTimeout(() => {
    labTimer = null
    if (win && !win.isDestroyed()) win.webContents.send(LAB_UPDATE, labState)
  }, 16)
}

function startLab(root: string): void {
  const port = livePort ?? portOf(settings.url)
  if (!port) return
  if (lab) return
  const client = createLabClient({
    root,
    port,
    readSession: () => {
      try {
        return fs.readFileSync(sessionPath(engine ?? { root, via: 'project' }), 'utf8')
      } catch {
        return null
      }
    },
    onState: (s) => {
      if (lab !== client) return
      // A new history head: someone changed the live game (a worker's live tools, the Look Lab): in use.
      const head = s.history?.head
      if (typeof head === 'number' && labHead !== null && head !== labHead) idle.use()
      if (typeof head === 'number') labHead = head
      labState = s
      emitLab()
    },
    // Paused by Windows: commands get "paused (...)" at once instead of a timeout.
    paused: () => {
      const why = pauseNow()
      return why ? pausedMessage(why) : null
    },
    log: (line) => console.log(line)
  })
  lab = client
  client.start()
}

function stopLab(): void {
  const client = lab
  lab = null
  labHead = null
  client?.stop()
  labState = EMPTY_LAB
  emitLab()
  // Another engine, game or run: ask its asset view again; nothing is focused there.
  assets.reset()
}

// The window's commands, checked: a known command, plain JSON params, a short note.
async function labCall(rawCmd: unknown, rawParams: unknown, rawOpts: unknown): Promise<LabReply> {
  if (!isLabCommand(rawCmd)) return { ok: false, error: { code: 'bad_request', message: 'Not a command the tab may send.' } }
  if (!lab) return { ok: false, error: { code: 'not_connected', message: 'The tab isn’t connected to the live server yet.' } }
  const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? (rawParams as Record<string, unknown>) : {}
  if (JSON.stringify(params).length > 1_000_000) return { ok: false, error: { code: 'bad_request', message: 'That change is too big to send.' } }
  const o = rawOpts && typeof rawOpts === 'object' ? (rawOpts as Record<string, unknown>) : {}
  const opts = { ...(typeof o.note === 'string' ? { note: o.note.slice(0, 500) } : {}), ...(typeof o.telemetry_ms === 'number' ? { telemetry_ms: o.telemetry_ms } : {}) }
  const r = await lab.call(rawCmd, params, opts)
  // A bake that wrote files: the tab shows the CHANGES.md it made (read here, only inside the engine root).
  if (rawCmd === 'bake.export' && r.ok && engine && typeof r.result?.changes_md === 'string') {
    const text = readInRoot(engine.root, r.result.changes_md)
    if (text !== null) r.result.changes_md_text = text
  }
  return r
}

function readInRoot(root: string, rel: string): string | null {
  if (!/^[A-Za-z0-9_./-]{1,300}$/.test(rel) || rel.split('/').includes('..')) return null
  const file = path.resolve(root, rel)
  if (!file.startsWith(path.resolve(root) + path.sep)) return null
  try {
    return fs.readFileSync(file, 'utf8').slice(0, 200_000)
  } catch {
    return null
  }
}

// ---- The session and the page ----

function sessionOf(): Session {
  const ses = sessions.fromPartition(PARTITION)
  if (hardened) return ses
  hardened = true
  ses.setSpellCheckerEnabled(false)
  // Only the clipboard's write and the mouse lock (after your own click in the page).
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    if (permission === 'clipboard-sanitized-write') return callback(true)
    callback(permission === 'pointerLock' && lockAllowedNow(wc))
  })
  ses.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write' || permission === 'pointerLock')
  ses.setDevicePermissionHandler(() => false)
  ses.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }))
  ses.on('select-hid-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  ses.on('select-serial-port', (event, _ports, _wc, callback) => {
    event.preventDefault()
    callback('')
  })
  ses.on('select-usb-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  const refuse = () => new Response('Not available in Evani.App’s Evani.dev tab', { status: 403, headers: { 'content-type': 'text/plain' } })
  ses.protocol.handle('file', refuse)
  ses.protocol.handle(ASSET_SCHEME, refuse)
  ses.on('will-download', (event) => event.preventDefault())
  return ses
}

// May the page lock the mouse now? Your own click: Evani.App's window and the
// page have focus and your real pointer is over the page. Never in a test copy.
function lockAllowedNow(wc: WebContents): boolean {
  if (!win || win.isDestroyed() || !alive(view) || wc !== view.webContents) return false
  let cursorInside = false
  try {
    const content = win.getContentBounds()
    const b = view.getBounds()
    const p = screen.getCursorScreenPoint() // only reads where it is
    const x = p.x - content.x - b.x
    const y = p.y - content.y - b.y
    cursorInside = view.getVisible() && x >= 0 && y >= 0 && x < b.width && y < b.height
  } catch {
    cursorInside = false
  }
  return lockRequestAllowed({ permission: 'pointerLock', headless, windowFocused: win.isFocused(), pageFocused: wc.isFocused(), cursorInside })
}

function ensureView(): WebContentsView {
  if (alive(view)) return view
  if (!win || win.isDestroyed()) throw new Error('Evani.App’s window isn’t open.')
  const v = new WebContentsView({
    webPreferences: {
      session: sessionOf(),
      preload: path.join(__dirname, '../preload/browserGuest.js'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      safeDialogs: true,
      autoplayPolicy: 'document-user-activation-required',
      // Hidden, it keeps running and answering agents' live commands, silent (applyBounds).
      backgroundThrottling: !KEEP_ALIVE
    }
  })
  v.setBackgroundColor('#000000')
  v.setVisible(false)
  v.setBounds(DEFAULT_BOUNDS)
  syncAudio(v.webContents, false) // silent until it's shown (applyBounds)
  // The Rust app's explicit opt-in: hidden, the page is parked off the window and runs on (wv2.rs).
  v.webContents.setBackgroundThrottling(!KEEP_ALIVE)
  win.contentView.addChildView(v)
  view = v
  wire(v.webContents)
  return v
}

function sendGuest(command: GuestCommand): void {
  if (alive(view)) view.webContents.send(GUEST_COMMAND, command)
}

function unlock(why: LockReleaseWhy): void {
  if (!alive(view)) return
  sendGuest({ type: 'unlock', why })
  if (locked) view.webContents.executeJavaScript('document.pointerLockElement && document.exitPointerLock()', true).catch(() => {})
}

const keysConfig = () => ({ hotkey: settings.hotkey, mouseButton: settings.mouseButton })

function wire(wc: WebContents): void {
  // Evani.App's own channels refuse the page; no <webview>; no other pages, windows or frames.
  untrustedSenders.add(wc)
  for (const channel of registeredChannels) {
    wc.ipc.handle(channel, () => {
      throw new Error('Not available to web pages')
    })
  }
  wc.on('will-attach-webview', (event) => event.preventDefault())
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (event) => {
    if (!isEnginePage(event.url)) event.preventDefault()
  })
  wc.on('will-redirect', (event) => {
    if (!isEnginePage(event.url)) event.preventDefault()
  })
  wc.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !isEnginePage(event.url) && !event.url.startsWith('about:')) event.preventDefault()
  })
  wc.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault()
    callback('')
  })
  // The page script (browserGuest.ts): the mouse lock and the chat key. Its top page only.
  wc.ipc.on(GUEST_EVENT, (event, raw) => {
    const frame = event.senderFrame
    if (!frame || frame.processId !== wc.mainFrame.processId || frame.routingId !== wc.mainFrame.routingId) return
    const message = parseGuestEvent(raw)
    if (!message) return
    if (message.type === 'lock') {
      if (locked && !message.on) lockEndedAt = Date.now()
      locked = message.on
    } else if (message.type === 'devHotkey') onHotkey(message.via)
    else if (message.type === 'devKey') onFullscreenKey(message.key, message.locked)
    else if (message.type === 'pageVisibility') {
      pageHidden = message.hidden
      tellHost()
    }
  })
  // The page script starts fresh with each document: tell it the keys (and the page whether its tab shows).
  wc.on('dom-ready', () => {
    sendGuest({ type: 'devKeys', config: keysConfig() })
    hostSent = ''
    tellHost()
    // Not the blank page loaded before the gate goes on (addPageScript).
    if ((state === 'loading' || state === 'error') && isEnginePage(wc.getURL())) setState('up')
  })
  wc.on('did-fail-load', (_event, code, desc, _url, isMainFrame) => {
    // -3: a load stopped by another (not a failure).
    if (isMainFrame && code !== -3) setState('error', `The engine page didn’t load (${desc || `error ${code}`}). Is the engine’s dev server running?`)
  })
  wc.on('render-process-gone', () => {
    full.leave('crash')
    locked = false
    pageHidden = null
    setState('error', 'The engine page stopped working. Try again to reload it.')
  })
  // Esc always frees the mouse (the page can't keep it).
  wc.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') unlock('escape')
  })
  // An error in the page's own script frees the mouse: a game that broke while holding it may never let go.
  wc.on('console-message', (details) => {
    if (locked && details.level === 'error' && /^Uncaught\b/.test(details.message)) unlock('error')
  })
  wc.on('did-start-loading', emit)
  wc.on('did-stop-loading', emit)
  // A fresh page load starts on the whole game (the engine forgets the asset view on a load).
  wc.on('did-navigate', () => assets.pageLoaded())
}

function onHotkey(via: 'key' | 'mouse'): void {
  if (!shown || !alive(view) || !view.getVisible()) return
  unlock('escape')
  // The keyboard goes to Evani.App's chat box (the window), not the game.
  if (win && !win.isDestroyed()) win.webContents.focus()
  tell({ type: 'hotkey', via })
}

// F11 or Esc in the game (browserDevKeys.ts): F11 toggles full screen, Esc leaves it unless the game holds the mouse.
function onFullscreenKey(key: 'F11' | 'Escape', pageLocked: boolean): void {
  if (!shown || !alive(view) || !view.getVisible()) return
  if (key === 'F11') return fullscreen('toggle', 'key')
  if (full.on && !lockHeld({ pageLocked, mainLocked: locked, lockEndedAt, now: Date.now() })) fullscreen('leave', 'escape')
}

function applyBounds(): void {
  materials.place() // the material library, when open, in the game's place
  if (!win || win.isDestroyed() || !alive(view)) {
    if (full.on) full.leave('closed')
    return
  }
  const place = placePage({ shown, wanted: !!wanted, up: state === 'up', hasPage: !!view.webContents.getURL(), keepAlive: KEEP_ALIVE, window: win, headless })
  // While the material library is opening or open, the game's page steps aside (it keeps running, hidden).
  const bounds = place.placed && wanted && !materials.on() ? toViewBounds(wanted, win.webContents.getZoomFactor()) : null
  // The game left the screen (another tab, a reload, the page went): full screen ends with it.
  if (!bounds && full.on) full.leave('tabSwitch')
  if (bounds) view.setBounds(bounds)
  if (!bounds && view.getVisible()) unlock('tabSwitch')
  view.setVisible(!!bounds)
  // The game is heard only while its tab is showing and the window is up (shared/hiddenAudio.ts).
  syncAudio(view.webContents, audible({ shown: !!bounds, window: win, headless }))
  tellHost()
}

// Is the game paused now (null: it runs and answers)? Hidden, it keeps running (KEEP_ALIVE);
// only Windows can pause it, and the page says so itself (shared/evaniDevHidden.ts).
function pauseNow(): PauseWhy | null {
  if (!alive(view)) return null
  return gamePause({ shown: view.getVisible(), keepAlive: KEEP_ALIVE, pageHidden, window: win, headless })
}

// Tells the page whether its tab shows and whether it's paused (window.__evaniHost, the
// 'evani-host' event), so the engine can draw less while hidden. Only when it changes.
function tellHost(): void {
  if (!alive(view) || !view.webContents.getURL()) return
  const script = hostScript(hostState(view.getVisible(), pauseNow()))
  if (script === hostSent) return
  hostSent = script
  void view.webContents.executeJavaScript(script, false).catch(() => {})
}

export function hideForReload(): void {
  shown = null
  wanted = null
  applyBounds()
}

export function setBounds(rawProjectId: unknown, raw: unknown): void {
  const projectId = parseProjectId(rawProjectId)
  if (!projectId) return
  const next = nextShown({ shown, wanted }, projectId, parseBounds(raw))
  if (next.shown === shown && next.wanted === wanted) return
  ;({ shown, wanted } = next)
  applyBounds()
  emit()
}

// ---- Is the engine up? ----

// The tab's engine for the game it shows: its own port (livePort), else the tab's address.
const basePort = () => portOf(settings.url) ?? 8096
function withPort(url: string, port: number): string {
  try {
    const u = new URL(url)
    u.port = String(port)
    return u.toString()
  } catch {
    return url
  }
}
const engineUrl = () => withPort(settings.url, livePort ?? basePort())
const origin = () => new URL(engineUrl()).origin
const pathQuery = (url: string) => {
  try {
    const u = new URL(url)
    return `${u.pathname}${u.search}`
  } catch {
    return '/'
  }
}
// What the page loads: the game's own address on the shared server (http://<game>.localhost:8094/?live=1) when it
// is up, else the engine's address itself. Evani.App's own calls (status, Look Lab, relay) always go straight there.
const pageUrl = () => (pageName && gameServer.up ? gameServer.urlOf(pageName, pathQuery(settings.url)) : engineUrl())
const isEnginePage = (url: string) => sameEngine(url, engineUrl()) || (!!pageName && sameEngine(url, gameServer.urlOf(pageName)))
// A game's address name: the folder of a game outside the engine, else apps/<game>, else the engine's sandbox.
const gameKey = (t: EngineTarget) => gameHostName(t.appDir ? path.basename(t.appDir) : (t.game ?? 'sandbox')) || 'game'
// The targets the shared server may start again on its own (a kept game opened by its address after its idle stop).
const liveTargets = new Map<string, EngineTarget>()

let lookNote: string | undefined // /live/status look_guard in plain words (the status tooltip)

type Probe = { up: boolean; evani: boolean; relay: string | null; pin: Pin | null; root: string | null; appDir: string | null; game: string | null; api: number | null; launcher: string | null }
const DOWN: Probe = { up: false, evani: false, relay: null, pin: null, root: null, appDir: null, game: null, api: null, launcher: null }

// "root" is the engine folder the live server says it serves, "game" the game (Evani.Dev's LIVE_API.md 3.1).
async function probe(): Promise<Probe> {
  try {
    const r = await fetch(`${origin()}/live/status`, { signal: AbortSignal.timeout(PROBE_MS), cache: 'no-store' })
    if (r.ok) {
      const status = await r.json().catch(() => null)
      // The handshake: /live/status is the first thing the tab reads, and its `protocol` says the Live API version.
      if (isEvaniStatus(status)) lookNote = lookApprovalsNote(status)
      return { up: true, evani: isEvaniStatus(status), relay: relayFromStatus(status), pin: pinFromStatus(status), root: rootFromStatus(status), appDir: appDirFromStatus(status), game: gameFromStatus(status), api: liveApiOf(status), launcher: launcherFromStatus(status) }
    }
  } catch {
    return DOWN
  }
  // No /live/status: something answers on the address, but it isn't Evani.Dev's live server.
  try {
    const r = await fetch(engineUrl(), { signal: AbortSignal.timeout(PROBE_MS), redirect: 'manual' })
    return { ...DOWN, up: r.status > 0 && r.status < 500 }
  } catch {
    return DOWN
  }
}

async function portFree(ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (!(await probe()).up) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}


// Say what is happening while the game is prepared ("Starting material-view…"): the waiting line and
// the toolbar note, in place of "Reconnecting to the engine…". null: it is over, take the line away.
function setPreparing(text: string | null): void {
  if (text === null) {
    if (preparing === undefined) return
    if (engineNote === preparing) engineNote = undefined
    preparing = undefined
    emit()
    return
  }
  if (preparing === text) return
  if (!engineNote || engineNote === RECONNECT_NOTE || engineNote === preparing) engineNote = text
  preparing = text
  if (state === 'checking' || state === 'idle') setState('starting')
  else emit()
}

// ---- The shared game server (gameServer.ts): one engine port per game ----

// The port of this game's engine: the one the shared server keeps for it (from an earlier switch: used again,
// and taken back if Evani.App started it), else the tab's address unless another kept game holds that.
async function pickLivePort(key: string): Promise<void> {
  const kept = gameServer.backendOf(key)
  if (kept) {
    if (server && serverKey !== key) handOff()
    if (kept.ours && 'child' in kept && !server) {
      gameServer.detach(key)
      server = (kept as OwnBackend).child
      serverKey = key
    }
    livePort = kept.port
    return
  }
  if (server && serverKey === key) return
  if (server) return // our own server runs another game: the probe sees it and check() hands it off
  const base = basePort()
  const heldByOther = gameServer.view().games.some((g) => g.name !== key && g.port === base && g.state === 'running')
  livePort = heldByOther ? ((await freeBackendPort((port) => port === base)) ?? base) : null
  // A game kept outside an engine source folder runs on a server of the tab's own: when anything it didn't
  // start answers on the address (the owner's own `cargo xtask live` for this game, say), it takes a free port
  // of its own range instead of colliding with it or adopting it.
  const port = livePort ?? base
  if (isOutsideSource(liveTargets.get(key)) && (await portAnswers(port))) livePort = (await freeBackendPort((p) => p === port)) ?? port
}

// Evani.App's own live server for another game stays loaded on the shared game server, where it stops once unused.
function handOff(): boolean {
  const child = server
  if (!child || !serverKey || child.exitCode !== null) return false
  gameServer.add({ name: serverKey, kind: 'live', source: 'live' })
  gameServer.attach(serverKey, ownBackend(child, livePort ?? basePort()))
  gameServer.setKeep(serverKey, false)
  if (pageName === serverKey) pageName = null
  server = null
  serverKey = null
  lookGuardEnded()
  console.log(`[evani-dev] the other game’s live server stays loaded on the shared game server (pid ${child.pid ?? '?'})`)
  return true
}

// The tab's game on the shared server, kept while the tab shows it; the page then loads its own address there.
async function showThroughGameServer(key: string): Promise<void> {
  const port = livePort ?? basePort()
  // COOP/COEP when the game's own manifest asks (its folder: outside the engine, or apps/<game>).
  const dir = engine ? (engine.appDir ?? path.join(engine.root, engine.game ?? path.join('apps', 'sandbox'))) : null
  gameServer.add({ name: key, kind: 'live', source: 'live', keep: true, coi: !!dir && coiOf(dir), loader: dir ? loaderOf(dir) : 'evani' })
  gameServer.setKeep(key, true)
  const own = server
  gameServer.attach(key, own ? ownBackend(own, port, () => killDevServer(null).then(() => undefined)) : foreignBackend(port, () => state !== 'idle' && !lost))
  const shared = await gameServer.ensure()
  pageName = shared.ok ? key : null
}

let checking: Promise<void> | null = null
// launch: start the live server when nothing answers (the watch's quiet looks don't).
// reload: load the page again even if it already shows the engine's address (the engine restarted:
// the old page holds the old run's dev token, LIVE_API.md 4.1).
function check(o: { launch?: boolean; reload?: boolean } = {}): Promise<void> {
  if (checking) return checking
  const launch = o.launch !== false
  checking = (async () => {
    const epoch = killEpoch
    const killed = () => epoch !== killEpoch // Kill Dev-server pressed meanwhile: this start is over
    const found = findEngine(opened ?? shown)
    if (!found.ok) {
      if (engine) stopLab()
      engine = null
      // The engine installed with Evani.App is still being set up (first start): progress, not an error.
      const pack = enginePackStatus()
      if (pack.phase === 'placing' || pack.phase === 'checking' || pack.phase === 'downloading') {
        engineNote = packProgressText(pack) ?? undefined
        return setState('checking')
      }
      if (pack.phase === 'no-space' || pack.phase === 'damaged' || pack.phase === 'failed') return setState('error', pack.message ?? found.reason, pack.fix ?? found.fix, { kind: 'engine' })
      return setState('error', found.reason, found.fix)
    }
    if (engine && !sameTarget(engine, found.target)) stopLab()
    engine = found.target
    // A game pinned to an engine that isn't installed: offer the upgrade (never switch silently).
    if (engine.upgrade) return setState('error', upgradeQuestion(engine.upgrade), 'See what changes first, then upgrade; or keep it as it is for now.', { kind: 'upgrade' })
    // The requirements card: before the first build of this session with the bundled engine (4.6).
    if (engine.via === 'bundled' && engine.pack && !requirementsState().view) void checkRequirements(engine.pack.dir).then(() => emit())
    if (launch && state !== 'starting') setState('checking')
    const key = gameKey(engine)
    liveTargets.set(key, engine)
    await pickLivePort(key)
    if (killed()) return
    // What is on the address: the right game (go on), the launcher preparing it ("Starting <game>…"),
    // another game of ours (replaced) or one the launcher decides on, or a foreign process (the one
    // plain error). Evani.Dev's launcher contract: evaniDevCore.ts settleAddress.
    const wanted = engine.game
    const settled = await settleAddress(
      { wanted, launch },
      {
        probe,
        foreign: (q) => {
          if (!q.evani) return { error: `Something else answers at ${origin()}: it isn’t an Evani.Dev live server.`, fix: HELD_FIX }
          const other = foreignServer(q, engine!, !!server && server.exitCode === null)
          return other ? { error: other, fix: HELD_FIX } : null
        },
        startLauncher: () => startServer(engine!.root, wanted, (q) => !q.up || !q.evani || !!q.launcher || !gameMismatch(q.game, wanted)),
        ownChild: () => !!server && server.exitCode === null,
        stopOwnChild: async () => {
          // Our own live server runs another game: it stays loaded on the shared game server (it stops by
          // itself once unused) and this game's engine starts on a port of its own (the next probe finds it
          // free). With no free port: as before, stop it and start this game in its place.
          const next = await freeBackendPort((port) => port === (livePort ?? basePort()))
          if (next !== null && handOff()) {
            livePort = next
            return true
          }
          stopServer()
          return portFree(15_000)
        },
        note: (text) => setPreparing(text),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: Date.now,
        killed
      }
    )
    setPreparing(null)
    if (settled.kind === 'killed' || settled.kind === 'quiet') return
    if (settled.kind === 'error') return setState('error', settled.error, settled.fix, settled.held ? { kind: 'held' } : {})
    const p = settled.probe
    // The version handshake: a mismatch says which side to update; no version (an older engine) is only a note.
    engineApi = p.api
    const versions = liveApiMessage(compareLiveApi(p.api))
    if (versions && 'error' in versions) return setState('error', versions.error, versions.fix, { action: versions.action, kind: 'version' })
    setState('loading')
    stamp = readStamp()
    wentDown = false
    startLab(engine.root)
    // The build the page loads now is the one it already runs: the last good one, as far as
    // Evani.App knows. Later builds go in only after the hidden check.
    liveGate.seed(p.pin)
    const v = ensureView()
    await armGate(v.webContents)
    if (killed()) return
    connectRelay(p.relay)
    await showThroughGameServer(key)
    if (killed()) return
    const current = v.webContents.getURL()
    if (!o.reload && current && sameEngine(current, pageUrl()) && !current.startsWith('chrome-error:') && !v.webContents.isCrashed()) {
      setState('up')
      return
    }
    await v.webContents.loadURL(pageUrl()).catch(() => {})
  })().finally(() => (checking = null))
  return checking
}

// ---- The engine's live server, if Evani.App starts it ----

const logDir = () => path.join(app.getPath('userData'), 'evani-dev')

type Started = AddressStart

async function startServer(folder: string, game: string | null, accept?: (p: Probe) => boolean): Promise<Started> {
  if (server && server.exitCode === null) return waitUp(server, accept)
  // The engine installed with Evani.App: its prebuilt live server, the pack's environment, the
  // session file in the state folder (enginePack.ts, evaniDevCore.ts bundledLaunch).
  const pack = engine?.via === 'bundled' ? engine.pack : undefined
  // An engine source folder: its launcher, or (its bridge is in use and out of date) the tab's own copy.
  let source: Awaited<ReturnType<typeof sourceLaunch>> | null = null
  if (!pack) {
    source = await sourceLaunch({ root: folder, url: engineUrl(), game, appDir: engine?.appDir, session: engine && isOutsideSource(engine) ? sessionPath(engine) : undefined, note: (t) => setPreparing(t) })
    if (!source.ok) return { ok: false, error: source.error, fix: source.fix }
  }
  const launch = pack
    ? bundledLaunch({
        pack: pack.dir,
        data: engineDataDir(),
        url: engineUrl(),
        execPath: process.execPath,
        game,
        ...(livePort !== null && livePort !== basePort() && engine ? { session: sessionPath(engine) } : {}),
        ...(engine?.appDir ? { appDir: engine.appDir } : {}),
        launcherText: (() => {
          try {
            return fs.readFileSync(path.join(pack.dir, 'engine', '.vibedeck', 'dev-harness', 'live.mjs'), 'utf8')
          } catch {
            return null
          }
        })(),
        env: preparePack(pack.dir, engine?.appDir ? path.basename(engine.appDir) : game)
      })
    : source?.ok
      ? source.launch
      : null
  if (!launch) return { ok: false, error: 'The engine’s address has no usable port.', fix: 'Set the address to http://localhost:8096/?live=1 in Settings.' }
  fs.mkdirSync(logDir(), { recursive: true })
  serverLog = path.join(logDir(), 'live-server.log')
  const log = fs.openSync(serverLog, 'w')
  lastLaunchAt = Date.now()
  setState('starting')
  // The look guard's key line (Evani.Dev's LIVE_API.md 15.6): a new approve secret for each start,
  // written once to the server's stdin (live.mjs passes it on to the bridge). See lookGuard.ts.
  const own = engineProject()
  const look = await lookGuardStart({ projectId: own?.id ?? null, root: path.resolve(folder), cardProject: own?.id ?? opened ?? shown, statusUrl: `${origin()}/live/status` })
  try {
    // A bundled engine's environment is complete already (it leaves out a user's rustup and cargo settings).
    if (pack) fs.mkdirSync(launch.cwd, { recursive: true })
    const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: pack ? { ...launch.env, ...look?.env } : { ...process.env, ...launch.env, ...look?.env }, stdio: ['pipe', log, log], windowsHide: true, ...(process.platform === 'win32' ? {} : { detached: true }) })
    child.stdin?.on('error', () => {}) // the server closed its stdin early: approvals stay off (it says why)
    child.stdin?.end(look?.line ?? '')
    server = child
    serverKey = engine ? gameKey(engine) : null
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Normal priority, then.
    }
    child.on('exit', () => {
      if (server !== child) return
      server = null
      lookGuardEnded()
      // Our live server stopped under a running page: reconnect (and start it again) by itself.
      if (state === 'up') engineLost()
      idle.running(state !== 'idle')
      emit()
    })
    child.on('error', () => {
      if (server === child) server = null
    })
  } catch (e) {
    return { ok: false, error: `The engine’s live server didn’t start: ${e instanceof Error ? e.message : 'unknown error'}`, fix: 'Try again.' }
  } finally {
    fs.closeSync(log)
  }
  return waitUp(server!, accept)
}

// ---- An engine source folder's start: its launcher, never a rebuild of a bridge that is in use ----

// The newest change time of a file or folder tree (the launcher's own rule, live.mjs newestMtime; build output skipped).
function newestMtime(p: string, depth = 0): number {
  let st: fs.Stats
  try {
    st = fs.statSync(p)
  } catch {
    return 0
  }
  if (!st.isDirectory()) return st.mtimeMs
  if (depth > 12) return 0
  let newest = 0
  let names: string[] = []
  try {
    names = fs.readdirSync(p)
  } catch {
    return 0
  }
  for (const n of names) if (n !== 'target') newest = Math.max(newest, newestMtime(path.join(p, n), depth + 1))
  return newest
}
const mtimeOf = (f: string): number | null => {
  try {
    return fs.statSync(f).mtimeMs
  } catch {
    return null
  }
}
// Is this program running? On Windows a running program can't be opened for writing (nothing is written:
// it is opened and closed again). Elsewhere a rebuild replaces a running program safely, so never in use.
function inUse(file: string): boolean {
  if (process.platform !== 'win32') return false
  try {
    fs.closeSync(fs.openSync(file, 'r+'))
    return false
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
  }
}

let bridgeBuild: ChildProcess | null = null // the tab's own copy of an engine's bridge, while it compiles
// Build the bridge into Evani.App's own folder (the engine's copy stays as it is), below normal priority.
function buildSpareBridge(root: string, targetDir: string): Promise<{ code: number; tail: string }> {
  return new Promise((resolve) => {
    let tail = ''
    fs.mkdirSync(targetDir, { recursive: true })
    const child = spawn('cargo', ['build', '-q', '-j', '4', '-p', 'evani-live-bridge', '--target-dir', targetDir], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    bridgeBuild = child
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Normal priority, then.
    }
    child.stderr?.on('data', (d: Buffer) => (tail = (tail + d.toString()).slice(-4000)))
    child.on('error', (e) => {
      if (bridgeBuild === child) bridgeBuild = null
      resolve({ code: 1, tail: `spawn cargo ENOENT ${e.message}` })
    })
    child.on('exit', (code) => {
      if (bridgeBuild === child) bridgeBuild = null
      resolve({ code: code ?? 1, tail })
    })
  })
}

// How the tab starts a game on an engine source folder (its own checkout, the engine folder, the download).
async function sourceLaunch(o: { root: string; url: string; game: string | null; appDir?: string; session?: string; note?: (text: string | null) => void }): Promise<{ ok: true; launch: NonNullable<ReturnType<typeof engineLaunch>> } | { ok: false; error: string; fix: string }> {
  const epoch = killEpoch
  if (o.appDir && !launcherTakesAppDir(readInRoot(o.root, LIVE_SCRIPT.join('/')))) {
    return { ok: false, error: 'This engine’s live launcher is too old to run a game kept outside the engine.', fix: 'Update the engine (Evani.App fetches the newest one), then try again.' }
  }
  const windows = process.platform === 'win32'
  const sources = Math.max(...BRIDGE_SOURCES.map((p) => newestMtime(path.join(o.root, ...p))))
  const plan = bridgePlan({ root: o.root, spareDir: spareBridgeDir(path.join(app.getPath('userData'), 'evani-dev'), o.root), windows, sources, mtime: mtimeOf, inUse })
  let bridge: string | null = null
  if (plan.kind === 'busy') return { ok: false, error: plan.reason, fix: plan.fix }
  if (plan.kind === 'run') bridge = plan.exe
  if (plan.kind === 'build') {
    console.log(`[evani-dev] the engine’s live bridge is in use and out of date: building the tab’s own copy in ${plan.targetDir}`)
    o.note?.(SPARE_BUILD_NOTE)
    const built = await buildSpareBridge(o.root, plan.targetDir)
    if (epoch !== killEpoch) return { ok: false, error: 'The start was stopped.', fix: 'Load the game again.' }
    if (built.code !== 0 || mtimeOf(plan.exe) === null) {
      const why = launchFailure(built.tail, engineProject()?.name ?? null)
      return { ok: false, error: why.reason, fix: why.fix }
    }
    bridge = plan.exe
  }
  const launch = engineLaunch({ folder: o.root, url: o.url, execPath: process.execPath, game: o.game, ...(o.appDir ? { appDir: o.appDir } : {}), ...(o.session ? { session: o.session } : {}), bridge })
  if (!launch) return { ok: false, error: 'The engine’s address has no usable port.', fix: 'Set the address to http://localhost:8096/?live=1 in Settings.' }
  if (o.session) fs.mkdirSync(path.dirname(o.session), { recursive: true })
  return { ok: true, launch }
}

async function waitUp(child: ChildProcess, accept?: (p: Probe) => boolean): Promise<Started> {
  const end = Date.now() + START_WAIT_MS
  while (Date.now() < end) {
    if (child.exitCode !== null) {
      // A bundled engine on a PC without Microsoft's C++ runtime: its programs can't start at all.
      if (engine?.via === 'bundled' && isRuntimeMissing(child.exitCode)) {
        void checkRequirements(engine.pack?.dir ?? null).then(() => emit())
        return { ok: false, error: RUNTIME_MISSING_LAUNCH.reason, fix: RUNTIME_MISSING_LAUNCH.fix }
      }
      // The launcher refused: something it didn't start holds the address (exit 3, one plain line).
      const held = launcherRefusal(child.exitCode, logTail())
      if (held) return { ok: false, error: held.reason, fix: held.fix, held: true }
      const why = launchFailure(logTail(), engineProject()?.name ?? null)
      return { ok: false, error: why.reason, fix: why.fix }
    }
    // An earlier run still answering for another game isn't this start yet: the launcher is about to replace it.
    const seen = await probe()
    if (seen.up && (!accept || accept(seen))) return { ok: true }
    await new Promise((r) => setTimeout(r, 500))
  }
  const why = launchFailure(logTail(), engineProject()?.name ?? null)
  return { ok: false, error: `The engine’s live server didn’t answer within a minute.${/stopped as it started/.test(why.reason) ? '' : ` ${why.reason}`}`, fix: 'Try again; the first start compiles the engine and can take longer.' }
}

// The end of the launcher's output (its log in Evani.App's data folder).
function logTail(): string {
  try {
    return fs.readFileSync(serverLog, 'utf8').split(/\r?\n/).filter(Boolean).slice(-30).join('\n')
  } catch {
    return ''
  }
}

// Only the live server Evani.App started (and its build), never one started elsewhere.
// Resolves when the tree is gone (the Kill Dev-server button waits for it; the other callers don't).
function stopServer(): Promise<void> {
  const child = server
  server = null
  if (child) lookGuardEnded()
  if (!child || child.exitCode !== null || !child.pid) return Promise.resolve()
  // killTree.ts: time-limited (a hung taskkill must not keep the Kill Dev-server button spinning), by id only,
  // and the whole tree or process group (the build under the server too).
  return killTree(child.pid).then(() => undefined)
}

export function stopEvaniDev(): void {
  applyGate(liveGate.reset())
  closeRelay()
  stopLab()
  stopLookGuard()
  quitting = true
  void materials.close('quit') // the material library's page and Evani.App's own server for it
  aiClose(null, 'quit') // the AI's session process and its keep-warm timers
  stopEnginePack() // the engine commands it started (requirements check, upgrade, retention)
  if (bridgeBuild?.pid && bridgeBuild.exitCode === null) void killTree(bridgeBuild.pid) // the tab's own bridge build, by its PID
  watch.stop()
  idle.dispose()
  // The shared game server: the engines Evani.App kept for other games (its own only, by PID), then the server.
  if (pageName) gameServer.detach(pageName)
  void gameServer.stopAll()
  const child = server
  server = null
  if (!child || child.exitCode !== null || !child.pid) return
  // The server and its build, if one is running (cargo under PowerShell).
  void killTree(child.pid)
}

// ---- The live server's relay: build news, the engine's own chat panel, replies ----

let relay: WebSocket | null = null
let relayUrl: string | null = null
let buildIssue: BuildIssue | null = null // shown in the toolbar; the page itself is never reloaded or swapped by Evani.App

function connectRelay(url: string | null): void {
  if (url === relayUrl && relay && relay.readyState <= 1) return
  closeRelay()
  relayUrl = url
  if (!url || typeof WebSocket !== 'function') return
  let ws: WebSocket
  try {
    ws = new WebSocket(`${url}/evani-dev`)
  } catch {
    return
  }
  relay = ws
  ws.onopen = () => void catchUp()
  ws.onmessage = (e) => onRelay(typeof e.data === 'string' ? e.data : '')
  ws.onclose = () => {
    if (relay !== ws) return
    relay = null
    // The live server went away (or isn't ready yet): the watch reconnects while the tab is open.
    if (relayUrl && alive(view) && (state === 'up' || state === 'loading')) engineLost()
  }
  ws.onerror = () => {}
}

// Is the relay open (waits up to `ms` while it connects)?
function relayReady(ms = 5000): Promise<boolean> {
  const t0 = Date.now()
  return new Promise((resolve) => {
    const look = () => {
      if (relay && relay.readyState === 1) return resolve(true)
      if (!relay || relay.readyState > 1 || Date.now() - t0 > ms) return resolve(false)
      setTimeout(look, 100)
    }
    look()
  })
}

function closeRelay(): void {
  const ws = relay
  relay = null
  relayUrl = null
  try {
    ws?.close()
  } catch {
    // already closed
  }
}

function onRelay(text: string): void {
  // The look guard's approval requests (Evani.Dev's LIVE_API.md 15.7): cards only you can answer (lookGuard.ts).
  if (lookGuardRelay(text)) return
  // A hello on the relay says the Live API version too (LIVE_API.md 3.3, 5.1).
  const hello = relayHello(text)
  if (hello !== undefined) {
    engineApi = hello
    const versions = liveApiMessage(compareLiveApi(hello))
    if (versions && 'error' in versions) setState('error', versions.error, versions.fix, { action: versions.action, kind: 'version' })
    else emit()
    return
  }
  const note = parseRelay(text)
  if (!note) return
  if (note.type === 'chat') {
    // Typed in the engine page's own chat panel (or sent by a page script: there's
    // no telling). It never goes anywhere by itself: it waits in the strip for you.
    if (!shown || !alive(view) || !view.getVisible() || !draftGate.take().ok) return
    drafts.set(shown, { text: cleanTyped(note.text) ?? '', at: Date.now() })
    emit()
    return
  }
  if (note.type === 'status') {
    const target = liveTargetOf(note)
    if (target) {
      // A new build (or new page files): the hidden check first; the page's gate holds the news.
      const acts = liveGate.announce(target)
      if (!acts.length && target.kind === 'build') engineNote = note.message || undefined
      applyGate(acts)
      emit()
      return
    }
    engineNote = note.message || undefined
    setIssue(nextBuildIssue(buildIssue, note))
    emit()
    return
  }
  setIssue(nextBuildIssue(buildIssue, note))
  emit()
}

// ---- Safe live builds: the hidden check, then the page's own swap ----

const liveGate = createLiveGate({ newId: randomUUID })
let shadow: { id: string; run: ShadowRun; startedAt: number; from: number; build: number | null } | null = null
let order = 0 // a counter, so two things in the same millisecond still have an order
let issueAt = 0 // when (order) the note last turned to "didn't build"
let lastCheck: (ShadowResult & { build: number | null; at: number }) | null = null
let cancelledChecks = 0
const gateScripts = new WeakMap<WebContents, string>()

function setIssue(next: BuildIssue | null): void {
  if (next && next.kind === 'failed' && next !== buildIssue) issueAt = ++order
  buildIssue = next
}

// The visible page's gate, run before the page's own scripts on every load, with the
// last good build it may load. Without a debugger the page takes builds by itself (as
// before), and the hidden check still shows a broken build's note.
async function armGate(wc: WebContents): Promise<void> {
  try {
    const old = gateScripts.get(wc)
    if (old && wc.debugger.isAttached()) await wc.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier: old }).catch(() => {})
    const id = await addPageScript(wc, gateScript(liveGate.approved))
    if (id) gateScripts.set(wc, id)
  } catch (e) {
    console.warn(`[evani-dev] the live build gate isn't on: ${e instanceof Error ? e.message : e}`)
  }
}

function inPage(code: string): void {
  if (alive(view)) void view.webContents.executeJavaScript(code, false).catch(() => {})
}

// checkFrom: when (order) the check that gave these actions began.
function applyGate(acts: GateAction[], checkFrom = 0): void {
  for (const a of acts) {
    if (a.type === 'cancel') {
      if (shadow?.id === a.id) {
        shadow.run.cancel()
        shadow = null
        cancelledChecks++
      }
    } else if (a.type === 'start') {
      const run = startShadow({ win, url: pageUrl(), pin: a.pin, sameEngine: (u) => isEnginePage(u) })
      const s = { id: a.id, run, startedAt: Date.now(), from: ++order, build: a.build }
      shadow = s
      engineNote = checkingNote(a.build)
      void run.done.then((r) => {
        if (!r) return // cancelled by a newer build
        if (shadow === s) shadow = null
        lastCheck = { ...r, build: s.build, at: Date.now() }
        console.log(`[evani-dev] ${s.build !== null ? `build ${s.build}` : 'page'} check: ${r.verdict.ok ? `clean (${r.verdict.why})` : 'failed'} in ${r.ms} ms, peak ${r.peakMemoryMB ?? '?'} MB, ${r.frames} frames`)
        const next = liveGate.verdict(s.id, r.verdict)
        applyGate(next, s.from)
        emit()
      })
    } else if (a.type === 'release') {
      engineNote = passedNote(a.build)
      // A newer "didn't build" (a compile error after this build) stays on.
      if (buildIssue?.kind !== 'failed' || issueAt < checkFrom) setIssue(nextBuildIssue(buildIssue, { type: 'checked', ok: true }))
      // The page's next fresh load may take this build too, then the page swaps to it in place.
      const wc = alive(view) ? view.webContents : null
      void (wc ? armGate(wc) : Promise.resolve()).then(() => inPage(releaseCall(a.keys, a.approved)))
    } else if (a.type === 'drop') {
      engineNote = undefined
      setIssue(nextBuildIssue(buildIssue, { type: 'checked', ok: false, error: failedText(a.build, a.error) }))
      inPage(dropCall(a.keys, pageDropText(a.build, a.error)))
    }
  }
}

// After a reconnect: a build the engine made while the relay was away gets checked too.
async function catchUp(): Promise<void> {
  try {
    const r = await fetch(`${origin()}/live/status`, { signal: AbortSignal.timeout(PROBE_MS), cache: 'no-store' })
    const pin = r.ok ? pinFromStatus(await r.json().catch(() => null)) : null
    const known = liveGate.approved
    if (pin && known && pin.build > known.build) {
      applyGate(liveGate.announce({ kind: 'build', build: pin.build, url: pin.url }))
      emit()
    }
  } catch {
    // The engine is away: nothing to catch up on.
  }
}

// ---- Talking to the orchestrator ----

// Pictures (pasted, dropped, attached or the Screenshot button's) go with the message the way the
// project chat sends them (queue.send's images). While an asset is focused the message is labelled
// for that asset (devMessage) and carries a picture of it: the newest asset-view screenshot you
// attached, else a fresh one taken now.
async function send(rawProjectId: unknown, rawText: unknown, rawWorker?: unknown, rawImages?: unknown): Promise<{ ok: true; queued: boolean; dropped?: string[] } | { ok: false; error: string }> {
  const tabProject = parseProjectId(rawProjectId)
  if (!tabProject) return { ok: false, error: 'No project.' }
  findProject(tabProject)
  const typed = cleanTyped(rawText)
  const { images, dropped } = cleanDevImages(rawImages)
  if (!typed && !images.length) return { ok: false, error: 'Type a message first.' }
  const text = typed ?? (images.length === 1 ? 'Please look at the attached picture.' : 'Please look at the attached pictures.')
  // Always the engine project's orchestrator, not the project the tab is open in.
  const project = engineProject()
  if (!project) return { ok: false, error: NO_ENGINE_PROJECT }
  const gate = sendGate.take()
  if (!gate.ok) return { ok: false, error: `One moment: you can send again in ${Math.ceil(gate.waitMs / 1000)} s.` }
  idle.use() // you're talking about the game: its work on it is coming
  // The model picked in the toolbar (only if the engine project still offers it); otherwise Auto.
  const worker = typeof rawWorker === 'string' ? devWorkerChoice({ worker: rawWorker }, project) : null
  const asset = assets.focus()
  let picture = !!asset && assets.hasAssetShot(images)
  if (asset && !picture) {
    const shot = await grab()
    if (shot) {
      if (images.length >= MAX_DEV_IMAGES) images.pop()
      images.push(shot.image)
      picture = true
    }
  }
  const message = devMessage(text, worker, asset ? { ...asset, picture } : null)
  drafts.delete(tabProject)
  if (!chat.chatStatus(project.id).open) await chat.openChat(project)
  awaiting.set(project.id, { text: message, sent: false })
  const result = await queue.submit(project.id, message, images, 'queue', { byYou: true }) // yours: no pause holds it
  const queued = result.chat.some((m) => m.text === message)
  chats.add(CHAT_KEY, 'you', text, false, sendTag({ worker: worker ? devWorkerLabel(worker) : undefined, images: images.length, asset: asset?.name }))
  if (queued) chats.add(CHAT_KEY, 'note', 'The orchestrator is busy: your message waits in its queue.')
  emit()
  return { ok: true, queued, ...(dropped.length ? { dropped: [...new Set(dropped)] } : {}) }
}

// ---- Talking to the AI directly (evaniDevAiCore.ts) ----
//
// The strip's composer talks to one Claude session of its own: no orchestrator, queue, worker or
// thread (aiSend never calls queue.send or chat.openChat). It runs on the engine project's Claude
// account with the toolbar picker's model and effort (Auto: sonnet-medium), in the game's folder.
// A project on another provider keeps the orchestrator route (Claude only for now).

let gameAi: GameAi | null = null
let aiFor: string | null = null // the tab project that opened it
// Test instances only (headless, VIBEDECK_EVANIDEV_TEST=1): a fake model in place of Claude (fakeAi below).
let testAiQuery: ((a: { prompt: AsyncIterable<any>; options: any }) => any) | null = null
const AI_AUTO_WORKER = 'sonnet-medium'

function aiView(): NonNullable<DevView['ai']> {
  const m = aiModeOf(engineProject())
  if (m.mode === 'orchestrator') return { mode: 'orchestrator', note: m.note, running: false, busy: false }
  return { mode: 'direct', running: !!gameAi?.running, busy: !!gameAi?.busy, ...(gameAi?.doing ? { doing: gameAi.doing } : {}) }
}

// The picker's worker as a model and effort (the engine project's roster, with Settings > Models switches).
function aiRunOf(project: Project, rawWorker: unknown): { run: AiRun; label: string } {
  const name = (typeof rawWorker === 'string' ? devWorkerChoice({ worker: rawWorker }, project) : null) ?? AI_AUTO_WORKER
  const w = rosterFor(workerPolicyOf(project)).find((x) => x.name === name) ?? workerByName(name) ?? workerByName(AI_AUTO_WORKER)!
  const r = workerRunOf(w)
  return { run: { model: r.model, ...(r.effort ? { effort: r.effort } : {}) }, label: devWorkerLabel(w.name) }
}

// Where the AI reads (the engine root) and writes (the game's folder).
function aiPlace(): AiPlace | null {
  const t = engine ?? (() => {
    const found = findEngine(devProject(tabProjects()))
    return found.ok ? found.target : null
  })()
  if (!t) return null
  return { root: t.root, ...gameDirOf(t.root, t.game, labState.schema?.game, (p) => fs.existsSync(p)) }
}

const samePlace = (a: AiPlace, b: AiPlace) => sameFolder(a.root, b.root) && sameFolder(a.gameDir, b.gameDir)
const aiLogFile = () => path.join(app.getPath('userData'), 'logs', 'evani-dev-ai.jsonl')

function logAiTurn(e: AiTurnLog): void {
  console.log(`[evani-dev-ai] turn ${e.turn} ${e.kind} · ${e.model}${e.effort ? ` · ${e.effort}` : ''} · ${e.ms} ms · in ${e.input} · out ${e.output} · cache_read_input_tokens ${e.cacheRead} · cache write ${e.cacheWrite}${e.applied ? ` · picker change ${e.applied}` : ''} · session ${e.session ?? '-'}`)
  try {
    fs.mkdirSync(path.dirname(aiLogFile()), { recursive: true })
    fs.appendFileSync(aiLogFile(), JSON.stringify({ at: new Date().toISOString(), ...e }) + '\n')
  } catch {
    // The console line still has it.
  }
}

// The session for this project and place (another engine or game folder: a fresh one there).
function ensureAi(project: Project, place: AiPlace): GameAi {
  if (gameAi && samePlace(gameAi.place, place)) return gameAi
  gameAi?.close('moved')
  const ai = createGameAi({
    query: (testAiQuery ?? sdkQuery) as any,
    place,
    env: projectClaudeEnv(project),
    claudePath: getState().settings.claudePath.trim() || undefined,
    prefix: () => gameContext({ place, schema: labState.schema, layout: listLayout(place.gameDir), liveApi: liveApiHeadings(place.root) }),
    nowLine: () =>
      nowLine({
        telemetry: labState.telemetry,
        effectsOn: labState.schema ? labState.schema.effects.filter((e) => e.on).map((e) => e.name) : undefined,
        focus: assets.focus()?.name ?? null,
        up: state === 'up' && !lost
      }),
    // The live bridge: the Look Lab's own connection; an engine that stopped while unused starts again first.
    live: async (cmd, params, note) => {
      if (!lab || state !== 'up') await startForWorker(project.id).catch(() => {})
      return labCall(cmd, params, { note })
    },
    // Each turn and each live command counts as engine use; an idle-stopped engine starts again.
    onUse: () => {
      idle.use()
      if (state !== 'up') void startForWorker(project.id).catch(() => {})
    },
    // Restart & update: nothing new starts while it pauses, and a reply that's coming is waited for.
    preTool: () => pauseGate.preTool(project.id),
    gate: () => pauseGate.blocked('gameAi', project.id),
    track: () => pauseGate.track('gameAi', 'Evani.dev AI', project.id, false),
    own: (options) => ownSession(options, { name: 'Evani.dev AI', kind: 'studio', account: accountName(accountOf(project)), project: project.path, projectId: project.id }),
    log: logAiTurn,
    onChange: () => emit()
  })
  gameAi = ai
  return ai
}

// The strip opened: start the session's process now (no model call until you send).
function aiOpen(rawProjectId: unknown, rawWorker: unknown): DevView {
  const tabProject = parseProjectId(rawProjectId)
  if (!tabProject) return devView()
  findProject(tabProject)
  const project = engineProject()
  if (!project || aiModeOf(project).mode !== 'direct') return devView(tabProject)
  const place = aiPlace()
  if (!place) return devView(tabProject)
  aiFor = tabProject
  ensureAi(project, place).open(aiRunOf(project, rawWorker).run)
  return devView(tabProject)
}

// The composer's Send. Direct: straight into the session. Another provider: the orchestrator, as before.
async function aiSend(rawProjectId: unknown, rawText: unknown, rawWorker?: unknown, rawImages?: unknown): Promise<{ ok: true; queued: boolean; dropped?: string[] } | { ok: false; error: string }> {
  const tabProject = parseProjectId(rawProjectId)
  if (!tabProject) return { ok: false, error: 'No project.' }
  findProject(tabProject)
  const project = engineProject()
  if (!project) return { ok: false, error: NO_ENGINE_PROJECT }
  if (aiModeOf(project).mode !== 'direct') return send(rawProjectId, rawText, rawWorker, rawImages)
  const typed = cleanTyped(rawText)
  const { images, dropped } = cleanDevImages(rawImages)
  if (!typed && !images.length) return { ok: false, error: 'Type a message first.' }
  const text = typed ?? (images.length === 1 ? 'Please look at the attached picture.' : 'Please look at the attached pictures.')
  const place = aiPlace()
  if (!place) return { ok: false, error: 'The engine isn’t found yet, so the AI has no game to work on.' }
  const asset = assets.focus()
  let picture = !!asset && assets.hasAssetShot(images)
  if (asset && !picture) {
    const shot = await grab()
    if (shot) {
      if (images.length >= MAX_DEV_IMAGES) images.pop()
      images.push(shot.image)
      picture = true
    }
  }
  const { run, label } = aiRunOf(project, rawWorker)
  aiFor = tabProject
  drafts.delete(tabProject)
  ensureAi(project, place).send(devMessage(text, null, asset ? { ...asset, picture } : null), run, { images, shown: text, tag: sendTag({ worker: label, images: images.length, asset: asset?.name }) })
  emit()
  return { ok: true, queued: false, ...(dropped.length ? { dropped: [...new Set(dropped)] } : {}) }
}

// × or the Talk button, the panel going (a project switch), the app quitting: the process, its
// stream and every timer end; the conversation is forgotten.
function aiClose(rawProjectId: unknown, why: 'closed' | 'project' | 'quit' = 'closed'): void {
  const id = parseProjectId(rawProjectId)
  if (why !== 'quit' && aiFor && id && id !== aiFor) return
  const ai = gameAi
  gameAi = null
  aiFor = null
  ai?.close(why)
  emit()
}

// ---- Screenshots ----

const MAX_SHOT_SIDE = 1568 // the longest side the model looks at in full

// What the tab shows now (the game, or the asset on its own), as a PNG picture.
async function grab(): Promise<{ image: ImageAttachment; width: number; height: number } | null> {
  if (!alive(view) || state !== 'up') return null
  try {
    let image = await view.webContents.capturePage()
    if (image.isEmpty()) return null
    const size = image.getSize()
    if (Math.max(size.width, size.height) > MAX_SHOT_SIDE) {
      const k = MAX_SHOT_SIDE / Math.max(size.width, size.height)
      image = image.resize({ width: Math.round(size.width * k), height: Math.round(size.height * k), quality: 'best' })
    }
    const out = image.getSize()
    return { image: { mediaType: 'image/png', data: image.toPNG().toString('base64') }, width: out.width, height: out.height }
  } catch {
    return null
  }
}

// The Screenshot button: the picture goes into the strip (the window adds it), and a copy is
// saved in the engine project's screenshots folder (.vibedeck/screenshots/evani-dev/).
async function screenshot(): Promise<{ ok: true; image: ImageAttachment; width: number; height: number; file: string | null; asset: string | null } | { ok: false; error: string }> {
  const shot = await grab()
  if (!shot) return { ok: false, error: 'The game isn’t on screen yet, so there’s nothing to capture.' }
  const asset = assets.focus()
  assets.noteShot(shot.image.data)
  let file: string | null = null
  const folder = engineProject()?.path ?? engine?.root
  if (folder) {
    try {
      const dir = path.join(folder, ...SCREENSHOT_DIR)
      fs.mkdirSync(dir, { recursive: true })
      file = path.join(dir, screenshotName(new Date(), asset))
      fs.writeFileSync(file, Buffer.from(shot.image.data, 'base64'))
    } catch {
      file = null // the picture still goes into the strip
    }
  }
  return { ok: true, image: shot.image, width: shot.width, height: shot.height, file, asset: asset?.name ?? null }
}

// ---- The asset view (asset.list / asset.focus / asset.clear; docs/evani-dev-asset-view.md) ----

// Each answer carries the tab's state, so the window shows the focus bar (or its absence) at once.
type WithView<T> = T & { view: DevView }
const withView = <T extends object>(r: T): WithView<T> => ({ ...r, view: devView() })

async function assetList(): Promise<WithView<{ ok: true; assets: DevAsset[]; focused: string | null } | AssetFail>> {
  return withView(await assets.list())
}

async function focusAsset(rawId: unknown, rawView: unknown): Promise<WithView<{ ok: true; focus: DevAssetFocus } | AssetFail>> {
  return withView(await assets.show(rawId, rawView))
}

async function clearAsset(): Promise<WithView<{ ok: true } | AssetFail>> {
  return withView(await assets.clear())
}

function deliver(projectId: string, text: string, bad = false): void {
  awaiting.delete(projectId)
  chats.add(CHAT_KEY, bad ? 'note' : 'ai', text, bad)
  if (!bad && relay && relay.readyState === 1) {
    try {
      relay.send(relayReply(text))
    } catch {
      // The engine's panel just won't show it.
    }
  }
  emit()
}

chat.onMessageSent((projectId, text) => {
  const a = awaiting.get(projectId)
  if (a && text === a.text) a.sent = true
})
chat.onReplyDone((projectId) => {
  if (!awaiting.get(projectId)?.sent) return
  const reply = chat.turnReplies(projectId).join('\n\n').trim()
  deliver(projectId, reply || 'The orchestrator finished without a written reply.')
})
chat.onTurnEnd((projectId, outcome) => {
  if (outcome === 'ok' || !awaiting.get(projectId)?.sent) return
  deliver(projectId, outcome === 'stopped' ? 'The orchestrator was stopped before it answered.' : 'The orchestrator ran into an error before it answered.', true)
})

// ---- The window's requests ----

async function open(rawProjectId: unknown, rawSettings: unknown): Promise<DevView> {
  const projectId = parseProjectId(rawProjectId)
  if (projectId) {
    findProject(projectId) // a known project
    opened = projectId
  }
  setSettings(rawSettings)
  // Another project may mean another engine or game: start again there.
  const found = findEngine(opened)
  if (state !== 'idle' && found.ok && engine && !sameTarget(engine, found.target)) restart()
  if (projectId) {
    tabOpen = projectId
    workerFor = null // the tab has it now
    idle.onScreen(true) // never stops while you look at it
  }
  syncWatch()
  // Killed from the toolbar: it stays stopped (the tab says so) until Load or a worker needs it.
  if (!stoppedByUser && (state === 'idle' || (state === 'error' && !checking))) await check()
  applyBounds()
  return devView(projectId)
}

// The tab left the screen (another tab, the project closed): stop looking for the engine.
function closed(rawProjectId: unknown): void {
  const projectId = parseProjectId(rawProjectId)
  if (projectId && projectId === shown && full.on) full.leave('tabSwitch')
  if (!projectId || tabOpen !== projectId) return
  tabOpen = null
  // The material library never runs unseen: leaving the tab closes it (Open brings it back).
  void materials.close('tab')
  syncWatch()
  // Off screen: it stops by itself once nobody uses it for a while (park).
  idle.onScreen(false)
}

// ---- Only while needed (evaniDevIdleCore.ts) ----
//
// Nobody used the engine for a while and its tab isn't on screen: put it away. Only what Evani.App
// started stops: its own live server (the process tree, by PID, stopServer); a live server someone
// else started is left running. The page goes blank, so the game stops drawing. Opening the tab, or
// a worker's evani_dev_tab_status start: true, starts it again (open, startForWorker).
function park(): void {
  if (quitting) return
  if (tabOpen || checking) return idle.running(true) // on screen, or starting right now: not idle
  const ours = !!server
  void putAway()
  console.log(`[evani-dev] stopped: unused for a while with its tab off screen${ours ? ' (and Evani.App’s live server)' : ''}; it starts again when needed`)
}

// Everything the engine tab holds goes: the page, the relay, the Look Lab, Evani.App's own live server
// (its process tree, by PID, stopServer). Nothing on disk changes. Shared by the idle stop and Kill.
function putAway(): Promise<void> {
  full.leave('closed')
  unlock('tabSwitch')
  applyGate(liveGate.reset())
  closeRelay()
  stopLab()
  watch.stop()
  const ended = stopServer()
  if (pageName) gameServer.setKeep(pageName, false) // the shared server may let it go once unused
  workerFor = null
  lost = false
  wentDown = false
  stamp = null
  engineNote = undefined
  engineApi = undefined
  if (alive(view)) void view.webContents.loadURL('about:blank').catch(() => {})
  setState('idle')
  return ended
}

// The Kill Dev-server button: stops the live server Evani.App started for this preview (the whole
// tree), at once and without a prompt. A server someone else started is never touched. The tab then
// says it is stopped; Load (or a worker's or the AI's next edit) starts it again. The AI session stays.
type KillResult = { ok: true; view: DevView } | { ok: false; error: string; view: DevView }
async function killDevServer(rawProjectId: unknown): Promise<KillResult> {
  const projectId = parseProjectId(rawProjectId)
  if (projectId) findProject(projectId)
  if (!server) {
    const error = state === 'idle' ? 'The dev-server is already stopped.' : 'Evani.App didn’t start this dev-server, so it can’t stop it. Stop it where it was started.'
    return { ok: false, error, view: devView(projectId) }
  }
  killEpoch++ // a start that is still going drops its result
  stoppedByUser = true
  await putAway()
  // Done when the port answers no more (the tree is gone).
  const freed = await portFree(10_000)
  console.log(`[evani-dev] dev-server killed from the toolbar${freed ? '' : ' (its port still answers)'}`)
  emit()
  return freed ? { ok: true, view: devView(projectId) } : { ok: false, error: 'The dev-server was stopped, but its address still answers. Something else may be running there.', view: devView(projectId) }
}

// The Load button: show the picked environment (apps/<name>) in the preview. It starts the live
// server first when it is stopped, and starts it again on that environment when its own server runs
// another one. Changing the drop-down alone never reaches here.
async function loadEnvironment(rawProjectId: unknown, rawGame: unknown): Promise<KillResult> {
  const projectId = parseProjectId(rawProjectId)
  if (!projectId) return { ok: false, error: 'Open the Evani.dev tab in a project first.', view: devView() }
  findProject(projectId)
  const base = findEngineBase(projectId)
  if (!base.ok) return { ok: false, error: base.reason, view: devView(projectId) }
  let game: string | null = null
  if (rawGame !== undefined && rawGame !== null && rawGame !== '') {
    if (!validGameName(rawGame) || !gamesOf(base.target.root, base.target.game).games.includes(rawGame)) return { ok: false, error: 'That environment isn’t one of this engine’s games.', view: devView(projectId) }
    game = `apps/${rawGame}`
  }
  gamePick = game ? { projectId, root: base.target.root, game } : gamePick && gamePick.projectId === projectId ? gamePick : null
  stoppedByUser = false
  opened = projectId
  if (checking) await checking.catch(() => {})
  const found = findEngine(opened)
  if (state !== 'idle' && found.ok && engine && !sameTarget(engine, found.target)) restart()
  idle.use()
  await check({ reload: true })
  emit()
  return state === 'error' ? { ok: false, error: error ?? 'The environment didn’t load.', view: devView(projectId) } : { ok: true, view: devView(projectId) }
}

const idle = createIdleStop({
  onIdle: park,
  now: Date.now,
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return t
  },
  clearTimer: (t) => clearTimeout(t as NodeJS.Timeout)
})

// A worker needs the engine (evani_dev_tab_status start: true): start it in the background, as
// opening the tab does but without showing anything, and keep it for the worker's lease. Waits up
// to START_TOOL_WAIT_MS; a slower first start carries on and the next look says how far it got.
const START_TOOL_WAIT_MS = 45_000
async function startForWorker(projectId: string): Promise<void> {
  findProject(projectId) // a known project
  idle.lease()
  // A worker or the AI needs the engine: a Kill Dev-server is over (the next edit starts it again).
  const wasKilled = stoppedByUser
  stoppedByUser = false
  if (tabOpen && !wasKilled) return // the tab is open: it connects and keeps the engine itself
  if (state === 'up' && !lost && alive(view) && isEnginePage(view.webContents.getURL())) return
  workerFor = projectId
  opened = projectId
  const found = findEngine(opened)
  if (state !== 'idle' && found.ok && engine && !sameTarget(engine, found.target)) restart()
  const run = checking ?? check(state === 'up' ? { reload: true } : {})
  let timer: NodeJS.Timeout | undefined
  await Promise.race([run, new Promise<void>((r) => (timer = setTimeout(r, START_TOOL_WAIT_MS)))])
  clearTimeout(timer)
  idle.lease() // from when it's up
}

// ---- Connecting by itself (createEngineWatch in evaniDevCore.ts) ----
//
// While the tab is open and the engine isn't there (it starts late, it stopped, it restarted):
// look again with a growing gap (1 s .. 30 s) and start the live server again now and then
// (20 s .. 5 min apart). It used to look only once the page had been on screen, so a tab that
// opened before the engine answered needed Try again; now it never does.
let lastLaunchAt = 0
let quitting = false
const RECONNECT_NOTE = 'Reconnecting to the engine…'

const readStamp = (): string | null => {
  if (!engine) return null
  try {
    return sessionStamp(fs.readFileSync(sessionPath(engine), 'utf8'))
  } catch {
    return null
  }
}

function engineLost(): void {
  if (lost || quitting) return
  lost = true
  if (!engineNote) engineNote = RECONNECT_NOTE
  emit()
  syncWatch()
}

function reconnected(): void {
  lost = false
  wentDown = false
  if (engineNote === RECONNECT_NOTE) engineNote = undefined
  emit()
}

async function watchRun({ launch }: { launch: boolean }): Promise<boolean> {
  if (!tabOpen || quitting) return true
  if (state === 'up' && lost) {
    const p = await probe()
    if (!p.up || !p.evani) {
      wentDown = true
      if (!launch) return false
      await check({ launch: true, reload: true })
    } else {
      const now = readStamp()
      const restarted = wentDown || (!!stamp && !!now && now !== stamp) || p.api !== engineApi
      if (restarted) {
        // A new run of the live server: load the page again (new dev token, maybe a new version).
        await check({ launch: false, reload: true })
      } else {
        connectRelay(p.relay)
        if (p.relay && !(await relayReady())) return false
        reconnected()
        return true
      }
    }
  } else if (!(state === 'up' && !lost)) {
    await check({ launch })
  }
  if (state !== 'up') return false
  if (relayUrl && !(await relayReady())) return false
  reconnected()
  return true
}

const watch = createEngineWatch({
  run: watchRun,
  now: Date.now,
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return t
  },
  clearTimer: (t) => clearTimeout(t as NodeJS.Timeout)
})

// The watch runs while the tab is open and the engine is missing, lost, or the wrong version.
function syncWatch(): void {
  if (!tabOpen || quitting || state === 'idle' || (state === 'up' && !lost)) return watch.stop()
  if (state === 'error' || lost) {
    // An engine that went away is usually restarting elsewhere (a worker, cargo xtask live):
    // give it a launch gap before starting one of our own, so the two never fight over the port.
    if (!watch.active) watch.start({ launched: lost || Date.now() - lastLaunchAt < 20_000 })
  }
}

function restart(): void {
  applyGate(liveGate.reset())
  closeRelay()
  stopLab()
  state = 'idle'
  if (alive(view)) void view.webContents.loadURL('about:blank').catch(() => {})
}

function setSettings(raw: unknown): DevView {
  const next = parseDevSettings(raw)
  const moved = next.url !== settings.url || !sameFolderSetting(next.folder, settings.folder) // another address or engine folder: check again
  settings = next
  sendGuest({ type: 'devKeys', config: keysConfig() })
  if (moved) livePort = null
  if (moved && state !== 'idle') {
    // Another engine address or folder: start again there (and forget its builds).
    restart()
    void check()
  }
  emit()
  return devView()
}

// Try again: the manual extra. The watch carries on afterwards (from its shortest gap).
async function retry(): Promise<DevView> {
  stoppedByUser = false
  await check()
  if (state === 'error') watch.kick({ launched: true })
  if (state === 'up' && alive(view) && view.webContents.getURL().startsWith('chrome-error:')) await view.webContents.loadURL(pageUrl()).catch(() => {})
  return devView()
}

function reload(): void {
  if (buildIssue) {
    buildIssue = null
    emit()
  }
  if (alive(view) && state === 'up') view.webContents.reload()
  else {
    stoppedByUser = false // Reload on a stopped dev-server starts it, like Load
    void check()
  }
}

// The strip closed: the keyboard goes back to the game.
function focusGame(): void {
  if (alive(view) && view.getVisible()) view.webContents.focus()
}

// ---- The Publish button (docs/one-click-publish.md, evaniDevPublish.ts) ----
// The engine comes from the tab's own lookup, never from the window; the card goes to the project
// whose folder is the engine folder (none: the tab says so, nothing is offered).

function gamesFor(rawProjectId: unknown): DevGames {
  const found = findEngine(parseProjectId(rawProjectId))
  if (!found.ok) return { games: [], pick: null, error: found.reason }
  return gamesOf(found.target.root, found.target.game)
}

function publishGame(rawProjectId: unknown, rawGame: unknown, rawMode: unknown): { ok: true } | { ok: false; message: string } {
  if (rawMode === 'cancel' || rawMode === 'dismiss') {
    // Only a tab on the build's own engine can stop or dismiss it.
    const p = gamePublishState()
    if (!p || !onPublishEngine(parseProjectId(rawProjectId), p.root)) return { ok: false, message: 'No build is running for this engine.' }
    if (rawMode === 'dismiss') {
      dismissGamePublish()
      return { ok: true }
    }
    return cancelGamePublish() ? { ok: true } : { ok: false, message: 'No build is running.' }
  }
  if (rawMode !== 'publish' && rawMode !== 'check') return { ok: false, message: 'Evani.App didn’t understand that button.' }
  const found = findEngine(parseProjectId(rawProjectId))
  if (!found.ok) return { ok: false, message: found.reason }
  const p = findEngineProject(found.target.root, getState().projects)
  return startGamePublish({ root: found.target.root, game: rawGame, mode: rawMode, projectId: p?.id ?? null, ...(p?.name ? { projectName: p.name } : {}) })
}

type Handle = (channel: string, fn: (...args: any[]) => unknown) => void

export function registerEvaniDev(handle: Handle): void {
  handle('evaniDev:view', (projectId: unknown) => devView(parseProjectId(projectId)))
  // No auto-open with a project any more: the engine starts only when the tab opens or a worker asks.
  handle('evaniDev:open', (projectId: unknown, s: unknown) => open(projectId, s))
  handle('evaniDev:bounds', (projectId: unknown, bounds: unknown) => setBounds(projectId, bounds))
  handle('evaniDev:settings', (s: unknown) => setSettings(s))
  handle('evaniDev:retry', () => retry())
  handle('evaniDev:engine', (action: unknown, arg: unknown) => engineAction(action, arg))
  // The engine installed with Evani.App (enginePack.ts): placed a moment after start, off the UI.
  setGameFolders(() => getState().projects.map((p) => p.path).filter(Boolean))
  // The engine from its public source: only when this PC has no engine of its own (anything but that copy).
  // A game kept beside the downloaded copy names that copy: it is still the download (kept up to date), not an engine of this PC's own.
  setLocalEngine(() => {
    const found = findEngineBase(devProject(tabProjects()), { downloaded: false })
    const fetched = downloadedEngine()
    return found.ok && !(fetched && sameFolder(found.target.root, fetched))
  })
  onEnginePackChange(() => {
    const phase = enginePackStatus().phase
    if (state === 'checking' && engineNote && phase !== 'placing' && phase !== 'checking' && phase !== 'downloading') engineNote = undefined
    emit()
    // Placed while the tab waited for it: connect now.
    if ((phase === 'ready' || phase === 'none') && (tabOpen || workerFor) && (state === 'error' || state === 'checking')) void check()
  })
  setTimeout(() => void startEnginePack(), 4000).unref?.()
  handle('evaniDev:reload', () => reload())
  // The toolbar's Kill Dev-server and Load (evaniDevToolbar.ts).
  handle('evaniDev:kill', (projectId: unknown) => killDevServer(projectId))
  handle('evaniDev:load', (projectId: unknown, game: unknown) => loadEnvironment(projectId, game))
  handle('evaniDev:send', (projectId: unknown, text: unknown, worker?: unknown, images?: unknown) => send(projectId, text, worker, images))
  // "Talk to the AI": straight to its own Claude session (evaniDevAiCore.ts), opened with the strip.
  handle('evaniDev:aiOpen', (projectId: unknown, worker?: unknown) => aiOpen(projectId, worker))
  handle('evaniDev:aiSend', (projectId: unknown, text: unknown, worker?: unknown, images?: unknown) => aiSend(projectId, text, worker, images))
  handle('evaniDev:aiClose', (projectId: unknown, why?: unknown) => aiClose(projectId, why === 'project' ? 'project' : 'closed'))
  // Screenshots and the asset view (src/shared/evaniDevAssets.ts).
  handle('evaniDev:screenshot', () => screenshot())
  handle('evaniDev:assets', () => assetList())
  handle('evaniDev:focusAsset', (id: unknown, mode: unknown) => focusAsset(id, mode))
  handle('evaniDev:clearAsset', () => clearAsset())
  handle('evaniDev:dropDraft', (projectId: unknown) => {
    const id = parseProjectId(projectId)
    if (id && drafts.delete(id)) emit()
  })
  handle('evaniDev:focusGame', () => focusGame())
  // Full screen (shared/evaniDevFullscreen.ts): the toolbar's button, F11 or Esc in the tab.
  handle('evaniDev:fullscreen', (projectId: unknown, action: unknown) => {
    const id = parseProjectId(projectId)
    if (isFullscreenAction(action) && (action === 'leave' || (id && id === shown))) fullscreen(action, action === 'leave' ? 'key' : 'button')
    return devView()
  })
  handle('evaniDev:closed', (projectId: unknown) => closed(projectId))
  // The toolbar's Open / Close material library (evaniDevMaterials.ts): only from the tab on screen.
  handle('evaniDev:materials', async (projectId: unknown, act: unknown) => {
    const id = parseProjectId(projectId)
    if (act === 'open' && id && id === tabOpen) await materials.open()
    else if (act === 'close') await materials.close('button')
    return devView(id)
  })
  // The Look Lab: its state, and the engine commands it asks for (LIVE_API.md 6).
  handle('evaniDev:lab', () => labState)
  handle('evaniDev:labCall', (cmd: unknown, params: unknown, opts: unknown) => labCall(cmd, params, opts))
  // The Publish button: the engine's games, and Publish / Check only / Stop / Dismiss.
  handle('evaniDev:listGames', (projectId: unknown) => gamesFor(projectId))
  handle('evaniDev:publishGame', (projectId: unknown, game: unknown, mode: unknown) => publishGame(projectId, game, mode))
  onGamePublishChange(() => emit())
  // The shared game server's Loaded / Running panel (GameServerPanel.tsx, docs/shared-game-server.md).
  setGameServerSink((v) => {
    if (win && !win.isDestroyed()) win.webContents.send(GAME_SERVER_UPDATE, v)
  })
  setLiveStarter(startKeptGame)
  handle('gameServer:view', () => {
    refreshFinished()
    return gameServerView()
  })
  handle('gameServer:stop', async (rawName: unknown) => {
    const name = typeof rawName === 'string' ? rawName : ''
    const r = await gameServer.stop(name)
    return { ...r, view: gameServerView() }
  })
  handle('gameServer:stopAll', async () => {
    if (pageName && server) await killDevServer(null) // the tab's own game, as Kill Dev-server does
    if (pageName) gameServer.detach(pageName)
    const r = await gameServer.stopAll()
    return { ok: true, ...r, view: gameServerView() }
  })
  // Open a finished game in the default browser at its own address (the server starts first if it is stopped).
  handle('gameServer:open', async (rawName: unknown) => {
    const name = typeof rawName === 'string' ? rawName : ''
    const row = gameServerView().games.find((g) => g.name === name)
    if (!row || row.kind !== 'static') return { ok: false, error: 'Only a finished game opens on its own.', view: gameServerView() }
    const up = await gameServer.ensure()
    if (!up.ok) return { ok: false, error: up.error, view: gameServerView() }
    const { openExternal } = await import('./browser')
    openExternal(row.url)
    return { ok: true, view: gameServerView() }
  })
}

// Every engine folder Evani.App knows (the tab's, its settings, the owner's checkout, game projects) and the
// shipped engine packs: their finished games join the shared server's list as Loaded.
function refreshFinished(): void {
  const roots = [engine?.via === 'bundled' ? '' : (engine?.root ?? ''), settings.folder, DEFAULT_ENGINE_FOLDER]
  for (const p of getState().projects) {
    if (!p.path) continue
    const mine = engineOfProject(p.path, gameFs)
    if (mine) roots.push(mine.root)
  }
  refreshFinishedGames({ roots, packs: enginePacks().map((p) => p.dir) })
}

// A game the shared server kept, opened by its address after its engine stopped: start that engine again on a
// port of its own (never the tab's game: the tab starts that itself). Only targets the tab already used.
async function startKeptGame(name: string): Promise<{ ok: true; backend: OwnBackend } | { ok: false; error: string }> {
  const t = liveTargets.get(name)
  if (!t) return { ok: false, error: 'open it from the Evani.dev tab first' }
  if (name === pageName && (tabOpen || server)) return { ok: false, error: 'the Evani.dev tab starts this game itself' }
  const port = await freeBackendPort((p) => p === basePort())
  if (port === null) return { ok: false, error: 'no free port for its engine' }
  const url = withPort(settings.url, port)
  const game = t.game
  let source: Awaited<ReturnType<typeof sourceLaunch>> | null = null
  if (!(t.via === 'bundled' && t.pack)) {
    source = await sourceLaunch({ root: t.root, url, game, appDir: t.appDir, session: isOutsideSource(t) ? sessionPath(t, port) : undefined })
    if (!source.ok) return { ok: false, error: source.error }
  }
  const launch =
    t.via === 'bundled' && t.pack
      ? bundledLaunch({
          pack: t.pack.dir,
          data: engineDataDir(),
          url,
          execPath: process.execPath,
          game,
          ...(t.appDir ? { appDir: t.appDir } : {}),
          launcherText: readInRoot(path.join(t.pack.dir, 'engine'), '.vibedeck/dev-harness/live.mjs'),
          env: preparePack(t.pack.dir, t.appDir ? path.basename(t.appDir) : game),
          session: path.join(path.dirname(sessionFile(t)), 'sessions', `${port}.json`)
        })
      : source?.ok
        ? source.launch
        : null
  if (!launch) return { ok: false, error: 'its engine has no usable address' }
  fs.mkdirSync(logDir(), { recursive: true })
  const log = fs.openSync(path.join(logDir(), `game-${name}.log`), 'w')
  let child: ChildProcess
  try {
    if (t.via === 'bundled') fs.mkdirSync(launch.cwd, { recursive: true })
    child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: t.via === 'bundled' ? launch.env : { ...process.env, ...launch.env }, stdio: ['ignore', log, log], windowsHide: true, ...(process.platform === 'win32' ? {} : { detached: true }) })
    child.on('error', () => {})
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
    } catch {
      // Normal priority, then.
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'it didn’t start' }
  } finally {
    fs.closeSync(log)
  }
  const end = Date.now() + START_WAIT_MS
  while (Date.now() < end) {
    if (child.exitCode !== null) return { ok: false, error: 'its engine stopped as it started' }
    if (await portAnswers(port)) return { ok: true, backend: ownBackend(child, port) }
    await new Promise((r) => setTimeout(r, 500))
  }
  if (child.pid) void killTree(child.pid)
  return { ok: false, error: 'its engine didn’t answer within a minute' }
}

// ---- The evani_dev_tab_status tool (evaniDevStatusCore.ts): a read-only look for agents ----
// It copies the tab's state and takes a picture; it never opens, switches or changes anything.
const statusDesk = {
  snapshot: () => {
    const why = state === 'up' ? pauseNow() : null
    return {
      view: devView(),
      tabOpen,
      shown,
      visible: alive(view) && view.getVisible(),
      connected: state === 'up' && !lost,
      paused: why ? pausedText(why) : null,
      pausedNote: why ? pausedMessage(why) : undefined,
      background: !tabOpen && state !== 'idle' ? workerFor : null
    }
  },
  // Only on a worker's start: true (evaniDevStatusCore.ts runDevStatus).
  start: (projectId: string) => startForWorker(projectId),
  // Any other look: a running engine counts as used.
  touch: () => idle.use(),
  picture: () =>
    panelPicture({
      panel: win && !win.isDestroyed() ? win.webContents : null,
      game: alive(view) && state === 'up' ? view.webContents : null,
      bounds: alive(view) && view.getVisible() ? view.getBounds() : null
    }),
  kitReviews: (n: number) => {
    try {
      return lastKitLog(fs.readFileSync(kitLogPath(app.getPath('userData')), 'utf8'), n)
    } catch {
      return []
    }
  }
}
setDevStatusDesk(statusDesk)

// ---- The evani_dev_show_game tool (evaniDevShowGameCore.ts): launch a game in its project's tab ----
// It never switches the user's project, window or focus: the window makes Evani.dev that project's open
// tab (App.tsx, the show-tab event), shown at once only when the user is on that project.
const gameFs = {
  exists: (f: string) => fs.existsSync(f),
  list: (dir: string) => {
    try {
      return fs.readdirSync(dir).slice(0, 200)
    } catch {
      return []
    }
  },
  read: (f: string) => {
    try {
      return fs.readFileSync(f, 'utf8').slice(0, 200_000)
    } catch {
      return null
    }
  }
}
function gameLoadable(projectId: string, game: string | null): Loadable {
  const p = getState().projects.find((x) => x.id === projectId)
  if (!p) return { ok: false, reason: 'its project is gone' }
  const mine = p.path ? engineOfProject(p.path, gameFs) : null
  // A game kept beside the engine (at the project's top or one folder down), as the tab finds it.
  const outside = !mine && p.path ? outsideGamesOf(p.path, gameFs) : []
  const base = findEngineBase(projectId)
  const tab = base.ok ? { ok: true as const, root: base.target.root, appDir: base.target.appDir ?? null, game: base.target.game } : { ok: false as const, reason: base.reason }
  const games = mine && game ? gamesOf(mine.root, mine.game).games : []
  return loadabilityOf({ mine, tab, outside, games, game, sameFolder })
}
function pickGame(projectId: string, game: string | null): void {
  const base = findEngineBase(projectId)
  if (game && base.ok) gamePick = { projectId, root: base.target.root, game }
}
setShowGameDesk({
  projects: () => getState().projects.map((p) => ({ id: p.id, name: p.name })),
  viewing: () => getState().selectedProjectId ?? null,
  hiddenTabs: (projectId) => hiddenTabsFor(getState().projects.find((p) => p.id === projectId), getState().settings),
  loadable: gameLoadable,
  showInTab: async (projectId, game) => {
    findProject(projectId)
    stoppedByUser = false // a launch asks for the engine, as Load does
    // A game kept outside the engine is the tab's target itself (not one of the engine's games under apps/).
    const base = findEngineBase(projectId)
    const itself = base.ok && !!base.target.appDir && base.target.game === game
    if (tabOpen === projectId && game) await loadEnvironment(projectId, itself ? null : game.replace(/^apps\//, ''))
    else pickGame(projectId, game)
    // The window: remembered for that project; opened only if it is the project on screen.
    if (win && !win.isDestroyed()) win.webContents.send(DEV_EVENT, projectId, { type: 'show-tab' } satisfies DevUiEvent)
  },
  openBrowser: async (projectId, game, url) => {
    const { openExternal } = await import('./browser') // the app's own open-external path (http/https only)
    if (url) {
      openExternal(url)
      return { ok: true, url }
    }
    pickGame(projectId, game)
    await startForWorker(projectId)
    if (state === 'error') return { ok: false, reason: error ?? 'the engine didn’t start' }
    const page = pageUrl() // its own address on the shared game server when that is up
    openExternal(page)
    return { ok: true, url: page }
  }
})

// ---- Evani.commons' Load in Evani.dev (commonsLoadCore.ts): its preview here, then its params ----
// The window makes Evani.dev the project's open tab (the show-tab event, as evani_dev_show_game does); the click came from
// the Evani.commons tab in that project, so it opens in front of the owner. A built item shows in the game's place on the
// material library's page (its own served folder; Close material library unloads it); a catalogue material loads the
// engine's material viewer as the tab's game and opens it there over the live API (param.set).
const TAB_OPEN_WAIT_MS = 15_000
const LIVE_READY_WAIT_MS = 180_000 // the first start of a game compiles it
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(test: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (test()) return true
    await pause(250)
  }
  return test()
}
export async function showCommonsLoad(r: ShowRequest): Promise<{ ok: true } | { ok: false; reason: string; fix?: string }> {
  findProject(r.projectId)
  stoppedByUser = false // a load asks for the tab, as Load does
  if (win && !win.isDestroyed()) win.webContents.send(DEV_EVENT, r.projectId, { type: 'show-tab' } satisfies DevUiEvent)
  if (!(await waitUntil(() => tabOpen === r.projectId, TAB_OPEN_WAIT_MS))) return { ok: false, reason: `The Evani.dev tab didn’t open in this project, so “${r.name}” wasn’t shown.`, fix: 'Open the Evani.dev tab, then press Load in Evani.dev again.' }
  idle.use()
  if (r.what.kind === 'build') {
    const v = await materials.open({ folder: r.what.folder, label: `a preview of “${r.name}” from Evani.commons` })
    if (v.state === 'error' || v.state === 'unavailable') return { ok: false, reason: v.error ?? v.note ?? `“${r.name}” didn’t open in the Evani.dev tab.`, fix: 'Press Load in Evani.dev again.' }
    const set = await materials.setParams(r.params)
    return set.ok ? { ok: true } : { ok: false, reason: `“${r.name}” opened in the Evani.dev tab, but ${set.reason}.`, fix: 'Press Load in Evani.dev again; Close material library goes back to the game.' }
  }
  // The material viewer as the tab's game: the library page (if open) gives the slot back first.
  await materials.close('preview')
  const loaded = await loadEnvironment(r.projectId, r.what.game)
  if (!loaded.ok) return { ok: false, reason: `The material viewer didn’t load in the Evani.dev tab: ${loaded.error}`, fix: 'Check the Evani.dev tab’s engine, then press Load in Evani.dev again.' }
  if (!(await waitUntil(() => !!lab && labState.conn === 'ready', LIVE_READY_WAIT_MS))) return { ok: false, reason: `The material viewer is open, but its live connection didn’t come up, so “${r.name}” wasn’t opened in it.`, fix: 'Open it from the viewer’s library list, or press Load in Evani.dev again.' }
  const set = await labCall('param.set', { values: r.params }, { note: `Evani.commons: open “${r.name}” (Load in Evani.dev)`.slice(0, 500) })
  return set.ok ? { ok: true } : { ok: false, reason: `The material viewer is open, but “${r.name}” couldn’t be opened in it: ${labErrorText(set.error)}`, fix: 'Open it from the viewer’s library list.' }
}

// ---- Load in Evani.dev from anywhere (commonsLoadCore.ts; Evani.Dev's contract note for-evani-app-2.md) ----
// At the click: the project's Evani.dev tab at once, and the Evani loading screen in the game's place within a second (a page
// made in this process alone; src/shared/loadingScreen.ts). The loading screen then reports its stages, and the library's own
// page takes its place by the start address. Nothing here runs a build.
export function commonsLoadBegin(r: { projectId: string; name: string }): void {
  findProject(r.projectId)
  stoppedByUser = false // a load asks for the tab, as Load does
  if (win && !win.isDestroyed()) win.webContents.send(DEV_EVENT, r.projectId, { type: 'show-tab' } satisfies DevUiEvent)
  idle.use()
  void materials.openLoading(r.name).catch((e) => console.log(`[evani-dev] the loading screen didn’t open: ${(e as Error).message}`))
}
export const commonsLoadStage = (stage: LoadStage, within?: number): void => materials.loadingStage(stage, within)
export const commonsLoadFail = (line: string): void => materials.loadingError(line)

export async function commonsOpenLibrary(r: { projectId: string; name: string; query: string | null; ids: string[]; waitMs: number }): Promise<{ opened: boolean }> {
  findProject(r.projectId)
  const tabIsOpen = await waitUntil(() => tabOpen === r.projectId, TAB_OPEN_WAIT_MS)
  idle.use()
  // The loading screen is up from the click; when it isn't (it failed to start) the library opens as its button opens it.
  if (!materials.on()) await materials.open()
  if (!materials.goTo(r.query ?? '')) return { opened: false }
  if (!r.query || r.waitMs <= 0 || !tabIsOpen) return { opened: false }
  return { opened: await materials.startOpened(r.ids, r.waitMs) }
}

// A catalogue material's id from its id or exact name (an old board named it): the catalogue in the engine on this PC.
export function commonsMaterialId(nameOrId: string): string | null {
  const roots = [engine?.root ?? '', settings.folder, DEFAULT_ENGINE_FOLDER, downloadedEngine() ?? '', ...enginePacks().flatMap((p) => [p.dir, path.join(p.dir, 'engine')])].filter(Boolean)
  const want = nameOrId.trim().toLowerCase()
  for (const root of roots) {
    try {
      const rows = (JSON.parse(fs.readFileSync(path.join(root, 'catalog', 'materials', 'materials.json'), 'utf8')) as { rows?: { id?: string; name?: string }[] }).rows ?? []
      const hit = rows.find((x) => typeof x.id === 'string' && (x.id.toLowerCase() === want || (typeof x.name === 'string' && x.name.trim().toLowerCase() === want)))
      if (hit?.id) return hit.id
    } catch {
      // Not in this folder.
    }
  }
  return null
}

// ---- Test instances only (headless, VIBEDECK_EVANIDEV_TEST=1) ----

if (headless && process.env.VIBEDECK_EVANIDEV_TEST === '1') {
  ;(globalThis as any).__evaniDevTest = {
    view: devView,
    webContentsId: () => (alive(view) ? view.webContents.id : null),
    visible: () => alive(view) && view.getVisible(),
    bounds: () => (alive(view) ? view.getBounds() : null),
    url: () => (alive(view) ? view.webContents.getURL() : ''),
    capture: async () => (alive(view) ? (await view.webContents.capturePage()).toPNG().toString('base64') : null),
    // The orchestrator's reply to the strip's message (the fake orchestrator has none of its own).
    reply: (projectId: string, text: string) => deliver(projectId, text),
    relayOpen: () => !!relay && relay.readyState === 1,
    // Connecting by itself: is the watch running, and how many looks it has had.
    watch: () => ({ active: watch.active, attempt: watch.attempt, tabOpen, lost }),
    // Safe live builds: the check running now, the last verdict, the last good build.
    checking: () => (shadow ? { build: shadow.build, ms: Date.now() - shadow.startedAt } : null),
    lastCheck: () => lastCheck,
    cancelledChecks: () => cancelledChecks,
    approved: () => liveGate.approved,
    // Measuring only: one hidden check of any engine page (the engine's newest build).
    shadowCheck: async (url: string) => startShadow({ win, url, pin: null, sameEngine: (u) => sameEngine(u, url) }).done,
    hasServer: () => !!server,
    serverPid: () => server?.pid ?? null,
    // The toolbar check (scripts/evanidev-toolbar-check.mjs): show or clear the "needs a fresh start" notice.
    freshStartNotice: (on: boolean) => {
      buildIssue = on ? { kind: 'fresh-start' } : null
      emit()
    },
    // The evani_dev_tab_status tool's desk (scripts/evanidev-status-check.mjs).
    statusDesk,
    statusTool: (projectId: string, args: Record<string, unknown> = {}) => (devStatusTools({ id: projectId } as any)[0] as any).handler(args, {}),
    // The evani_dev_show_game tool as an agent calls it (a game kept beside a downloaded engine, tests/evaniDevOutsideGame.test.mjs).
    showGameTool: (projectId: string, args: Record<string, unknown> = {}) => (showGameTools({ id: projectId } as any)[0] as any).handler(args, {}),
    engine: () => (engine ? { ...engine } : null),
    livePort: () => livePort ?? basePort(),
    serverLog: () => serverLog,
    // The asset view and screenshots (scripts/evanidev-media-check.mjs).
    focus: () => assets.focus(),
    // "Talk to the AI" with a fake model (never Claude): each message the session gets, its text
    // and its pictures (type, size, hash), as the model would receive them.
    fakeAi: () => {
      const got: { text: string; images: { mediaType: string; bytes: number; sha1: string }[] }[] = []
      ;(globalThis as any).__evaniDevTest.aiSent = got
      testAiQuery = ({ prompt }) => {
        let closed = false
        async function* run() {
          let n = 0
          for await (const m of prompt) {
            if (closed) return
            const c = m?.message?.content
            const blocks: any[] = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : []
            const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('')
            const images = blocks.filter((b) => b.type === 'image').map((b) => ({ mediaType: b.source?.media_type, bytes: Buffer.from(b.source?.data ?? '', 'base64').length, sha1: createHash('sha1').update(b.source?.data ?? '').digest('hex') }))
            got.push({ text, images })
            if (n++ === 0) yield { type: 'system', subtype: 'init', session_id: 'fake-ai' }
            yield { type: 'assistant', session_id: 'fake-ai', message: { content: [{ type: 'text', text: 'Done.' }] } }
            yield { type: 'result', subtype: 'success', is_error: false, session_id: 'fake-ai', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }
          }
        }
        const it = run()
        return { [Symbol.asyncIterator]: () => it, close: () => { closed = true; void it.return?.(undefined) }, setModel: async () => {}, applyFlagSettings: async () => {} }
      }
      gameAi?.close('moved')
      gameAi = null
      return true
    },
    assetSupport: () => assets.support(),
    labConn: () => labState.conn,
    // Full screen (scripts/evanidev-fullscreen-check.mjs): on, the pretended window state, and the game holding the mouse.
    fullscreen: () => ({ on: full.on, window: pretendFull, saved: full.saved }),
    lock: (on: boolean) => {
      if (locked && !on) lockEndedAt = Date.now()
      locked = on
    },
    // The material library (scripts/evanidev-matlib-check.mjs).
    materials: {
      view: () => materials.view(),
      webContentsId: materials.test.webContentsId,
      osPid: materials.test.osPid,
      url: () => materials.test.page()?.webContents.getURL() ?? '',
      visible: () => !!materials.test.page()?.getVisible(),
      bounds: () => materials.test.page()?.getBounds() ?? null,
      port: () => materials.test.server()?.port ?? null,
      connections: () => materials.test.server()?.connections() ?? 0,
      capture: async () => {
        const p = materials.test.page()
        return p ? (await p.webContents.capturePage()).toPNG().toString('base64') : null
      },
      gameVisible: () => alive(view) && view.getVisible(),
      // The slot's box as the window would report it (a hidden test window doesn't run its frame loop).
      slot: (projectId: string, rect: unknown) => setBounds(projectId, rect),
      placement: () => ({ shown, wanted, tabOpen, state: materials.view().state, pageVisible: !!materials.test.page()?.getVisible(), pageBounds: materials.test.page()?.getBounds() ?? null, gameVisible: alive(view) && view.getVisible() })
    }
  }
}
