// The phone page's window.api (docs/remote.md). Imported FIRST by main.tsx:
// the desktop's views (Sidebar, ChatPanel, ThreadsPanel, MailPanel) read
// window.api when they load (util.ts), and here it isn't Electron's bridge but
// a thin adapter over Evani Remote's sealed connection (remoteClient.ts):
// - the calls on the desktop's remote list (remoteApiCore.ts) go there;
// - the window's events of the same names arrive from there (on*);
// - a few desktop-only reads get a harmless local answer (nothing is asked);
// - everything else is refused here, before anything leaves the phone (and
//   the desktop would refuse it anyway).

// First: which PC this page talks to, and its own storage space (pcSpace.ts: several PCs on one phone).
import { heardFromPc, pcStore } from './pcSpace'
import type { Api } from '../../../preload'
import type { AppState, ImageAttachment, Project, SendMode, Settings } from '../../../shared/types'
import { decodeOffer, toB64, type PairOffer } from '../../../shared/remoteProtocol'
import { newSignSeed, readStoredRelay, relayPartOf, type StoredRelay } from '../../../shared/relayProtocol'
import { createRelaySocket, type RawSocket } from '../../../shared/relaySocket'
import { ASSISTANT_ID, userProjects } from '../../../shared/assistant'
import { phoneAnswers } from '../../../shared/remotePhoneChat'
import { togglesOf } from '../../../shared/modelToggles'
import { parseGroups, parseOrder, type ProjectGroup } from '../../../shared/projectGroups'
import { REMOTE_FOLDS_KEY, applyPhoneOp, parseFolds, phoneGroupOp, pruneFolds, withFolds, type Folds } from '../../../shared/remoteProjectList'
import { FREE_VIEW } from '../../../shared/entitlement'
import { createRemoteClient, type RemoteRoute, type SocketLike } from '../../../shared/remoteClient'
import { LAN_SKIP_MS, createRouteSocket, lanRouteOf, lanUrls, pageRouteOf, readStoredLan, type RouteSocket, type StoredLan } from './routeSocket'
import { phoneSubmitter } from './phoneSubmission'
import { createPhoneRecord } from './phoneRecord'
import { pageBuild } from './appUpdate'
import { classifySend, tappedWords, type OutboxMethod } from '../../../shared/phoneOutbox'
import type { PhoneComposerChange, PhoneFile } from '../../../shared/remoteComposer'
import type { MediaVia } from '../../../shared/phoneMedia'
import { newConfirmId } from '../../../shared/phoneDisk'
import { keepReading, keptReading, type PhoneUsageMethod } from '../../../shared/phoneUsage'

// EVANI AI's Disk clean-up card open on this phone (its chat item id; DiskAllChatCard.tsx sets it), and the id of the
// confirm being carried out (one per press of the confirm).
let diskCard = ''
let diskConfirm = ''

// ---- The connection ----

// The QR code's offer (#pair=…), taken out of the address at once so the
// one-time secret isn't kept in the history or a bookmark.
// offerLink keeps the whole link (in memory only) for "Open in the Evani Remote
// app" on Android (main.tsx), which hands it to the app instead.
export let offerLink: string | null = null
function takeOffer() {
  const m = /[#&]pair=([A-Za-z0-9_-]+)/.exec(location.hash)
  if (!m) return null
  offerLink = location.href
  history.replaceState(null, '', location.pathname + location.search)
  return decodeOffer(m[1])
}

function guessName(): string {
  const ua = navigator.userAgent
  if (/iPhone/.test(ua)) return 'iPhone'
  if (/iPad/.test(ua)) return 'iPad'
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet'
  return 'Browser'
}

const DEVICE_KEY = 'evani.remote.device'
const PROJECT_KEY = 'evani.remote.project'

// The PC in use's own storage space (pcSpace.ts): its pairing keys, relay sign-in, home-network addresses and waiting
// answers are never another PC's.
const storage = pcStore

// Through Evani's relay (docs/remote.md "Relay"): a QR code with a relay part makes
// this phone its own relay signing key and remembers which relay and PC to ask for;
// the code's one-time ticket is kept in memory only, until the PC has welcomed us.
// A code without one (a hidden test copy's page on this PC) means the same-origin socket.
const RELAY_KEY = 'evani.remote.relay'
const LAN_KEY = 'evani.remote.lan'
const offer: PairOffer | null = takeOffer()
const relayPart = offer ? relayPartOf(offer.r) : null
if (offer) {
  const stored: StoredRelay | null = relayPart ? { v: 1, u: relayPart.u, id: relayPart.id, pk: offer.pk, seed: toB64(newSignSeed()) } : null
  storage.set(RELAY_KEY, stored ? JSON.stringify(stored) : null)
}
let relayTicket: string | null = relayPart?.t ?? null
if (offer) storage.set(LAN_KEY, null) // paired again: the old PC's home-network addresses don't count

// Straight over the home network (docs/remote.md "Home network", routeSocket.ts): once paired, the PC says
// where it listens at home (link.direct); next time those addresses are tried first for a moment, then the
// relay. A home-network try that failed means relay only for a while (another Wi-Fi, mobile data).
let lanSkipUntil = 0
let lastRoute: RouteSocket | null = null

// Which way this phone is reaching its PC, for the "can't reach" words (remoteClient.ts pcOfflineWhy): a relay
// pairing goes the home network or the relay (the relay while it is still choosing: that's where it ends up);
// otherwise the page's own address (a home-network address, or nothing to name).
export function currentRoute(): RemoteRoute | null {
  if (readStoredRelay(storage.get(RELAY_KEY))) return lastRoute?.route() ?? 'relay'
  return pageRouteOf(location.hostname)
}

function connect(): SocketLike {
  const relay = readStoredRelay(storage.get(RELAY_KEY))
  if (relay) {
    const viaRelay = () =>
      createRelaySocket({ base: relay.u, rid: relay.id, pcPk: relay.pk, seed: relay.seed, ticket: relayTicket, open: (url) => new WebSocket(url) as unknown as RawSocket }) as SocketLike
    // Pairing (a one-time ticket) always goes through the relay.
    const lan = relayTicket || Date.now() < lanSkipUntil ? [] : lanUrls(readStoredLan(storage.get(LAN_KEY), relay.pk))
    return (lastRoute = createRouteSocket({
      lan,
      relay: viaRelay,
      open: (url) => new WebSocket(url) as unknown as SocketLike,
      onRoute: (route, ok) => {
        if (route === 'lan' && !ok) lanSkipUntil = Date.now() + LAN_SKIP_MS
      }
    }))
  }
  lastRoute = null
  return new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`) as unknown as SocketLike
}

export const client = createRemoteClient({
  connect,
  store: { get: () => storage.get(DEVICE_KEY), set: (v) => storage.set(DEVICE_KEY, v) },
  offer,
  deviceName: guessName(),
  route: currentRoute
})
client.onStatus((s) => {
  if (s.kind === 'ready') relayTicket = null // paired: the PC lists this phone on the relay now
})
// Stage 5 S7 (src/shared/jobPhone.ts): what this page knows of the PC's switch jobs.phone and its record: the hello on
// each connection, "Last updated" while the link is down, the shadow's comparison and the outbox (phoneRecord.ts).
export const record = createPhoneRecord({ client, storage, pageBuild: () => (typeof document !== 'undefined' && typeof document.querySelector === 'function' ? pageBuild() : null) })
// In: the PC's own name, for the top-left PC button (an older PC has no pc.name: the button just says its number).
client.on('remote:ready', () => {
  void client.call('pc.name').then(
    (v) => heardFromPc((v as { name?: string } | null)?.name),
    () => heardFromPc(undefined)
  )
})
// In: ask the PC where it listens at home, for next time (only with a relay pairing; the answer is checked).
client.on('remote:ready', () => {
  const relay = readStoredRelay(storage.get(RELAY_KEY))
  if (!relay) return
  void client.call('link.direct').then(
    (v) => {
      const r = lanRouteOf(v)
      const stored: StoredLan | null = r ? { v: 1, pk: relay.pk, ...r } : null
      storage.set(LAN_KEY, stored ? JSON.stringify(stored) : null)
    },
    () => {
      /* an older PC without link.direct: relay only */
    }
  )
})
// The network came back or changed (Wi-Fi to mobile data), or the page is shown again after the phone slept:
// don't wait out the back-off, check the connection now (a live one answers a ping; a dead one is dialled again).
// (Only on a real page: tests load this module with a bare window.)
if (typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => {
    lanSkipUntil = 0 // maybe home again: the home network is worth a try
    client.retryNow()
  })
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') client.retryNow()
  })
}

// ---- The phone's own small app state ----

const settings: Settings = { computerUse: false, claudePath: '', orchestratorEffort: 'high', projectsRoot: '' }
let projects: Project[] = []
let selected: string | null = storage.get(PROJECT_KEY)
// The PC's sidebar organisation (groups, project order), and which groups this phone has folded or unfolded
// itself (kept on the phone only; a group it hasn't touched follows the PC). See shared/remoteProjectList.ts.
let pcGroups: ProjectGroup[] = []
let pcOrder: string[] = []
let folds: Folds = parseFolds(storage.get(REMOTE_FOLDS_KEY))

// Questions that wait on the PC and that this phone can't show (a permission, a folder...): per project, so the
// list's "needs you" number is the PC's.
let elsewhere: Record<string, number> = {}
const elsewhereSubs = new Set<() => void>()
export const subscribeWaitingElsewhere = (cb: () => void): (() => void) => {
  elsewhereSubs.add(cb)
  return () => elsewhereSubs.delete(cb)
}
export const waitingElsewhereNow = (): Record<string, number> => elsewhere
function setElsewhere(raw: unknown): void {
  const next: Record<string, number> = {}
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const [id, n] of Object.entries(raw as Record<string, unknown>)) if (typeof n === 'number' && n > 0) next[id] = Math.min(99, Math.floor(n))
  if (JSON.stringify(next) === JSON.stringify(elsewhere)) return
  elsewhere = next
  for (const cb of elsewhereSubs) cb()
}

export function appState(): AppState {
  const selectedProjectId = selected && projects.some((p) => p.id === selected) ? selected : (userProjects(projects)[0]?.id ?? null)
  return { projects, selectedProjectId, settings, webChats: [], selectedWebChatId: null, projectGroups: withFolds(pcGroups, folds), projectOrder: pcOrder }
}

async function loadState(): Promise<AppState> {
  const r = (await client.call('projects.list')) as { projects: Partial<Project>[]; selectedProjectId: string | null; theme?: unknown; models?: { disabledModels?: unknown; disabledEfforts?: unknown; disabledModelEfforts?: unknown; modelSettingsVersion?: unknown }; groups?: unknown; order?: unknown; waiting?: unknown }
  projects = (r?.projects ?? []).map((p) => ({ path: '', ...p }) as Project)
  // The same list code as the desktop (an older PC sends none: the list is flat, as it always was).
  const own = userProjects(projects).map((p) => p.id)
  pcGroups = parseGroups(r?.groups, own)
  pcOrder = parseOrder(r?.order, own)
  const kept = pruneFolds(folds, pcGroups)
  if (Object.keys(kept).length !== Object.keys(folds).length) {
    folds = kept
    storage.set(REMOTE_FOLDS_KEY, JSON.stringify(folds))
  }
  setElsewhere(r?.waiting)
  // The PC's theme: Auto on the phone follows it (shared/remoteTheme.ts).
  settings.theme = r?.theme === 'dark' || r?.theme === 'light' || r?.theme === 'sticker' ? r.theme : undefined
  // The models and efforts switched off on the PC (Settings > Models): the pickers leave them out.
  const off = togglesOf(r?.models)
  settings.disabledModels = off.offModels
  settings.disabledEfforts = off.offEfforts
  settings.disabledModelEfforts = off.offModelEfforts
  settings.modelSettingsVersion = off.strict ? 1 : undefined
  if (!selected || !projects.some((p) => p.id === selected)) selected = r?.selectedProjectId ?? null
  return appState()
}

async function send(id: string, text: string, images: ImageAttachment[] | undefined, mode: SendMode | undefined): Promise<unknown> {
  if (images?.length) return ((await submitPhone(id, text, images, mode ?? 'steer', [], true)) as { queue: unknown }).queue
  return client.call('chat.send', [id, text, mode === 'queue' ? 'queue' : 'steer'])
}
const submitPhone = phoneSubmitter((method, args) => client.call(method, args))

// ---- The Prompt engineer's cards ----

type EngineerCardsListener = (projectId: string, cards: unknown[]) => void
const cardsSeen = new Set<string>() // the projects whose cards this page has asked for
const cardListeners = new Set<EngineerCardsListener>()

async function fetchCards(id: string): Promise<unknown[]> {
  cardsSeen.add(id)
  return ((await client.call('engineer.cards', [id])) as unknown[]) ?? []
}

// A reconnection may have missed card updates: ask again, and tell the cards' listeners.
let wasReady = false
client.onStatus((s) => {
  if (s.kind !== 'ready') return
  if (wasReady)
    for (const id of cardsSeen)
      fetchCards(id)
        .then((cards) => cardListeners.forEach((l) => l(id, cards)))
        .catch(() => {})
  wasReady = true
})

// ---- The adapter ----

export class NotOnPhone extends Error {
  constructor() {
    super('Not available on the phone.')
    this.name = 'NotOnPhone'
  }
}

// Which project each question belongs to (the PC wants it with an answer).
const askProjects = new Map<string, string>()
async function fetchAsks(): Promise<{ id: string; projectId: string }[]> {
  const list = (await client.call('asks.list')) as { id: string; projectId: string }[]
  for (const r of list) askProjects.set(r.id, r.projectId)
  return seenAsks(list)
}

// Stage 5 S7: the newest card list from the PC, with each answer still waiting for the PC marked on its card (PHONE-012);
// its cards' modes go to the shadow's comparison.
type AskRow = { id: string; projectId: string; options?: string[] }
let lastAsks: AskRow[] = []
const askListeners = new Set<(list: unknown) => void>()
function seenAsks<T extends AskRow>(list: T[]): T[] {
  if (!Array.isArray(list)) return list
  lastAsks = list
  record.cardsSeen(list)
  return record.outbox.mark(list) as T[]
}
const tellAsks = (list: AskRow[]) => {
  const marked = seenAsks(list)
  for (const l of askListeners) l(marked)
}

// A card's own action: which project it belongs to is looked up (the PC wants it with the card's id).
async function askCall(method: string, id: string, extra?: unknown): Promise<{ id: string; projectId: string }[]> {
  // (A question that arrived as an update isn't known yet: look again.)
  if (!askProjects.has(id)) await fetchAsks()
  const pid = askProjects.get(id)
  if (!pid) throw new Error('That question is gone.')
  const list = (await client.call(method, extra === undefined ? [pid, id] : [pid, id, extra])) as { id: string; projectId: string }[]
  for (const r of list) askProjects.set(r.id, r.projectId)
  return list
}

// A card's own answer (an option, a ready card's verdict, Dismiss). With the switch on, one that can't reach the PC waits
// in the outbox and is sent by itself when the PC is back, with no second tap (src/shared/phoneOutbox.ts): its card shows
// "Waiting for your PC: your answer will be sent." The PC's first answer still wins. Off and shadow: as today.
async function cardAnswer(method: OutboxMethod, id: string, extra?: unknown): Promise<{ id: string; projectId: string }[]> {
  if (record.mode() !== 'on') return askCall(method, id, extra)
  if (record.outbox.has(id)) return record.outbox.mark(lastAsks) // already waiting: never a second answer
  const pid = askProjects.get(id) ?? lastAsks.find((r) => r.id === id)?.projectId
  if (client.status().kind === 'ready' || !pid) {
    try {
      return seenAsks(await askCall(method, id, extra))
    } catch (e) {
      if (classifySend(e).kind !== 'kept' || !pid) throw e
    }
  }
  const card = lastAsks.find((r) => r.id === id)
  record.outbox.add({ card: id, method, args: extra === undefined ? [pid, id] : [pid, id, extra], what: tappedWords(method, extra, card?.options) })
  return record.outbox.mark(lastAsks)
}
// The PC is back: what waited goes, oldest first; then the fresh list shows each card where it stands.
async function flushOutbox(): Promise<void> {
  if (!record.outbox.entries().length) return
  await record.outbox.flush((m, a) => client.call(m, a), (value) => { if (Array.isArray(value)) tellAsks(value as AskRow[]) })
  try {
    tellAsks(await fetchAsks())
  } catch {
    // The next update brings it.
  }
}
client.onStatus((s) => {
  if (s.kind === 'ready') void flushOutbox()
})

// A card's own read (its reading, its picture): the PC wants the card's project with it.
async function askRead(method: string, id: string, extra?: unknown): Promise<unknown> {
  if (!askProjects.has(id)) await fetchAsks()
  const pid = askProjects.get(id)
  if (!pid) throw new Error('That card is gone.')
  return client.call(method, extra === undefined ? [pid, id] : [pid, id, extra])
}

// A card's content as the chat's viewer shows it on this phone. The page's media rule allows videos from blob:
// addresses only, so a video's data: address becomes one (a picture's stays as it is). A big picture, video or PDF
// (src/shared/phoneMedia.ts) keeps the card it came from, so its parts are asked for through that same card.
function phoneView(v: unknown, via?: MediaVia & { projectId: string }): unknown {
  const o = (v ?? {}) as { action?: string; src?: string }
  if ((o.action === 'stream' || o.action === 'pdf-pages') && via) return { ...o, via }
  if (o.action !== 'video' || typeof o.src !== 'string' || !o.src.startsWith('data:video/')) return v
  try {
    const [head, b64] = o.src.split(',', 2)
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    return { ...o, src: URL.createObjectURL(new Blob([bytes], { type: head.slice(5).split(';')[0] })) }
  } catch {
    return { action: 'error', message: 'This video could not be shown here.' }
  }
}

// A PC a step behind refuses a call it doesn't have with a bare "Not allowed.": say what to do instead.
const olderPc = (what: string) => (e: unknown): never => {
  throw /^Not allowed\.?$/.test((e as Error)?.message ?? '') ? new Error(`Update Evani.App on the PC to ${what} from the phone.`) : e
}

// The AI usage panel's readings (shared/phoneUsage.ts): each answer is kept on this phone (this PC's own space) as it
// comes; while the PC can't answer, the last kept one is given instead, so the panel shows the last known figures and
// their own times ("Your PC is offline · last known, updated 3 hours ago"), never blanks. No kept answer: the call's
// own error, as before.
function kept(method: PhoneUsageMethod, value: unknown): unknown {
  keepReading(storage, method, value, Date.now())
  return value
}
async function lastKnown(method: PhoneUsageMethod): Promise<unknown> {
  try {
    return kept(method, await client.call(method))
  } catch (e) {
    const last = keptReading(storage, method, Date.now())
    if (last) return last
    throw e
  }
}

// Calls that go to the desktop (its remote list), and local ones.
const IMPL: Record<string, unknown> = {
  customTitleBar: false,
  testHeadless: false,
  getState: loadState,
  selectProject: async (id: string) => {
    selected = id
    storage.set(PROJECT_KEY, id)
    return appState()
  },
  // New project (the project list's New project): the PC makes it with its own create path and checks
  // (projects.create, src/main/projectCreate.ts); the list is read again and the new project is picked, so it opens.
  createProject: async (name: string, more?: { goal?: string; place?: string }) => {
    const made = (await client.call('projects.create', [{ name, ...(more?.goal?.trim() ? { goal: more.goal } : {}), ...(more?.place?.trim() ? { place: more.place } : {}) }]).catch(olderPc('make projects'))) as { projectId?: unknown; folderNote?: unknown }
    await loadState()
    if (typeof made?.projectId === 'string' && projects.some((p) => p.id === made.projectId)) {
      selected = made.projectId
      storage.set(PROJECT_KEY, made.projectId)
    }
    return { ...appState(), ...(typeof made?.folderNote === 'string' ? { folderNote: made.folderNote } : {}) }
  },
  openChat: (id: string) => client.call('chat.open', [id]),
  localArtifactResolve: (id: string, file: string, _mode?: 'image' | 'open') => client.call('artifact.image', [id, file]),
  getQueue: (id: string) => client.call('chat.queue', [id]),
  sendChat: (id: string, text: string, images: ImageAttachment[], mode: SendMode) => send(id, text, images, mode),
  // The Prompt engineer (docs/remote.md): the PC decides whether this becomes a card (Settings, as on the PC) or goes
  // straight on; the cards are the PC's own, and their buttons do what the PC's do.
  isPhone: true,
  phoneComposer: (id: string, change?: PhoneComposerChange) => client.call(change ? 'composer.set' : 'composer.get', change ? [id, change] : [id]),
  engineerPrompt: (id: string, text: string, images: ImageAttachment[] = [], mode: SendMode = 'steer', _source?: string, _check?: boolean, files: PhoneFile[] = [], _via?: 'engineer' | 'straight') => submitPhone(id, text, images, mode, files),
  getEngineerCards: (id: string) => fetchCards(id),
  engineerAskAgain: (id: string, cardId: string, answers: unknown) => client.call('engineer.askAgain', [id, cardId, phoneAnswers(answers)]),
  engineerConfirm: (id: string, cardId: string, answers: unknown) => client.call('engineer.confirm', [id, cardId, phoneAnswers(answers)]),
  engineerSendOriginal: (id: string, cardId: string) => client.call('engineer.original', [id, cardId]),
  engineerCancel: async (id: string, cardId: string) => {
    const restored = await client.call('engineer.cancel', [id, cardId]) as { text?: string; images?: ImageAttachment[] }
    if (restored.images?.length) window.dispatchEvent(new CustomEvent('vibedeck:compose', { detail: { projectId: id, images: restored.images } }))
    return restored.text ?? ''
  },
  onEngineerCards: (cb: EngineerCardsListener) => {
    cardListeners.add(cb)
    const off = client.on('pe:cards', cb as (...args: unknown[]) => void)
    return () => {
      cardListeners.delete(cb)
      off()
    }
  },
  getActivity: (id: string) => client.call('threads.list', [id]).then((a) => { record.heard(); return a }),
  archivePrompt:async(id:string,key:string,restore=false)=>{await client.call('threads.archivePrompt',[id,key,restore]);return loadState()},
  restoreThread:(id:string,agentId:string)=>client.call('threads.restore',[id,agentId]),
  // A Threads row's Check now (RunStatusChip.tsx): the PC's own quick look, for any project's job; and Nudge it /
  // Restart it after it (full-access phones only; the PC checks). An older PC doesn't know the calls: say so.
  checkThreadsNow: (id: string, ids: string[]) => client.call('threads.checkNow', [id, ids]).catch(olderPc('check jobs')),
  nudgeThread: (id: string, agentId: string, kind: 'nudge' | 'restart') => client.call('threads.nudge', [id, agentId, kind]).catch(olderPc(kind === 'restart' ? 'restart jobs' : 'nudge jobs')),
  // A job's own thread box and a queued thread message's Retry / × (Stage 5 S7): the PC's own (full-access phones only).
  // Words only: a picture typed into the box stays on the phone ("Attach on your PC").
  sendToThread: (id: string, agentId: string, text: string, mode: SendMode) => client.call('threads.message', [id, agentId, text, mode === 'queue' ? 'queue' : 'steer']).catch(olderPc('write to a job')),
  removeThreadMessage: (id: string, messageId: string) => client.call('threads.messageRemove', [id, messageId]).catch(olderPc('change a job’s messages')),
  retryThreadMessage: (id: string, messageId: string) => client.call('threads.messageRetry', [id, messageId]).catch(olderPc('change a job’s messages')),
  getSentMessageEdits: (id: string) => client.call('prompts.list', [id]),
  // Next steps (remote/NextStepsPane.tsx): the open ones, with their start triggers.
  getNextSteps: (id: string) => client.call('nextsteps.list', [id]),
  // A step's start trigger (full-access phones only; the PC checks and refuses the rest).
  setNextStepTrigger: (id: string, stepId: string, change: unknown) => client.call('nextsteps.trigger', [id, stepId, change]),
  // Plain questions (ask_user and the orchestrator's) of the PC's projects, and Prior art picks: the same
  // ticks and buttons as on the PC (full-access phones only; the PC checks and refuses the rest).
  askList: () => fetchAsks(),
  askAnswer: (id: string, value: { text?: string; option?: number; options?: number[] }) => cardAnswer('asks.answer', id, value),
  // Dismiss on a plain question, and a ready card's Looks good / Needs changes (words only): the card's own buttons.
  askDismiss: (id: string) => cardAnswer('asks.dismiss', id),
  // The notification list's "opened" mark (the bell, remote/NoticeBell.tsx): the PC keeps it. A view-only phone, or a PC
  // that doesn't know the call, refuses it; the bell then keeps the mark on this phone.
  askNoticed: (ids: string[]) => client.call('asks.noticed', [ids]) as Promise<{ id: string; projectId: string }[]>,
  askCheck: (id: string, value: { verdict?: unknown; feedback?: unknown }) => cardAnswer('asks.check', id, { verdict: value?.verdict, ...(typeof value?.feedback === 'string' ? { feedback: value.feedback } : {}) }),
  // "Send it anyway" on a held queued message.
  restoreSkipped: (id: string, skipId: string) => client.call('queue.restore', [id, skipId]),
  // Send now on a helper waiting for the update: it starts straight away.
  startHeldNow: (id: string, heldId: string) => client.call('queue.startNow', [id, heldId]),
  // The Prior art card is in the open project's chat.
  researchChoose: (cardId: string, choice: { kind: string; index?: number; indexes?: number[]; modes?: Record<number, string> }) =>
    client.call('research.choose', [
      selected,
      cardId,
      choice?.kind === 'use' ? (choice.indexes?.length ? choice.indexes : [choice.index ?? 0]) : 'fresh',
      // How to use a GitHub project the card asked about ("Should we use it?"), when the user answered it.
      ...(choice?.kind === 'use' && choice.modes && Object.keys(choice.modes).length ? [choice.modes] : [])
    ]),
  researchDismiss: (cardId: string) => client.call('research.choose', [selected, cardId, 'dismiss']),
  mailAccounts: (pid: string) => client.call('mail.accounts', [pid]),
  mailFolders: (pid: string, accountId: string) => client.call('mail.folders', [pid, accountId]),
  mailList: (pid: string, accountId: string, folder: string, query: string, offset: number, box?: 'focus' | 'other') =>
    client.call('mail.list', [pid, accountId, folder, query ?? '', offset ?? 0, box ?? null]),
  // Pictures in emails stay off on the phone.
  mailMessage: (pid: string, accountId: string, folder: string, uid: number) => client.call('mail.message', [pid, accountId, folder, uid]),
  // Groups are the PC's to change; the phone may only fold and unfold them, and remembers that on the phone.
  projectGroupsApply: async (op: unknown) => {
    const change = phoneGroupOp(op)
    if (!change) throw new NotOnPhone()
    folds = applyPhoneOp(pcGroups, folds, change)
    storage.set(REMOTE_FOLDS_KEY, Object.keys(folds).length ? JSON.stringify(folds) : null)
    return appState()
  },
  // The projects whose work is paused (the list's "Paused" tag), fresh after every reconnection too.
  getWorkPauses: () => client.call('work.pauses'),
  onWorkPauses: (cb: (list: unknown) => void) => {
    const offEvent = client.on('workPause:update', cb as (...a: unknown[]) => void)
    const offReady = client.on('remote:ready', () => void client.call('work.pauses').then(cb, () => {}))
    return () => {
      offEvent()
      offReady()
    }
  },
  // Resume on the paused chat's banner: the PC's own Resume (work.resume). An older PC doesn't have the call and
  // refuses it, so say what to do instead of a bare "Not allowed".
  resumeWork: (id: string) =>
    client.call('work.resume', [id]).catch((e: unknown) => {
      throw /^Not allowed\.?$/.test((e as Error)?.message ?? '') ? new Error('Update Evani.App on the PC to resume from the phone.') : e
    }),
  // A question's update also says how many wait on the PC that this list doesn't show.
  onAskUpdate: (cb: (list: unknown) => void) => {
    askListeners.add(cb)
    const off = client.on('ask:update', (list, counts) => {
      setElsewhere(counts)
      cb(seenAsks(list as AskRow[]))
    })
    return () => {
      askListeners.delete(cb)
      off()
    }
  },
  // The sidebar's accounts, usage bars, cache line and "I'm away". The AI usage panel's readings (PhoneUsage.tsx) are kept
  // on the phone as they come (shared/phoneUsage.ts), so with the PC offline it shows the last known figures and their time.
  listAccounts: () => lastKnown('accounts.list'),
  listProviderAccounts: () => lastKnown('providers.list'),
  refreshProviderUsage: () => lastKnown('providers.usage'),
  getAccountsUsage: () => lastKnown('usage.accounts'),
  // Work paused near a plan limit (an older PC doesn't have the call: no pauses, as before).
  getUsagePauses: () => lastKnown('usage.pauses').catch(() => []),
  onAccounts: (cb: (list: unknown) => void) => client.on('accounts:changed', (list) => cb(kept('accounts.list', list))),
  onProviderAccounts: (cb: (list: unknown) => void) => client.on('providers:changed', (list) => cb(kept('providers.list', list))),
  onUsagePauses: (cb: (list: unknown) => void) => client.on('usagePause:update', (list) => cb(kept('usage.pauses', list))),
  // Whether the link to the PC is up now, and a nudge when that changes (the usage panel's "Your PC is offline · last known").
  phoneLinkOnline: () => client.status().kind === 'ready',
  onPhoneLink: (cb: () => void) => client.onStatus(() => cb()),
  getUsage: (accountId?: string) => client.call('usage.get', [accountId ?? null]),
  getUsageForecast: () => client.call('usage.forecast'),
  getCacheToday: () => client.call('usage.cache'),
  awayGet: () => client.call('away.get'),
  // Only the switch itself (on or off); how it decides stays a PC setting.
  awaySet: (change: { on?: unknown } | null) => (typeof change?.on === 'boolean' ? client.call('away.set', [change.on]) : Promise.reject(new NotOnPhone())),
  // The Evani library (remote/EvaniPane.tsx): who the PC is signed in as, and public items.
  evaniCloudStatus: () => client.call('cloud.status'),
  // Whether this phone may act (send scope), for buttons in shared views such as the usage panel's Buy credits.
  // The PC still checks the scope on every call.
  phoneMayAct: () => {
    const s = client.status()
    return s.kind === 'ready' && s.scope === 'send'
  },
  evaniCloudQuote: (input: import('../../../shared/cloudPurchaseBoundary').AnyCloudQuoteRequest) => client.call('cloud.quote', [input]),
  evaniCloudCheckout: (quoteId: string, requestId: string) => client.call('cloud.checkout', [quoteId, requestId]),
  evaniCloudPurchaseReceipt: (orderId: string) => client.call('cloud.receipt', [orderId]),
  evaniStatus: () => client.call('evani.status'),
  evaniLibrary: (opts?: { q?: string; kind?: string }) => client.call('evani.library', [opts?.q ?? '', opts?.kind ?? null]),
  // Premium: Evani Remote only answers while the PC has Premium (docs/remote.md, "The gate"), and Premium includes
  // domain email, so the phone's Mail pane never shows the upgrade prompt (the PC's own mail calls decide the rest).
  premiumState: async () => ({ ...FREE_VIEW, premium: true, source: 'account' as const }),
  // The page's own health reports stay on the phone.
  rendererReady: () => {},
  // Stage 5 S2: the Threads tab's own comparison and watch are the PC's; the phone page reports its own (phoneRecord.ts,
  // jobs.seen) and the PC checks the words it sends the phone.
  jobsSeen: async () => false,
  jobsWatch: async () => false,
  // Stage 5 S6/S7: a row's timeline, the PC's own answer (switch jobs.phone on; else none, as on an older PC).
  jobsTimeline: (id: string, ref: unknown, all?: boolean) =>
    record.mode() === 'on' ? client.call('jobs.timeline', [id, ref ?? {}, !!all]).catch(() => ({ mode: 'off' as const, lines: [] })) : Promise.resolve({ mode: 'off' as const, lines: [] }),
  // Stage 5 S7: the switch's mode as the PC said it, and "Last updated" while the link is down (src/renderer/src/phoneJobs.ts).
  phoneJobsMode: () => record.mode(),
  onPhoneJobsMode: (cb: () => void) => record.onMode(cb),
  phoneStaleSince: () => record.staleSince(),
  onPhoneStale: (cb: () => void) => record.onStale(cb),
  // Finished cards and pins (FinishedCards.tsx, TOOL-29): the PC's own cards and pins; a comment to the orchestrator is
  // posted by the PC as the owner's message (so no copy comes back to send here). "Open in tab" stays on the PC.
  finishedView: (id: string) => client.call('finished.view', [id]).catch(() => ({ cards: [], pins: [], tabs: {} })),
  finishedPicture: (id: string, rel: string) => client.call('finished.picture', [id, rel]).then((r) => (r as { src?: string | null })?.src ?? null, () => null),
  finishedAct: (id: string, op: { kind?: string }) => (op?.kind === 'open' ? Promise.reject(new NotOnPhone()) : client.call('finished.act', [id, op]).catch(olderPc('act on finished cards'))),
  // Every card answerable on the phone (the owner, 2026-11-17: "all card ls should ba answerable on the phone no card
  // should push to open on pc"; src/shared/remoteCards.ts, docs/remote.md "Every card on the phone").
  // A card's reading (ASK-19) and a chat viewer's item (show_in_chat, an update card's Before and After), as their own
  // content: the PC reads them (the phone can't reach its files or local pages) and sends them phone-sized.
  askOpenReading: async (askId: string) => ({ action: 'phone', phone: phoneView(await askRead('asks.reading', askId), { via: 'reading', askId, projectId: askProjects.get(askId) ?? '' }) }),
  askReadingStatus: async () => ({ ok: true as const }), // the click asks the PC, and says so when it's gone
  askReadingFailed: async () => {}, // the PC tells the card's maker itself
  chatEmbedOpen: async (projectId: string, embedId: string, key: string) => phoneView(await client.call('embed.view', [projectId, embedId, key]), { via: 'embed', embedId, key, projectId }),
  chatEmbedSystem: async () => ({ ok: false, message: 'This opens here on the phone.' }),
  chatEmbedPlace: async () => ({ ok: false, message: 'This path stays on the PC.' }), // the phone never learns a PC path (Copy path uses what the card already carries)
  chatEmbedFullscreen: async () => false, // the phone's own browser fills its screen by itself
  // An X post card's pictures, by their place on the card.
  phoneCardPicture: async (askId: string, index: number) => phoneView(await askRead('asks.picture', askId, { kind: 'xpost', index }), { via: 'picture', askId, index, projectId: askProjects.get(askId) ?? '' }),
  // One part of a card's big picture, video or PDF (card.media): asked through the same card it was opened from.
  phoneMedia: (via: MediaVia & { projectId: string }, part: unknown) => {
    const { projectId, ...card } = via
    return client.call('card.media', [projectId, card, part])
  },
  // A job that couldn't finish: Try again, the PC's own (full-access phones only; the PC checks): whether it started.
  threadTryAgain: (id: string, agentId: string) => client.call('threads.tryAgain', [id, agentId]).then((r) => (r as { started?: unknown })?.started === true, olderPc('try a job again')),
  // EVANI AI's Disk clean-up card (src/shared/phoneDisk.ts): the PC tab's own view and calls, each naming the card it is
  // made from (the PC refuses them once a newer card is there). A delete or a tool's clean-up only with the confirm,
  // which carries one id per press (counted once on the PC).
  phoneDiskCard: (cardId: string) => {
    diskCard = cardId
  },
  diskConfirmStart: () => {
    diskConfirm = newConfirmId((n) => crypto.getRandomValues(new Uint8Array(n)))
  },
  diskAllStatus: () => client.call('disk.read', [ASSISTANT_ID, diskCard, { kind: 'all' }]),
  diskStatus: (projectId: string) => client.call('disk.read', [ASSISTANT_ID, diskCard, { kind: 'list', projectId }]),
  diskToolsStatus: () => client.call('disk.read', [ASSISTANT_ID, diskCard, { kind: 'tools' }]),
  diskToolsLook: () => client.call('disk.act', [ASSISTANT_ID, diskCard, { kind: 'tools-look' }]),
  diskToolsPreview: (taskId: string) => client.call('disk.act', [ASSISTANT_ID, diskCard, { kind: 'tools-preview', taskId }]),
  diskToolsRun: (previewId: string, confirmed: boolean) => (confirmed === true && diskConfirm ? client.call('disk.act', [ASSISTANT_ID, diskCard, { kind: 'tools-run', confirmId: diskConfirm, previewId }]) : Promise.reject(new Error('Nothing was removed: it needs your confirmation first.'))),
  diskDelete: (projectId: string, scanId: string, ids: string[], confirmed: boolean) => (confirmed === true && diskConfirm ? client.call('disk.act', [ASSISTANT_ID, diskCard, { kind: 'delete', confirmId: diskConfirm, projectId, scanId, ids }]) : Promise.reject(new Error('Nothing was deleted: it needs your confirmation first.'))),
  diskKeep: (projectId: string, itemId: string, on: boolean) => client.call('disk.act', [ASSISTANT_ID, diskCard, { kind: 'keep', projectId, itemId, on }]),
  diskScan: (projectId: string) => client.call('disk.act', [ASSISTANT_ID, diskCard, { kind: 'look', projectId }]),
  diskAllScan: (byOwner?: boolean) => client.call('disk.act', [ASSISTANT_ID, diskCard, { kind: 'check', removing: byOwner === true }]),
  diskAllCancel: () => client.call('disk.act', [ASSISTANT_ID, diskCard, { kind: 'cancel' }]),
  // A chat card's own buttons (src/shared/phoneCardActs.ts): the PC checks the card still waits, then runs its own handler.
  phoneCardAct: (projectId: string, op: unknown) => client.call('card.act', [projectId, op]),
  dismissCard: (projectId: string, itemId: string) => client.call('card.act', [projectId, { kind: 'dismiss', itemId }]),
  // A permission row's buttons (Decline, Allow, Allow edits in <folder>, Just once, Freely): the PC's own (chat:permission...).
  answerPermission: (projectId: string, itemId: string, allow: boolean) => client.call('card.act', [projectId, { kind: 'permission', itemId, choice: allow ? 'allow' : 'decline' }]),
  answerPermissionFolder: (projectId: string, itemId: string) => client.call('card.act', [projectId, { kind: 'permission', itemId, choice: 'folder' }]),
  answerKeyChoice: (projectId: string, itemId: string, choice: string) => client.call('card.act', [projectId, { kind: 'permission', itemId, choice: choice === 'freely' || choice === 'once' || choice === 'app-wide' ? choice : 'decline' }]),
  // A mail card's password or token: straight to the PC in its own sealed call, once. Never through the outbox (which
  // keeps answers in this phone's storage until the PC is back), never kept, logged or shown again: a call that can't
  // reach the PC fails, and the field asks for it again.
  mailFinishSetup: (projectId: string, setupId: string, secret?: string) => client.call('mail.finish', [projectId, setupId, secret ?? '']),
  mailFinishDomain: (projectId: string, setupId: string, token: string) => client.call('mail.finish', [projectId, setupId, token]),
  // A Threads/picture lookup by a project's own path (a picture ChatGPT made, GeneratedImage.tsx): the project's raster image.
  threadMediaResolve: async (projectId: string, path: string) => {
    const name = path.split(/[\\/]/).pop() || 'picture'
    try {
      const r = (await client.call('artifact.image', [projectId, path])) as { action?: string; src?: string; missing?: boolean }
      return r?.action === 'image' && typeof r.src === 'string' ? { action: 'image', name, src: r.src } : { action: r?.missing ? 'missing' : 'unavailable', name }
    } catch {
      return { action: 'unavailable', name }
    }
  },
  reportError: () => {},
  reportLag: () => {},
  reportTabUsage: () => {},
  liveReloadSaved: () => {}
}

// The window's events that come over the connection (remoteApiCore.ts REMOTE_EVENTS).
const FORWARDED: Record<string, string> = {
  onEvaniChanged: 'evaniPlatform:changed',
  onChatItem: 'chat:item',
  onChatDismissed: 'chat:dismissed',
  onChatStatus: 'chat:status',
  onActivity: 'activity:update',
  onSentMessageEdits: 'message:edits',
  onStateChanged: 'state:changed',
  onQueue: 'queue:update',
  onNextSteps: 'nextsteps:update',
  onMailChanged: 'mail:changed',
  onUsageForecast: 'usage:forecast',
  // A new limit reading on the PC: the usage panel reads again (capacityStore.ts), as the PC's own window does.
  onUsageChanged: 'usage:changed',
  onAwayUpdate: 'away:update',
  onFinishedChanged: 'finished:changed',
  // EVANI AI's Disk clean-up card: a check's progress, and a project's list to read again.
  onDiskAllUpdate: 'disk:all-update',
  onDiskUpdate: 'disk:update',
  // Each (re)connection to the PC (remoteClient.ts): views that loaded once fetch again (the chat, ChatPanel.tsx).
  onRemoteReady: 'remote:ready'
}

// Desktop-only reads the views make when they start, answered here with "none"
// (nothing is sent to the desktop): so they draw quietly instead of showing an error.
const LOCAL: Record<string, () => unknown> = {
  mailSettings: () => ({ microsoftClientId: '', googleClientId: '', googleSecretSaved: false, encryption: true }),
  // Opening an email on the phone doesn't mark it read on the PC.
  mailSetSeen: () => undefined
}

const NAME = /^[a-z][A-Za-z0-9]*$/

export const remoteApi = new Proxy({} as Record<string, unknown>, {
  get(_target, prop) {
    if (typeof prop !== 'string' || prop === 'then' || !NAME.test(prop)) return undefined
    if (Object.hasOwn(IMPL, prop)) return IMPL[prop]
    if (Object.hasOwn(FORWARDED, prop)) return (cb: (...args: unknown[]) => void) => client.on(FORWARDED[prop], cb)
    if (/^on[A-Z]/.test(prop)) return () => () => {}
    if (Object.hasOwn(LOCAL, prop)) return () => Promise.resolve(LOCAL[prop]())
    return () => Promise.reject(new NotOnPhone())
  },
  set: () => false,
  has: (_target, prop) => typeof prop === 'string' && NAME.test(prop)
}) as unknown as Api

window.api = remoteApi
