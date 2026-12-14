// Evani Remote (docs/remote.md): use Evani.App from your phone, from anywhere,
// through Evani's own end-to-end encrypted relay (Premium), and straight over the
// home network when the phone is on the same Wi-Fi. This file wires the
// Electron-free parts together:
// - shared/remoteEntitlement.ts: the gate (Evani Remote is part of Premium: entitlement.ts);
// - remotePairingCore.ts: the QR code's offer, approvals, devices, revoked keys;
// - remoteHubCore.ts: the handshake and sealed sessions over any transport;
// - remoteApiCore.ts: the allow-list of calls and events, and the masking;
// - remoteRelayCore.ts: the outbound link to Evani's relay (relay/), same hub, same frames;
// - remoteLanCore.ts: the home-network listener for phones already paired;
// - remoteServer.ts: a hidden test copy's own phone server, on this PC only (127.0.0.1).
// Off by default: Settings › Evani Remote's switch turns it on.
//
// Saved in <userData>/remote.json: the switch, the test server's port, the desktop's key pair (the secret half encrypted with
// the system's key store when there is one), the paired / revoked devices, and for
// the relay: this PC's signing seed (sealed the same way) and the paired phones' relay ids.
// Anything else an older version saved there is ignored and dropped on the next save.

import { app, ipcMain, safeStorage, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { localArtifact } from './artifactsControl'
import { phoneComposer, phoneComposerSend } from './remoteComposer'
import { MAX_REMOTE_ARTIFACT_BYTES } from '../shared/localArtifactUrl'
import fs from 'node:fs'
import path from 'node:path'
import { createViewLookup } from './lookupCacheCore'
import { headless, fromOwnWindow, registeredChannels, untrustedSenders } from './health'
import { findProject, getNextSteps, getState } from './store'
import * as chat from './chat'
import { activityForViews } from './activity'
import { queue } from './queueControl'
import * as promptEngineer from './promptEngineer'
import type { EngineerCard } from '../shared/promptEngineer'
import {setPromptArchived,restoreArchivedThread} from './threadTidy'
import { remoteMail } from './mail'
import { remoteEntitlement } from '../shared/remoteEntitlement'
import { isPremium, onPremiumChange } from './entitlement'
import { encodeOffer, fromB64, keyPairFromSecret, newKeyPair, randomBytes, randomId, sameBytes, toB64, type KeyPair } from '../shared/remoteProtocol'
import type { RemoteView } from '../shared/remoteView'
import { createPairing, normalise, type Pairing, type PairingBook } from './remotePairingCore'
import { createHub, type Hub, type RemoteTransportInfo } from './remoteHubCore'
import { REMOTE_EVENTS, RemoteRefusal, callRemote, maskSecretShapes, remoteEvent, type RemoteBackend } from './remoteApiCore'
import { phoneExtrasMode, phoneHello, phoneSeen, phoneTimeline, phoneWatch, setPhonePcBuild } from './jobPhone'
import { ownerThreadMessage } from './ownerWordIntake'
import { getActivity } from './activity'
import { createRemoteServer, pageBuildOf, pageBuiltAtOf, type RemoteServer } from './remoteServer'
import { createPhonePages } from './phonePages'
import { autoRefreshKey, shouldAutoRefresh } from './phonePagesCore'
import type { PagesState } from '../shared/phonePages'
import { EVERY_MS, isBuildId, isTime, relayBuildFrom, relayBuiltFrom, relayPageState, shouldCheck, showNotice, type CheckReason, type RelayPageState } from '../shared/relayPage'
import { accountsUsage, listAccounts } from './accounts'
import { refreshCodexUsage } from './providerAccounts'
import { getUsage } from './usage'
import { getUsageForecast } from './usageForecast'
import { usagePauses } from './usagePauseControl'
import { cacheToday } from './usageHistory'
import { resumeWork, workPauseOf, workPauses } from './workPause'
import { answerAskFromPhone, askRequests, awaySettings, checkAskFromPhone, dismissAskFromPhone, markNoticed, setAway } from './askUserControl'
import { remoteResearchChoose } from './research'
import { changeTrigger } from './stepTriggers'
import { evaniRemoteRead, evaniServerOrigin, getClient as evaniClient } from './evaniPlatform'
import { ANDROID_PAGE_PATH, APK_PATH, parseAndroidAppInfo } from '../shared/remoteUpdate'
import { WebSocket } from 'ws'
import * as pauseControl from './pauseControl'
// Loaded when first asked (pcSync.ts pulls in the chat and the pause): does Restart & update save to GitHub first here?
const shipFirstNow = async (): Promise<boolean> => (await import('./pcSync')).shipFirstNow()
import { liveUpdateState, startLiveUpdate } from './liveUpdate'
import { getUpdatePending, updatePendingNow } from './updatePending'
import { getUpdateStatus, isVibeDeckFolder, lastUpdateResult } from './update'
import { getUpdateSummary } from './updateSummary'
import { restartConfirm } from './restartConfirmCore'
import { fromPhone } from './remoteOrigin'
import type { UpdateStatusIn } from './remoteRestartCore'
import { phoneStartedNote, type UpdateAction } from '../shared/remoteRestart'
import type { PauseState, WorkSummary } from '../shared/types'
import type { PhoneApprovalDecision } from '../shared/phoneApproval'
import { CHANNEL_HEADER_BYTES, DEFAULT_RELAY_URL, MAX_PHONE_FRAME_BYTES, newSignSeed, newTicket, relayBase, relayIdOf, signKeysFromSeed, type SignKeys } from '../shared/relayProtocol'
import { OFFER_RELAY_WAIT_MS, allowedRelayIds, createRelayTransport, offerWay, prunePeers, relayIdle, relayOfferUrl, type PcSocket, type RelayView } from './remoteRelayCore'
import { createLanListener, lanHosts, lanKey, type LanListener } from './remoteLanCore'
import os from 'node:os'
import { deckForgetDevice, deckImage, deckPress, deckSync } from './streamDeck'
import type { CardOp } from '../shared/phoneCardActs'
import { onceGuard, phoneMediaPart, runCardAct } from './phoneCardsCore'
import { MEDIA_WORDS, type MediaPart, type MediaVia } from '../shared/phoneMedia'
import { runDiskOp, runDiskRead, type DiskOp, type DiskRead } from '../shared/phoneDisk'
import { createPhoneCleanup, type CleanupEngine, type PhoneCleanup } from './phoneCleanupCore'
import { maskPaths } from './remoteRestartCore'
import { ASSISTANT_ID } from '../shared/assistant'
import type { ChatItem } from '../shared/types'
import type { WorkerModel } from '../shared/workers'

interface RemoteConfig {
  enabled: boolean
  port?: number // a hidden test copy's own server (remoteServer.ts, 127.0.0.1)
  publicKey?: string
  secretKey?: { sealed?: string; plain?: string } // sealed: safeStorage; plain only where the system has no key store
  book: PairingBook
  relayUrl?: string // the relay's address (default DEFAULT_RELAY_URL; env EVANI_RELAY_URL wins)
  relaySign?: { sealed?: string; plain?: string } // this PC's relay signing seed, kept like secretKey
  relayPeers?: Record<string, string> // a paired phone's public key -> its relay id
  relayPageNoticed?: string // the stale relay page build whose one-time notice was closed (shared/relayPage.ts)
  lanPort?: number // the home-network listener's port (remoteLanCore.ts), kept so paired phones keep the address
}

const file = () => path.join(app.getPath('userData'), 'remote.json')

function load(): RemoteConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'))
    const peers = raw.relayPeers && typeof raw.relayPeers === 'object' && !Array.isArray(raw.relayPeers) ? (raw.relayPeers as Record<string, string>) : {}
    return {
      enabled: raw.enabled === true,
      ...(Number.isInteger(raw.port) ? { port: raw.port } : {}),
      ...(Number.isInteger(raw.lanPort) && raw.lanPort > 0 && raw.lanPort < 65536 ? { lanPort: raw.lanPort } : {}),
      publicKey: raw.publicKey,
      secretKey: raw.secretKey,
      book: normalise(raw.book),
      ...(typeof raw.relayUrl === 'string' ? { relayUrl: raw.relayUrl } : {}),
      ...(raw.relaySign && typeof raw.relaySign === 'object' ? { relaySign: raw.relaySign } : {}),
      relayPeers: peers,
      ...(isBuildId(raw.relayPageNoticed) ? { relayPageNoticed: raw.relayPageNoticed } : {})
    }
  } catch {
    return { enabled: false, book: { devices: [], revoked: [] } }
  }
}

let config: RemoteConfig | null = null
const cfg = (): RemoteConfig => (config ??= load())

function save(): void {
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    const tmp = `${file()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(cfg(), null, 1), { mode: 0o600 })
    fs.renameSync(tmp, file())
  } catch (e) {
    console.warn(`[remote] couldn't save: ${(e as Error).message}`)
  }
}

// ---- The gate ----

// Evani Remote is part of Premium (src/main/entitlement.ts): the same answer as Mail and desktop control.
export function remoteSubscription(): boolean {
  return isPremium()
}

// Evani Remote (Premium): the switch, pairing and Evani's relay (relay/), the way in.
export function remoteEntitled(): boolean {
  return remoteEntitlement({ subscribed: remoteSubscription(), testFlag: process.env.EVANI_REMOTE_TEST_ENTITLED, headless, packaged: app.isPackaged }).on
}
const relayEntitled = remoteEntitled

// ---- The desktop's key pair ----

let keys: KeyPair | null = null

function desktopKeys(): KeyPair {
  if (keys) return keys
  const c = cfg()
  const secret = readSecret(c.secretKey)
  if (secret && secret.length === 32) {
    const pair = keyPairFromSecret(secret)
    if (toB64(pair.publicKey) === c.publicKey) return (keys = pair)
  }
  const pair = newKeyPair()
  c.publicKey = toB64(pair.publicKey)
  c.secretKey = sealSecret(toB64(pair.secretKey))
  c.book = { devices: [], revoked: c.book.revoked } // devices paired with an old key can't connect any more
  save()
  return (keys = pair)
}

function readSecret(s: RemoteConfig['secretKey']): Uint8Array | null {
  try {
    if (s?.sealed && safeStorage.isEncryptionAvailable()) return fromB64(safeStorage.decryptString(Buffer.from(s.sealed, 'base64')), 64)
    if (s?.plain) return fromB64(s.plain, 64)
  } catch {
    /* unreadable: a new pair is made */
  }
  return null
}

// This PC's relay signing key (Ed25519): its rendezvous id on the relay is this key's
// hash, so it is made once and kept (sealed like the box key).
let signKeys: SignKeys | null = null

function relaySignKeys(): SignKeys {
  if (signKeys) return signKeys
  const c = cfg()
  const seed = readSecret(c.relaySign)
  if (seed && seed.length === 32) return (signKeys = signKeysFromSeed(seed))
  const fresh = newSignSeed()
  c.relaySign = sealSecret(toB64(fresh))
  save()
  return (signKeys = signKeysFromSeed(fresh))
}

function sealSecret(b64: string): RemoteConfig['secretKey'] {
  if (safeStorage.isEncryptionAvailable()) return { sealed: safeStorage.encryptString(b64).toString('base64') }
  return { plain: b64 }
}

// ---- The app's side of the API ----

// Every project, EVANI AI too (the sidebar's entry at the top opens her chat on the phone as well).
const visible = (id: string) => getState().projects.some((p) => p.id === id)

// Headless checks only (scripts/remote-mobile-check.mjs): made-up usage bars and
// the AI reading line, since a test instance has no real accounts to ask.
type UsageTest = { accounts?: { accountId?: string; limits?: unknown }[]; cache?: unknown }
const usageTest: UsageTest | null = (() => {
  if (!headless || !process.env.VIBEDECK_REMOTE_USAGE_TEST) return null
  try {
    const v = JSON.parse(process.env.VIBEDECK_REMOTE_USAGE_TEST) as UsageTest
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
})()

// ---- Restart & update from the phone (docs/remote.md "Restart & update") ----
// The confirm window's own main-process calls (pauseControl.ts, liveUpdate.ts). An action resolves once it has
// begun (or failed to start), never waiting for the whole pause: the phone follows it through update:pauseState.

const soon = (p: unknown, ms = 1500): Promise<void> =>
  Promise.race([
    Promise.resolve(p).then(() => undefined),
    new Promise<void>((r) => {
      const t = setTimeout(r, ms)
      t.unref?.()
    })
  ])

async function updateStatusIn(): Promise<UpdateStatusIn> {
  const req = restartConfirm.pending()
  const pending = await getUpdatePending(60_000).catch(() => updatePendingNow())
  return {
    pause: pauseControl.pauseState(),
    work: await Promise.resolve(pauseControl.workSummary()).catch(() => null),
    pending,
    live: liveUpdateState(),
    unavailable: getUpdateStatus().unavailable,
    lastResult: lastUpdateResult(), // as written: the phone tells this update's from the one before by its id
    request: req ? { ...req, projectName: getState().projects.find((p) => p.id === req.projectId)?.name } : null,
    shipFirst: await shipFirstNow().catch(() => false) // the phone's "Update GitHub and PC" (src/shared/shipPipeline.ts)
  }
}

async function updateActReal(action: UpdateAction, o: { mode: 'idle' | 'now'; resumeWork: boolean; projectId?: string }): Promise<void> {
  const state = pauseControl.pauseState()
  switch (action) {
    case 'begin':
      // Mid-pause, what's happening decides (as in the window): "Pause safely now" while quitting stays a quit.
      if (state.purpose === 'shutdown' && state.phase !== 'none' && state.phase !== 'held') return soon(pauseControl.beginQuit(o.resumeWork, 'phone'))
      return new Promise<void>((resolve, reject) => {
        pauseControl.beginUpdate(o.mode, o.resumeWork, { via: 'phone', starter: 'phone', onStart: resolve }).then(resolve, reject)
      })
    case 'quit':
      return soon(pauseControl.beginQuit(o.resumeWork, 'phone'))
    case 'live':
      return void startLiveUpdate()
    case 'cancel':
      return soon(pauseControl.cancelUpdate('phone'))
    case 'force':
      return soon(pauseControl.forceUpdate())
    case 'keepWaiting':
      return soon(pauseControl.keepWaiting())
    case 'resumeHeld':
      return soon(pauseControl.resumeHeldWork())
    case 'stopNow':
      if (o.projectId) pauseControl.stopProjectNow(o.projectId)
      return
  }
}

// The PC chat's note: in the asking project's chat, else Evani.App's own project, else the one picked.
function noteFromPhone(projectId: string | null, kind: 'update' | 'quit' | 'live'): void {
  const st = getState()
  const target = (projectId && visible(projectId) ? projectId : null) ?? st.projects.find((p) => isVibeDeckFolder(p.path))?.id ?? st.selectedProjectId
  if (!target) return
  try {
    chat.postNotice(target, phoneStartedNote(kind), 'info')
  } catch {
    // The chat isn't open: the confirm window says "Started from your phone." too.
  }
}

// Test instances only (scripts/remote-restart-check.mjs, EVANI_REMOTE_RESTART_FAKE=1): a stand-in pause and update
// (pauseControl.useTestPause), so nothing really pauses, builds, installs or closes, and the restart card's own
// path still runs (askUserCore -> attention.ts -> restartConfirm -> beginUpdate -> the stand-in).
const fakeRestart = headless && process.env.EVANI_REMOTE_RESTART_FAKE === '1' ? makeFakeRestart() : null

function fakeResultFromEnv(): unknown {
  try {
    return process.env.EVANI_REMOTE_RESTART_FAKE_RESULT ? JSON.parse(process.env.EVANI_REMOTE_RESTART_FAKE_RESULT) : null
  } catch {
    return null
  }
}

function makeFakeRestart() {
  const work: WorkSummary = {
    projects: [{ projectId: 'fake', name: 'Shop site', orchestratorBusy: true, agents: [{ id: 'a1', task: 'Shop page for phones', worker: 'opus-high' }], held: 0 }],
    busyOrchestrators: 1,
    workingAgents: 1,
    heldMessages: 0,
    // A helper on the helper host: it keeps running through the restart ("Your work keeps going").
    keepsRunning: [{ id: 'h1', projectId: 'fake', projectName: 'Shop site', task: 'Checkout tests for every phone size we support', worker: 'opus-high' }]
  }
  const s = {
    pause: { phase: 'none' } as PauseState,
    pending: { pending: true, reason: 'New code since this version started.', checkedAt: Date.now(), certain: true, kind: { live: false } } as unknown,
    live: { phase: 'idle' } as unknown,
    // The "last update" a relaunched test copy reports, as if the stand-in update had just run (EVANI_REMOTE_RESTART_FAKE_RESULT, JSON).
    lastResult: fakeResultFromEnv(),
    summary: { summary: { committed: ['The phone can restart and update Evani.App'], uncommitted: [], source: 'ai' }, finished: ['Restart & update from the phone'] } as unknown,
    acts: [] as unknown[]
  }
  let emit: (p: PauseState) => void = () => {}
  const set = (p: PauseState) => {
    s.pause = p
    emit(p)
  }
  pauseControl.useTestPause((e) => {
    emit = e
    return {
      state: () => s.pause,
      summary: () => work,
      begin: async (mode, resumeWork, purpose) => {
        s.acts.push({ begin: [mode, resumeWork, purpose] })
        set({ phase: mode === 'idle' ? 'waiting' : 'pausing', mode, resumeWork, purpose, summary: work, step: mode === 'idle' ? 'Waiting for 2 agents to finish…' : 'Pausing 2 agents…', inFlight: [{ projectId: 'fake', projectName: 'Shop site', who: 'Orchestrator', what: 'Bash: npm test', since: Date.now() - 20_000 }], timeoutMs: 60_000 })
      },
      cancel: () => void (s.acts.push('cancel'), set({ phase: 'none' })),
      force: () => void (s.acts.push('force'), set({ ...s.pause, phase: 'updating', step: 'Closing for the update…' })),
      keepWaiting: () => void (s.acts.push('keepWaiting'), set({ ...s.pause, phase: 'pausing' })),
      resumeHeld: () => void (s.acts.push('resumeHeld'), set({ phase: 'none' })),
      stopNow: (projectId) => (s.acts.push(`stopNow:${projectId}`), true)
    }
  })
  ;(globalThis as any).__evaniRemoteRestartTest = {
    acts: () => s.acts,
    state: () => s,
    setPause: (p: PauseState) => set(p),
    setPending: (p: unknown) => {
      s.pending = p
      remoteForward('update:pending', [p])
    },
    setResult: (r: unknown) => void (s.lastResult = r),
    // The orchestrator's restart_and_update asking for your OK: its real card in the chat (restartConfirm.ask).
    ask: (projectId: string, o: { quit?: boolean } = {}) => restartConfirm.ask({ projectId, reason: 'The phone can now restart and update Evani.App.', ...o })
  }
  return {
    status: async (): Promise<UpdateStatusIn> => ({ ...(await updateStatusIn()), pending: s.pending, live: s.live, unavailable: undefined, lastResult: s.lastResult }),
    summary: () => s.summary,
    live: () => {
      s.acts.push('live')
      s.live = { phase: 'running', step: 'Building the new window…' }
      remoteForward('update:liveState', [s.live])
    }
  }
}

const backend: RemoteBackend = {
  composer: phoneComposer,
  composerSend: phoneComposerSend,
  projects: () => ({
    projects: getState().projects.map((p) => ({ ...p })),
    selectedProjectId: getState().selectedProjectId,
    theme: getState().settings.theme,
    // Settings > Models' switches: the phone's pickers leave out what's off.
    models: { disabledModels: getState().settings.disabledModels, disabledEfforts: getState().settings.disabledEfforts, disabledModelEfforts: getState().settings.disabledModelEfforts, modelSettingsVersion: getState().settings.modelSettingsVersion, modelModes: getState().settings.modelModes },
    // The sidebar's groups and project order (src/shared/projectGroups.ts); picked down to ids and names in remoteApiCore.ts.
    projectGroups: getState().projectGroups,
    projectOrder: getState().projectOrder
  }),
  workPauses: () => workPauses(),
  // The paused chat's Resume, the same as the PC's own button. It answers once the resume has started (the project
  // then shows "Resuming"): carrying on can take longer than a phone call waits, and the pause's own updates follow.
  resumeWork: (id) => {
    if (!workPauseOf(id)) throw new Error('This project isn’t paused.')
    resumeWork(id).catch((e) => console.warn(`[remote] resume ${id}: ${(e as Error).message}`))
  },
  hasProject: visible,
  // New project from the paired phone: the desktop's own create path and checks (projectCreate.ts); it joins the list on
  // the PC and every phone without becoming the PC's open project.
  createProject: async (request) => {
    const made = await (await import('./projectCreate')).createProject(request, { select: false, from: 'phone' })
    const project = made.projects.find((p) => p.id === made.projectId)
    console.log(`[remote] a paired phone made the project "${project?.name ?? request.name}"`)
    return { projectId: made.projectId, name: project?.name ?? request.name, ...(made.folderNote ? { folderNote: made.folderNote } : {}) }
  },
  artifactImage: (id, file) => localArtifact(id, file, 'image', MAX_REMOTE_ARTIFACT_BYTES),
  chatOpen: (id) => chat.peekChat(findProject(id)),
  chatQueue: (id) => queue.getQueue(id),
  threads: (id) => activityForViews(id), // Stage 5 S2: with the job record's views (jobReaders.ts)
  prompts: (id) => promptEngineer.getSentMessageViews(id),
  // The owner's paired phone's Threads tab: their own click, absolute like the desktop's (src/shared/ownerArchive.ts).
  archivePrompt:async(id,key,restore)=>setPromptArchived(id,key,await promptEngineer.getSentMessageViews(id),restore,true),
  restoreThread:restoreArchivedThread,
  // A Threads row's Check now and its Nudge it / Restart it: the same main-process calls as the PC's own buttons
  // (threads:checkNow, threads:nudge), for any project the phone can see.
  checkNow: async (id, ids) => (await import('./threadCheckNow')).checkNow(findProject(id).id, ids.slice(0, 50)),
  nudgeThread: async (id, agentId, kind) => (await import('./threadCheckNow')).nudgeThread(findProject(id).id, agentId, kind),
  // A job's own thread box, as the PC's (index.ts queue:thread): an archived thread is restored first, and the words are
  // the owner's, typed on the paired phone (Stage 6 T4's intake: ownerWordIntake.ts, via 'phone').
  sendToThread: (id, agentId, text, mode) => {
    const projectId = findProject(id).id
    if (getActivity(projectId).runs.some((r) => r.id === agentId && r.archived)) restoreArchivedThread(projectId, agentId)
    ownerThreadMessage(projectId, agentId, text, 'phone')
    return queue.sendToThread(projectId, agentId, text, mode, [], true, 'phone')
  },
  removeThreadMessage: (id, messageId) => queue.removeThreadMessage(findProject(id).id, messageId),
  retryThreadMessage: (id, messageId) => queue.retryThreadMessage(findProject(id).id, messageId),
  nextSteps: (id) => getNextSteps(id),
  mailAccounts: (id) => remoteMail.accounts(id),
  mailFolders: (id, accountId) => remoteMail.folders(id, accountId),
  mailList: (id, accountId, folder, query, offset, box) => remoteMail.list(id, accountId, folder, query, offset, box),
  mailMessage: (id, accountId, folder, uid) => remoteMail.message(id, accountId, folder, uid),
  chatSend: (id, text, mode) => queue.send(id, text, [], mode, { byYou: true, owner: 'phone' }), // yours: no pause holds it; typed on your paired phone, so it carries your last word (ownerWord.ts)
  accounts: () => listAccounts(false),
  providerAccounts: () => refreshCodexUsage(),
  accountsUsage: () => usageTest?.accounts ?? accountsUsage(),
  usage: (accountId) => (usageTest?.accounts ? (usageTest.accounts.find((a) => a.accountId === (accountId ?? 'default'))?.limits ?? []) : getUsage(accountId)),
  usageForecast: () => (headless ? [] : getUsageForecast()),
  usagePauses: () => usagePauses(), // the sidebar's own list (usagePause:list), for the phone's AI usage panel
  cacheToday: () => usageTest?.cache ?? cacheToday(),
  awayGet: () => awaySettings(),
  awaySet: (on) => setAway({ on }), // the same switch as the sidebar's "I'm away"
  nextStepTrigger: (id, stepId, change) => changeTrigger(id, stepId, change), // the same as the Next steps tab (stepTriggers.ts)
  asks: () => askRequests(),
  // The same as the card on the PC (askUserCore.answer). Run "from the phone", so a restart card's own path says so (remoteOrigin.ts).
  answerAsk: (id, answer) => fromPhone(() => answerAskFromPhone(id, answer)),
  researchChoose: (projectId, cardId, picks, modes) => remoteResearchChoose(projectId, cardId, picks, modes), // the same as the Prior art card on the PC
  dismissAsk: (id) => dismissAskFromPhone(id), // the same as the card's Dismiss (ask:dismiss)
  noticedAsks: (ids) => void markNoticed(ids), // the notification list's "opened" mark (shared/noticeList.ts)
  checkAsk: (id, check) => checkAskFromPhone(id, check), // the same as the ready card's Looks good / Needs changes (ask:check), words only
  restoreSkipped: (projectId, skipId) => queue.restoreSkipped(projectId, skipId), // the same as "Send it anyway" (queue:restoreSkipped)
  startHeldNow: (projectId, heldId) => queue.startHeldNow(projectId, heldId), // the same as the held list's Send now (queue:startHeldNow)
  cloudStatus: () => evaniClient().cloudStatus(),
  cloudQuote: input => evaniClient().cloudQuote(input),
  cloudCheckout: (quoteId, requestId) => evaniClient().cloudCheckout(quoteId, requestId),
  cloudReceipt: orderId => evaniClient().cloudPurchaseReceipt(orderId),
  evaniStatus: () => evaniRemoteRead('status'),
  evaniLibrary: (query, kind) => evaniRemoteRead('library', { q: query, ...(kind ? { kind } : {}) }),
  evaniImageOrigin: () => evaniServerOrigin(),
  // The Prompt engineer: the PC's own cards and card buttons (promptEngineer.ts), so Settings' on/off, model and
  // effort decide here too. The phone sends words only (no pictures) and its rewrites are rate limited (remoteApiCore.ts).
  engineerSend: (id, text, mode, allowCard) => promptEngineer.engineerPrompt(id, text, { mode, source: 'phone', allowCard }),
  // Each card with its Helper settings (the worker list, QQloop's default, whether TMS is offered): worked out here, drawn on the phone.
  engineerCards: (id) => promptEngineer.withPhoneHelper(promptEngineer.getCards(id)),
  engineerAskAgain: (id, cardId, answers) => promptEngineer.withPhoneHelper(promptEngineer.askAgain(id, cardId, promptEngineer.checkPhoneAnswers(id, answers))),
  // The phone's card has no Visual review tick, so a phone's Confirm never turns it on, even for work you can see
  // (its default on the PC's card: src/shared/qqReviewKinds.ts qqVisualReviewOf).
  // The worker and switches the owner set on the phone's Helper settings count as on the PC's card (the worker is checked against the roster again).
  engineerConfirm: (id, cardId, answers) => promptEngineer.confirmCard(id, cardId, { ...promptEngineer.checkPhoneAnswers(id, answers), visualReview: false }),
  engineerOriginal: (id, cardId) => promptEngineer.sendOriginal(id, cardId),
  engineerCancel: (id, cardId) => promptEngineer.cancelPhoneCard(id, cardId),
  updateStatus: () => (fakeRestart ? fakeRestart.status() : updateStatusIn()),
  updateSummary: () => (fakeRestart ? fakeRestart.summary() : getUpdateSummary()),
  updateAct: (action, o) => (fakeRestart && action === 'live' ? fakeRestart.live() : updateActReal(action, o)),
  noteFromPhone,
  pageBuild: () => pcPageBuild(),
  // A phone paired with several PCs names this one by it (pc.name).
  pcName: () => os.hostname(),
  pagesStatus: () => pages().state(),
  pagesUpdate: () => startPagesUpdate(),
  lanRoute: () => lanRoute(),
  // Phone approvals (phoneApproval.ts registers its port): requests an agent sent (phone approvals are always on: Bible TOOL-21).
  approvals: () => approvalPort?.list() ?? [],
  approvalChunk: (projectId, id, offset) => {
    if (!approvalPort) throw new RemoteRefusal('That approval is no longer waiting.')
    return approvalPort.chunk(projectId, id, offset)
  },
  approvalDecide: (projectId, id, decision) => {
    if (!approvalPort) throw new RemoteRefusal('That approval is no longer waiting.')
    return approvalPort.decide(projectId, id, decision)
  },
  adminList: () => adminPort?.list() ?? { waiting: [], active: [] },
  adminDecide: (projectId, id, decision, deviceId) => {
    if (!adminPort) throw new RemoteRefusal('That admin approval is no longer waiting.')
    return adminPort.decide(projectId, id, decision, pairedDevice(deviceId))
  },
  adminStop: (projectId, id, deviceId) => {
    if (!adminPort) throw new RemoteRefusal('That admin approval has already ended.')
    return adminPort.stop(projectId, id, pairedDevice(deviceId))
  },
  // Stage 5 S7 (jobs.phone, jobPhone.ts): the switch's mode for what rides along (only once a page reads it), a page's
  // hello, one row's timeline (the PC's own jobs:timeline answer, switch on) and the page's shadow report.
  phoneMode: () => phoneExtrasMode(),
  phoneHello: (deviceId, hello) => phoneHello(deviceId, hello),
  jobsTimeline: (id, ref, all) => phoneTimeline(findProject(id).id, ref, all),
  phoneSeen: (id, deviceId, seen) => void phoneSeen(id, deviceId, seen),
  // Finished cards and pins (finishedCards.ts, TOOL-29): the same calls as the PC chat's. A comment to the orchestrator
  // is the owner's own words typed on his paired phone, so it goes in as his message, like chat.send.
  finishedView: async (id) => (await import('./finishedCards')).finishedView(findProject(id).id),
  finishedPicture: async (id, rel) => (await import('./finishedCards')).finishedPicture(findProject(id).id, rel),
  finishedAct: async (id, op) => {
    const projectId = findProject(id).id
    const r = await (await import('./finishedCards')).finishedAct(projectId, op)
    if (!r.ok || !r.message) return r
    await queue.send(projectId, r.message, [], 'queue', { byYou: true, owner: 'phone' })
    return { ...r, posted: true }
  },
  // The phone stream deck (streamDeck.ts): the deck checks every press itself (remoteDevicePaired below, replays,
  // the button bound on its current deck, the arguments) before Evani.Live's action runs.
  deckSync: (revision) => deckSync(revision),
  deckImage: (hash) => deckImage(hash),
  deckPress: (deviceId, press) => deckPress(deviceId, press),
  // Every card answerable on the phone (the owner, 2026-11-17: "all card ls should ba answerable on the phone no card
  // should push to open on pc"; src/shared/remoteCards.ts). Each runs the PC's own code for that card.
  askReading: async (askId) => (await import('./askUserControl')).phoneReading(askId),
  askPicture: async (askId, picture) => (await import('./askUserControl')).phoneCardPicture(askId, picture.index),
  embedOpen: async (id, embedId, key) => (await import('./chatEmbeds')).phoneEmbedOpen(findProject(id).id, embedId, key),
  cardAct: (id, op) => phoneCardAct(findProject(id).id, op),
  // A part of a card's big picture, video or PDF (src/shared/phoneMedia.ts): the file found again through the same card
  // as when it was opened (askUserControl.ts phoneCardFile, chatEmbeds.ts phoneEmbedFile), then one piece or one page.
  cardMedia: (id, via, part) => phoneCardMedia(findProject(id).id, via, part),
  // A job that couldn't finish: Try again, the PC's own thread:tryAgain (index.ts).
  tryAgainThread: async (id, runId) => (await import('./workerResume')).resumeTryAgain(findProject(id).id, String(runId)),
  // EVANI AI's all-projects Disk clean-up card (src/shared/phoneDisk.ts): only while it is the newest in her chat.
  diskRead: (cardId, read) => runDiskRead(cardId, read, diskCardDeps(), refuseWith),
  diskAct: (cardId, op) => runDiskOp(cardId, op, diskCardDeps(), refuseWith),
  // The phone's Clean Up tab (src/shared/phoneCleanup.ts): this PC's own Disk Clean Up only, given nothing by the phone.
  cleanupStatus: async () => (await thePhoneCleanup()).status(),
  cleanupStart: async () => (await thePhoneCleanup()).start(),
  mailFinish: async (id, setupId, secret) => {
    const projectId = findProject(id).id
    const card = askRequests().find((r) => r.projectId === projectId && r.state === 'pending' && r.source === 'mail' && r.mail?.id === setupId)
    if (!card?.mail) throw new RemoteRefusal('Not allowed: that card is no longer waiting.')
    if (card.mail.kind === 'account' && (card.mail.signIn === 'microsoft' || card.mail.signIn === 'google')) throw new RemoteRefusal('Not allowed: that sign-in is no longer supported.')
    return (await import('./mail')).phoneFinishMail(projectId, card.mail.kind, setupId, secret)
  }
}

// A chat card's own button pressed on the owner's paired phone (card.act; src/shared/phoneCardActs.ts): only while that
// card is in the project's chat and still waiting, then the same main-process call as the PC card's button
// (phoneCardsCore.ts runCardAct checks; these are the PC buttons' own handlers).
async function phoneCardAct(projectId: string, op: CardOp): Promise<{ ok: boolean; text?: string }> {
  const project = findProject(projectId)
  return runCardAct(
    op,
    {
      items: async () => ((await chat.peekChat(project)).items ?? []) as ChatItem[],
      xLoginWaiting: () => askRequests().some((r) => r.projectId === projectId && r.state === 'pending' && r.source === 'xlogin'),
      permissionWaiting: (itemId) => chat.cardStillWaiting(projectId, itemId),
      handoff: async (cardId, action) => (await import('./handoffControl')).phoneHandoff(cardId, action), // handoff:send / handoff:dismiss
      safeguardFresh: async () => (await import('./safeguardControl')).freshAfterSafeguard(projectId), // safeguard:fresh
      safeguardModel: async (card, model) => (await import('./safeguardControl')).switchModelAfterSafeguard(projectId, card, model as WorkerModel), // safeguard:switchModel
      ownModelRetry: () => chat.restartChat(project), // chat:restart
      ownModelToClaude: async () => (await import('./modelProviders')).setChatProvider(projectId, null), // project:setChatProvider
      studioDecide: async (reviewId, status, comment) => (await import('./appStudioReview')).decide(projectId, reviewId, { status, ...(comment ? { comment } : {}) }), // studio:decide
      researchAsk: async (cardId, question) => (await import('./research')).remoteResearchAsk(projectId, cardId, question), // research:ask
      xSignIn: async () => (await import('./xWeb')).signIn(projectId, 'user'), // the X tab's own sign-in
      // The permission row's buttons (index.ts chat:permission, chat:permission-folder, chat:key-choice).
      dismissCard: async (itemId) => (await import('./cardDismiss')).dismissCard(projectId, itemId), // card:dismiss
      permission: (itemId, choice) => {
        if (choice === 'folder') chat.answerPermissionFolder(projectId, itemId)
        else if (choice === 'freely' || choice === 'once' || choice === 'app-wide') chat.answerKeyChoice(projectId, itemId, choice)
        else chat.answerPermission(projectId, itemId, choice === 'allow')
      }
    },
    (why) => {
      throw new RemoteRefusal(why)
    }
  )
}

const refuseWith = (why: string): never => {
  throw new RemoteRefusal(why)
}

async function phoneCardMedia(projectId: string, via: MediaVia, part: MediaPart): Promise<unknown> {
  const found =
    via.via === 'embed'
      ? await (await import('./chatEmbeds')).phoneEmbedFile(projectId, via.embedId, via.key)
      : await (await import('./askUserControl')).phoneCardFile(via.askId, via.via === 'picture' ? via.index : undefined)
  if (!found) throw new RemoteRefusal(MEDIA_WORDS.gone)
  return phoneMediaPart(found.file, found.name, part, async (file, page, width) => (await import('./pdfPages')).pdfPage(file, page, width))
}

// The phone's Clean Up tab (main/phoneCleanupCore.ts): one run at a time of this PC's own Disk Clean Up (diskClean.ts
// phoneCleanup, the PC tab's Check of every project), its last runs kept in the data folder, and connected phones told
// when a run starts and ends. The hub has already checked the phone is paired and may send (cleanup.start's scope).
const CLEANUP_FILE = 'phone-cleanup.json'
let phoneCleanupRuns: PhoneCleanup | null = null
let cleanupEngine: CleanupEngine | null = null
async function thePhoneCleanup(): Promise<PhoneCleanup> {
  cleanupEngine = (await import('./diskClean')).phoneCleanup
  return (phoneCleanupRuns ??= createPhoneCleanup({
    engine: () => cleanupEngine,
    now: Date.now,
    newId: () => randomId(12),
    load: () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), CLEANUP_FILE), 'utf8'))?.runs
      } catch {
        return []
      }
    },
    save: (runs) => {
      const file = path.join(app.getPath('userData'), CLEANUP_FILE)
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ runs }, null, 2))
      fs.renameSync(`${file}.tmp`, file)
    },
    changed: (view) => remoteForward('cleanup:update', [view]),
    refuse: refuseWith,
    mask: (text) => maskSecretShapes(maskPaths(text)),
    log: (line) => console.log(line)
  }))
}

// EVANI AI's Disk clean-up card on the phone: the newest such card in her chat is the open one (DiskAllChatCard.tsx folds
// the older ones); a confirm counts once; every handler is the PC tab's own (diskClean.ts phoneDiskPort).
const diskOnce = onceGuard()
const DISK_PLACES = new Set(['evani-engines', 'evani-work']) // diskScanCore.ts ENGINE_PLACE_ID, WORK_PLACE_ID
function diskCardDeps(): import('../shared/phoneDisk').DiskCardDeps {
  const port = async () => {
    const p = (await import('./diskClean')).phoneDiskPort
    if (!p) throw new Error('Disk clean-up isn’t ready yet. Try again in a moment.')
    return p
  }
  return {
    newestCard: async () => {
      const items = ((await chat.peekChat(findProject(ASSISTANT_ID))).items ?? []) as ChatItem[]
      let best: { id: string; at: number } | null = null
      for (const i of items) if (i.kind === 'disk-all' && (!best || i.at > best.at || (i.at === best.at && i.id > best.id))) best = { id: i.id, at: i.at }
      return best?.id ?? null
    },
    projectOk: (projectId) => visible(projectId) || DISK_PLACES.has(projectId),
    once: (id) => diskOnce.take(id),
    read: async (r: DiskRead) => {
      const p = await port()
      return r.kind === 'all' ? p.allStatus() : r.kind === 'list' ? p.status(r.projectId) : p.toolsStatus()
    },
    act: async (op: DiskOp) => {
      const p = await port()
      switch (op.kind) {
        case 'delete':
          return p.remove(op.projectId, op.scanId, op.ids)
        case 'keep':
          return p.keep(op.projectId, op.itemId, op.on)
        case 'look':
          return p.look(op.projectId)
        case 'check':
          // (Only its own press: the check itself runs on, as the tab's does, and its progress comes as events.)
          void Promise.resolve(p.checkAll(op.removing)).catch((e) => console.warn(`[remote] disk check: ${(e as Error).message}`))
          return { ok: true }
        case 'cancel':
          return p.cancel()
        case 'tools-look':
          return p.toolsLook()
        case 'tools-preview':
          return p.toolsPreview(op.taskId)
        case 'tools-run':
          return p.toolsRun(op.previewId)
      }
    }
  }
}

// A paired, not revoked phone (the pairing book; a revoked phone is taken out of it and its key refused).
export function remoteDevicePaired(deviceId: string): boolean {
  return remoteEntitled() && !!thePairing().device(deviceId)
}
setPhonePcBuild(() => pcPageBuild())

// ---- Phone approvals (docs/remote.md "Phone approvals") ----
// phoneApproval.ts registers itself here, so this file needn't import it (it imports this one).

export interface ApprovalPort {
  list(): unknown
  chunk(projectId: string, id: string, offset: number): unknown
  decide(projectId: string, id: string, decision: PhoneApprovalDecision): unknown
}
let approvalPort: ApprovalPort | null = null
export function setApprovalPort(port: ApprovalPort): void {
  approvalPort = port
}

// ---- Owner-approved admin work (src/shared/adminJobs.ts, SAFE-33) ----
// adminJobs.ts registers itself here. A phone's Yes or No carries its own name (the pairing's), for the admin log.

export interface AdminPort {
  list(): unknown
  decide(projectId: string, id: string, decision: { yes: boolean }, device: { id: string; name: string }): unknown
  stop(projectId: string, id: string, device: { id: string; name: string }): unknown
}
let adminPort: AdminPort | null = null
export function setAdminPort(port: AdminPort): void {
  adminPort = port
}
const pairedDevice = (deviceId: string): { id: string; name: string } => {
  const d = deviceId ? thePairing().device(deviceId) : null
  if (!d) throw new RemoteRefusal('Not allowed: this phone isn’t paired.')
  return { id: d.id, name: d.name }
}

// Evani Remote is on, part of the account, and at least one phone is paired (phone approvals need one).
export function remotePhonesPaired(): boolean {
  return cfg().enabled && remoteEntitled() && thePairing().devices().length > 0
}

// The paired phones, by id and name (owner-approved admin work, S8: which ones were paired when its switch was turned on).
export function remotePairedDevices(): { id: string; name: string }[] {
  try {
    return thePairing().devices().map((d) => ({ id: d.id, name: d.name }))
  } catch {
    return []
  }
}
// A phone was paired or removed (adminJobs.ts says so in an approved job's chat and on the other phones).
const pairingListeners: (() => void)[] = []
export function onPairingChanged(fn: () => void): void {
  pairingListeners.push(fn)
}
const pairingChanged = (): void => {
  for (const fn of pairingListeners) {
    try {
      fn()
    } catch (e) {
      console.warn(`[remote] pairing listener: ${(e as Error).message}`)
    }
  }
}

// ---- The Android app (android/remote/) ----

// Where the built app is: next to the phone page (the build copies it there,
// electron.vite.config.ts), else the source folder's resources/android.
async function androidDir(): Promise<string | null> {
  const dirs = [path.join(__dirname, '../renderer/android'), path.join(app.getAppPath(), 'resources', 'android'), path.join(__dirname, '../../resources/android'), path.join(process.cwd(), 'resources', 'android')]
  for (const dir of new Set(dirs)) {
    try {
      await fs.promises.access(path.join(dir, 'evani-remote.apk'))
      await fs.promises.access(path.join(dir, 'evani-remote.json'))
      return dir
    } catch { /* try the next installed location */ }
  }
  return null
}

// Only cache the installed version. The current relay and address still
// decide whether to offer a link and where it goes on every view.
const androidVersion = createViewLookup<string | null>({
  max: 1, freshMs: value => value ? 60_000 : 10_000,
  async find() {
    const dir = await androidDir()
    if (!dir) return null
    const raw = await fs.promises.readFile(path.join(dir, 'evani-remote.json'), 'utf8')
    return parseAndroidAppInfo(JSON.parse(raw))?.versionName ?? null
  }
}, sendView)

// Where a phone gets it: the relay's copy (relay/pack-page.mjs packs this build's app with the page); a hidden
// test copy offers its own server's download page.
function androidAppView(): RemoteView['android'] {
  if (!info && !relaySetUp()) return undefined
  const versionName = androidVersion('installed')
  if (!versionName) return undefined
  const url = info ? `${info.url.replace(/\/+$/, '')}${ANDROID_PAGE_PATH}` : `${relayUrl()}${APK_PATH}`
  return { url, versionName }
}

// ---- Running it ----

let pairing: Pairing | null = null
let hub: Hub | null = null
let transport: RemoteServer | null = null // a hidden test copy's own server only
let info: RemoteTransportInfo | null = null
let problem: string | undefined
let offerUrl: string | null = null
let ui: WebContents | null = null

function thePairing(): Pairing {
  return (pairing ??= createPairing({
    now: Date.now,
    newId: () => randomId(12),
    newSecret: () => toB64(randomBytes(32)),
    load: () => cfg().book,
    save: (book) => {
      cfg().book = book
      save()
    },
    sameSecret: (a, b) => {
      const x = fromB64(a, 64)
      const y = fromB64(b, 64)
      return !!x && !!y && sameBytes(x, y)
    }
  }))
}

function theHub(): Hub {
  return (hub ??= createHub({
    keys: desktopKeys(),
    pairing: thePairing(),
    call: async (device, method, args) => {
      if (!remoteEntitled()) throw new RemoteRefusal('Evani Remote is not part of this account.')
      try {
        return await callRemote(backend, device.scope, method, args, { deviceId: device.id })
      } catch (e) {
        if (e instanceof RemoteRefusal) throw e
        // The app's own errors in plain words, with anything key-shaped masked.
        throw new Error(maskSecretShapes((e as Error)?.message ?? 'Something went wrong.'))
      }
    },
    onChange: () => {
      relay?.allowChanged() // paired or revoked: the relay lets that phone in, or cuts it off
      sendView()
      pairingChanged()
    },
    log: (line) => console.log(line)
  }))
}

// ---- Evani's relay (relay/, remoteRelayCore.ts) ----
// Dials out to the relay while Remote is on and Premium is active, and hands each
// phone that comes through to the same hub. A headless test copy only uses a relay
// it is given (EVANI_RELAY_URL), never the hosted one.

let relay: ReturnType<typeof createRelayTransport> | null = null
let offerWhenRelay = false // Settings asked for a QR code while the relay wasn't connected
// Since when the code has waited for the relay to come in (offerWay), and the timer that ends the wait.
let offerWaitSince: number | null = null
let offerWaitTimer: ReturnType<typeof setTimeout> | null = null

function clearOfferWait(): void {
  offerWaitSince = null
  if (offerWaitTimer) clearTimeout(offerWaitTimer)
  offerWaitTimer = null
}

const relayUrl = (): string => relayBase(process.env.EVANI_RELAY_URL) ?? relayBase(cfg().relayUrl) ?? DEFAULT_RELAY_URL
const relayWanted = (): boolean => !headless || !!relayBase(process.env.EVANI_RELAY_URL)

function startRelay(): void {
  const st = relay?.view().status
  if (st === 'off' || st === 'not-premium') relay = null // it stopped itself (Premium was off when it dialled)
  if (relay || !cfg().enabled || !relayEntitled() || !relayWanted()) return
  const h = theHub()
  const r = createRelayTransport({
    base: relayUrl(),
    signKeys: relaySignKeys(),
    boxKeys: desktopKeys(),
    open: (url) => new WebSocket(url, { maxPayload: MAX_PHONE_FRAME_BYTES + CHANNEL_HEADER_BYTES + 64 * 1024, handshakeTimeout: 15_000 }) as unknown as PcSocket,
    entitled: () => cfg().enabled && relayEntitled(),
    allowed: () => allowedRelayIds(thePairing().devices(), cfg().relayPeers ?? {}),
    onPeer: (devicePk, relayId) => {
      void checkRelayPage('phone') // a phone came in through the relay: is its page current? (rate limited)
      const c = cfg()
      if (c.relayPeers?.[devicePk] === relayId) return
      c.relayPeers = prunePeers(thePairing().devices(), { ...c.relayPeers, [devicePk]: relayId })
      save()
      relay?.allowChanged()
    },
    onStatus: (v) => {
      // A code was asked for while the relay was resting or reconnecting: make it again through the relay.
      if (v.status === 'connected' && offerWhenRelay) {
        offerWhenRelay = false
        newOffer()
        return
      }
      sendView()
    },
    log: (line) => console.log(line)
  })
  relay = r
  void r.start((link) => h.attach(link))
  watchRelayPage(true)
}

async function stopRelay(): Promise<void> {
  const r = relay
  relay = null
  watchRelayPage(false)
  await r?.stop().catch(() => undefined)
}

const relayConnected = (): boolean => relay?.view().status === 'connected'

// ---- Straight over the home network (remoteLanCore.ts, docs/remote.md "Home network") ----
// While Remote is on, a paired phone on the same Wi-Fi reaches the hub directly instead of through the relay.
// Only this PC's private home-network addresses, only a WebSocket carrying the hub's own sealed frames, only
// reconnecting phones (pairing stays on the relay). A phone learns the addresses through link.direct once it is
// in. Restarted when the PC's addresses change (another Wi-Fi). Never in a headless test copy (tests drive
// remoteLanCore directly on 127.0.0.1).

let lan: LanListener | null = null
let lanRunningKey = ''
let lanBusy: Promise<void> | null = null

const lanWanted = (): boolean => !headless && cfg().enabled && remoteEntitled()

function syncLan(): Promise<void> {
  return (lanBusy ??= syncLanNow()
    .catch((e) => console.log(`[remote lan] couldn't start: ${(e as Error).message}`))
    .finally(() => {
      lanBusy = null
    }))
}

async function syncLanNow(): Promise<void> {
  const hosts = lanWanted() ? lanHosts(os.networkInterfaces()) : []
  const key = lanKey(hosts)
  if (lan && key === lanRunningKey) return
  if (lan) {
    if (hosts.length) console.log('[remote lan] the home-network address changed: starting again')
    await dropLan()
  }
  if (!hosts.length) return
  const make = (port: number) =>
    createLanListener({
      hosts,
      port,
      relayOrigin: new URL(relayUrl()).origin,
      onListening: (p) => {
        if (cfg().lanPort !== p) {
          cfg().lanPort = p
          save()
        }
      },
      log: (line) => console.log(line)
    })
  const h = theHub()
  let l = make(cfg().lanPort ?? 0)
  try {
    await l.start((link) => h.attach(link))
  } catch (e) {
    // The saved port is taken: any free one (phones learn the new one through link.direct over the relay).
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || !cfg().lanPort) throw e
    l = make(0)
    await l.start((link) => h.attach(link))
  }
  if (!lanWanted()) return void (await l.stop()) // turned off while it was starting
  lan = l
  lanRunningKey = key
}

// Off: waits for a start under way, then closes the listener and its phones' links.
async function stopLan(): Promise<void> {
  await lanBusy
  await dropLan()
}

async function dropLan(): Promise<void> {
  const l = lan
  lan = null
  lanRunningKey = ''
  await l?.stop().catch(() => undefined)
}

// What link.direct tells a paired phone: this PC's home-network addresses and port, or null.
function lanRoute(): { port: number; hosts: string[] } | null {
  const port = lan?.port()
  const hosts = lan?.hosts().map((h) => h.address) ?? []
  return port && hosts.length ? { port, hosts } : null
}

// ---- Phone screens on the relay (shared/relayPage.ts, docs/remote.md "Phone screens on the relay") ----
// The relay serves its own packed copy of the phone page, refreshed only when the relay is deployed. Now and
// then (at start, so after every Restart & update; when a relay phone connects or Settings opens, at most every
// few minutes; else every few hours) this asks the relay's public /version.json which build it has, and
// Settings › Evani Remote and a one-time notice say so in plain words when it is older than this PC's; a PC that can
// deploy then refreshes it by itself (autoRefreshPages). Unknown (offline, an error, an odd answer) shows nothing, and no error either.

const RELAY_FETCH_MS = 8_000
const RELAY_FIRST_CHECK_MS = 20_000 // after the relay starts: let the app settle first

// A headless test copy can stand in a different PC build (scripts/relay-page-check.mjs), to show the phone's banner.
const testPageBuild = headless && isBuildId(process.env.EVANI_REMOTE_TEST_PAGE_BUILD) ? process.env.EVANI_REMOTE_TEST_PAGE_BUILD : null
const pcPageBuild = (): string | null => testPageBuild ?? pageBuildOf(path.join(__dirname, '../renderer'))

let relayPage: { state: RelayPageState; pc: string | null; relay: string | null; at: number | null } = { state: 'unknown', pc: null, relay: null, at: null }
let relayPageAsking = false
let relayPageTimer: NodeJS.Timeout | null = null
let relayPageFirst: NodeJS.Timeout | null = null

// A relay is set up: Remote on, Premium, and the PC dials Evani's relay (connected or trying).
const relaySetUp = (): boolean => {
  const st = relay?.view().status
  return !!relay && st !== 'off' && st !== 'not-premium'
}

const pcPageBuiltAt = (): number | null => pageBuiltAtOf(path.join(__dirname, '../renderer'))

// The relay's build and when it was built: `built` in /version.json, else (a copy packed before that existed) the date of
// its /remote.html, which is when it was put there. Offline or odd answers: nulls.
async function lookRelay(): Promise<{ build: string | null; at: number | null }> {
  let build: string | null = null
  let at: number | null = null
  try {
    const r = await fetch(`${relayUrl()}/version.json`, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(RELAY_FETCH_MS) })
    if (r.ok && /json/.test(r.headers.get('content-type') ?? '')) {
      const body: unknown = await r.json()
      build = relayBuildFrom(body)
      at = relayBuiltFrom(body)
    }
    if (build && at === null) {
      const h = await fetch(`${relayUrl()}/remote.html`, { method: 'HEAD', cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(RELAY_FETCH_MS) })
      const when = Date.parse(h.headers.get('last-modified') ?? '')
      if (h.ok && isTime(when)) at = when
    }
  } catch {
    // Offline or slow: unknown, so nothing shows.
  }
  return { build, at }
}

// The relay's copy against this PC's, from a fresh look (never rate limited: the update's guard uses it).
async function lookOrder(): Promise<RelayPageState> {
  const seen = await lookRelay()
  const pc = pcPageBuild()
  relayPage = { state: relayPageState(pc, seen.build, pcPageBuiltAt(), seen.at), pc, relay: seen.build, at: Date.now() }
  return relayPage.state
}

async function checkRelayPage(reason: CheckReason): Promise<void> {
  if (!relaySetUp() || !shouldCheck(relayPage.at, Date.now(), reason, relayPageAsking)) return
  relayPageAsking = true
  const before = relayPage.state
  try {
    const seen = await lookRelay()
    const relayBuild = seen.build
    const pc = pcPageBuild()
    relayPage = { state: relayPageState(pc, relayBuild, pcPageBuiltAt(), seen.at), pc, relay: relayBuild, at: Date.now() }
    if (relayPage.state !== before) console.log(`[remote] phone screens on the relay: ${relayPage.state}${relayPage.state === 'stale' || relayPage.state === 'newer' ? ` (relay ${relayBuild}, this PC ${pc})` : ''}`)
  } finally {
    relayPageAsking = false
  }
  sendView()
  autoRefreshPages()
}

// The relay's copy is older than this PC's (after a Restart & update): refresh it by itself, with no Yes/No
// (phonePagesCore.ts shouldAutoRefresh has the rules; the owner's choice, 2026-11-09). Phones are told when it's done
// (pages() afterDone) and reload by themselves.
const autoRefreshTried = new Set<string>()
function autoRefreshPages(): void {
  const p = pages()
  const st = p.state()
  const go = shouldAutoRefresh({ state: relayPage.state === 'unknown' ? 'unknown' : relayPage.state, available: st.available, phase: st.phase, pc: relayPage.pc, relay: relayPage.relay, headless, tried: autoRefreshTried })
  if (!go || !relayPage.pc || !relayPage.relay) return
  autoRefreshTried.add(autoRefreshKey(relayPage.relay, relayPage.pc))
  console.log(`[remote] phone screens on the relay are older (relay ${relayPage.relay}, this PC ${relayPage.pc}): refreshing them by itself`)
  void p.start()
}

function watchRelayPage(on: boolean): void {
  if (relayPageTimer) clearInterval(relayPageTimer)
  if (relayPageFirst) clearTimeout(relayPageFirst)
  relayPageTimer = relayPageFirst = null
  if (!on) return
  relayPageFirst = setTimeout(() => void checkRelayPage('start'), RELAY_FIRST_CHECK_MS)
  relayPageFirst.unref?.()
  relayPageTimer = setInterval(() => void checkRelayPage('timer'), EVERY_MS)
  relayPageTimer.unref?.()
}

function relayPageView(): RemoteView['relayPage'] {
  if (!relaySetUp() || (relayPage.state !== 'stale' && relayPage.state !== 'newer') || !relayPage.pc || !relayPage.relay) return undefined
  const own = getState().projects.find((p) => isVibeDeckFolder(p.path))
  return {
    stale: relayPage.state === 'stale',
    newer: relayPage.state === 'newer',
    pcBuild: relayPage.pc,
    relayBuild: relayPage.relay,
    notice: showNotice(relayPage.state, relayPage.relay, cfg().relayPageNoticed),
    ...(own ? { askProjectId: own.id } : {}),
    pages: pages().state()
  }
}

// Update phone screens (phonePagesCore.ts): from a phone (pages.update) or Settings (remote:updatePages). One at a
// time; the guard looks at the relay afresh first, so an older copy never goes over a newer one; afterwards the
// check runs again so the notice clears.
let pagesUpdater: ReturnType<typeof createPhonePages> | null = null
function pages(): ReturnType<typeof createPhonePages> {
  return (pagesUpdater ??= createPhonePages({
    rendererDir: path.join(__dirname, '../renderer'),
    relay: () => (relayPage.state === 'stale' || relayPage.state === 'newer' || relayPage.state === 'same' ? relayPage.state : 'unknown'),
    guard: async () => {
      const s = await lookOrder()
      return s === 'newer' ? 'newer' : s === 'same' ? 'same' : 'ok'
    },
    afterDone: async () => {
      const now = await lookOrder()
      sendView()
      // Connected phones look at the relay's /version.json again and reload by themselves (silentReload.ts).
      if (now === 'same') remoteForward('page:changed', [])
    },
    onChange: () => sendView()
  }))
}
// Starts the update without waiting for it (a deploy takes minutes); the state says how it stands.
function startPagesUpdate(): PagesState {
  void pages().start()
  return pages().state()
}

function relayView(entitled: boolean): RelayView {
  if (relay) return relay.view()
  return relayIdle({ entitled, enabled: cfg().enabled, base: relayUrl(), id: entitled ? relayIdOf(relaySignKeys().publicKey) : '' })
}

// Phones reach this PC through Evani's relay (startRelay) and, at home, the home-network listener (syncLan).
// A hidden test copy also gets its own phone server on 127.0.0.1 (remoteServer.ts), for the headless checks;
// a real copy never listens anywhere else.
const WATCH_MS = 60_000 // while on: the relay back after it stopped, the home-network listener after a new Wi-Fi

let starting: Promise<void> | null = null
let watchTimer: NodeJS.Timeout | null = null
let ticking = false

// One start at a time: a second call waits for the first. The relay starts here too.
function start(): Promise<void> {
  startRelay()
  void syncLan()
  if (!headless || transport || !remoteEntitled()) return Promise.resolve()
  return (starting ??= startNow().finally(() => {
    starting = null
  }))
}

// A hidden test copy's own server, on this PC only.
async function startNow(): Promise<void> {
  if (!cfg().enabled) return

  const rendererDir = path.join(__dirname, '../renderer')
  const android = await androidDir()
  const icon = (name: string) => [path.join(app.getAppPath(), 'resources', name), path.join(__dirname, '../../resources', name), path.join(process.cwd(), 'resources', name)].find((f) => fs.existsSync(f))
  const make = (port: number) =>
    createRemoteServer({
      hosts: ['127.0.0.1'],
      names: ['localhost'],
      port,
      rendererDir,
      icons: { small: icon('icon.png'), large: icon('icon-1024.png') },
      androidDir: android,
      imageOrigins: () => [evaniServerOrigin()].filter((o): o is string => !!o),
      onListening: (p) => {
        if (cfg().port !== p) {
          cfg().port = p
          save()
        }
      },
      log: (line) => console.log(line)
    })
  const h = theHub()
  let t = make(cfg().port ?? 0)
  let started: RemoteTransportInfo
  try {
    started = await t.start((link) => h.attach(link))
  } catch (e) {
    // The saved port is taken: any free one (the phone pairs again at the new address).
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE' && cfg().port) {
      t = make(0)
      started = await t.start((link) => h.attach(link))
    } else throw e
  }
  if (!cfg().enabled) {
    await t.stop() // turned off while it was starting
    return
  }
  transport = t
  info = started
  problem = undefined
}

async function stop(): Promise<void> {
  if (starting) await starting.catch(() => undefined)
  hub?.closeAll()
  thePairing().cancelOffer()
  relay?.ticket(null)
  offerUrl = null
  const t = transport
  transport = null
  info = null
  await t?.stop()
}

// While on: the home-network listener follows a new Wi-Fi or address, and the relay comes back if it
// stopped itself. Not in a headless test copy.
function watch(on: boolean): void {
  if (watchTimer) clearInterval(watchTimer)
  watchTimer = null
  if (on && !headless) {
    watchTimer = setInterval(() => void tick(), WATCH_MS)
    watchTimer.unref?.()
  }
}

async function tick(): Promise<void> {
  if (ticking || !cfg().enabled || !remoteEntitled()) return
  ticking = true
  try {
    await syncLan() // another Wi-Fi or address: the home-network listener follows
    await start()
  } catch (e) {
    problem = `Couldn't start: ${(e as Error).message}`
  } finally {
    ticking = false
    sendView()
  }
}

async function setEnabled(on: boolean): Promise<RemoteView> {
  if (on && !remoteEntitled()) return view()
  cfg().enabled = on
  save()
  watch(on)
  if (on)
    await start().catch((e) => {
      problem = `Couldn't start: ${(e as Error).message}`
    })
  else {
    await stopRelay()
    await stopLan()
    await stop()
  }
  return sendView()
}

function newOffer(): RemoteView {
  const viaRelay = relayConnected() && relayEntitled()
  if (!viaRelay && relay && relayEntitled() && remoteEntitled()) {
    // Resting (the relay closed it as idle) or between tries: dial now; the code is made once it's in.
    offerWhenRelay = true
    relay.wake()
  }
  if (!remoteEntitled()) return view()
  // Through the relay when it's in; while it's coming in, wait a few seconds for it. No relay after that: no
  // code (it comes by itself once the relay is in). Only a hidden test copy has its own server's code.
  const way = offerWay({
    relay: relay && relayEntitled() ? relay.view().status : null,
    entitled: relayEntitled(),
    local: !!info,
    waitedMs: offerWaitSince === null ? null : Date.now() - offerWaitSince
  })
  if (way === 'wait') {
    if (offerWaitSince === null) {
      offerWaitSince = Date.now()
      offerWaitTimer = setTimeout(() => {
        offerWaitTimer = null
        if (offerWhenRelay) newOffer() // still not in: stop waiting (the relay's code comes once it is in)
      }, OFFER_RELAY_WAIT_MS + 50)
      offerWaitTimer.unref?.()
    }
    return sendView()
  }
  clearOfferWait()
  if (way === 'none') return sendView()
  // Settings' one QR code: everything the phone needs (the address and a one-time
  // secret), and scanning it grants full access, read and control ('send').
  // Single-use, 2 minutes; Settings makes a fresh one when it runs out.
  const offer = thePairing().newOffer(toB64(desktopKeys().publicKey), 'send')
  if (viaRelay && relay) {
    // Through the relay (the main way): the code also carries the relay's address,
    // this PC's rendezvous id and a one-time ticket (the relay keeps only its hash).
    const ticket = newTicket()
    relay.ticket(ticket, offer.exp)
    const base = relay.view().url
    offer.r = { u: base, id: relay.id(), t: ticket }
    offerUrl = relayOfferUrl(base, encodeOffer(offer))
  } else if (info) {
    relay?.ticket(null)
    offerUrl = `${info.url}#pair=${encodeOffer(offer)}` // a hidden test copy's own server
  }
  // Settings redraws when it runs out.
  setTimeout(() => sendView(), Math.max(0, offer.exp - Date.now()) + 100).unref?.()
  return sendView()
}

function view(): RemoteView {
  const entitled = remoteEntitled()
  if (!entitled) return { entitled: false, enabled: false, listening: false, relay: relayView(false), offer: null, offerState: 'none', pending: [], devices: [] }
  const p = thePairing()
  const state = p.offerState()
  const online = hub?.online() ?? new Set<string>()
  const android = androidAppView()
  const viaRelay = relayConnected()
  const address = info?.url ?? (viaRelay && relay ? `${relay.view().url}/` : undefined)
  return {
    entitled,
    enabled: cfg().enabled,
    listening: !!info || viaRelay,
    ...(address ? { address } : {}),
    relay: relayView(relayEntitled()),
    ...(relayPageView() ? { relayPage: relayPageView() } : {}),
    ...(android ? { android } : {}),
    ...(problem && cfg().enabled && !viaRelay ? { problem } : {}),
    offer: state.state === 'live' && offerUrl ? { url: offerUrl, exp: state.exp } : null,
    offerState: state.state,
    ...(offerWaitSince !== null && state.state !== 'live' ? { offerWaiting: true } : {}),
    pending: p.pendingList().map((x) => ({ id: x.id, name: x.name, code: x.code, at: x.at })),
    devices: p.devices().map((d) => ({ id: d.id, name: d.name, scope: d.scope, pairedAt: d.pairedAt, ...(d.lastSeen ? { lastSeen: d.lastSeen } : {}), online: online.has(d.id) }))
  }
}

function sendView(): RemoteView {
  const v = view()
  if (ui && !ui.isDestroyed()) ui.send('remote:update', v)
  return v
}

// ---- Events for connected phones ----

const FORWARDED = new Set(REMOTE_EVENTS)
// While a phone is online it gets every project's sent-message list as the window would (sentEditsAudienceCore.ts).
promptEngineer.setPhonesOnline(() => !!hub && (!!transport || !!relay) && hub.online().size > 0)

// Everything the window is sent passes here once (index.ts); only the channels
// on the list, picked and masked, go on to connected phones.
export function remoteForward(channel: string, args: unknown[]): void {
  if (!FORWARDED.has(channel) || !hub || (!transport && !relay) || !hub.online().size) return
  try {
    // A phone's cards carry their Helper settings, worked out here (promptEngineer.ts phoneHelperView).
    const sent = channel === 'pe:cards' && Array.isArray(args[1]) ? [args[0], promptEngineer.withPhoneHelper(args[1] as EngineerCard[])] : args
    const ev = remoteEvent(channel, sent, visible, { phone: phoneExtrasMode() })
    if (ev) hub.broadcast(ev)
    if (ev && channel === 'activity:update') phoneWatch(String(args[0]), ev.a[1]) // Stage 5 S7: the switch's own watch
  } catch (e) {
    console.warn(`[remote] event ${channel} not sent: ${(e as Error).message}`)
  }
}

// ---- Settings › Evani Remote ----

export function setRemoteUi(webContents: WebContents): void {
  ui = webContents
}

function handle(channel: string, fn: (...args: any[]) => unknown): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!ui || ui.isDestroyed() || event.sender !== ui || untrustedSenders.has(event.sender) || !fromOwnWindow(event.sender)) throw new Error('Not allowed.')
    return fn(...args)
  })
  registeredChannels.add(channel)
}

const idArg = (v: unknown): string => (typeof v === 'string' && v.length <= 64 ? v : '')

export function registerRemote(): void {
  handle('remote:state', () => {
    void checkRelayPage('settings') // Settings or the notice looked: ask the relay again if it's been a while
    return view()
  })
  // The one-time notice's OK: not again for this relay copy (Settings keeps the warning while it is out of date).
  handle('remote:relayPageSeen', () => {
    if (relayPage.relay && cfg().relayPageNoticed !== relayPage.relay) {
      cfg().relayPageNoticed = relayPage.relay
      save()
    }
    return sendView()
  })
  // Settings' / the notice's "Update phone screens" (after its own Yes/No): starts it and answers at once.
  handle('remote:updatePages', () => startPagesUpdate())
  handle('remote:setEnabled', (on: unknown) => setEnabled(on === true))
  handle('remote:pair', () => newOffer())
  handle('remote:cancelPair', () => {
    offerWhenRelay = false
    clearOfferWait()
    thePairing().cancelOffer()
    relay?.ticket(null)
    offerUrl = null
    return sendView()
  })
  handle('remote:approve', (pendingId: unknown, name: unknown, scope: unknown) => {
    if (remoteEntitled()) theHub().approve(idArg(pendingId), name, scope)
    offerUrl = null
    return sendView()
  })
  handle('remote:reject', (pendingId: unknown) => {
    if (remoteEntitled()) theHub().reject(idArg(pendingId))
    return sendView()
  })
  handle('remote:revoke', (deviceId: unknown) => {
    theHub().revoke(idArg(deviceId))
    deckForgetDevice(idArg(deviceId))
    return sendView()
  })

  // Back on at start when it was on (and still part of the account).
  void app.whenReady().then(() => {
    if (cfg().enabled && remoteEntitled()) {
      watch(true)
      void start()
        .catch((e) => {
          problem = `Couldn't start: ${(e as Error).message}`
        })
        .then(() => sendView())
    }
  })
  // Premium ends: Remote stops (its switch is kept, so it comes back on with Premium). Premium starts: back on if it was.
  onPremiumChange((premium) => {
    if (!premium) {
      watch(false)
      void stopRelay()
        .then(() => stopLan())
        .then(() => stop())
        .catch(() => undefined)
        .then(() => sendView())
    } else if (cfg().enabled) {
      watch(true)
      void start()
        .catch((e) => {
          problem = `Couldn't start: ${(e as Error).message}`
        })
        .then(() => sendView())
    } else sendView()
  })
  app.on('will-quit', () => {
    watch(false)
    hub?.closeAll()
    void stopRelay()
    void dropLan()
    void transport?.stop()
  })
}

// ---- The safety net's phone check (safetyGate.ts; the hidden smoke test only) ----
// A stand-in phone on this PC pairs with this app's own phone hub (its real pairing, keys and calls)
// through its own phone server on 127.0.0.1, then asks for the project list. An answer, or a plain
// refusal from the desktop (the throwaway profile has no Evani Remote plan), is the handshake working.
// Nothing outlives the check: the device is revoked and the throwaway profile goes with the smoke test.
export async function remotePhoneProbe(limitMs = 10_000): Promise<string> {
  if (!headless) throw new Error('the phone check runs only in a hidden test copy')
  const { createRemoteClient } = await import('../renderer/src/remote/remoteClient')
  const h = theHub()
  const name = 'Safety check phone'
  const offer = thePairing().newOffer(toB64(desktopKeys().publicKey), 'view')
  const server = createRemoteServer({ hosts: ['127.0.0.1'], names: ['localhost'], port: 0, rendererDir: path.join(__dirname, '../renderer'), icons: {} })
  const info = await server.start((link) => h.attach(link))
  const port = Number(new URL(info.url).port)
  let stored: string | null = null
  const client = createRemoteClient({
    connect: () => new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: `http://127.0.0.1:${port}` }) as never,
    store: { get: () => stored, set: (v) => (stored = v) },
    offer,
    deviceName: name
  })
  try {
    client.start()
    const end = Date.now() + limitMs
    while (client.status().kind !== 'ready') {
      if (client.status().kind === 'refused' || Date.now() > end) throw new Error(`the stand-in phone didn't connect (${client.status().kind})`)
      await new Promise((r) => setTimeout(r, 50))
    }
    let answer: string
    try {
      const r = (await client.call('projects.list')) as { projects?: unknown[] }
      answer = `the project list (${r?.projects?.length ?? 0} projects)`
    } catch (e) {
      answer = `a plain answer from the desktop ("${String((e as Error)?.message ?? e).slice(0, 80)}")`
    }
    return `a stand-in phone paired through the app's phone server on 127.0.0.1:${port} (scope ${(client.status() as { scope?: string }).scope ?? '?'}) and got ${answer}`
  } finally {
    client.stop()
    await server.stop().catch(() => {})
    for (const d of thePairing().devices().filter((x) => x.name === name)) h.revoke(d.id)
  }
}
