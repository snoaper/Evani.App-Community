// Evani Remote's API (docs/remote.md): the only things a paired phone or
// browser can ask the desktop for, and the only events it is sent. This is
// not the window's IPC: nothing here forwards to ipcMain, and a call that
// isn't on the list below is refused before anything runs.
//
// Reads (any paired device): the project list, a chat's messages (never
// starting Claude), its queue, the Threads list and one thread, mail
// (accounts, folders, a page of a folder, one message with pictures off), the
// sidebar's Claude accounts and usage bars, "I'm away", and the Evani library
// (who this PC is signed in as, and the public list), and the project's open
// Next steps (title, one-line detail, size, suggested worker and start trigger), and the PC's phone page
// build (page.build: a page from the relay can tell it is older, shared/relayPage.ts).
// A Threads row's Check now (threads.checkNow) is a read too; its Nudge it / Restart it (threads.nudge) a write.
// Three writes, for devices allowed to send: a chat message (text only),
// "I'm away" on or off (risky things are never approved for you either way),
// and a next step's start trigger (set, clear, try again, run now), and Resume on a paused chat (work.resume).
// Restart & update (docs/remote.md "Restart & update"): where the update and the pause stand (any paired
// device), and, for full-access devices, the confirm window's own buttons and the restart cards' options. Each is
// refused unless the PC shows that button right now (a phone a step behind can't act on what's gone), and every
// start (a restart, a quit, a window update) is rate limited for all phones together (remoteRestartCore.ts). The
// PC's chat says when one was started from the phone.
//
// Everything that goes out is picked field by field, then masked three ways:
// key-vault secrets (secretRedact.ts), fields whose names say they're secret,
// and strings shaped like keys or tokens (Anthropic, OpenAI, GitHub, AWS,
// Google, Stripe, Slack, JWTs, bearer headers, private-key blocks).
// No Electron here: remote.ts gives it a backend over the app's modules.

import { purchaseId } from '../shared/cloudPurchase'
import { cleanPcName } from '../shared/phonePcs'
import { purchaseCheckoutUrl, purchaseQuoteRequest as quoteRequest, purchaseQuoteView as quoteView, purchaseReceiptView as receiptView } from '../shared/cloudPurchaseBoundary'
import { parseCloudStatus } from '../shared/evaniCloud'
import { redactDeep } from './secretRedact'
import { createPhoneUploads } from './remoteAttachmentsCore'
import { PHONE_CHUNK, type PhonePayload, type PhoneComposerChange } from '../shared/remoteComposer'
import { localArtifactPath, MAX_REMOTE_ARTIFACT_BYTES, LOCAL_ARTIFACT_UNAVAILABLE } from '../shared/localArtifactUrl'
import { PICTURE_CLEARED_TEXT } from '../shared/clearedPicture'
import { isBuildId } from '../shared/relayPage'
import { PAGES_WORDS, cleanPagesState } from '../shared/phonePages'
import { isPrivateV4 } from './remoteLanCore'
import { cleanTriggerChange } from '../shared/stepTriggers'
import type { RemoteScope } from '../shared/remoteProtocol'
import type { ThreadMessage } from '../shared/types'
import type { EngineerAnswers } from '../shared/promptEngineer'
import { cleanPhoneHelper, phoneHelperAnswers } from '../shared/phoneHelper'
import { pickGroups, pickOrder } from '../shared/remoteProjectList'
import { validWait } from '../shared/jobCore'
import { cardPhone, cleanHello, cleanPhoneSeen, withPhoneExtras, type PhoneHello, type PhoneHelloAnswer, type PhoneMode } from '../shared/jobPhone'
import type { TimelineRef } from '../shared/jobPlans'
import { ASSISTANT_ID, userProjects } from '../shared/assistant'
import { togglesOf } from '../shared/modelToggles'
import { cardTakesWords, phoneAskMode, type PhoneAskMode } from '../shared/remoteCards'
import { cleanCardOp, cleanCardPicture, cleanMailSecret, type CardOp, type CardPicture } from '../shared/phoneCardActs'
import { phoneSafeOpen } from './phoneCardsCore'
import { cleanMediaChunk, cleanMediaPart, cleanMediaVia, cleanPdfPage, type MediaPart, type MediaVia } from '../shared/phoneMedia'
import { cleanDiskOp, cleanDiskRead, type DiskOp, type DiskRead } from '../shared/phoneDisk'
import { noticeStatus } from '../shared/noticeList'
import { picturePathWhy, readFinishedOp, type FinishedOp } from '../shared/finishedCards'
import { checkDeck, cleanDeckState, imageHash, type DeckPressResult, type DeckSync } from '../shared/streamDeck'
import { askCanDismiss, type AskRequest } from '../shared/askUser'
import { cleanApprovalViews, cleanChunk, cleanDecision, type PhoneApprovalDecision, type PhoneApprovalView } from '../shared/phoneApproval'
import { cleanAdminDecision, cleanAdminPhoneList, type AdminPhoneList } from '../shared/adminJobs'
import { actionAllowed, confirmForCard, startsRestartOption, startsSomething, type UpdateAction } from '../shared/remoteRestart'
import { cleanNewProject } from '../shared/newProject'
import { CLEANUP_WORDS, cleanupStartArgs, parseCleanupView } from '../shared/phoneCleanup'
import { ALREADY_CHOSEN_TEXT, RESTART_LIMIT_TEXT, createRestartLimiter, maskPaths, pickLive, pickPause, pickPending, pickUpdateStatus, pickUpdateSummary, type RestartLimiter, type UpdateStatusIn } from './remoteRestartCore'

// ---- What the desktop supplies ----

export interface RemoteBackend {
  composer?(projectId: string, change?: PhoneComposerChange): Promise<unknown> | unknown
  composerSend?(projectId: string, text: string, mode: 'steer' | 'queue', payload: PhonePayload, allowCard: () => boolean, direct?: boolean): Promise<unknown>
  // projectGroups / projectOrder: the sidebar's groups and the order you dragged the projects into.
  projects(): RemoteProjectsIn
  workPauses(): unknown // WorkPauseView[]: the projects whose work you paused (they show "Paused")
  // The paused chat's Resume (workPause.ts resumeWork, the same as the PC's button): resolves once it has started
  // (the project shows "Resuming"); the pause goes when the run has carried on. Older desktops lack it.
  resumeWork?(projectId: string): Promise<unknown> | unknown
  hasProject(projectId: string): boolean
  artifactImage?(projectId: string, path: string): Promise<unknown>
  chatOpen(projectId: string): Promise<unknown> | unknown // { ...ChatStatus, items }, never starting Claude
  chatQueue(projectId: string): unknown
  threads(projectId: string): unknown // ProjectActivity
  prompts?(projectId: string): unknown // read-only validated submission/stage views
  archivePrompt?(projectId:string,key:string,restore:boolean):Promise<unknown>|unknown
  restoreThread?(projectId:string,id:string):Promise<unknown>|unknown
  // A Threads row's Check now (threadCheckNow.ts checkNow, the PC's own threads:checkNow): CheckFinding[]. And its
  // Nudge it / Restart it (nudgeThread, the PC's threads:nudge): { ok, text }. Older desktops lack them.
  checkNow?(projectId: string, ids: string[]): Promise<unknown> | unknown
  nudgeThread?(projectId: string, id: string, kind: 'nudge' | 'restart'): Promise<unknown> | unknown
  // Stage 5 S7: a job's own thread box (the PC's queue:thread, the owner's own words: typed on the paired phone), and a
  // queued thread message's Retry and ×. MessageQueue. Older desktops lack them.
  sendToThread?(projectId: string, agentId: string, text: string, mode: 'steer' | 'queue'): Promise<unknown> | unknown
  removeThreadMessage?(projectId: string, messageId: string): Promise<unknown> | unknown
  retryThreadMessage?(projectId: string, messageId: string): Promise<unknown> | unknown
  nextSteps(projectId: string): Promise<unknown> | unknown // NextStepsState (the stored list; only the open steps go out)
  mailAccounts(projectId: string): Promise<unknown> | unknown
  mailFolders(projectId: string, accountId: string): Promise<unknown> | unknown
  mailList(projectId: string, accountId: string, folder: string, query: string, offset: number, box?: 'focus' | 'other'): Promise<unknown> | unknown
  mailMessage(projectId: string, accountId: string, folder: string, uid: number): Promise<unknown> | unknown // pictures off
  chatSend(projectId: string, text: string, mode: 'steer' | 'queue'): Promise<unknown> | unknown // MessageQueue
  accounts(): Promise<unknown> | unknown // AccountInfo[]
  providerAccounts?(): Promise<unknown> | unknown // ProviderAccountInfo[], picked below
  accountsUsage(): Promise<unknown> | unknown // AccountUsage[]
  usage(accountId?: string): Promise<unknown> | unknown // UsageLimit[]
  usageForecast(): Promise<unknown> | unknown // AccountForecast[]
  // Work paused near a plan limit, per account (usagePause.ts UsagePauseView[]): the capacity view's "Paused until reset".
  // Optional: absent on a backend that has none (the call then answers an empty list).
  usagePauses?(): Promise<unknown> | unknown
  cacheToday(): Promise<unknown> | unknown // CacheReadout
  awayGet(): Promise<unknown> | unknown // AwaySettings
  awaySet(on: boolean): Promise<unknown> | unknown // AwaySettings
  nextStepTrigger(projectId: string, stepId: string, change: unknown): Promise<unknown> | unknown // NextStepsState; `change` already checked (cleanTriggerChange)
  asks(): unknown // every "needs you" request (AskRequest[]); only plain questions are picked out for a phone (pickAsks)
  answerAsk(id: string, answer: RemoteAskAnswer): Promise<unknown> | unknown // one question's answer, as the card's own buttons give it
  researchChoose(projectId: string, cardId: string, picks: number[] | 'fresh' | 'dismiss', modes?: Record<number, 'as-is' | 'adapt' | 'ideas'>): Promise<unknown> | unknown // a Prior art card's pick (modes: how to use a GitHub project it asked about)
  dismissAsk(id: string): Promise<unknown> | unknown // Dismiss on a plain question's card (the card's own path, askUserCore.dismiss)
  noticedAsks?(ids: string[]): Promise<unknown> | unknown // the notification list's "opened" mark (askUserCore.markNoticed); a backend without it refuses the call
  checkAsk(id: string, check: RemoteAskCheck): Promise<unknown> | unknown // Looks good / Needs changes on a ready card (the card's own path; no screenshot or pictures)
  restoreSkipped(projectId: string, skipId: string): Promise<unknown> | unknown // "Send it anyway" on a held queued message (MessageQueue)
  startHeldNow(projectId: string, heldId: string): Promise<unknown> | unknown // Send now on a helper waiting for the update (MessageQueue)
  cloudStatus?(): Promise<unknown>
  cloudQuote?(input: import('../shared/cloudPurchaseBoundary').AnyCloudQuoteRequest): Promise<unknown>
  cloudCheckout?(quoteId: string, requestId: string): Promise<unknown>
  cloudReceipt?(orderId: string): Promise<unknown>
  evaniStatus(): Promise<unknown> | unknown // EvaniStatus (or { ok: false })
  evaniLibrary(query: string, kind?: 'biome' | 'asset'): Promise<unknown> | unknown // { ok, items }
  evaniImageOrigin?(): string | null // where the library's preview pictures come from (its server)
  // The Prompt engineer (promptEngineer.ts), the same cards as the PC's chat. `allowCard` is asked just before a
  // Claude call would run for this phone (the rate limit); the answers are already cleaned (cleanEngineerAnswers).
  engineerSend(projectId: string, text: string, mode: 'steer' | 'queue', allowCard: () => boolean): Promise<unknown> | unknown // { action: 'card', cardId } | { action: 'sent', queue }
  engineerCards(projectId: string): unknown // EngineerCard[]
  engineerAskAgain(projectId: string, cardId: string, answers: EngineerAnswers): Promise<unknown> | unknown // EngineerCard[]
  engineerConfirm(projectId: string, cardId: string, answers: EngineerAnswers): Promise<unknown> | unknown // MessageQueue
  engineerOriginal(projectId: string, cardId: string): Promise<unknown> | unknown // MessageQueue
  engineerCancel(projectId: string, cardId: string): Promise<unknown> | unknown // the words, back
  // Restart & update (pauseControl.ts, liveUpdate.ts, update.ts): where it stands, "What's in this update", the
  // confirm window's buttons (the same main-process calls as its own), and the PC chat's note after a phone started one.
  updateStatus(): Promise<UpdateStatusIn> | UpdateStatusIn
  updateSummary(): Promise<unknown> | unknown // UpdateSummaryView
  updateAct(action: UpdateAction, o: { mode: 'idle' | 'now'; resumeWork: boolean; projectId?: string }): Promise<unknown> | unknown
  noteFromPhone(projectId: string | null, kind: 'update' | 'quit' | 'live'): void
  // The phone page build this PC has (remoteServer.ts pageBuildOf), so a page served by the relay can tell it is older.
  pageBuild(): string | null
  // This PC's computer name (os.hostname()), for a phone paired with several PCs. Older desktops lack it.
  pcName?(): string | null
  // Update phone screens (phonePagesCore.ts): where it stands, and start it (never waits for it: a deploy takes minutes).
  // Absent on an older PC, which refuses the calls.
  pagesStatus?(): unknown
  pagesUpdate?(): unknown
  // This PC's home-network addresses and port (remoteLanCore.ts), or null: a paired phone tries them first next time.
  lanRoute?(): { port: number; hosts: string[] } | null
  // Phone approvals (phoneApprovalCore.ts): the waiting requests (PhoneApprovalView[]), a piece of one's file, and the
  // phone's Approve / Reject. Absent on an older PC, which refuses the calls; the phone then shows nothing.
  approvals?(): unknown
  approvalChunk?(projectId: string, id: string, offset: number): unknown
  approvalDecide?(projectId: string, id: string, decision: PhoneApprovalDecision): unknown
  // Owner-approved admin work (adminJobs.ts): the phones' list, a Yes or No (by this phone), a Stop on a live yes.
  adminList?(): unknown
  adminDecide?(projectId: string, id: string, decision: { yes: boolean }, deviceId: string): unknown
  adminStop?(projectId: string, id: string, deviceId: string): unknown
  // Stage 5 S7 (jobs.phone, src/shared/jobPhone.ts): the switch's mode as this PC decides it; a page's hello (what it
  // understands; the answer says how the PC's own Threads tab draws); one row's timeline (the PC's own jobs:timeline
  // answer); and a page's own differences from the PC's words in the shadow. Absent on an older PC, which refuses them.
  phoneMode?(): PhoneMode
  phoneHello?(deviceId: string, hello: PhoneHello): PhoneHelloAnswer
  jobsTimeline?(projectId: string, ref: TimelineRef, all: boolean): unknown
  phoneSeen?(projectId: string, deviceId: string, seen: ReturnType<typeof cleanPhoneSeen>): void
  // Finished cards and pins in the orchestrator chat (src/main/finishedCards.ts, TOOL-29): the chat's cards and pins, a
  // card's picture (a data: URL, or null), and the owner's own click on a card or chip (pin, unpin, comment, re-open; a
  // comment to the orchestrator is posted there as the owner's own message, typed on his paired phone). Older PCs lack them.
  finishedView?(projectId: string): unknown
  finishedPicture?(projectId: string, rel: string): unknown
  finishedAct?(projectId: string, op: FinishedOp): Promise<unknown> | unknown
  // The phone stream deck for Evani.Live (src/main/streamDeck.ts, docs/phone-stream-deck.md): the deck if newer than the
  // phone's copy and the state; a deck picture by its content hash; and a press, which the deck checks itself (paired
  // device, replay, the button bound on the current deck, its arguments). Older PCs lack them and refuse the calls.
  deckSync?(revision: number): DeckSync
  deckImage?(hash: string): { hash: string; src: string } | null
  deckPress?(deviceId: string, press: unknown): Promise<DeckPressResult>
  // Every card answerable on the phone (the owner, 2026-11-17; src/shared/remoteCards.ts, docs/remote.md "Every card on
  // the phone"): a card's reading, an X post's picture and a chat viewer's item as their content (phoneCardsCore.ts,
  // never opened on the PC); a chat card's own button (card.act: the PC's own handler, after the PC checks the card is
  // in that project and still waiting); and a mail card's password or token (mail.finish: the Mail tab's own finish,
  // once; never stored, logged or queued on either side). Older PCs lack them and refuse the calls.
  askReading?(askId: string): Promise<unknown>
  askPicture?(askId: string, picture: CardPicture): Promise<unknown>
  embedOpen?(projectId: string, embedId: string, key: string): Promise<unknown>
  cardAct?(projectId: string, op: CardOp): Promise<unknown>
  mailFinish?(projectId: string, setupId: string, secret: string): Promise<unknown>
  // A part of a card's big picture, video or PDF (card.media, src/shared/phoneMedia.ts): its file found again through the
  // same card, then a piece of its bytes or one page drawn. Older PCs lack it and refuse the call.
  cardMedia?(projectId: string, via: MediaVia, part: MediaPart): Promise<unknown>
  // A job that couldn't finish: Try again (the PC's own thread:tryAgain): whether it started. Older PCs lack it.
  tryAgainThread?(projectId: string, runId: string): Promise<unknown> | unknown
  // EVANI AI's all-projects Disk clean-up card (src/shared/phoneDisk.ts): reads, and the card's own buttons and confirm,
  // each only while that card is the newest in her chat. Older PCs lack them and refuse the calls.
  diskRead?(cardId: string, read: DiskRead): Promise<unknown>
  diskAct?(cardId: string, op: DiskOp): Promise<unknown>
  // The phone's Clean Up tab (src/shared/phoneCleanup.ts): the last runs, and start one run of this PC's own Disk Clean Up.
  // The start is given nothing: what goes is only what the PC's engine and its rules let go. Older PCs lack them.
  cleanupStatus?(): unknown
  cleanupStart?(): unknown
  // New project from the phone (projects.create, the owner's ask of 2026-11-30): the desktop's own create path
  // (projectCreate.ts) with its checks, given the cleaned name, goal and place. Answers the new project's id and name
  // (and the plain note when it went into a new folder inside another project's); a refusal is an Error in plain
  // words. Older PCs lack it and refuse the call.
  createProject?(request: { name: string; goal?: string; place?: string }): Promise<{ projectId: string; name: string; folderNote?: string }>
}

export interface RemoteProjectsIn {
  projects: RemoteProjectIn[]
  selectedProjectId: string | null
  theme?: unknown
  models?: { disabledModels?: unknown; disabledEfforts?: unknown; disabledModelEfforts?: unknown; modelSettingsVersion?: unknown; modelModes?: unknown }
  projectGroups?: unknown
  projectOrder?: unknown
}

export interface RemoteProjectIn {
  id: string
  name: string
  [key: string]: unknown
}

// ---- The list ----

// A question's answer from a phone: one option, several ticked options (a multi question), or words.
// A ready card's verdict from a phone: Looks good, or Needs changes with words. Never a screenshot or pictures.
export interface RemoteAskCheck {
  verdict: 'good' | 'changes'
  feedback?: string
}

export interface RemoteAskAnswer {
  option?: number
  options?: number[]
  text?: string
}

type Arg = 'hello' | 'timelineRef' | 'on?' | 'phoneSeen' | 'ids' | 'id' | 'id?' | 'folder' | 'query' | 'offset' | 'uid' | 'box?' | 'text' | 'mode' | 'on' | 'kind?' | 'trigger' | 'answer' | 'picks' | 'modes?' | 'engineer' | 'verdict' | 'pmode' | 'imagePath' | 'purchaseId' | 'quoteRequest' | 'chunk' | 'draftText' | 'composerChange' | 'direct?' | 'decision' | 'adminDecision' | 'nudge' | 'finishedPath' | 'finishedOp' | 'revision' | 'imageHash' | 'deckPress' | 'cardOp' | 'secret' | 'cardPicture' | 'mediaVia' | 'mediaPart' | 'diskRead' | 'diskOp' | 'newProject'

interface CallSpec {
  scope: RemoteScope // 'send': only devices allowed to send
  args: Arg[]
}

export const REMOTE_CALLS: Readonly<Record<string, CallSpec>> = Object.freeze({
  'composer.get': { scope: 'view', args: ['id'] },
  'composer.set': { scope: 'send', args: ['id', 'composerChange'] },
  'composer.chunk': { scope: 'send', args: ['id', 'id', 'offset', 'chunk'] },
  'composer.submit': { scope: 'send', args: ['id', 'id', 'draftText', 'mode', 'direct?'] },
  'projects.list': { scope: 'view', args: [] },
  // New project (the owner, 2026-11-30: "On the phone app I need a way to create a new project"): a name, and an optional
  // goal and place inside the PC's projects folder (src/shared/newProject.ts). Phones allowed to send only; the PC's own
  // create path and checks decide (projectCreate.ts), and nothing already there is ever used or overwritten.
  'projects.create': { scope: 'send', args: ['newProject'] },
  'chat.open': { scope: 'view', args: ['id'] },
  'artifact.image': { scope: 'view', args: ['id', 'imagePath'] },
  'chat.queue': { scope: 'view', args: ['id'] },
  'threads.list': { scope: 'view', args: ['id'] },
  'threads.archivePrompt': { scope: 'send', args: ['id','text','on'] },
  'threads.restore': { scope: 'send', args: ['id','id'] },
  // A job that couldn't finish: its help card's and its row's Try again (the owner, 2026-11-17: every card answerable on
  // the phone). Phones allowed to send only.
  'threads.tryAgain': { scope: 'send', args: ['id', 'id'] },
  // A Threads row's Check now: the PC's own quick look (any paired phone: it only reads, and a job it finds alive while
  // quiet gets the same "Checked · healthy" mark as on the PC). Nudge it / Restart it after it: phones allowed to send.
  'threads.checkNow': { scope: 'view', args: ['id', 'ids'] },
  'threads.nudge': { scope: 'send', args: ['id', 'id', 'nudge'] },
  // Stage 5 S7: writing in a job's own thread from the phone (the table's "Type to a job"), and a queued thread message's
  // Retry and ×: the same as the PC's thread box. Phones allowed to send only.
  'threads.message': { scope: 'send', args: ['id', 'id', 'text', 'mode'] },
  'threads.messageRemove': { scope: 'send', args: ['id', 'id'] },
  'threads.messageRetry': { scope: 'send', args: ['id', 'id'] },
  'prompts.list': { scope: 'view', args: ['id'] },
  'threads.detail': { scope: 'view', args: ['id', 'id'] },
  'nextsteps.list': { scope: 'view', args: ['id'] },
  'mail.accounts': { scope: 'view', args: ['id'] },
  'mail.folders': { scope: 'view', args: ['id', 'id'] },
  'mail.list': { scope: 'view', args: ['id', 'id', 'folder', 'query', 'offset', 'box?'] },
  'mail.message': { scope: 'view', args: ['id', 'id', 'folder', 'uid'] },
  'accounts.list': { scope: 'view', args: [] },
  'providers.list': { scope: 'view', args: [] },
  'providers.usage': { scope: 'view', args: [] },
  'usage.accounts': { scope: 'view', args: [] },
  'usage.get': { scope: 'view', args: ['id?'] },
  'usage.forecast': { scope: 'view', args: [] },
  // The usage pauses (phone's AI usage panel: an account paused near its limit shows as on the PC). Added 2026-11-21;
  // an older PC refuses it and the phone draws without pauses.
  'usage.pauses': { scope: 'view', args: [] },
  'usage.cache': { scope: 'view', args: [] },
  'away.get': { scope: 'view', args: [] },
  'work.pauses': { scope: 'view', args: [] },
  // Resume on the paused chat's banner (the PC's own Resume): phones allowed to send only.
  'work.resume': { scope: 'send', args: ['id'] },
  'cloud.status': { scope: 'view', args: [] },
  'cloud.quote': { scope: 'send', args: ['quoteRequest'] },
  'cloud.checkout': { scope: 'send', args: ['purchaseId', 'purchaseId'] },
  'cloud.receipt': { scope: 'send', args: ['purchaseId'] },
  'evani.status': { scope: 'view', args: [] },
  'evani.library': { scope: 'view', args: ['query', 'kind?'] },
  'asks.list': { scope: 'view', args: [] },
  'chat.send': { scope: 'send', args: ['id', 'text', 'mode'] },
  'away.set': { scope: 'send', args: ['on'] },
  'nextsteps.trigger': { scope: 'send', args: ['id', 'id', 'trigger'] },
  'asks.answer': { scope: 'send', args: ['id', 'id', 'answer'] },
  'research.choose': { scope: 'send', args: ['id', 'id', 'picks', 'modes?'] },
  // The other cards a phone can act on (docs/remote.md, "Every card on the phone"): Dismiss on a plain question, a ready
  // card's Looks good / Needs changes, and "Send it anyway" on a held queued message. Every other card's buttons stay on the PC.
  'asks.dismiss': { scope: 'send', args: ['id', 'id'] },
  // The notification list's "opened" mark (shared/noticeList.ts): the PC keeps it, so its sidebar and every phone agree.
  // Send scope like every write; a view-only phone keeps its own marks on the phone.
  'asks.noticed': { scope: 'send', args: ['ids'] },
  'asks.check': { scope: 'send', args: ['id', 'id', 'verdict'] },
  // Every card answerable on the phone (the owner, 2026-11-17): a card's reading (ASK-19), an X post's pictures, a chat
  // viewer's item (show_in_chat, an update card's Before and After: ASK-22) as their own content, phone-sized (reads);
  // a chat card's own buttons (card.act) and a mail card's password or token (mail.finish): phones allowed to send only.
  'asks.reading': { scope: 'view', args: ['id', 'id'] },
  'asks.picture': { scope: 'view', args: ['id', 'id', 'cardPicture'] },
  'embed.view': { scope: 'view', args: ['id', 'id', 'id'] },
  'card.act': { scope: 'send', args: ['id', 'cardOp'] },
  'mail.finish': { scope: 'send', args: ['id', 'id', 'secret'] },
  // A card's PDF, or a picture or video over 4 MB, part by part (src/shared/phoneMedia.ts): the same card's access check
  // again for every part. EVANI AI's Disk clean-up card (src/shared/phoneDisk.ts): reading it, and its buttons and confirm
  // (phones allowed to send only).
  'card.media': { scope: 'view', args: ['id', 'mediaVia', 'mediaPart'] },
  'disk.read': { scope: 'view', args: ['id', 'id', 'diskRead'] }, // EVANI AI's project, the card's id, what to read
  'disk.act': { scope: 'send', args: ['id', 'id', 'diskOp'] },
  'queue.restore': { scope: 'send', args: ['id', 'id'] },
  // Send now on a helper waiting for the update (the held list's own button): it starts straight away.
  'queue.startNow': { scope: 'send', args: ['id', 'id'] },
  // The Prompt engineer on the phone: the cards (read), and the card's own buttons (send scope). Nothing here takes
  // pictures, files, accounts or worker choices: the words, the answers to its questions and the edited brief only.
  'engineer.cards': { scope: 'view', args: ['id'] },
  'engineer.send': { scope: 'send', args: ['id', 'text', 'mode'] },
  'engineer.askAgain': { scope: 'send', args: ['id', 'id', 'engineer'] },
  'engineer.confirm': { scope: 'send', args: ['id', 'id', 'engineer'] },
  'engineer.original': { scope: 'send', args: ['id', 'id'] },
  'engineer.cancel': { scope: 'send', args: ['id', 'id'] },
  // Restart & update (docs/remote.md "Restart & update"): where it stands and "What's in this update" (read), and the
  // confirm window's buttons (send scope): Restart & update / Pause safely now / Try the update now (begin, with the
  // window's "Pause safely now" or "Wait until all work has finished" and its "Carry on with paused work" tick),
  // Pause all and quit (quit), Update without pausing (live), Cancel, Force, Keep waiting, Resume work anyway.
  'update.status': { scope: 'view', args: [] },
  'update.summary': { scope: 'view', args: [] },
  'update.begin': { scope: 'send', args: ['pmode', 'on'] },
  'update.quit': { scope: 'send', args: ['on'] },
  'update.live': { scope: 'send', args: [] },
  'update.cancel': { scope: 'send', args: [] },
  'update.force': { scope: 'send', args: [] },
  'update.keepWaiting': { scope: 'send', args: [] },
  'update.resumeHeld': { scope: 'send', args: [] },
  'update.stopNow': { scope: 'send', args: ['id'] },
  // Which phone page build this PC has (read only, nothing else): a page from the relay compares it with its own.
  'page.build': { scope: 'view', args: [] },
  // This PC's own name (its computer name, nothing else), so a phone paired with several PCs can say which one it is on.
  'pc.name': { scope: 'view', args: [] },
  // Update phone screens (shared/phonePages.ts): where it stands (read), and start it (send scope: a paired phone that may act).
  'pages.status': { scope: 'view', args: [] },
  'pages.update': { scope: 'send', args: [] },
  // Where this PC listens on the home network (private addresses and a port, nothing else), for the straight way in.
  'link.direct': { scope: 'view', args: [] },
  // Phone approvals (docs/remote.md "Phone approvals"): what waits for the owner's OK and its file, in pieces (any paired
  // phone can see them), and Approve / Reject (send scope). Phone approvals are always on (Bible TOOL-21): any agent may send one.
  'approvals.list': { scope: 'view', args: [] },
  'approvals.chunk': { scope: 'view', args: ['id', 'id', 'offset'] },
  'approvals.decide': { scope: 'send', args: ['id', 'id', 'decision'] },
  // Owner-approved admin work (src/shared/adminJobs.ts, SAFE-33): a job's one yes and one always-ask command's yes, in
  // Evani.App's fixed words with the code the PC shows too (read, any paired phone), Yes or No (send scope: the
  // phone's name goes in the admin log), and Stop on a job's live yes (send scope).
  'admin.list': { scope: 'view', args: [] },
  'admin.decide': { scope: 'send', args: ['id', 'id', 'adminDecision'] },
  'admin.stop': { scope: 'send', args: ['id', 'id'] },
  // Stage 5 S7 (jobs.phone): a page says what it understands when it connects (the answer: the switch's mode and how
  // the PC's tab draws); one row's timeline, as the PC's own row asks for it; and, in the shadow, the page's own
  // differences from the PC's words (job numbers, field names and fixed labels only). Reads, for any paired phone.
  'phone.hello': { scope: 'view', args: ['hello'] },
  'jobs.timeline': { scope: 'view', args: ['id', 'timelineRef', 'on?'] },
  'jobs.seen': { scope: 'view', args: ['id', 'phoneSeen'] },
  // Finished cards and pins (TOOL-29): the cards, pins and their pictures (any paired phone), and the owner's clicks on
  // them: pin, unpin, a comment, re-open (send scope). "Open in tab" stays on the PC.
  'finished.view': { scope: 'view', args: ['id'] },
  'finished.picture': { scope: 'view', args: ['id', 'finishedPath'] },
  'finished.act': { scope: 'send', args: ['id', 'finishedOp'] },
  // The phone stream deck (docs/phone-stream-deck.md): its deck and state (read), a picture by hash (read), and a press (send
  // scope: only a phone allowed to act). The press names a button only; its action's arguments come from the PC's deck.
  'deck.sync': { scope: 'view', args: ['revision'] },
  'deck.image': { scope: 'view', args: ['imageHash'] },
  'deck.press': { scope: 'send', args: ['deckPress'] },
  // The phone's Clean Up tab (src/shared/phoneCleanup.ts): its runs (any paired phone), and Start (phones allowed to
  // send). Neither takes an argument: a phone can't name a path, a rule, an option or another PC.
  'cleanup.status': { scope: 'view', args: [] },
  'cleanup.start': { scope: 'send', args: [] }
})

export const REMOTE_READS = Object.keys(REMOTE_CALLS).filter((m) => REMOTE_CALLS[m].scope === 'view')
export const REMOTE_WRITES = Object.keys(REMOTE_CALLS).filter((m) => REMOTE_CALLS[m].scope === 'send')

// Events a paired device is sent (the window's channels of the same name).
export const REMOTE_EVENTS: readonly string[] = Object.freeze(['evaniPlatform:changed', 'chat:item', 'chat:dismissed', 'chat:status', 'activity:update', 'message:edits', 'state:changed', 'queue:update', 'nextsteps:update', 'mail:changed', 'pe:cards', 'accounts:changed', 'providers:changed', 'usage:forecast', 'usage:changed', 'usagePause:update', 'away:update', 'ask:update', 'workPause:update', 'update:pauseState', 'update:pending', 'update:liveState', 'approval:update', 'adminApproval:update', 'finished:changed', 'page:changed', 'deck:state', 'deck:config', 'disk:all-update', 'disk:update', 'cleanup:update'])

export const MAX_SEND_CHARS = 20_000

export class RemoteRefusal extends Error {}

const refuse = (why: string): never => {
  throw new RemoteRefusal(why)
}

// ---- Arguments ----

const ID = /^[A-Za-z0-9_.:@-]{1,200}$/

function checkArg(kind: Arg, v: unknown): unknown {
  switch (kind) {
    case 'direct?': return v == null ? false : typeof v === 'boolean' ? v : refuse('Invalid submission mode.')
    case 'chunk': return typeof v === 'string' && v.length <= PHONE_CHUNK ? v : refuse('Attachment chunk is too large.')
    case 'draftText': return typeof v === 'string' && v.length <= MAX_SEND_CHARS ? v : refuse('The message is too long.')
    case 'composerChange': {
      const o = obj(v)
      if (o.kind === 'engineer' && typeof o.value === 'boolean') return { kind: o.kind, value: o.value }
      if (['account', 'model', 'effort'].includes(String(o.kind)) && typeof o.value === 'string' && o.value.length > 0 && o.value.length <= 300 && !/[\u0000-\u001f]/.test(o.value)) return { kind: o.kind, value: o.value }
      return refuse('Choose an available chat control.')
    }
    case 'purchaseId': return purchaseId(v) ? v : refuse('Choose a valid purchase.')
    case 'quoteRequest': return quoteRequest(v)
    case 'imagePath': {
      const file = localArtifactPath(v)
      return file && file.length <= 500 && /\.(?:png|jpe?g|webp)$/i.test(file) ? file : refuse('Not allowed: a project raster image is required.')
    }
    case 'id':
      return typeof v === 'string' && ID.test(v) ? v : refuse('Not allowed: bad id.')
    case 'ids':
      return Array.isArray(v) && v.length >= 1 && v.length <= 300 && v.every((s) => typeof s === 'string' && ID.test(s)) ? (v as string[]) : refuse('Not allowed: bad ids.')
    case 'id?':
      return v == null ? undefined : typeof v === 'string' && ID.test(v) ? v : refuse('Not allowed: bad id.')
    case 'on':
      return typeof v === 'boolean' ? v : refuse('Not allowed: on or off.')
    case 'kind?':
      return v === 'biome' || v === 'asset' ? v : v == null || v === '' ? undefined : refuse('Not allowed: bad kind.')
    case 'folder':
      return typeof v === 'string' && v.length > 0 && v.length <= 500 && !/[\u0000-\u001f]/.test(v) ? v : refuse('Not allowed: bad folder.')
    case 'query':
      return typeof v === 'string' && v.length <= 200 ? v : v == null ? '' : refuse('Not allowed: bad search.')
    case 'offset':
      return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1_000_000 ? v : refuse('Not allowed: bad offset.')
    case 'uid':
      // IMAP uses 32-bit UIDs; domain inboxes use timestamp * 1000 + suffix.
      // Both travel as exact JSON numbers. Account/project checks still run below.
      return Number.isSafeInteger(v) && (v as number) > 0 ? v : refuse('Not allowed: bad message.')
    case 'box?':
      return v === 'focus' || v === 'other' ? v : v == null ? undefined : refuse('Not allowed: bad box.')
    case 'text':
      return typeof v === 'string' && v.trim() && v.length <= MAX_SEND_CHARS ? v : refuse(`Not allowed: a message is 1 to ${MAX_SEND_CHARS} characters.`)
    case 'mode':
      return v === 'steer' || v === 'queue' ? v : refuse('Not allowed: bad mode.')
    case 'trigger':
      return cleanTriggerChange(v) ?? refuse('Not allowed: bad trigger.')
    case 'answer':
      return cleanAskAnswer(v)
    case 'picks':
      return cleanPicks(v)
    case 'modes?':
      return cleanReuseModes(v)
    case 'engineer':
      return cleanEngineerAnswers(v, true)
    case 'verdict':
      return cleanAskCheck(v)
    case 'pmode':
      return v === 'idle' || v === 'now' ? v : refuse('Not allowed: bad pause.')
    case 'nudge':
      return v === 'nudge' || v === 'restart' ? v : refuse('Not allowed: nudge or restart.')
    case 'decision':
      return cleanDecision(v) ?? refuse('Not allowed: approve or reject, with at most 2,000 characters of words.')
    case 'adminDecision':
      return cleanAdminDecision(v) ?? refuse('Not allowed: yes or no.')
    case 'cardOp':
      return cleanCardOp(v) ?? refuse('Not allowed: not one of the card’s buttons.')
    case 'cardPicture':
      return cleanCardPicture(v) ?? refuse('Not allowed: bad picture.')
    case 'mediaVia':
      return cleanMediaVia(v) ?? refuse('Not allowed: not a card’s file.')
    case 'mediaPart':
      return cleanMediaPart(v) ?? refuse('Not allowed: bad part.')
    case 'diskRead':
      return cleanDiskRead(v) ?? refuse('Not allowed: bad disk clean-up read.')
    case 'diskOp':
      return cleanDiskOp(v) ?? refuse('Not allowed: not one of the disk clean-up card’s buttons.')
    case 'secret':
      // Never echoed back, whatever it is (a refusal names no part of it).
      return cleanMailSecret(v) ?? refuse('Not allowed: type the password or token again.')
    case 'hello':
      return cleanHello(v) ?? refuse('Not allowed: bad hello.')
    case 'on?':
      return v == null ? false : typeof v === 'boolean' ? v : refuse('Not allowed: on or off.')
    case 'timelineRef': {
      // A row's job by its record's id, its request's id or its threads' run ids (src/shared/jobPlans.ts TimelineRef).
      const o = obj(v)
      const ok = (x: unknown) => typeof x === 'string' && ID.test(x)
      const runIds = Array.isArray(o.runIds) ? o.runIds.filter(ok).slice(0, 60) : []
      if (o.jobId !== undefined && !ok(o.jobId)) return refuse('Not allowed: bad job.')
      if (o.requestId !== undefined && !ok(o.requestId)) return refuse('Not allowed: bad request.')
      return { ...(o.jobId ? { jobId: o.jobId } : {}), ...(o.requestId ? { requestId: o.requestId } : {}), ...(runIds.length ? { runIds } : {}) }
    }
    case 'phoneSeen':
      return cleanPhoneSeen(v)
    case 'finishedPath':
      return typeof v === 'string' && !picturePathWhy(v) ? v : refuse('Not allowed: a picture the tab kept in the project is required.')
    case 'revision':
      return v == null ? -1 : Number.isInteger(v) && (v as number) >= 0 ? v : refuse('Not allowed: bad revision.')
    case 'imageHash':
      return imageHash.safeParse(v).success ? v : refuse('Not allowed: bad picture.')
    case 'deckPress':
      return v && typeof v === 'object' && !Array.isArray(v) ? v : refuse('Not allowed: bad press.')
    case 'newProject': {
      const clean = cleanNewProject(v)
      return clean.ok ? clean.request : refuse(clean.reason)
    }
    case 'finishedOp': {
      const op = readFinishedOp(v)
      return op && op.kind !== 'open' ? op : refuse('Not allowed: pin, unpin, a comment or re-open.')
    }
  }
}

// ---- The Prompt engineer's answers from a phone ----

// What a phone may put on a card: its answers to the questions, ticks and crosses on the assumptions, the
// choices it shows, the brief as edited, "Additional info" and the card's Helper settings (the worker and the
// switches, src/shared/phoneHelper.ts). Nothing else gets through (no pictures, no files by path, no account, no
// OpenAI model, no reviewer picks): those stay on the PC. The worker is checked against the project's roster
// again before it counts (remote.ts).
// Strict (a call): the wrong shape is refused. Lenient (a card going out): the odd field is dropped.
const QUESTION_ID = /^[A-Za-z0-9_.:-]{1,60}$/
const words = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined)
export function cleanEngineerAnswers(v: unknown, strict = false): EngineerAnswers {
  if (strict && (!v || typeof v !== 'object' || Array.isArray(v))) return refuse('Not allowed: bad answers.')
  const o = obj(v)
  const out: EngineerAnswers = { answers: {}, assumptions: {} }
  for (const [id, a] of Object.entries(obj(o.answers)).slice(0, 12)) {
    if (!QUESTION_ID.test(id)) continue
    const option = words(obj(a).option, 300)
    const said = words(obj(a).text, 2000)
    if (option !== undefined || said !== undefined) out.answers[id] = { ...(option !== undefined ? { option } : {}), ...(said !== undefined ? { text: said } : {}) }
  }
  for (const [i, t] of Object.entries(obj(o.assumptions)).slice(0, 20)) if (/^\d{1,2}$/.test(i) && typeof t === 'boolean') out.assumptions[Number(i)] = t
  const edits = Object.entries(obj(o.assumptionEdits)).slice(0, 20).filter(([i, t]) => /^\d{1,2}$/.test(i) && words(t, 1000) !== undefined)
  if (edits.length) out.assumptionEdits = Object.fromEntries(edits.map(([i, t]) => [Number(i), t as string]))
  const choices = Object.entries(obj(o.choices)).filter(([i, t]) => /^\d$/.test(i) && words(t, 500) !== undefined)
  if (choices.length) out.choices = Object.fromEntries(choices.map(([i, t]) => [Number(i), t as string]))
  const brief = words(o.brief, MAX_SEND_CHARS)
  if (brief !== undefined) out.brief = brief
  const extra = words(o.extra, 4000)
  if (extra !== undefined) out.extra = extra
  // The card's Helper settings (src/shared/phoneHelper.ts): the worker and the Research first, QQloop, Concept review,
  // 5 Whys, TMS and EGM ticks. Only what the owner set; an unset one follows the brief, as on the PC.
  Object.assign(out, phoneHelperAnswers(o))
  return out
}

// ---- The Prompt engineer's limit ----

// A rewrite is a Claude call that costs money, so a device gets only a few in a while: starting a card (when one
// would run) and "Ask again" or "Try again" each use one. Sending, confirming, sending the original and cancelling
// cost nothing. Per device, kept in memory (a restart gives a fresh count; the transport's own limits still apply).
export const ENGINEER_RUNS = 8
export const ENGINEER_WINDOW_MS = 10 * 60_000
export interface EngineerBudget {
  take(deviceId: string): boolean // true: one more rewrite is fine (and counted)
}
export function createEngineerBudget(opts: { max?: number; windowMs?: number; now?: () => number } = {}): EngineerBudget {
  const max = opts.max ?? ENGINEER_RUNS
  const windowMs = opts.windowMs ?? ENGINEER_WINDOW_MS
  const now = opts.now ?? Date.now
  const used = new Map<string, number[]>()
  return {
    take(deviceId) {
      const t = now()
      const recent = (used.get(deviceId) ?? []).filter((x) => t - x < windowMs)
      if (recent.length >= max) {
        used.set(deviceId, recent)
        return false
      }
      recent.push(t)
      used.set(deviceId, recent)
      if (used.size > 200) for (const [k, list] of used) if (!list.some((x) => t - x < windowMs)) used.delete(k)
      return true
    }
  }
}
const sharedBudget = createEngineerBudget()
export const ENGINEER_LIMIT_TEXT = 'Not allowed: too many rewrites in a short while. Wait a few minutes, or send your own wording.'

// Who is asking (the hub knows the device) and how much it may spend on rewrites.
export interface RemoteCallContext {
  deviceId?: string
  phone?: PhoneMode // Stage 5 S7: the switch's mode (the backend's phoneMode when not given)
  budget?: EngineerBudget
  restartLimit?: RestartLimiter // one start per few minutes, for every phone together
}

// The one limit every phone shares (a phone that pairs again, or a second phone, doesn't get a fresh one).
const sharedRestartLimit = createRestartLimiter()

const place = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < 10

// One option, several ticked options, or words (a plain card's own answers; nothing else).
function cleanAskAnswer(v: unknown): RemoteAskAnswer {
  const o = obj(v)
  const out: RemoteAskAnswer = {}
  if (o.option !== undefined && o.option !== null) out.option = place(o.option) ? o.option : refuse('Not allowed: bad option.')
  if (o.options !== undefined && o.options !== null) {
    out.options = Array.isArray(o.options) && o.options.length >= 1 && o.options.length <= 10 && o.options.every(place) ? (o.options as number[]) : refuse('Not allowed: bad options.')
  }
  if (o.text !== undefined && o.text !== null) out.text = typeof o.text === 'string' && o.text.length <= 4000 ? o.text : refuse('Not allowed: bad answer.')
  if (out.option === undefined && out.options === undefined && !out.text?.trim()) return refuse('Not allowed: an answer needs an option or words.')
  return out
}

// Looks good, or Needs changes with the words (which are then required): the same two answers as the card's buttons.
function cleanAskCheck(v: unknown): RemoteAskCheck {
  const o = obj(v)
  if (o.verdict !== 'good' && o.verdict !== 'changes') return refuse('Not allowed: bad verdict.')
  const feedback = o.feedback === undefined || o.feedback === null ? undefined : typeof o.feedback === 'string' && o.feedback.length <= 4000 ? o.feedback.trim() : refuse('Not allowed: bad feedback.')
  if (o.verdict === 'changes' && !feedback) return refuse('Not allowed: say what to change.')
  return { verdict: o.verdict, ...(feedback ? { feedback } : {}) }
}

// A research pick: the places ticked (0-based), or "fresh" for Build fresh.
function cleanPicks(v: unknown): number[] | 'fresh' | 'dismiss' {
  if (v === 'fresh' || v === 'dismiss') return v
  return Array.isArray(v) && v.length >= 1 && v.length <= 8 && v.every(place) ? (v as number[]) : refuse('Not allowed: bad pick.')
}

// How to use a GitHub project a research card asked about: { "<place>": "as-is" | "adapt" | "ideas" }, or nothing.
function cleanReuseModes(v: unknown): Record<number, 'as-is' | 'adapt' | 'ideas'> | undefined {
  if (v == null) return undefined
  if (typeof v !== 'object' || Array.isArray(v)) return refuse('Not allowed: bad reuse choice.')
  const out: Record<number, 'as-is' | 'adapt' | 'ideas'> = {}
  const entries = Object.entries(v as Record<string, unknown>)
  if (entries.length > 8) return refuse('Not allowed: bad reuse choice.')
  for (const [k, m] of entries) {
    if (!/^\d$/.test(k) || (m !== 'as-is' && m !== 'adapt' && m !== 'ideas')) return refuse('Not allowed: bad reuse choice.')
    out[Number(k)] = m
  }
  return entries.length ? out : undefined
}

// ---- Answering a call ----

// The card `id` of project `projectId`, when it is the kind of card a phone may act on in this way.
interface FoundAsk {
  id: string
  projectId: string
  state: string
  source?: string
  key?: string
  options?: string[]
  choicesOnly?: boolean
  restart?: { quit?: boolean; live?: boolean }
}
async function findAsk(backend: RemoteBackend, projectId: string, id: string, modes: readonly PhoneAskMode[]): Promise<FoundAsk> {
  const list = arr(await backend.asks()).map(obj)
  const found = list.find((r) => r.id === id && r.projectId === projectId && modes.includes(phoneAskMode(r.source)))
  return found ? (found as unknown as FoundAsk) : refuse('Not allowed: no such question.')
}

const kindOfCard = (card: FoundAsk): 'update' | 'quit' | 'live' => {
  const k = confirmForCard(card)
  return k === 'quit' ? 'quit' : k === 'live' ? 'live' : 'update'
}

// One of the confirm window's buttons from a phone: only while the PC shows it, a start only within the limit
// (counted once it went ahead), and the PC's chat is told. What failed comes back in plain words, without paths.
async function updateAct(backend: RemoteBackend, action: UpdateAction, o: { mode: 'idle' | 'now'; resumeWork: boolean; projectId?: string }, ctx: RemoteCallContext): Promise<unknown> {
  const before = pickUpdateStatus(await backend.updateStatus())
  const phase = before.pause.phase
  if (!actionAllowed(action, phase)) return refuse(ALREADY_CHOSEN_TEXT)
  // The window's buttons before anything started: Cancel is "Later" for a request waiting for your OK; Restart &
  // update shows when there is something to install (or the orchestrator asked); Update without pausing only when
  // the window alone changed.
  if (phase === 'none') {
    if (action === 'cancel' && !before.request) return refuse('Not allowed: nothing is waiting to be cancelled.')
    if (action === 'begin' && !before.pending.pending && !before.request) return refuse('Not allowed: there is nothing to update.')
    if (action === 'live' && !before.pending.live) return refuse('Not allowed: this update needs a restart.')
  }
  const starts = startsSomething(action, phase)
  const limit = ctx.restartLimit ?? sharedRestartLimit
  if (starts && !limit.ready()) return refuse(RESTART_LIMIT_TEXT)
  try {
    await backend.updateAct(action, o)
  } catch (e) {
    if (e instanceof RemoteRefusal) throw e
    throw new Error(maskPaths((e as Error)?.message || 'Something went wrong.'))
  }
  if (starts) {
    limit.mark()
    try {
      backend.noteFromPhone(before.request?.projectId ?? null, action === 'quit' || (action === 'begin' && before.pause.purpose === 'shutdown') ? 'quit' : action === 'live' ? 'live' : 'update')
    } catch {
      // The note is a courtesy: it went ahead either way.
    }
  }
  return scrub(pickUpdateStatus(await backend.updateStatus()))
}

// Runs one call for a device with this scope, or throws RemoteRefusal (not on
// the list, not allowed for its scope, bad arguments, unknown project).
const phoneUploads = createPhoneUploads()
export async function callRemote(backend: RemoteBackend, scope: RemoteScope, method: unknown, args: unknown, ctx: RemoteCallContext = {}): Promise<unknown> {
  if (scope !== 'view' && scope !== 'send') return refuse('Not allowed: authenticated view permission is required.')
  if (typeof method !== 'string' || !Object.hasOwn(REMOTE_CALLS, method)) return refuse('Not allowed.')
  const spec = REMOTE_CALLS[method]
  if (spec.scope === 'send' && scope !== 'send') return refuse('Not allowed: this device can only view.')
  if (!Array.isArray(args)) return refuse('Not allowed: expected a list of arguments.')
  const list = args
  if (list.length > spec.args.length) return refuse('Not allowed: too many arguments.')
  const a = spec.args.map((kind, i) => checkArg(kind, list[i])) as any[]
  if (spec.args[0] === 'id' && !backend.hasProject(a[0])) return refuse('Not allowed: no such project.')
  const phone: PickOptions = { phone: ctx.phone ?? phoneModeOf(backend) }
  switch (method) {
    case 'composer.get':
    case 'composer.set':
      if (!backend.composer) return refuse('Update Evani.App on the PC to use phone chat controls.')
      return scrub(await backend.composer(a[0], a[1]))
    case 'composer.chunk':
      if (!backend.composerSend) return refuse('Update Evani.App on the PC to send attachments.')
      return phoneUploads.chunk(ctx.deviceId ?? '', a[0], a[1], a[2], a[3])
    case 'composer.submit':
      if (!backend.composerSend) return refuse('Update Evani.App on the PC to send attachments.')
      return phoneUploads.submit(ctx.deviceId ?? '', a[0], a[1], a[2], a[3], async payload => {
        const out = obj(await backend.composerSend!(a[0], a[2], a[3], payload, () => (ctx.budget ?? sharedBudget).take(ctx.deviceId ?? ''), a[4]))
        return out.action === 'card' && typeof out.cardId === 'string' ? { action: 'card', cardId: out.cardId } : { action: 'sent', queue: pickQueue(out.queue) }
      }, a[4])
    case 'projects.list':
      return pickProjects(backend.projects())
    case 'projects.create': {
      if (!backend.createProject) return refuse('Update Evani.App on the PC to make projects from the phone.')
      const made = obj(await backend.createProject(a[0]))
      if (typeof made.projectId !== 'string' || !ID.test(made.projectId)) throw new Error('The PC couldn’t make the project.')
      return scrub({ projectId: made.projectId, name: typeof made.name === 'string' ? made.name.slice(0, 200) : a[0].name, ...(typeof made.folderNote === 'string' ? { folderNote: made.folderNote.slice(0, 400) } : {}) })
    }
    case 'chat.open':
      return pickChat(await backend.chatOpen(a[0]))
    case 'artifact.image': {
      const image = obj(await backend.artifactImage?.(a[0], a[1]))
      if (!backend.hasProject(a[0])) return refuse('Not allowed: no such project.')
      if (image.action === 'error' && image.missing === true && image.message === PICTURE_CLEARED_TEXT) return { action: 'error', message: PICTURE_CLEARED_TEXT, missing: true }
      const src = image.src
      if (image.action !== 'image' || typeof src !== 'string' || src.length > Math.ceil(MAX_REMOTE_ARTIFACT_BYTES * 4 / 3) + 100 || !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(src)) return { action: 'error', message: LOCAL_ARTIFACT_UNAVAILABLE }
      // Raster bytes have already passed the project/private-path/type guard.
      // No host filesystem path, asset-protocol token or remote URL is returned.
      return { action: 'image', name: typeof image.name === 'string' ? maskSecretShapes(image.name).slice(0,200) : 'Image', src }
    }
    case 'chat.queue':
      return pickQueue(await backend.chatQueue(a[0]))
    case 'threads.list':
      return pickActivity(await backend.threads(a[0]), phone)
    case 'threads.archivePrompt':
      if(!backend.archivePrompt)throw Error('Archiving is unavailable on this desktop version.')
      await backend.archivePrompt(a[0],a[1],a[2]);return {ok:true}
    case 'threads.tryAgain': {
      if (!backend.tryAgainThread) return refuse(CHECK_OLD_PC_TEXT)
      return { started: (await backend.tryAgainThread(a[0], a[1])) === true }
    }
    case 'threads.restore':
      if(!backend.restoreThread)throw Error('Restoring is unavailable on this desktop version.')
      return backend.restoreThread(a[0],a[1])
    case 'threads.checkNow':
      if (!backend.checkNow) return refuse(CHECK_OLD_PC_TEXT)
      return pickFindings(await backend.checkNow(a[0], (a[1] as string[]).slice(0, 50)))
    case 'threads.nudge': {
      if (!backend.nudgeThread) return refuse(CHECK_OLD_PC_TEXT)
      const r = obj(await backend.nudgeThread(a[0], a[1], a[2]))
      return { ok: r.ok === true, text: maskSecretShapes(maskPaths(typeof r.text === 'string' && r.text.trim() ? r.text : 'Something went wrong.')).slice(0, 500) }
    }
    case 'threads.message':
      if (!backend.sendToThread) return refuse('Update Evani.App on the PC to write to a job from the phone.')
      return pickQueue(await backend.sendToThread(a[0], a[1], a[2], a[3]))
    case 'threads.messageRemove':
      if (!backend.removeThreadMessage) return refuse('Update Evani.App on the PC to change a job’s messages from the phone.')
      return pickQueue(await backend.removeThreadMessage(a[0], a[1]))
    case 'threads.messageRetry':
      if (!backend.retryThreadMessage) return refuse('Update Evani.App on the PC to change a job’s messages from the phone.')
      return pickQueue(await backend.retryThreadMessage(a[0], a[1]))
    case 'prompts.list':
      return pickPromptViews(await backend.prompts?.(a[0]), a[0])
    case 'threads.detail': {
      const activity = pickActivity(await backend.threads(a[0]), phone) as { runs: { id: string }[]; waiting: { agentId?: string }[] }
      const run = activity.runs.find((r) => r.id === a[1]) ?? null
      return { run, waiting: activity.waiting.filter((w) => w.agentId === a[1]) }
    }
    case 'nextsteps.list':
      return pickNextSteps(await backend.nextSteps(a[0]))
    case 'mail.accounts':
      return pickMailAccounts(await backend.mailAccounts(a[0]))
    case 'mail.folders':
      return scrub(await backend.mailFolders(a[0], a[1]))
    case 'mail.list':
      return scrub(await backend.mailList(a[0], a[1], a[2], a[3], a[4], a[5]))
    case 'mail.message':
      return pickMailMessage(await backend.mailMessage(a[0], a[1], a[2], a[3]))
    case 'chat.send':
      return pickQueue(await backend.chatSend(a[0], a[1], a[2]))
    case 'accounts.list':
      return pickAccounts(await backend.accounts())
    case 'providers.list':
    case 'providers.usage':
      return pickProviderAccounts(await backend.providerAccounts?.())
    case 'usage.accounts':
      return pickAccountsUsage(await backend.accountsUsage())
    case 'usage.get':
      return pickLimits(await backend.usage(a[0]))
    case 'usage.forecast':
      return scrub(arr(await backend.usageForecast()))
    case 'usage.pauses':
      return pickUsagePauses(await backend.usagePauses?.())
    case 'usage.cache': {
      // Each account's part (the All accounts box's breakdown) as figures and its id only.
      const r = obj(await backend.cacheToday())
      const FIGURES = ['promptTokens', 'readTokens', 'hitRate', 'missCost', 'totalCost']
      const accounts = Array.isArray(r.accounts) ? r.accounts.slice(0, 50).map((x) => pick(x, ['id', ...FIGURES])) : undefined
      return scrub({ ...pick(r, FIGURES), ...(accounts ? { accounts } : {}) })
    }
    case 'away.get':
      return pickAway(await backend.awayGet())
    case 'work.pauses':
      return pickWorkPauses(backend.workPauses(), backend.hasProject)
    case 'work.resume': {
      if (!backend.resumeWork) return refuse('Update Evani.App on the PC to resume from the phone.')
      try {
        await backend.resumeWork(a[0])
      } catch (e) {
        throw new Error(maskPaths((e as Error)?.message || 'Couldn’t resume.'))
      }
      return pickWorkPauses(backend.workPauses(), backend.hasProject)
    }
    case 'away.set':
      return pickAway(await backend.awaySet(a[0]))
    case 'nextsteps.trigger':
      return pickNextSteps(await backend.nextStepTrigger(a[0], a[1], a[2]))
    case 'asks.list':
      return pickAsks(await backend.asks(), backend.hasProject, phone)
    case 'asks.answer': {
      // A plain question of this project; a card whose options are its buttons (publish, permission, folder,
      // device...: one option, no words, nothing ticked; never a mail secret or an X post: remoteCards.ts); or a
      // Restart & update card's options. The PC's own answer path (askUserCore.answer) does the rest, as for a click.
      const found = await findAsk(backend, a[0], a[1], ['answer', 'choose', 'restart'])
      // A job's admin approval is answered on the phone's own admin card (admin.decide), which carries the phone's name.
      if (found.source === 'adminjob') return refuse('Not allowed: answer it on the admin approval card.')
      if (found.state !== 'pending') return refuse(phoneAskMode(found.source) === 'restart' ? ALREADY_CHOSEN_TEXT : 'Not allowed: that question was already answered.')
      const answer = a[2] as RemoteAskAnswer
      const mode = phoneAskMode(found.source)
      const restartCard = mode === 'restart'
      if (restartCard && (answer.option === undefined || answer.options !== undefined || answer.text !== undefined || answer.option >= (found.options?.length ?? 0))) return refuse('Not allowed: pick one of the card’s options.')
      // A one-tap card: one of its options; and, where the PC card takes your own words (not a choices-only card), your
      // words too, as on the PC. Never ticks.
      if (mode === 'choose') {
        const badOption = answer.option !== undefined && answer.option >= (found.options?.length ?? 0)
        const words = cardTakesWords(found as unknown as Parameters<typeof cardTakesWords>[0])
        const ok = !words ? answer.option !== undefined && answer.text === undefined && !badOption : answer.option !== undefined ? !badOption : answer.text !== undefined
        if (!ok || answer.options !== undefined) return refuse('Not allowed: pick one of the card’s options.')
      }
      const starts = restartCard && startsRestartOption(found, answer.option)
      const limit = ctx.restartLimit ?? sharedRestartLimit
      if (starts && !limit.ready()) return refuse(RESTART_LIMIT_TEXT)
      await backend.answerAsk(a[1], answer)
      if (starts) {
        limit.mark()
        try {
          backend.noteFromPhone(found.projectId, kindOfCard(found))
        } catch {
          // A courtesy: it went ahead either way.
        }
      }
      return pickAsks(await backend.asks(), backend.hasProject, phone)
    }
    case 'asks.dismiss': {
      const found = await findAsk(backend, a[0], a[1], ['answer', 'restart', 'choose', 'check'])
      if (found.state !== 'pending') return refuse('Not allowed: that question was already answered.')
      // A restart or one-tap card is dismissed only where the PC's card has Dismiss (askCanDismiss: not on its choices-only cards).
      if (phoneAskMode(found.source) !== 'answer' && !askCanDismiss(found as unknown as AskRequest)) return refuse('Not allowed: pick one of the card’s options.')
      await backend.dismissAsk(a[1])
      return pickAsks(await backend.asks(), backend.hasProject, phone)
    }
    case 'asks.noticed': {
      // Any waiting request of a project this device can see (only a mark on the notification list's row, nothing is answered).
      if (!backend.noticedAsks) return refuse('Update Evani.App on the PC to share what you have seen.')
      const want = new Set(a[0] as string[])
      const ids = arr(await backend.asks())
        .map(obj)
        .filter((r) => typeof r.id === 'string' && want.has(r.id) && typeof r.projectId === 'string' && backend.hasProject(r.projectId))
        .map((r) => r.id as string)
      if (ids.length) await backend.noticedAsks(ids)
      return pickAsks(await backend.asks(), backend.hasProject, phone)
    }
    case 'asks.check': {
      // Only a ready card that still waits (the same Looks good / Needs changes as on the PC).
      const found = await findAsk(backend, a[0], a[1], ['check'])
      if (found.state !== 'pending') return refuse('Not allowed: that card was already answered.')
      await backend.checkAsk(a[1], a[2])
      return pickAsks(await backend.asks(), backend.hasProject, phone)
    }
    case 'asks.reading': {
      if (!backend.askReading) return refuse('Update Evani.App on the PC to open this here.')
      await findAsk(backend, a[0], a[1], ['answer', 'choose', 'check', 'restart'])
      return phoneOut(await backend.askReading(a[1]))
    }
    case 'asks.picture': {
      if (!backend.askPicture) return refuse('Update Evani.App on the PC to see this here.')
      await findAsk(backend, a[0], a[1], ['choose'])
      return phoneOut(await backend.askPicture(a[1], a[2]))
    }
    case 'embed.view':
      if (!backend.embedOpen) return refuse('Update Evani.App on the PC to open this here.')
      return phoneOut(await backend.embedOpen(a[0], a[1], a[2]))
    case 'card.act': {
      if (!backend.cardAct) return refuse('Update Evani.App on the PC to answer this here.')
      const r = obj(await backend.cardAct(a[0], a[1]))
      return { ok: r.ok !== false, ...(typeof r.text === 'string' ? { text: maskSecretShapes(maskPaths(r.text)).slice(0, 500) } : {}) }
    }
    case 'card.media': {
      if (!backend.cardMedia) return refuse('Update Evani.App on the PC to open this here.')
      const via = a[1] as MediaVia
      // The same check as the call that first opened it (asks.reading, asks.picture, embed.view).
      if (via.via === 'reading') await findAsk(backend, a[0], via.askId, ['answer', 'choose', 'check', 'restart'])
      if (via.via === 'picture') await findAsk(backend, a[0], via.askId, ['choose'])
      const part = a[2] as MediaPart
      const out = await backend.cardMedia(a[0], via, part)
      const clean = part.kind === 'page' ? cleanPdfPage(out) : cleanMediaChunk(out)
      return clean ?? refuse('This could not be opened. Try again.')
    }
    case 'disk.read':
      if (!backend.diskRead) return refuse('Update Evani.App on the PC to use Disk clean-up here.')
      if (a[0] !== ASSISTANT_ID) return refuse('Not allowed: Disk clean-up of every project is EVANI AI’s card.')
      return scrub(await backend.diskRead(a[1], a[2]))
    case 'disk.act':
      if (!backend.diskAct) return refuse('Update Evani.App on the PC to use Disk clean-up here.')
      if (a[0] !== ASSISTANT_ID) return refuse('Not allowed: Disk clean-up of every project is EVANI AI’s card.')
      return scrub(await backend.diskAct(a[1], a[2]))
    case 'mail.finish': {
      if (!backend.mailFinish) return refuse('Update Evani.App on the PC to finish this here.')
      const secret = a[2] as string
      try {
        const r = obj(await backend.mailFinish(a[0], a[1], secret))
        return { ok: true, label: typeof r.label === 'string' ? maskSecretShapes(r.label).slice(0, 200) : '' }
      } catch (e) {
        if (e instanceof RemoteRefusal) throw e
        // The PC's own words, without paths, key shapes or the secret itself.
        const words = maskSecretShapes(maskPaths(((e as Error)?.message || 'That didn’t connect.').split(secret).join('…'))).slice(0, 300)
        throw new Error(words)
      }
    }
    case 'queue.restore':
      return pickQueue(await backend.restoreSkipped(a[0], a[1]))
    case 'queue.startNow':
      return pickQueue(await backend.startHeldNow(a[0], a[1]))
    case 'research.choose':
      await backend.researchChoose(a[0], a[1], a[2], ...(a[3] && a[2] !== 'fresh' && a[2] !== 'dismiss' ? [a[3]] : []))
      return { ok: true }
    case 'finished.view':
      if (!backend.finishedView) return refuse('Update Evani.App on the PC to see finished cards.')
      return scrub(await backend.finishedView(a[0]))
    case 'finished.picture': {
      const src = await backend.finishedPicture?.(a[0], a[1])
      return typeof src === 'string' && src.length <= Math.ceil(MAX_REMOTE_ARTIFACT_BYTES * 4 / 3) + 100 && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(src) ? { src } : { src: null }
    }
    case 'finished.act': {
      if (!backend.finishedAct) return refuse('Update Evani.App on the PC to act on finished cards.')
      const r = obj(await backend.finishedAct(a[0], a[1]))
      return r.ok === true ? { ok: true, saved: r.saved === true, posted: r.posted === true } : { ok: false, reason: typeof r.reason === 'string' ? maskSecretShapes(r.reason).slice(0, 300) : 'The tab said no.' }
    }
    case 'deck.sync': {
      if (!backend.deckSync) return refuse('Update Evani.App on the PC to use the stream deck.')
      const r = backend.deckSync(a[0])
      const deck = r.deck ? checkDeck(r.deck) : null
      return { revision: r.revision, deck: deck?.ok ? deck.deck : null, state: cleanDeckState(r.state), now: r.now, project: typeof r.project === 'string' ? r.project.slice(0, 120) : null }
    }
    case 'deck.image':
      if (!backend.deckImage) return refuse('Update Evani.App on the PC to use the stream deck.')
      return backend.deckImage(a[0])
    case 'deck.press': {
      if (!backend.deckPress) return refuse('Update Evani.App on the PC to use the stream deck.')
      const r = await backend.deckPress(ctx.deviceId ?? '', a[0])
      return r.ok ? { ok: true, words: maskSecretShapes(r.words).slice(0, 300) } : { ok: false, code: r.code, error: maskSecretShapes(r.error).slice(0, 300) }
    }
    case 'cleanup.status':
    case 'cleanup.start': {
      const fn = method === 'cleanup.start' ? backend.cleanupStart : backend.cleanupStatus
      if (!fn) return refuse(CLEANUP_WORDS.older)
      // (Belt and braces: the call list above already refuses any argument.)
      if (!cleanupStartArgs.safeParse(list).success) return refuse('Not allowed: too many arguments.')
      const view = parseCleanupView(await fn.call(backend))
      return view ? scrub(view) : refuse(CLEANUP_WORDS.notReady)
    }
    case 'engineer.cards':
      return pickEngineerCards(await backend.engineerCards(a[0]))
    case 'engineer.send': {
      const budget = ctx.budget ?? sharedBudget
      const out = obj(await backend.engineerSend(a[0], a[1], a[2], () => budget.take(ctx.deviceId ?? '')))
      return out.action === 'card' && typeof out.cardId === 'string' ? { action: 'card', cardId: out.cardId } : { action: 'sent', queue: pickQueue(out.queue) }
    }
    case 'engineer.askAgain':
      if (!(ctx.budget ?? sharedBudget).take(ctx.deviceId ?? '')) return refuse(ENGINEER_LIMIT_TEXT)
      return pickEngineerCards(await backend.engineerAskAgain(a[0], a[1], a[2]))
    case 'engineer.confirm':
      return pickQueue(await backend.engineerConfirm(a[0], a[1], a[2]))
    case 'engineer.original':
      return pickQueue(await backend.engineerOriginal(a[0], a[1]))
    case 'engineer.cancel': {
      const said = await backend.engineerCancel(a[0], a[1])
      return { text: scrub(typeof said === 'string' ? said : typeof obj(said).text === 'string' ? obj(said).text : ''), images: obj(said).images ?? [] }
    }
    case 'cloud.status': return parseCloudStatus(await backend.cloudStatus?.())
    case 'cloud.quote': return quoteView(await backend.cloudQuote?.(a[0]))
    case 'cloud.receipt': return receiptView(await backend.cloudReceipt?.(a[0]))
    case 'cloud.checkout': {
      const value = obj(await backend.cloudCheckout?.(a[0], a[1]))
      if (!purchaseCheckoutUrl(value.url, backend.evaniImageOrigin?.(), value.checkoutMode) || !purchaseId(value.orderId)) return refuse('The payment page is unavailable.')
      return { url: value.url, orderId: value.orderId, ...(value.checkoutMode==='managed'?{checkoutMode:'managed'}:{}) }
    }
    case 'evani.status':
      return pickEvaniStatus(await backend.evaniStatus())
    case 'evani.library':
      return pickEvaniLibrary(await backend.evaniLibrary(a[0], a[1]), backend.evaniImageOrigin?.() ?? null)
    case 'update.status':
      return scrub(pickUpdateStatus(await backend.updateStatus()))
    case 'update.summary':
      return scrub(pickUpdateSummary(await backend.updateSummary()))
    case 'update.begin':
      return updateAct(backend, 'begin', { mode: a[0], resumeWork: a[1] }, ctx)
    case 'update.quit':
      return updateAct(backend, 'quit', { mode: 'now', resumeWork: a[0] }, ctx)
    case 'update.live':
      return updateAct(backend, 'live', { mode: 'now', resumeWork: true }, ctx)
    case 'update.cancel':
      return updateAct(backend, 'cancel', { mode: 'now', resumeWork: true }, ctx)
    case 'update.force':
      return updateAct(backend, 'force', { mode: 'now', resumeWork: true }, ctx)
    case 'update.keepWaiting':
      return updateAct(backend, 'keepWaiting', { mode: 'now', resumeWork: true }, ctx)
    case 'update.resumeHeld':
      return updateAct(backend, 'resumeHeld', { mode: 'now', resumeWork: true }, ctx)
    case 'update.stopNow':
      return updateAct(backend, 'stopNow', { mode: 'now', resumeWork: true, projectId: a[0] }, ctx)
    case 'page.build': {
      const build = backend.pageBuild()
      return { build: isBuildId(build) ? build : null }
    }
    case 'pc.name':
      return { name: cleanPcName(backend.pcName?.()) ?? null }
    case 'pages.status': {
      const s = cleanPagesState(backend.pagesStatus?.())
      return s ?? refuse('Update Evani.App on the PC to update the phone screens.')
    }
    case 'pages.update': {
      if (!backend.pagesUpdate) return refuse('Update Evani.App on the PC to update the phone screens.')
      const s = cleanPagesState(backend.pagesUpdate())
      return s ?? refuse(PAGES_WORDS.failed)
    }
    case 'link.direct': {
      const r = backend.lanRoute?.() ?? null
      if (!r || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return null
      const hosts = (Array.isArray(r.hosts) ? r.hosts : []).filter((h) => isPrivateV4(h)).slice(0, 4)
      return hosts.length ? { port: r.port, hosts } : null
    }
    case 'approvals.list':
      return pickApprovals(backend.approvals?.(), backend.hasProject)
    case 'approvals.chunk': {
      if (!backend.approvalChunk) return refuse('Update Evani.App on the PC to see phone approvals.')
      if (!pickApprovals(backend.approvals?.(), backend.hasProject).some((r) => r.id === a[1] && r.projectId === a[0])) return refuse('Not allowed: no such approval.')
      const piece = cleanChunk(await backend.approvalChunk(a[0], a[1], a[2]))
      return piece ?? refuse('Not allowed: no such approval.')
    }
    case 'approvals.decide': {
      if (!backend.approvalDecide) return refuse('Update Evani.App on the PC to answer phone approvals.')
      if (!pickApprovals(backend.approvals?.(), backend.hasProject).some((r) => r.id === a[1] && r.projectId === a[0])) return refuse('Not allowed: that approval is no longer waiting.')
      await backend.approvalDecide(a[0], a[1], a[2])
      return pickApprovals(backend.approvals?.(), backend.hasProject)
    }
    case 'admin.list':
      // S6: a whole risky command only to a phone paired with full access (it can carry a password or a token).
      return pickAdmin(backend.adminList?.(), backend.hasProject, { commands: scope === 'send' })
    case 'admin.decide': {
      if (!backend.adminDecide) return refuse('Update Evani.App on the PC to answer admin approvals.')
      if (!pickAdmin(backend.adminList?.(), backend.hasProject).waiting.some((r) => r.id === a[1] && r.projectId === a[0])) return refuse('Not allowed: that admin approval is no longer waiting.')
      await backend.adminDecide(a[0], a[1], a[2], ctx.deviceId ?? '')
      return pickAdmin(backend.adminList?.(), backend.hasProject, { commands: true })
    }
    case 'admin.stop': {
      if (!backend.adminStop) return refuse('Update Evani.App on the PC to stop admin approvals.')
      if (!pickAdmin(backend.adminList?.(), backend.hasProject).active.some((g) => g.id === a[1] && g.projectId === a[0])) return refuse('Not allowed: that admin approval has already ended.')
      await backend.adminStop(a[0], a[1], ctx.deviceId ?? '')
      return pickAdmin(backend.adminList?.(), backend.hasProject, { commands: true })
    }
    case 'phone.hello': {
      // An older PC (no backend for it) refuses it: the page then draws as today.
      if (!backend.phoneHello) return refuse('Not allowed.')
      const r = backend.phoneHello(ctx.deviceId ?? '', a[0] as PhoneHello)
      return { mode: r.mode, readers: r.readers, plans: r.plans }
    }
    case 'jobs.timeline':
      // Off and shadow (or an older PC): no lines, so the row draws no timeline, exactly as the PC's own row then.
      if (!backend.jobsTimeline || phone.phone !== 'on') return { mode: 'off', lines: [] }
      return pickTimeline(await backend.jobsTimeline(a[0], a[1] as TimelineRef, a[2] === true))
    case 'jobs.seen':
      if (!backend.phoneSeen || phone.phone === 'off') return false
      backend.phoneSeen(a[0], ctx.deviceId ?? '', a[1] as ReturnType<typeof cleanPhoneSeen>)
      return true
  }
  return refuse('Not allowed.')
}

// The phone approvals a device sees: those of projects it can see, picked field by field (no path, ever).
export function pickApprovals(v: unknown, hasProject: (id: string) => boolean): PhoneApprovalView[] {
  return cleanApprovalViews(v).filter((r) => hasProject(r.projectId)).map((r) => ({ ...r, caption: maskSecretShapes(r.caption), thread: maskSecretShapes(r.thread), ...(r.question ? { question: maskSecretShapes(r.question) } : {}) }))
}

// Owner-approved admin work on a phone (src/shared/adminJobs.ts): only the projects it can see. A job's words and
// titles are masked like every other line; one always-ask command goes whole, with its folder (SAFE-33: the owner sees
// all of what he says yes to), but only with `commands` (S6 of the 18 Nov review: a phone paired with full access, which
// can answer it, asking admin.list). Everyone else (a view-only phone, the event every phone gets) is told one waits.
export function pickAdmin(v: unknown, hasProject: (id: string) => boolean, o: { commands?: boolean } = {}): AdminPhoneList {
  const list = cleanAdminPhoneList(v)
  return {
    waiting: list.waiting
      .filter((r) => hasProject(r.projectId))
      .map((r) => {
        const base = { ...r, thread: maskSecretShapes(r.thread), project: maskSecretShapes(r.project), ...(r.purpose ? { purpose: maskSecretShapes(r.purpose) } : {}), ...(r.steps ? { steps: r.steps.map(maskSecretShapes) } : {}) }
        return r.kind === 'command' && (!o.commands || r.hidden) ? { ...base, command: '', cwd: '', hidden: true } : base
      }),
    active: list.active.filter((g) => hasProject(g.projectId)).map((g) => ({ ...g, thread: maskSecretShapes(g.thread), project: maskSecretShapes(g.project), workers: (g.workers ?? []).map(maskSecretShapes) })),
    ...(list.newPhones?.length ? { newPhones: list.newPhones.map(maskSecretShapes) } : {})
  }
}

// An event as a device sees it, or null when it isn't one it's sent.
export function remoteEvent(channel: unknown, args: unknown[], hasProject: (id: string) => boolean, o: PickOptions = {}): { ch: string; a: unknown[] } | null {
  if (typeof channel !== 'string' || !REMOTE_EVENTS.includes(channel)) return null
  const [first, second] = args
  const projectOk = typeof first === 'string' && hasProject(first)
  switch (channel) {
    case 'message:edits':
      return projectOk ? { ch: channel, a: [first, pickPromptViews(second, first as string)] } : null
    case 'evaniPlatform:changed':
    case 'state:changed':
    // The phone screens the relay serves were refreshed (remote.ts autoRefreshPages): "look at /version.json again".
    // An older phone page has no listener for it and simply ignores it.
    case 'page:changed':
      return { ch: channel, a: [] } // just "look again": the app state itself never goes
    // The phone stream deck: its state (and the project's name), and "the deck changed: sync again".
    case 'deck:state':
      return { ch: channel, a: [cleanDeckState(first), typeof second === 'string' ? second.slice(0, 120) : null] }
    case 'deck:config':
      return { ch: channel, a: [Number.isInteger(first) ? first : 0] }
    // The phone's Clean Up tab: its runs, checked as cleanup.status sends them.
    case 'cleanup:update': {
      const view = parseCleanupView(first)
      return view ? { ch: channel, a: [scrub(view)] } : null
    }
    case 'chat:item':
      return projectOk ? { ch: channel, a: [first, pickChatItem(second)] } : null
    case 'chat:dismissed': // a card was dismissed on the PC or another phone: every phone drops it
      return projectOk && typeof second === 'string' ? { ch: channel, a: [first, second.slice(0, 200)] } : null
    case 'chat:status':
      return projectOk ? { ch: channel, a: [first, pickStatus(second)] } : null
    case 'activity:update':
      return projectOk ? { ch: channel, a: [first, pickActivity(second, o)] } : null
    case 'queue:update':
      return projectOk ? { ch: channel, a: [first, pickQueue(second)] } : null
    case 'pe:cards':
      return projectOk ? { ch: channel, a: [first, pickEngineerCards(second)] } : null
    case 'nextsteps:update':
      return projectOk ? { ch: channel, a: [first, pickNextSteps(second)] } : null
    case 'finished:changed':
      return projectOk ? { ch: channel, a: [first] } : null // "look again" (finished.view)
    case 'accounts:changed':
      return { ch: channel, a: [pickAccounts(first)] }
    case 'providers:changed':
      return { ch: channel, a: [pickProviderAccounts(first)] }
    case 'usage:forecast':
      return { ch: channel, a: [scrub(arr(first))] }
    // A new limit reading on the PC (accounts.ts nudgeUsageWindow): only "look again" (usage.accounts), as on the PC.
    case 'usage:changed':
      return { ch: channel, a: [] }
    case 'usagePause:update':
      return { ch: channel, a: [pickUsagePauses(first)] }
    case 'away:update':
      return { ch: channel, a: [pickAway(first)] }
    case 'ask:update':
      // (The second value: how many questions wait on the PC that this list can't show. None now: every card goes out, so an older phone doesn't count one twice.)
      return { ch: channel, a: [pickAsks(first, hasProject, o), NOTHING_ELSEWHERE] }
    case 'workPause:update':
      return { ch: channel, a: [pickWorkPauses(first, hasProject)] }
    // Restart & update: the pause's progress, whether there's anything to install, and a window update's progress.
    case 'update:pauseState':
      return { ch: channel, a: [scrub(pickPause(first))] }
    case 'update:pending':
      return { ch: channel, a: [scrub(pickPending(first))] }
    case 'update:liveState':
      return { ch: channel, a: [scrub(pickLive(first))] }
    case 'approval:update':
      return { ch: channel, a: [pickApprovals(first, hasProject)] }
    case 'adminApproval:update':
      return { ch: channel, a: [pickAdmin(first, hasProject)] }
    // EVANI AI's Disk clean-up card on the phone (src/shared/phoneDisk.ts): the check's progress, and "look at this
    // project's list again" (its reads go through disk.read and its card check).
    case 'disk:all-update':
      return { ch: channel, a: [scrub(obj(first))] }
    case 'disk:update':
      return typeof first === 'string' && ID.test(first) ? { ch: channel, a: [first] } : null
    case 'mail:changed': {
      const id = (first as { projectId?: unknown } | null)?.projectId
      return typeof id === 'string' && hasProject(id) ? { ch: channel, a: [{ projectId: id }] } : null
    }
  }
  return null
}

// ---- Picking fields ----

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const pick = (v: unknown, keys: readonly string[]): Record<string, unknown> => {
  const o = obj(v)
  const out: Record<string, unknown> = {}
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k]
  return out
}

// The account a project runs on (an id, as accounts.list names it) groups the list and draws its badge.
const PROJECT_FIELDS = ['id', 'name', 'goal', 'mascot', 'accountId', 'accountPin', 'chatAccount', 'workerAccount'] as const
// theme: the PC's own look (Settings: theme), for the phone's Auto; models: the models and effort
// levels switched off in Settings > Models, so the phone's pickers leave them out too. Nothing else
// of the settings goes.
export function pickProjects(v: RemoteProjectsIn): unknown {
  const theme = v?.theme === 'dark' || v?.theme === 'light' || v?.theme === 'sticker' ? v.theme : null
  const ids = (x: unknown) => arr(x).filter((s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9._\-[\]]{0,79}$/i.test(s)).slice(0, 50)
  const models = v?.models ? { disabledModels: ids(v.models.disabledModels), disabledEfforts: ids(v.models.disabledEfforts).filter((e) => ['low', 'medium', 'high', 'xhigh', 'max'].includes(e)) } : undefined
  const extended = togglesOf(v?.models)
  if (models && v?.models?.disabledModelEfforts) Object.assign(models, { disabledModelEfforts: extended.offModelEfforts })
  if (models && extended.strict) Object.assign(models, { modelSettingsVersion: 1 })
  if (models && extended.modes) Object.assign(models, { modelModes: extended.modes, modelSettingsVersion: 2 })
  const projects = arr(v?.projects).map((p) => ({...pick(p, PROJECT_FIELDS),...(obj(p).promptArchives?{promptArchives:Object.fromEntries(Object.entries(obj(obj(p).promptArchives)).slice(-2000).map(([key,value])=>[key,pick(value,['at','reason','label','auto','revision','byUser'])]))}:{})}))
  // The sidebar's organisation (src/shared/remoteProjectList.ts): groups and order as ids only, EVANI AI left out
  // (she has her own entry), and the (now empty) count of questions on the PC a phone can't show. Older phones ignore all three.
  const own = userProjects(projects as { id: string }[]).map((p) => p.id)
  return scrub({
    projects,
    selectedProjectId: typeof v?.selectedProjectId === 'string' ? v.selectedProjectId : null,
    theme,
    groups: pickGroups(v?.projectGroups, own),
    order: pickOrder(v?.projectOrder, own),
    waiting: NOTHING_ELSEWHERE,
    ...(models ? { models } : {})
  })
}

// The projects whose work you paused: which project and how far (the sidebar's "Paused" tag). No step texts.
export function pickWorkPauses(v: unknown, hasProject: (id: string) => boolean): unknown[] {
  return arr(v)
    .map((r) => obj(r))
    .filter((x) => typeof x.projectId === 'string' && hasProject(x.projectId) && (x.phase === 'pausing' || x.phase === 'paused' || x.phase === 'resuming'))
    .slice(0, 100)
    .map((x) => {
      // The paused threads' titles (optional: older phones ignore it), so Resume can say what it carries on.
      const tasks = arr(x.tasks).filter((t): t is string => typeof t === 'string' && !!t.trim()).slice(0, 10).map((t) => maskSecretShapes(t.trim()).slice(0, 120))
      return { projectId: x.projectId, phase: x.phase, pausedAt: typeof x.pausedAt === 'number' ? x.pausedAt : 0, workers: typeof x.workers === 'number' ? x.workers : 0, turn: !!x.turn, ...(tasks.length ? { tasks } : {}) }
    })
}

const STATUS_FIELDS = ['connected', 'busy', 'busySince', 'model', 'permissionMode', 'compacting', 'earlier'] as const
export function pickStatus(v: unknown): Record<string, unknown> {
  const out = pick(v, STATUS_FIELDS)
  const r = obj(obj(v).readiness)
  if (typeof r.state === 'string') out.readiness = pick(r, ['state', 'reason', 'signedOut', 'since'])
  out.connected = !!out.connected
  out.busy = !!out.busy
  return scrub(out)
}

// One chat item: tool pictures (fetched from the desktop's disk) and a
// permission card's raw tool input stay behind.
export function pickChatItem(v: unknown): unknown {
  const item = { ...obj(v) }
  if (item.kind === 'tool') delete item.images
  if (item.kind === 'permission') delete item.raw
  if (item.kind === 'user' && typeof item.images !== 'number') item.images = arr(item.images).length
  return scrub(item)
}

export function pickChat(v: unknown): unknown {
  return { ...pickStatus(v), items: arr(obj(v).items).map(pickChatItem) }
}

// Use the same projection for reads, command results and live notifications.
// Explicit fields keep new desktop-only metadata and binary attachments local.
const THREAD_MESSAGE_FIELDS = [
  'id', 'agentId', 'text', 'mode', 'state', 'pictures', 'createdAt', 'sentAt', 'relayedAt', 'deliveredAt',
  'byYou', 'owner', 'recall', 'resumed', 'direct', 'waitingFor', 'deliveryError', 'freshFrom', 'toOrchestrator', 'autoRetries'
] as const satisfies readonly (keyof ThreadMessage)[]

export function pickQueue(v: unknown): unknown {
  const q = obj(v)
  const chat = arr(q.chat).map((m) => ({ ...pick(m, ['id', 'text', 'createdAt', 'check', 'checked']), images: [] }))
  const threads = arr(q.threads).map((m) => ({
    ...pick(m, THREAD_MESSAGE_FIELDS), ...(Array.isArray(obj(m).images) ? { images: [] } : {})
  }))
  const skipped = arr(q.skipped).map((m) => ({
    ...pick(m, ['id', 'text', 'createdAt', 'skippedAt', 'reason', 'restoredAt']), images: []
  }))
  // Helpers waiting for the update: the words only (each has Send now on the phone too).
  const heldStarts = arr(q.heldStarts).map((s) => pick(s, ['id', 'task', 'createdAt']))
  return scrub({
    ...pick(q, ['held', 'heldFor', 'yoursGo', 'checking']), chat, threads,
    ...(Array.isArray(q.skipped) ? { skipped } : {}), ...(heldStarts.length ? { heldStarts } : {})
  })
}

// The Prompt engineer's cards as a phone draws them: the words, the state, the brief and its questions. Not the
// costs, the per-worker estimates, files or pictures (a count only), or what each round's answers named by path.
// `jobCeo`: the owner picked CEO for this message on the PC, so the phone shows "CEO for this job" before he confirms it
// there (the per-job CEO review's S3).
const CARD_FIELDS = ['id', 'projectId', 'original', 'images', 'source', 'mode', 'jobCeo', 'state', 'error', 'round', 'maxRounds', 'model', 'effort', 'estimate', 'estimateNote', 'createdAt'] as const
export function pickEngineerCards(v: unknown): unknown[] {
  return arr(v)
    .filter((c) => typeof obj(c).id === 'string' && typeof obj(c).projectId === 'string')
    .slice(0, 20)
    .map((c) => {
      const x = obj(c)
      const out: Record<string, unknown> = pick(x, CARD_FIELDS)
      out.images = typeof out.images === 'number' ? out.images : 0
      out.costs = []
      if (x.result && typeof x.result === 'object') out.result = { ...obj(x.result), glossary: [] }
      if (x.previous && typeof x.previous === 'object') out.previous = cleanEngineerAnswers(x.previous)
      // The Helper settings the PC worked out for this card (promptEngineer.ts phoneHelperView): an older PC sends none.
      const helper = cleanPhoneHelper(x.phoneHelper)
      if (helper) out.phoneHelper = helper
      return scrub(out)
    })
}

// Every "needs you" card of the projects a phone can see (docs/remote.md, "Every card on the phone"): drawn on the phone
// from the same plain words. Only a plain question (an agent's ask_user, the orchestrator's questions, a report's decision),
// a ready card and the queue's held message can be acted on (REMOTE_CALLS); every other card is shown and the PC answers it.
// Cut down to the words: no files, paths, posts, mail details, publish or build details, or the agent's own text. A source
// this phone doesn't know yet still goes out (it is drawn as a view card).
const NOTHING_ELSEWHERE: Record<string, number> = Object.freeze({})
const ASK_FIELDS = ['id', 'source', 'projectId', 'thread', 'question', 'summary', 'options', 'recommended', 'recommendedWhy', 'recommendedList', 'recommendedReasons', 'multi', 'state', 'choicesOnly', 'fyi', 'answer', 'answerOptions', 'answers', 'createdAt', 'updatedAt', 'answeredAt', 'blocking', 'wait', 'delivery', 'resolvedWhy', 'decidedBy', 'files', 'vibedeck', 'where', 'later', 'cameBack', 'plain', 'answeredOn', 'agentId', 'noticed'] as const
const MAX_ASKS = 300
// Stage 5 S7: what rides along for a phone with the switch shadow or on (src/shared/jobPhone.ts): the PC's own words
// for each job and task, the actions the one table allows each kind of phone, and each card's phone mode. Only once a
// page has said it reads them (phone.hello): an older page gets exactly today's data.
export interface PickOptions {
  phone?: PhoneMode
  now?: number
}
const phoneModeOf = (backend: RemoteBackend): PhoneMode => {
  try {
    return backend.phoneMode?.() ?? 'off'
  } catch {
    return 'off'
  }
}

export function pickAsks(v: unknown, hasProject: (id: string) => boolean, o: PickOptions = {}): unknown[] {
  const phone = o.phone && o.phone !== 'off'
  return arr(v)
    .filter((r) => {
      const x = obj(r)
      // A card held for its plain-words version isn't shown yet (askUserCore.ts): the phone sees it final.
      // A job's admin approval has the phone's own admin card (admin.list, admin.decide), never this list's.
      return typeof x.id === 'string' && typeof x.projectId === 'string' && hasProject(x.projectId) && x.holding !== true && x.source !== 'adminjob'
    })
    .slice(-MAX_ASKS)
    .map((r) => {
      const x = obj(r)
      const o = obj(x.original)
      // `notice`: the words of its row in the notification list, worked out here from the whole card (the mail card's
      // details never go to a phone), so the phone's bell reads exactly like the sidebar (src/shared/noticeList.ts).
      const out: Record<string, unknown> = { ...pick(x, ASK_FIELDS), source: x.source ?? 'ask', ...(typeof x.question === 'string' && typeof x.thread === 'string' ? { notice: noticeStatus(x as unknown as AskRequest) } : {}), original: { question: o.question, reason: o.reason, impact: o.impact, ...(o.options ? { options: o.options } : {}), ...(o.optionDescriptions ? { optionDescriptions: o.optionDescriptions } : {}) } }
      // A ready card: how it was answered (words only), what was not checked, and the brief's ticks.
      if (x.check && typeof x.check === 'object') out.check = pick(x.check, ['verdict', 'feedback', 'via', 'at', 'cleared'])
      if (x.doneCheck && typeof x.doneCheck === 'object') out.doneCheck = pick(x.doneCheck, ['line', 'summary', 'ticks'])
      if (x.studioApp && typeof x.studioApp === 'object') out.studioApp = pick(x.studioApp, ['name'])
      if (x.restart && typeof x.restart === 'object') out.restart = pick(x.restart, ['quit', 'live', 'whatsNew'])
      // Every card answerable on the phone (the owner, 2026-11-17): what the PC card shows, never a path or a secret.
      // The ask's own words: its situation (ASK-20), subject (ASK-23) and send-button words (ASK-03).
      const extra = pick(o, ['situation', 'subject', 'optionButtons'])
      if (Object.keys(extra).length) out.original = { ...(out.original as Record<string, unknown>), ...extra }
      // ASK-19: the reading's name and kind (opened with asks.reading); never its path or address.
      if (x.reading && typeof x.reading === 'object') out.reading = { ...pick(x.reading, ['name', 'kind']), target: '', original: '', madeAt: 0 }
      // ASK-22: what changes, its Before and After lines, and its viewer's items (opened with embed.view).
      if (x.change && typeof x.change === 'object') {
        const c = obj(x.change)
        const embed = c.embed && typeof c.embed === 'object' ? obj(c.embed) : null
        out.change = {
          summary: c.summary,
          before: pick(c.before, ['text']),
          after: pick(c.after, ['text']),
          ...(embed ? { embed: { id: embed.id, title: embed.title, at: embed.at, items: arr(embed.items).slice(0, 4).map((i) => pick(i, ['key', 'kind', 'title', 'bytes'])) } } : {})
        }
      }
      // An X post as the PC card shows it: its words, reply, note, time and how many pictures (asks.picture).
      if (x.source === 'xpost' && x.xpost && typeof x.xpost === 'object') {
        const p = obj(x.xpost)
        out.xpost = { ...pick(p, ['postId', 'kind', 'text', 'handle', 'note', 'at', 'why']), ...(p.replyTo ? { replyTo: pick(p.replyTo, ['handle', 'text', 'url']) } : {}), media: arr(p.media).slice(0, 4).map((m) => (typeof m === 'string' ? m.slice(0, 120) : '')) }
      }
      // A mail card: which account or domain waits for its password or token (never a secret: there is none on it).
      if (x.source === 'mail' && x.mail && typeof x.mail === 'object' && typeof obj(x.mail).id === 'string') out.mail = pick(x.mail, ['kind', 'id', 'label', 'signIn', 'provider'])
      // A restart card's kind, for the phone's confirm step (shared/remoteRestart.ts): the key's start only, never the rest.
      if (x.source === 'restart' && typeof x.key === 'string') {
        const kind = /^(restart|updatewait):/.exec(x.key)?.[0]
        if (kind) out.key = kind
      }
      // Stage 5 S7 (PHONE-010): the PC's own decision for this card on a phone, and what each kind of phone may do on it.
      if (phone) out.phone = cardPhone({ ...x, source: out.source, state: x.state, choicesOnly: x.choicesOnly })
      return scrub(out)
    })
}

// The Threads list: each run without its Claude account.
export function pickActivity(v: unknown, o: PickOptions = {}): unknown {
  const a = obj(v)
  const runs = arr(a.runs).map((r) => {
    const run = { ...obj(r) }
    delete run.account
    return run
  })
  // Stage 5 S2: the job record's views ride along (the phone's status data, the same as the PC's: src/shared/jobStatus.ts).
  const jobs = pickJobs(a.jobs, o)
  return scrub({ ...pick(a, ['orchestrator', 'orchestratorPlan', 'stepHints', 'tidied']), runs, waiting: arr(a.waiting), ...(jobs ? { jobs } : {}) })
}

// The job record's views as a phone gets them: the same states, sections, reasons and what each waits for as the PC's
// (never the timeline, the report or a checkpoint). Older phones ignore it; Stage 7 draws the phone from it.
const VIEW_FIELDS = ['jobId', 'no', 'projectId', 'title', 'topic', 'state', 'section', 'reason', 'next', 'waitFor', 'progress', 'look', 'archived', 'actions', 'createdAt', 'updatedAt', 'seq', 'requests', 'keys'] as const
const TASK_FIELDS = ['id', 'no', 'title', 'state', 'reason', 'next', 'waitFor', 'waitSince', 'milestones', 'worker', 'agents', 'notes', 'agentIds', 'root', 'detail'] as const
// Stage 5 S7 (jobs.phone shadow or on): each view and task also carries the PC's own words and the table's actions for
// each kind of phone (src/shared/jobPhone.ts withPhoneExtras), and `phone` says the switch's mode, so a page draws the
// PC's answer, never its own, and an open page follows a flip of the switch with its next update.
export function pickJobs(v: unknown, o: PickOptions = {}): { mode: string; at: number; views: unknown[]; phone?: PhoneMode } | undefined {
  const j = obj(v)
  if (j.mode !== 'shadow' && j.mode !== 'on') return undefined
  const extras = o.phone === 'shadow' || o.phone === 'on'
  const now = o.now ?? Date.now()
  const views = arr(j.views).slice(0, 400).map((x) => {
    const view = { ...pick(x, VIEW_FIELDS), tasks: arr(obj(x).tasks).slice(0, 50).map((t) => pick(t, TASK_FIELDS)) }
    if (!extras) return view
    try {
      const full = withPhoneExtras(view as unknown as Parameters<typeof withPhoneExtras>[0], now)
      return { ...view, phone: full.phone, tasks: view.tasks.map((t, i) => ({ ...t, phone: full.tasks[i]?.phone })) }
    } catch {
      return view // a view the rules can't read goes as today's (the page then draws its own answer)
    }
  })
  return { mode: j.mode, at: typeof j.at === 'number' ? j.at : 0, views, ...(extras ? { phone: o.phone } : {}) }
}

// Stage 5 S7: one row's timeline as a phone gets it (src/shared/jobPlans.ts TimelineAnswer): the PC's own lines, field by
// field, the words masked; never more than the PC's row is given.
const LINE_FIELDS = ['seq', 'at', 'kind', 'who', 'whoTip', 'text', 'why', 'task', 'earlier'] as const
export function pickTimeline(v: unknown): unknown {
  const t = obj(v)
  const mode = t.mode === 'on' || t.mode === 'shadow' ? t.mode : 'off'
  const lines = arr(t.lines).slice(-2000).map((l) => pick(l, LINE_FIELDS))
  return scrub({ mode, ...pick(t, ['jobId', 'no', 'seq', 'total', 'summary']), lines })
}

// Check now's findings (src/shared/runStatus.ts CheckFinding): the evidence the chip's sentence is made from, field by
// field; the step and the look's words masked and cut short. Never the run's account, task brief or report.
export const CHECK_OLD_PC_TEXT = 'Update Evani.App on the PC to check jobs from the phone.'
const FINDING_FIELDS = ['now', 'startedAt', 'lastAt', 'endedAt', 'working', 'paused', 'waitingOnYou', 'waitingOnOthers', 'archived', 'ended', 'alive', 'stepOpen', 'stalled'] as const
const shortWords = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? maskSecretShapes(maskPaths(v)).slice(0, max) : undefined)
export function pickFindings(v: unknown): unknown[] {
  return arr(v).slice(0, 50).map((f) => {
    const x = obj(f)
    const out: Record<string, unknown> = { ...pick(x, FINDING_FIELDS), title: shortWords(x.title, 300) ?? '' }
    if (typeof x.id === 'string' && ID.test(x.id)) out.id = x.id
    const step = shortWords(x.step, 300)
    if (step !== undefined) out.step = step
    const life = obj(x.life)
    if (typeof life.at === 'number' && typeof life.busy === 'boolean') out.life = { at: life.at, busy: life.busy, what: shortWords(life.what, 300) ?? '' }
    const healthy = obj(x.healthy)
    if (typeof healthy.at === 'number' && (healthy.by === 'check' || healthy.by === 'orchestrator')) out.healthy = { at: healthy.at, by: healthy.by, why: shortWords(healthy.why, 200) ?? '' }
    if (validWait(x.wait)) out.wait = x.wait
    return scrub(out)
  })
}

// Only the fields needed by Threads; no evidence, archived cards, credentials or edit grants.
export function pickPromptViews(v: unknown, projectId: string): unknown[] {
  return arr(v).filter(s => obj(obj(s).submittedRequest).projectId === projectId && obj(obj(s).submittedRequest).submissionId === obj(s).id).map(s => {
    const out = pick(s, ['id', 'revision', 'state', 'replyFinished', 'workerIds', 'note', 'title'])
    if (obj(obj(s).brief).title) out.brief = pick(obj(s).brief, ['title', 'goal'])
    out.submittedRequest = pick(obj(s).submittedRequest, ['submissionId', 'projectId', 'owner', 'text'])
    if (typeof obj(obj(s).stages).key === 'string') out.stages = pick(obj(s).stages, ['key', 'research', 'concept', 'qq', 'delivered', 'total', 'complete', 'blockers', 'rounds'])
    out.scopeVerified = true; out.eligible = false; out.revisions = []
    return scrub(out)
  })
}

// Next steps: the open ones, in the desktop's order (the list as stored: open
// steps in your ranking), and only what the phone draws, start triggers included.
// After them, the sent, done or dismissed steps a trigger links to (so a chain
// shows whole), with just their title and how they stand. No reviews, usage
// figures, who wrote it or what it cost.
const MAX_STEPS = 50
const NEXT_STEP_FIELDS = ['id', 'title', 'detail', 'size', 'effort', 'model', 'status', 'deliveredAt', 'settledAt', 'returnedAt'] as const
const LINKED_FIELDS = ['id', 'title', 'status', 'deliveredAt', 'settledAt'] as const
const TRIGGER_FIELDS = ['kind', 'local', 'at', 'steps', 'setAt', 'state', 'reason', 'note', 'heldSince', 'firedAt', 'startedBy'] as const
const pickTrigger = (v: unknown): Record<string, unknown> | undefined => {
  const t = obj(v)
  if (typeof t.kind !== 'string') return undefined
  const out = pick(t, TRIGGER_FIELDS)
  if (Array.isArray(t.threads)) out.threads = t.threads.slice(0, 20).map((x) => pick(x, ['id', 'task']))
  if (Array.isArray(out.steps)) out.steps = (out.steps as unknown[]).filter((x) => typeof x === 'string').slice(0, 20)
  return out
}
const linksOfStep = (s: unknown): string[] => arr(obj(obj(s).trigger).steps).filter((x): x is string => typeof x === 'string')
export function pickNextSteps(v: unknown): { steps: Record<string, unknown>[] } {
  const all = arr(obj(v).steps).filter((s) => typeof obj(s).id === 'string')
  const open = all.filter((s) => obj(s).status === 'open').slice(0, MAX_STEPS)
  const shown = new Set(open.map((s) => obj(s).id as string))
  // Closed steps linked to a shown one, either way (it waits for them, or they waited for it).
  const linked: unknown[] = []
  for (let grew = true; grew && linked.length < MAX_STEPS; ) {
    grew = false
    for (const s of all) {
      const id = obj(s).id as string
      if (shown.has(id) || linked.length >= MAX_STEPS) continue
      const near = linksOfStep(s).some((x) => shown.has(x)) || [...open, ...linked].some((o) => linksOfStep(o).includes(id))
      if (!near) continue
      shown.add(id)
      linked.push(s)
      grew = true
    }
  }
  const out = (s: unknown, fields: readonly string[]) => {
    const p = pick(s, fields)
    const t = pickTrigger(obj(s).trigger)
    if (t) p.trigger = t
    return p
  }
  return scrub({ steps: [...open.map((s) => out(s, NEXT_STEP_FIELDS)), ...linked.map((s) => out(s, LINKED_FIELDS))] })
}

// Mail accounts: who and how it's doing, never how it signs in (no servers,
// user names, secrets or tokens).
const ACCOUNT_FIELDS = ['id', 'projectId', 'name', 'address', 'provider', 'status', 'inboxUnread', 'problem', 'canSend', 'addedAt'] as const
export function pickMailAccounts(v: unknown): unknown {
  return scrub(arr(v).map((a) => pick(a, ACCOUNT_FIELDS)))
}

const MESSAGE_FIELDS = ['folder', 'uid', 'subject', 'from', 'to', 'cc', 'replyTo', 'date', 'messageId', 'html', 'text', 'blockedImages', 'imagesLoaded', 'attachments', 'replyFrom', 'scam', 'trackersRemoved'] as const
export function pickMailMessage(v: unknown): unknown {
  const m = pick(v, MESSAGE_FIELDS)
  m.imagesLoaded = false
  m.attachments = arr(m.attachments).map((x) => pick(x, ['id', 'name', 'size', 'contentType']))
  return scrub(m)
}

// Claude accounts as the sidebar shows them: name, plan, signed in or not. Never
// the e-mail, the config folder, how it signs in, or any error text.
// method: 'api-key' marks a Claude API-key account (pay per use, no plan bars); never its key or the key's last four.
// planTier: the plan's size ("Max 20x") and signIn: a confirmed lost sign-in (its kind only), so the phone's AI usage panel
// names the plan and the "sign-in expired" badge as the PC does (shared/capacityView.ts).
const CLAUDE_ACCOUNT_FIELDS = ['id', 'label', 'plan', 'planTier', 'isDefault', 'status', 'provider', 'projects', 'method'] as const
export function pickAccounts(v: unknown): unknown {
  return scrub(arr(v).map((a) => {
    const out = pick(a, CLAUDE_ACCOUNT_FIELDS)
    const s = obj(obj(a).signIn)
    if (s.confirmed === true && typeof s.kind === 'string') out.signIn = { confirmed: true, kind: s.kind.slice(0, 20) }
    return out
  }))
}

// Read-only phone account cards and meters. Never send folders, keys, error
// output, OAuth links or login codes to a paired device.
export function pickProviderAccounts(v: unknown): unknown {
  return scrub(arr(v).filter((a) => obj(a).provider === 'openai').map((a) => {
    const out = pick(a, ['id', 'label', 'provider', 'method', 'status', 'state', 'plan', 'checkedAt'])
    const usage = obj(a).usage
    if (usage && typeof usage === 'object') {
      const u = obj(usage)
      // The figures the PC's AI Usage & Capacity view draws from (shared/capacityView.ts openaiAccount): times, credits as a
      // count, unused resets, the plan's own stops and Evani.App's credit guard. Figures and plain words only.
      out.usage = {
        ...pick(usage, ['at', 'plan', 'blocked', 'reason', 'checkedAt', 'partial', 'stale', 'ordinaryUsageAllowed', 'spendControlReached', 'blockKind']),
        windows: arr(u.windows).map((w) => pick(w, ['label', 'percent', 'windowMins', 'resetsAt'])),
        ...(u.credits && typeof u.credits === 'object' ? { credits: pick(u.credits, ['at', 'hasCredits', 'unlimited', 'balance']) } : {}),
        ...(u.resetCredits && typeof u.resetCredits === 'object' ? { resetCredits: pick(u.resetCredits, ['at', 'available']) } : {}),
        ...(u.creditGuard && typeof u.creditGuard === 'object' ? { creditGuard: pick(u.creditGuard, ['floor', 'dailyCeiling', 'spentToday', 'outsideToday', 'stop', 'active']) } : {})
      }
    }
    out.models = arr(obj(a).models).map((m) => pick(m, ['id', 'name', 'isDefault', 'efforts']))
    // Discovery state is needed to distinguish a recovered catalogue from a
    // failed/stale read on the phone too; never forward arbitrary diagnostics.
    out.modelsStatus = ['ready', 'error', 'unknown'].includes(String(obj(a).modelsStatus)) ? obj(a).modelsStatus : 'unknown'
    return out
  }))
}

// model: a model's own limit (Fable weekly); checkedAt and estimated: when it was read and whether the meter moved it on
// since ("~"), so the phone's bars and badges match the PC's (2026-11-21: they were dropped, and every Claude account
// read "Needs a fresh reading" on the phone).
export function pickLimits(v: unknown): unknown {
  return scrub(arr(v).map((l) => pick(l, ['label', 'percent', 'resetsAt', 'uncapped', 'model', 'checkedAt', 'estimated'])))
}

// A free usage reset's state (shared/usageReset.ts ResetStatus): counts, dates and the server's own name for it.
function pickReset(v: unknown): unknown {
  const r = obj(v)
  if (r.state === 'none') return { state: 'none' }
  if (r.state !== 'available') return undefined
  const offer = (o: unknown) => pick(o, ['kind', 'resetsLeft', 'useBy', 'usableNow', 'label'])
  return { ...pick(r, ['state', 'resetsLeft', 'useBy', 'usableNow', 'label', 'kind']), ...(Array.isArray(r.offers) ? { offers: r.offers.slice(0, 10).map(offer) } : {}) }
}

export function pickAccountsUsage(v: unknown): unknown {
  // paidKey: a Claude API-key account, shown as "pay per use" in place of bars. The rest is what the PC's capacity view
  // reads (shared/capacityView.ts claudeAccount): reading times, the measured snapshot its Available/At limit badge comes
  // from (claudeUsage: figures only), unused resets, and a sign-in gone ('signin'). Never the error text.
  return scrub(arr(v).map((u) => {
    const o = obj(u)
    const cu = obj(o.claudeUsage)
    const reset = o.reset === null ? null : pickReset(o.reset)
    return {
      ...pick(u, ['accountId', 'label', 'checkedAt', 'estimated', 'stale']),
      limits: Array.isArray(o.limits) ? pickLimits(o.limits) : null,
      ...(o.paidKey === true ? { paidKey: true } : {}),
      ...(o.problem === 'signin' ? { problem: 'signin' } : {}),
      ...(typeof o.note === 'string' ? { note: o.note.slice(0, 300) } : {}),
      ...(reset !== undefined ? { reset } : {}),
      ...(Array.isArray(cu.limits) ? { claudeUsage: { limits: pickLimits(cu.limits), ...pick(cu, ['at', 'stale']) } } : {})
    }
  }))
}

// Usage pauses as the capacity view needs them (which account, which limit, when it resets, how far along): never the
// projects' ids or names, the step's words or the shrink summary.
export function pickUsagePauses(v: unknown): unknown {
  return scrub(arr(v).slice(0, 50).map((p) => pick(p, ['account', 'accountLabel', 'limit', 'percent', 'threshold', 'resetsAt', 'pausedAt', 'phase'])))
}

export function pickAway(v: unknown): unknown {
  const a = pick(v, ['on', 'level', 'waitMinutes', 'since'])
  a.on = a.on === true
  return scrub(a)
}

// The Evani library: who this PC is signed in as, and public items (no sign-in, no server details).
export function pickEvaniStatus(v: unknown): unknown {
  const s = obj(v)
  if (s.ok !== true) return { ok: true, signedIn: false, server: 'unknown' }
  return scrub({ ok: true, signedIn: s.signedIn === true, ...pick(s, ['handle', 'displayName']), server: s.server === 'ok' || s.server === 'unreachable' ? s.server : 'unknown' })
}

const EVANI_ITEM_FIELDS = ['id', 'kind', 'assetType', 'title', 'summary', 'latestVersion', 'downloads', 'forks'] as const
// A preview picture: only on the library server itself (imageOrigin; the phone page's
// Content-Security-Policy lets pictures in from there and nowhere else).
const imageOn = (url: unknown, origin: string | null): string | undefined => {
  if (typeof url !== 'string' || !origin) return undefined
  try {
    return new URL(url).origin === origin ? url : undefined
  } catch {
    return undefined
  }
}
export function pickEvaniLibrary(v: unknown, imageOrigin: string | null = null): unknown {
  const r = obj(v)
  if (r.ok !== true) return { ok: false, error: typeof r.error === 'string' ? maskSecretShapes(r.error).slice(0, 200) : 'The Evani library can’t be reached.' }
  const items = arr(r.items)
    .slice(0, 60)
    .map((i) => {
      const imageUrl = imageOn(obj(i).imageUrl, imageOrigin)
      return { ...pick(i, EVANI_ITEM_FIELDS), creator: pick(obj(i).creator, ['handle']), licence: pick(obj(i).licence, ['id', 'name']), ...(imageUrl ? { imageUrl } : {}) }
    })
  return scrub({ ok: true, items })
}

// ---- Masking ----

// Field names that say "this is a secret": dropped wherever they are.
const SECRET_KEY = /pass(word|wd|phrase)|secret|token|api_?key|cookie|credential|authori[sz]ation|private_?key|session_?(id|key|token)|oauth|refresh|bearer|^(imap|smtp|username)$/i

// Strings shaped like keys and tokens: masked wherever they appear in text.
const SECRET_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g, // Anthropic keys, OAuth and claude.ai session tokens (sk-ant-sid…, sk-ant-oat…)
  /\bsk-(proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, // OpenAI
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, // GitHub
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API keys
  /\bya29\.[0-9A-Za-z_-]{20,}/g, // Google OAuth access tokens
  /\b1\/\/0[0-9A-Za-z_-]{20,}/g, // Google refresh tokens
  /\b(sk|rk|pk)_(live|test)_[0-9A-Za-z]{10,}/g, // Stripe
  /\bwhsec_[0-9A-Za-z]{10,}/g, // Stripe webhook secrets
  /\bxox[abposr]-[0-9A-Za-z-]{10,}/g, // Slack
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs (OAuth id and access tokens)
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi // Authorization header values
]
export const MASK = '••••'

export function maskSecretShapes(text: string): string {
  let out = text
  for (const re of SECRET_SHAPES) out = out.replace(re, MASK)
  return out
}

const MAX_DEPTH = 40

// Key-vault secrets masked (secretRedact.ts), secret-named fields dropped,
// key-shaped strings masked. Returns a copy; the input is left alone.
export function scrub<T>(value: T): T {
  return walk(redactDeep(value), 0) as T
}

function walk(v: unknown, depth: number): unknown {
  if (typeof v === 'string') return maskSecretShapes(v)
  if (!v || typeof v !== 'object') return typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint' ? undefined : v
  if (depth > MAX_DEPTH) return undefined
  if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1))
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return undefined // raw bytes never go
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    if (SECRET_KEY.test(k)) continue
    const w = walk(x, depth + 1)
    if (w !== undefined) out[k] = w
  }
  return out
}

// A card's content for the phone (asks.reading, asks.picture, embed.view): the last shape check (phoneSafeOpen), then
// words masked like every other text a phone gets (key and token shapes). Pictures and videos stay byte for byte.
function phoneOut(v: unknown): unknown {
  const o = phoneSafeOpen(v)
  if (o.action === 'markdown' || o.action === 'text') return { ...o, text: maskSecretShapes(o.text) }
  if (o.action === 'html') return { ...o, html: maskSecretShapes(o.html) }
  if (o.action === 'error' || o.action === 'gone') return { ...o, message: maskSecretShapes(maskPaths(o.message)) }
  return o
}
