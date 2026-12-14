// Custom tab abilities, the part that needs no Electron (the manifest side and words: src/shared/tabAbilities.ts;
// the wiring: customTabs.ts; the rule: TOOL-26). Every call has already passed the tab's own checks
// (customTabsCore.ts call: there, ready, shown in this project, rate) and then these, in this order:
//
//   declared    the ability is in the manifest (abilities.agents), else refused;
//   who         a hidden copy of the tab (running an agent's action) starts helpers or pictures only inside a run, and
//               only when that agent isn't a helper this tab started (no chains); it can open the run itself (below);
//   arguments   checked (title, brief, a roster worker the manifest allows, a known account);
//   the owner   the first start needs a real click on the tab, then the owner's Yes on Evani.App's own card
//               (reason, helpers, accounts, budget), tied to the tab's files and its abilities: a change asks
//               again. The Yes opens a budget window (helpers, turns, minutes, usage, at once); inside it no
//               click and no card. Past it, or for an account not yet allowed, the card comes again (a recent
//               "Not now" isn't asked again without a click). A card nobody answers stays open (no timeout): the
//               call waits for the owner's Yes or No, or for the run to end. A tab update that doesn't widen its
//               abilities (a new ability, more helper types, a bigger budget) keeps the Yes and the open run;
//               usage: only what really costs money (Evani Cloud credit, paid API keys) counts against budget.usd;
//   the helper  started through the normal worker start (Threads row, queue, placement, rules, merge gate);
//               its turn's end comes back here (tabAgentSink.ts), not to the orchestrator;
//   files       (the files ability) read only, inside the project, no links out, no secrets, capped: tabFilesCore.ts;
//   pictures    (the images ability) a click and the owner's Yes as for helpers, within its own budget window,
//               through generate_image's own path (the signed-in ChatGPT plan; its first use in a project asks too);
//   a run       (the run ability: the tab's Go) evani.run.start() from a real click in the visible tab (the window
//               checks it: CustomTabPage.tsx), or from an agent's action in this project (the owner, 2026-11-05: agents
//               "should be able to activate it and press go"; never a helper the tab started, and the run names no
//               account but Evani.App's pick, so another account asks), opens a run for this tab in this project. The click is the owner's
//               consent for that run: its starts, wakes and pictures go ahead with no card (nor generate_image's
//               first-use card) within the declared budgets and the accounts the run names (OpenAI included, when
//               the owner picked it in the tab's setup). Only the end of a budget or another account asks. Each Go
//               opens a fresh run (the one before ends); the grant and every use are logged with the run's id;
//   names       (the accounts ability) account and model names only, never an id, email, folder, key or token;
//   the log     every call (tab, ability, a short summary of its arguments, result size, usage) in
//               logs/custom-tab-abilities.log; the owner can turn a tab's abilities off.
//
// Every Yes, card and run is for one tab in one project (`${tab id}@${project id}`): a tab shows in every project's
// bar, and the owner's Yes in one project never lets the same tab start helpers or make pictures in another.
// A start is done once per request: the tab's requestId (one per click), or else the same task while it is still
// starting or working, and calls waiting on the same card or start, all get the one helper back (duplicate: true).
// A helper's state is what Threads says: its turn's end is "done" (it can be woken with agents.send, and the tab can
// offer Go again), a stop anywhere is "stopped", an error is "failed".
//
// State (grants, the helpers each tab started) lives in custom-tab-abilities.json next to the custom-tabs
// folder, never inside a tab: a tab shared through the library never carries anyone's Yes. Grants written before
// 2026-11-05 were keyed by the tab alone: they are ignored (the owner is asked again, in that project).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicRenameSync } from './atomicRenameCore'
import { copyProjectFile, listProjectFolder, readProjectFile, tabCopyFolder } from './tabFilesCore'
import { commonsGlobalFor } from './commonsGlobalCore'
import { COMMONS_TAB_ID } from '../shared/commons'
import { columnIdOfKey } from '../shared/finishedModels'
import { resolveStyleRef, styledPrompt, type StyleRef } from './styleRefsCore'
import { ASSET_STUDIO_GUIDE_REL, ensureGuideCopy, pointBriefAtGuide, projectHasGuide, shippedGuideText } from './assetStudioGuideCore'
import { coreGoAbilities, goIsOwnersWord } from '../shared/coreTabGo'
import { RPC } from '../shared/customTabs'
import { argsSummary } from '../shared/customTabActions'
import {
  ABILITY_RPC,
  BUSY_RETRY_AFTER_MS,
  PAUSED_RETRY_AFTER_MS,
  type BusyReason,
  FILE_COPY_MAX_BYTES,
  ABILITIES_METHOD,
  NOTIFY_METHOD,
  NOTICE_RATE,
  NOTICE_KEPT_MS,
  MAX_NOTICES_KEPT,
  MAX_QUEUED_MESSAGES,
  MAX_JOBS_SHOWN,
  WAITING_ON_JOB,
  readNotice,
  ACCOUNT_METHODS,
  AGENT_METHODS,
  FILE_METHODS,
  IMAGE_METHODS,
  MAX_IMAGE_PROMPT,
  MAX_RUN_ACCOUNTS,
  PARALLEL_MAX,
  RUN_METHODS,
  THREAD_METHODS,
  AGENT_OPTIONS,
  type AgentComputerQueue,
  imageCardWords,
  type RunUsage,
  type ImageBudget,
  MAX_MESSAGE,
  MAX_TAB_AGENTS_KEPT,
  MAX_TAB_EVENTS_KEPT,
  TAB_EVENT_KEPT_MS,
  type AgentEndCause,
  abilitiesKey,
  abilitiesWidened,
  clampAgentBudget,
  clampImageBudget,
  type LimitData,
  abilityOfMethod,
  agentResult,
  askCardWords,
  plainNote,
  keepReset,
  readStartSpec,
  helperKeyOf,
  isPackerSpec,
  COMMONS_PACKERS_AT_ONCE,
  RUN_PURPOSES,
  parallelRoom,
  type AbilityAsk,
  type AgentBudget,
  type AgentResult,
  type AgentStartSpec,
  type AgentState,
  shownAgentState,
  type TabAbilities,
  type TabAbilityName,
  type TabAbilityStatus
} from '../shared/tabAbilities'
import { CONTINUES_UNKNOWN } from '../shared/continuesUnknown'
import type { TabParent } from '../shared/tabParent'
import { STALL_MS } from '../shared/threadHelp'
import { tabNoticeLead } from '../shared/bible/tools'
import { END_WHY } from '../shared/threadTidy'
import type { EndedHow } from '../shared/types'
import { isLimitHit } from '../shared/limitHit'
import { archivedAsDuplicate } from '../shared/tabHelper'

export const ABILITIES_STATE_FILE = 'custom-tab-abilities.json'
export const DECLINE_QUIET_MS = 10 * 60_000
const LOG_MAX_BYTES = 1024 * 1024
const NOTE_EVERY_MS = 3000
// A queued message waits this long after its helper's turn ended before it is sent (the worker path closes the session first).
export const QUEUE_FLUSH_DELAY_MS = 2000
export const QUEUE_FLUSH_RETRY_MS = 5000
const QUEUE_FLUSH_TRIES = 4
// A Threads end that isn't the tab's own to report waits this long first, so the worker path's own end (which carries
// the helper's real output) wins; a clean end with no report waits longer.
export const SETTLE_GRACE_MS = 3000
export const QUIET_DONE_MS = 30_000
// A helper whose Threads row can't be found is only called gone after this (its row is made just after the tab claims it).
export const NO_ROW_GRACE_MS = 2 * 60_000
// A run whose Threads chain led to no tab helper isn't looked up again for this long (every worker's messages pass the sink;
// a carry-on link written a moment after a fresh worker starts is found on its next message).
export const CHAIN_MISS_MS = 5_000

// A Threads row, as far as the tab's helper bookkeeping needs it (customTabs.ts passes the activity's run).
export interface RunRow {
  startedAt?: number
  endedAt?: number
  endedHow?: EndedHow
  paused?: unknown
  archived?: { at: number; reason?: string; auto?: boolean; byUser?: true }
  end?: { reason?: string; failure?: string }
}
export type RunStateOf = { ended: false } | { ended: true; how: 'done' | 'failed' | 'stopped'; at: number; cause?: AgentEndCause; why?: string }

// What a Threads row says about a helper's end, in the tab's words: how it ended, and why in Threads' own plain words.
// An archived row that is still marked running ended for the tab too (Threads' archive closes it).
// An archive older than the run itself came with the thread it carries on (activity.ts inheritedArchive): a tab's replacement
// helper started on a thread whose last helper was stopped and archived. It shows in Archived, but it is running for its tab,
// so it is not an end (2026-11-23: column 81's reviewer was reported "archived" a second after it started, the tab dropped it
// while it worked, and refused the review it then posted). The owner's own archive, or the orchestrator's call that it is a
// duplicate, still ends it for the tab.
const inheritedOnly = (run: RunRow): boolean =>
  !!run.archived && typeof run.startedAt === 'number' && run.archived.at < run.startedAt && !run.archived.byUser && !archivedAsDuplicate(run.archived)
// A turn refused for a Claude usage limit (workerEnd failure 'usage', or Claude's own limit words): the tab's cause 'usage'.
export const usageEnd = (run: Pick<RunRow, 'end'>): boolean => run.end?.failure === 'usage' || isLimitHit(run.end?.reason)

export function runStateOf(run: RunRow): RunStateOf {
  if (!run.endedAt) {
    if (run.archived && !run.paused && !inheritedOnly(run)) return { ended: true, how: 'stopped', at: run.archived.at, cause: 'archived', why: `It was archived${run.archived.reason ? `: ${run.archived.reason}` : '.'}`.slice(0, 300) }
    return { ended: false }
  }
  if (!run.endedHow) return { ended: true, how: 'done', at: run.endedAt }
  const cause: AgentEndCause = run.endedHow === 'failed' && usageEnd(run) ? 'usage' : run.endedHow === 'interrupted' ? 'restart' : run.endedHow
  const detail = run.endedHow === 'failed' ? run.end?.reason : ''
  return { ended: true, how: run.endedHow === 'stopped' ? 'stopped' : 'failed', at: run.endedAt, cause, why: `${END_WHY[run.endedHow]}${detail ? ` ${detail}` : ''}`.slice(0, 300) }
}

// A look at a helper's Threads row that changes nothing, for a report (the Evani.commons migration's dry run:
// commonsFlow.ts). The tab's own list and status calls settle an ended helper and send its tab the end; this only
// says how the row stands. A thread archived after its last turn ended is over for its tab too, so it says so.
export function helperLook(run: RunRow): { state: string; cause?: string } {
  const s = runStateOf(run)
  // Paused at a safe point: not ended, and taking no turn until it is resumed (the migration's real run waits only for
  // helpers at work: commons/switchOver.ts).
  if (!s.ended) return { state: run.paused ? 'paused' : 'working' }
  const cause = s.cause ?? (run.archived && !inheritedOnly(run) ? 'archived' : undefined)
  return { state: s.how, ...(cause ? { cause } : {}) }
}

export interface AbilityTab {
  id: string
  name: string
  hash: string // the tab's files as last checked (customTabsCore.ts)
  abilities?: TabAbilities
  core?: boolean // one of Evani.App's own built-in tabs (customTabsCore.ts builtin): src/shared/coreTabGo.ts may apply
}

export interface AccountChoice {
  id: string
  name: string
  // claude / openai: a subscription. credit: Evani Cloud credit or a paid API key (money is spent). own: your own model server (no tab use).
  provider: 'claude' | 'openai' | 'credit' | 'own'
  usable: boolean
}

export interface StartRequest {
  projectId: string
  tabId: string
  tabName: string
  spec: AgentStartSpec & { worker: string }
  account?: AccountChoice // none: Evani.App places it in the Claude bundle
  openAiByOwner: boolean // the owner's Yes on the card named this OpenAI account
  creditByOwner: boolean // the owner's Yes (card or his Go's setup) named this credit account
  parent?: TabParent // its column's own parent row in Threads (tabParent.ts)
  continuesRun?: string // the Threads run of the helper it replaces: it carries on that thread
  claim(runId: string): void // its run id, as soon as it has one (before its first message)
}

export type Reply = { result: unknown } | { error: { code: number; message: string; data?: Record<string, unknown> } }

export interface TabAbilitiesDeps {
  dataDir: string
  now(): number
  // Evani.App's own card for the owner (the window draws it outside the tab's frame); answer() settles it.
  ask(a: AbilityAsk): void
  closeAsk?(a: AbilityAsk): void
  // A plain line in the project's chat (a card waits on the tab while nobody looks at it).
  notify?(projectId: string, text: string): void
  // An event for the tab's page (evani.on("agent")).
  emit(projectId: string, tabId: string, event: Record<string, unknown>): void
  // Its counter changed (the window reads the status again).
  changed?(tabId: string): void
  roster(projectId: string): string[]
  // Why a helper type the project has can't start now, in plain words (a Max worker whose Max is off in Settings), else undefined.
  workerOff?(projectId: string, worker: string): string | undefined
  accounts(): AccountChoice[]
  // retryAfterMs: held for room in the Claude bundle; the tab gets a busy answer (reason 'room') to try again then.
  // `paused`: the thread it would carry on, or the helper's own, is paused (F-61): a wait, answered busy with reason
  // 'paused'; never a failed try.
  startAgent(r: StartRequest): Promise<{ ok: true; agentId: string } | { ok: false; error: string; retryAfterMs?: number; paused?: boolean }>
  // The live worker that carries this Threads run on now (src/shared/carriedOn.ts liveCarrierOf, or the run itself while it
  // still works), else null: a replacement is refused while one does.
  liveCarrier?(projectId: string, runId: string): { id: string; title: string } | null
  // Does this run's engine run right now: in a session of this window, or still on the helper host after a restart (kept
  // until the take-back reaches it; ownSessionWorkers.ts)? A helper taken back after a restart counts as live.
  engineLive?(projectId: string, runId: string): boolean
  // carriedBy: its conversation couldn't be picked back up, so a fresh helper of the same kind carries it on (its Threads run).
  wakeAgent(projectId: string, agentId: string, text: string, tabName: string): Promise<{ ok: true; carriedBy?: string } | { ok: false; error: string; busy?: boolean; paused?: boolean }>
  // Stops the helper's engine and ends its Threads run as stopped, so a Stop holds: the restart's take-back never revives it
  // (src/shared/stopHold.ts).
  stopAgent(projectId: string, agentId: string): Promise<void>
  // The Threads chain around a run, whatever path linked it (src/shared/carriedOn.ts): the runs it carries on, nearest first
  // (carriedFromOf), and the worker carrying it on now when another one does (currentCarrierOf; live: still at work).
  carriedFrom?(projectId: string, runId: string): string[]
  carrierNow?(projectId: string, runId: string): { id: string; title: string; live: boolean } | null
  // A run's tool steps so far, as Threads counts them (a carrier whose messages never pass through here still shows its work).
  runSteps?(projectId: string, runId: string): number | undefined
  // A helper the tab replaced (one per key per project): its Threads row ended truthfully (stopped if it still runs, then
  // its state read again from the facts, as thread_fix_state does).
  closeAgent?(projectId: string, agentId: string, running: boolean, why: string): Promise<void>
  // The tab as it is now (null: removed), for whether its helpers can still be woken (settleHelpers).
  abilityTab?(tabId: string): AbilityTab | null
  // Is the tab installed at all? A tab whose page isn't ready yet isn't gone: its helpers stay as they are.
  tabKnown?(tabId: string): boolean
  // Mark the helper's Threads run as a tab helper (src/shared/tabHelper.ts) and say whether its tab can still wake it: a
  // normal end reads as "waiting for its tab" while it can, and as done once it can't. Idempotent.
  // stalled: its column is in the tab's open run, but nothing of it has run or moved for the stall time (roundOf below).
  syncHelper?(projectId: string, agentId: string, tabId: string, settled: boolean, stalled?: boolean): void
  // The ids of the columns the tab itself has closed (its saved board: goal reached, max rounds, stopped), or null when the
  // tab keeps no such board (customTabsCore.ts closedColumns). A helper of a closed column is over, never stalled.
  closedColumns?(tabId: string, projectId: string): ReadonlySet<string> | null
  // Evani.commons' new flow (its helpers sit under parent rows "cc-<n>"): has this helper's seat nothing open (its column's
  // run ended, or its step's proof or review is recorded)? null: not known. Left out: never closed this way.
  flowSeatClosed?(projectId: string, agentId: string): boolean | null
  // Evani.commons' new flow: is a hand-in of this helper's being checked now (taken, recorded, its checks running: the
  // helper is told to end its turn meanwhile, so its turn ends before the column moves on)? Left out: never.
  flowSeatHandingIn?(projectId: string, agentId: string): boolean
  // How its run ended, as Evani.App recorded it (null: unknown).
  runEnd?(projectId: string, agentId: string): 'done' | 'failed' | 'stopped' | null
  // Did this helper's Threads run use an account that costs money (credit or a paid key)? Its turns' usage counts as money.
  runCredit?(projectId: string, agentId: string): boolean
  // Its Threads row now: still going, or ended (how and when; cause and why say it in plain words when Threads knows).
  // null: no such row (removed, or not made yet).
  runState?(projectId: string, agentId: string): { ended: false } | { ended: true; how: 'done' | 'failed' | 'stopped'; at: number; cause?: AgentEndCause; why?: string } | null
  // The project's name, for the owner's card (a Yes covers that project only).
  projectName?(projectId: string): string | null
  // The files ability: the project's folder (null: no such project).
  projectRoot?(projectId: string): string | null
  // Where Evani.App's own files are (the app's path, the source folder, the resources folder): its shipped Evani.commons guide
  // answers the built-in tab's read of docs/ASSET_STUDIO_GUIDE.md in a project that has none (assetStudioGuideCore.ts).
  guideRoots?(): string[]
  // The images ability: one picture on the signed-in ChatGPT plan, saved in the project; its path inside the project.
  // ownerClick: the picture is for a run the owner started with his click on the tab's Go (no first-use card).
  // referenceImages: project-relative pictures passed to the picture as image inputs (an Evani style's reference comes first: TOOL-38).
  generateImage?(projectId: string, prompt: string, transparent: boolean, ownerClick?: boolean, referenceImages?: string[]): Promise<{ ok: true; path: string } | { ok: false; error: string }>
  // evani.notify: one notice to the project's orchestrator chat (customTabs.ts opens the chat if needed and sends it as an
  // automatic message). Throws the plain reason when it can't go now (paused, the project is gone): the tab may try again.
  tellOrchestrator?(projectId: string, text: string, shown: string): Promise<void>
  // A helper's last move in Threads (its row's lastAt): lastActivityAt never reads older than this.
  lastMove?(projectId: string, agentId: string): number | undefined
  // Where the helper's heavy step stands in Evani.App's computer queue now (src/main/computerQueue.ts), read only: waiting in line
  // (place 1 = next, 0 = not known) since it asked, or its own heavy job running in the queue since it started; null: it holds no
  // place. agents.status / list show it as computer (agents.options "computer-queue"), so a tab's stall watch never counts queue time.
  computerQueue?(projectId: string, runId: string): AgentComputerQueue | null
  // A timer that doesn't keep Evani.App alive (tests pass their own).
  later?(fn: () => void, ms: number): void
  // The accounts ability: names only (checked again here before anything leaves).
  accountList?(projectId: string): { accounts: { name: string; kind: string; signedIn: boolean; models: string[]; choices?: { id: string; name: string; efforts: string[] }[] }[]; workers: { name: string; model: string; effort?: string; model_identity?: string | null }[] }
}

interface ImageGrant {
  key: string
  abilities?: TabAbilities // the abilities this Yes was given for (a later update that doesn't widen them keeps it)
  projectId?: string // the project it covers (missing: an old grant, never valid)
  at: number
  until: number
  budget: ImageBudget
  used: { images: number }
}

interface Grant {
  key: string
  abilities?: TabAbilities
  projectId?: string // the project it covers (missing: an old grant, never valid)
  at: number
  until: number
  budget: AgentBudget
  accounts: string[] // account ids the owner allowed ('auto': Evani.App's pick in the Claude bundle)
  used: { agents: number; turns: number; usd: number; equivalentUsd?: number }
}

// A run: what the owner's own click on the tab's Go allowed (abilities.run; TOOL-26), for this tab in this project.
interface RunGrant {
  id: string
  key: string // the tab's files and abilities when Go was pressed: a change that widens the abilities ends it
  abilities?: TabAbilities
  tabId: string
  projectId: string
  at: number
  until: number
  by: 'owner-click' | 'agent' | 'standing' // standing: a core tab's own run, opened with no Go (TOOL-30, standingRun)
  agent?: string // who pressed Go, when an agent's action did
  covers: ('agents' | 'images')[]
  accounts: string[] // account ids it may use ('auto': Evani.App's pick in the Claude bundle)
  budget: { agents?: AgentBudget; images?: ImageBudget }
  used: RunUsage
  renewedAt?: number // the owner's last "Allow more" for it
  workAt?: number // its last start, wake or result (a subscription-only run with work renews its time by itself)
  renewals?: number // how many times its time renewed by itself
  parallelSet?: number // helpers at once the Go asked for (budget.parallel, up to PARALLEL_MAX): kept when an update brings the manifest's budget down
}

interface AgentRec {
  id: string
  run?: string // the run it was started in
  tabId: string
  projectId: string
  title: string
  role?: string
  worker: string
  account?: string // its name
  startedAt: number
  turns: number // results so far
  state: AgentState
  endedAt?: number
  note?: string
  result?: AgentResult
  usdSeen?: number // this session's usage so far (Claude Code reports a running total)
  credit?: boolean // it runs on an account that costs money (Evani Cloud credit, a paid key): its usage counts against budget.usd
  activeAt?: number // its last start or wake (a Threads end before it is an older turn's)
  requestId?: string // the tab's id for its start (one per click)
  specKey?: string // its task (title, brief, worker, account, role), for a start that repeats it while it works
  thread?: string // the Threads run carrying it on now, when a fresh helper took it over (the tab keeps `id`)
  // The last carry-on: the run that took it over, the one before it, when, how Evani.App learned it (the tab's own wake's
  // answer, or Threads' link), the carrier's title, and its steps when it took over (steps then add the carrier's own).
  carriedOn?: { by: string; from: string; at: number; how: 'wake' | 'threads'; title?: string; base: number }
  key?: string // the tab's own name for this helper (helperKeyOf: else its role and title)
  replacedBy?: string // a newer helper of the same kind took its place (it was closed)
  parent?: TabParent // its column's parent row in Threads
  continues?: string // the tab's helper it replaced (agents.start continues)
  wokenAt?: number // its last wake (a Threads end before it is an older turn's)
  reported?: number // the turn (turnKey) whose one terminal event was sent
  endCause?: AgentEndCause // why that turn ended
  lastActivityAt?: number // its last message or step (never older than its Threads row's last move)
  steps?: number // tool steps it has taken, all turns
  bg?: { since: number; what: string[] } // its turn ended while commands it started in the background still run
  queued?: { text: string; at: number }[] // agents.send messages kept for its next turn's end (it waits on a background job)
}

interface State {
  grants: Record<string, Grant> // `${tab id}@${project id}`
  agents: Record<string, AgentRec>
  images?: Record<string, ImageGrant> // `${tab id}@${project id}`
  declined?: Record<string, number> // `${tab id}@${project id}` (helpers) or with ":images"
  runs?: Record<string, RunGrant> // `${tab id}@${project id}`: the run its last Go opened
  carried?: Record<string, string> // a fresh helper's Threads run id -> the tab's helper it carries on
  ownerGo?: Record<string, { accounts: string[]; at: number; parallel?: number }> // `${tab id}@${project id}`: the accounts (and helpers-at-once, when he set it) the owner's own last Go named
  outbox?: Record<string, { id: string; at: number; event: Record<string, unknown> }[]> // `${tab id}@${project id}`: terminal events not yet confirmed delivered
  notices?: Record<string, Record<string, { at: number; h: string }>> // `${tab id}@${project id}`: evani.notify ids sent (h: a hash of the text)
  noticeTimes?: Record<string, number[]> // `${tab id}@${project id}`: when its recent notices went (the rate limit)
  coreGoAt?: number // when a core Go tab's kept "Not now" was let go, once (clearCoreGoWaits, TOOL-30)
}

// yes / no: the owner's answer. ended: the run (or the tab's permission) it was for ended while the card was open.
type Answer = 'yes' | 'no' | 'ended'
interface Pending {
  ask: AbilityAsk
  promise: Promise<Answer>
  resolve(a: Answer): void
}

const err = (code: number, message: string, data?: Record<string, unknown>): Reply => ({ error: { code, message, ...(data ? { data } : {}) } })
// A busy answer (-32009) says why in error.data (BusyData, src/shared/tabAbilities.ts) as well as in words.
// Every busy answer is retryable (a tab queues and tries again after retryAfterMs; the agent result event is the better signal).
const busy = (message: string, data: BusyReason): Reply => err(ABILITY_RPC.busy, message, { ...data, retryable: true })
const ok = (result: unknown): Reply => ({ result })
const round2 = (n: number) => Math.round(n * 100) / 100
const mins = (from: number, to: number) => Math.max(0, Math.round((to - from) / 60_000))
// The limit a call ran into: which one, how far, and the words for the tab's message.
type Limit = LimitData & { reason: Exclude<LimitData['reason'], 'declined'>; text: string }
// -32008 says which limit it was in error.data (LimitData, src/shared/tabAbilities.ts). declined: the owner said "Not now".
const overErr = (message: string, over: Limit | null, declined = false): Reply =>
  err(ABILITY_RPC.overBudget, message, over ? (declined ? { reason: 'declined', used: over.used, limit: over.limit, hit: over.reason } satisfies LimitData : { reason: over.reason, used: over.used, limit: over.limit } satisfies LimitData) : declined ? ({ reason: 'declined', used: 0, limit: 0 } satisfies LimitData) : undefined)
const plain = (e: unknown) => String((e as Error)?.message ?? e)

export function createTabAbilities(deps: TabAbilitiesDeps) {
  const file = path.join(deps.dataDir, ABILITIES_STATE_FILE)
  const logFile = path.join(deps.dataDir, 'logs', 'custom-tab-abilities.log')
  const pending = new Map<string, Pending>() // `${tab id}@${project id}` (helpers) or with ":images" -> its open card
  // One tab in one project: what a grant, a card, a "Not now" and a run belong to.
  const gkey = (tabId: string, projectId: string) => `${tabId}@${projectId}`
  const pkey = (tabId: string, ability: 'agents' | 'images', projectId: string) => (ability === 'agents' ? gkey(tabId, projectId) : `${gkey(tabId, projectId)}:${ability}`)
  const ofTab = (k: string, tabId: string) => k === tabId || k.startsWith(`${tabId}@`)
  const starting = new Map<string, Promise<Reply>>() // one start per request (see start)
  const claimed = new Map<string, string>() // run id -> project id, before its record is written
  const lastNote = new Map<string, number>()
  // The tools a helper is running right now (in memory only: a restart ends the session, so none run after it).
  // Never the tool's arguments or command text, only its name (runningTool / toolOutputAt, TOOL-26).
  const running = new Map<string, { id: string; name: string; startedAt: number; outputAt?: number }[]>()
  let cache: State | null = null

  // ---- State ----

  function read(): State {
    if (cache) return cache
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (raw && typeof raw === 'object' && raw.grants && raw.agents) return clearCoreGoWaits((cache = raw as State))
    } catch {
      // missing or damaged: no grants (the owner is asked again), no helpers on record
    }
    return (cache = { grants: {}, agents: {} })
  }
  // Once, at the first read after the update (TOOL-30): a core Go tab's helpers and pictures no longer wait on the owner's
  // "allow more" card, so a "Not now" kept from that card is let go (the card itself was never saved: it closed with the
  // app). Additive: grants, runs, helpers and everything else stay; the next start opens the tab's run with no card.
  function clearCoreGoWaits(s: State): State {
    if (s.coreGoAt) return s
    const stuck = Object.keys(s.declined ?? {}).filter((k) => goIsOwnersWord({ id: k.split('@')[0], core: true }))
    for (const k of stuck) delete s.declined![k]
    s.coreGoAt = deps.now()
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2))
      atomicRenameSync(tmp, file)
    } catch {
      // the next write keeps it
    }
    audit({ ability: 'all', call: 'core-go-migrated', ...(stuck.length ? { cleared: stuck } : {}) })
    return s
  }
  function write(): void {
    const s = read()
    // Keep the newest helpers only (the oldest finished ones go first).
    const ids = Object.keys(s.agents)
    if (ids.length > MAX_TAB_AGENTS_KEPT) {
      const drop = ids
        .map((id) => s.agents[id])
        .sort((a, b) => Number(a.state === 'working' || a.state === 'starting') - Number(b.state === 'working' || b.state === 'starting') || a.startedAt - b.startedAt)
        .slice(0, ids.length - MAX_TAB_AGENTS_KEPT)
      for (const r of drop) delete s.agents[r.id]
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2))
      atomicRenameSync(tmp, file)
    } catch {
      // read-only data folder: kept in memory
    }
  }

  function audit(entry: Record<string, unknown>): void {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      try {
        if (fs.statSync(logFile).size > LOG_MAX_BYTES) atomicRenameSync(logFile, `${logFile}.old`)
      } catch {
        // no log yet
      }
      fs.appendFileSync(logFile, JSON.stringify({ at: new Date(deps.now()).toISOString(), ...entry }) + '\n')
    } catch {
      // best effort
    }
  }

  // The last calls of a tab (Settings › Tabs), newest first.
  function recent(tabId: string, n = 20): Record<string, unknown>[] {
    let text = ''
    try {
      text = fs.readFileSync(logFile, 'utf8')
    } catch {
      return []
    }
    const out: Record<string, unknown>[] = []
    const lines = text.split('\n')
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
      try {
        const e = JSON.parse(lines[i])
        if (e && e.tab === tabId) out.push(e)
      } catch {
        // not a line
      }
    }
    return out
  }

  // ---- The grant ----

  const keyOf = (t: AbilityTab) => crypto.createHash('sha256').update(`${t.hash}\0${abilitiesKey(t.abilities)}`).digest('hex')
  const snap = (a: TabAbilities | undefined): TabAbilities | undefined => (a ? (JSON.parse(JSON.stringify(a)) as TabAbilities) : undefined)
  // The owner's Yes (or his Go) stands for the tab's files and abilities as he saw them. A tab update that changes the
  // files but doesn't widen the abilities keeps it (the grant is brought down to any smaller budget); a widening, or a
  // record from before abilities were kept, asks again (TOOL-26).
  function covered<R extends { key: string; abilities?: TabAbilities }>(rec: R | undefined, t: AbilityTab, clamp: (r: R, to: TabAbilities) => void): R | undefined {
    if (!rec) return undefined
    const now = keyOf(t)
    if (rec.key === now) {
      if (!rec.abilities) rec.abilities = snap(t.abilities)
      return rec
    }
    if (!rec.abilities || abilitiesWidened(rec.abilities, t.abilities)) return undefined
    clamp(rec, t.abilities ?? {})
    rec.key = now
    rec.abilities = snap(t.abilities)
    write()
    audit({ tab: t.id, ability: 'all', call: 'kept', why: 'the tab was updated and its abilities did not widen' })
    return rec
  }
  const clampGrant = (g: Grant, to: TabAbilities) => {
    if (to.agents) {
      g.budget = clampAgentBudget(g.budget, to.agents.budget)
      g.until = Math.min(g.until, g.at + g.budget.minutes * 60_000)
    }
  }
  const clampImage = (g: ImageGrant, to: TabAbilities) => {
    if (to.images) {
      g.budget = clampImageBudget(g.budget, to.images.budget)
      g.until = Math.min(g.until, g.at + g.budget.minutes * 60_000)
    }
  }
  const clampRun = (r: RunGrant, to: TabAbilities) => {
    if (to.agents && r.budget.agents) {
      r.budget.agents = clampAgentBudget(r.budget.agents, to.agents.budget)
      // The owner's own choice of helpers at once stands (up to the host's top) when the manifest's budget comes down.
      if (r.parallelSet) r.budget.agents.parallel = Math.min(r.parallelSet, PARALLEL_MAX)
    }
    if (to.images && r.budget.images) r.budget.images = clampImageBudget(r.budget.images, to.images.budget)
    const m = Math.max(r.budget.agents?.minutes ?? 0, r.budget.images?.minutes ?? 0)
    if (m) r.until = Math.min(r.until, (r.renewedAt ?? r.at) + m * 60_000)
  }
  const validGrant = (t: AbilityTab, projectId: string): Grant | null => {
    const g = covered(read().grants[gkey(t.id, projectId)], t, clampGrant)
    return g && g.projectId === projectId ? g : null
  }
  const workingNow = (tabId: string) => Object.values(read().agents).filter((a) => a.tabId === tabId && (a.state === 'working' || a.state === 'starting') && !endedInThreads(a))
  const working = (tabId: string) => workingNow(tabId).length
  // Which limit a grant is at (null: none). The money cap (budget.usd) is only for what costs money: credit models and paid keys.
  const overBudget = (g: Grant, adding: { agents: number; turns: number }): Limit | null => {
    const now = deps.now()
    if (now >= g.until) return { reason: 'time', used: mins(g.at, now), limit: mins(g.at, g.until), text: 'its time is up' }
    if (g.used.agents + adding.agents > g.budget.agents) return { reason: 'agents', used: g.used.agents, limit: g.budget.agents, text: `it has started ${g.used.agents} of ${g.budget.agents} helpers` }
    if (g.used.turns + adding.turns > g.budget.turns) return { reason: 'turns', used: g.used.turns, limit: g.budget.turns, text: `it has used ${g.used.turns} of ${g.budget.turns} turns` }
    if (g.budget.usd !== undefined && g.used.usd >= g.budget.usd) return { reason: 'usd', used: round2(g.used.usd), limit: g.budget.usd, text: `it has spent ${round2(g.used.usd)} of its ${g.budget.usd} dollar money limit (Evani Cloud credit and paid keys only)` }
    return null
  }

  // ---- A run (the tab's Go) ----

  const runKey = (tabId: string, projectId: string) => `${tabId}@${projectId}`
  const liveRun = (t: AbilityTab, projectId: string): RunGrant | null => {
    const r = t.abilities?.run ? covered(read().runs?.[runKey(t.id, projectId)], t, clampRun) : undefined
    return r ? renewIfWorking(r) : null
  }
  // Does any account this run may use cost money (Evani Cloud credit, a paid key)? Then its time limit asks the owner.
  const spendsMoney = (r: RunGrant): boolean => {
    const all = deps.accounts()
    return r.accounts.some((id) => id !== 'auto' && all.find((a) => a.id === id)?.provider === 'credit')
  }
  const runWindowMs = (r: RunGrant) => (Math.max(r.budget.agents?.minutes ?? 0, r.budget.images?.minutes ?? 0) || 60) * 60_000
  // Past its time (see TOOL-26): renewed here, no card, only for a run with no paid account and with work (a busy helper
  // of the tab in that project, or workAt within the last window). Paid runs, and idle ones, end at their time.
  function renewIfWorking(r: RunGrant): RunGrant {
    const now = deps.now()
    if (now < r.until || spendsMoney(r)) return r
    const windowMs = runWindowMs(r)
    const busyNow = Object.values(read().agents).some((a) => a.tabId === r.tabId && a.projectId === r.projectId && (a.state === 'working' || a.state === 'starting') && !endedInThreads(a))
    if (!busyNow && (r.workAt ?? r.at) <= now - windowMs) return r
    r.until = now + windowMs
    r.renewals = (r.renewals ?? 0) + 1
    write()
    audit({ tab: r.tabId, project: r.projectId, ability: 'run', call: 'run-renewed', run: r.id, why: busyNow ? 'a helper is working' : 'work in the last window', renewals: r.renewals, until: new Date(r.until).toISOString() })
    deps.changed?.(r.tabId)
    return r
  }
  // Work in a run: its time renews from here (renewIfWorking).
  const noteWork = (tabId: string, projectId: string) => {
    const r = read().runs?.[runKey(tabId, projectId)]
    if (r) r.workAt = deps.now()
  }
  const runOpen = (r: RunGrant | null): r is RunGrant => !!r && deps.now() < r.until
  const runMinutes = (t: AbilityTab) => Math.max(t.abilities?.agents?.budget.minutes ?? 0, t.abilities?.images?.budget.minutes ?? 0) || 60
  const runOver = (r: RunGrant, add: { agents?: number; turns?: number; images?: number }): Limit | null => {
    const now = deps.now()
    const from = r.renewedAt ?? r.at
    if (now >= r.until) return { reason: 'time', used: mins(from, now), limit: mins(from, r.until), text: 'its time is up' }
    const a = r.budget.agents
    if (a && (add.agents || add.turns)) {
      if (r.used.agents + (add.agents ?? 0) > a.agents) return { reason: 'agents', used: r.used.agents, limit: a.agents, text: `it has started ${r.used.agents} of ${a.agents} helpers` }
      if (r.used.turns + (add.turns ?? 0) > a.turns) return { reason: 'turns', used: r.used.turns, limit: a.turns, text: `it has used ${r.used.turns} of ${a.turns} turns` }
      if (a.usd !== undefined && r.used.usd >= a.usd) return { reason: 'usd', used: round2(r.used.usd), limit: a.usd, text: `it has spent ${round2(r.used.usd)} of its ${a.usd} dollar money limit (Evani Cloud credit and paid keys only)` }
    }
    const i = r.budget.images
    if (i && add.images && r.used.images + add.images > i.images) return { reason: 'images', used: r.used.images, limit: i.images, text: `it has made ${r.used.images} of ${i.images} pictures` }
    return null
  }
  // A hidden copy running an agent's action (not a helper this tab started) while a run is open here: it may start
  // helpers and make pictures under that run, within its budgets (runGate asks past them).
  const agentInRun = (ctx: Ctx, t: AbilityTab): boolean => !!ctx.agent && !ctx.agent.own && runOpen(liveRun(t, ctx.projectId))
  const runOf = (id: string | undefined): RunGrant | undefined => (id ? Object.values(read().runs ?? {}).find((r) => r.id === id) : undefined)

  // ---- A core tab whose own Go is the owner's word (TOOL-30, src/shared/coreTabGo.ts) ----

  // Evani.commons: no card, no "allow more", no needed click; only spending (a credit or paid-key account) asks.
  const free = (t: AbilityTab): boolean => goIsOwnersWord(t)
  // The tab as Evani.App applies it: a core Go tab's budgets are COMMONS_LIMITS (none), never its manifest's caps.
  const eff = (t: AbilityTab): AbilityTab => (free(t) ? { ...t, abilities: coreGoAbilities(t) } : t)
  const tabNow = (tabId: string): AbilityTab | null => {
    const t = deps.abilityTab?.(tabId)
    return t ? eff(t) : (t ?? null)
  }
  // Accounts that spend money (Evani Cloud credit, a paid key) never carry over by themselves: their use asks on the card.
  const unpaid = (ids: readonly string[]): string[] => {
    const all = deps.accounts()
    return [...new Set(['auto', ...ids.filter((id) => id === 'auto' || all.find((a) => a.id === id)?.provider !== 'credit')])]
  }
  // Such a tab always has a run in a project: the one open now, the last one renewed when its time is up, or a fresh one
  // with the accounts of the owner's last Go (none that spend money). Any other tab: its open run, if any (liveRun).
  function standingRun(t: AbilityTab, projectId: string): RunGrant | null {
    const r = liveRun(t, projectId)
    const now = deps.now()
    if (!free(t) || !t.abilities?.run || (r && now < r.until)) return r
    const s = read()
    const k = runKey(t.id, projectId)
    if (r) {
      // Its time is up: the same run carries on (its helpers stay its own), without the paid accounts.
      r.until = now + runWindowMs(r)
      r.accounts = unpaid(r.accounts)
      r.renewals = (r.renewals ?? 0) + 1
      write()
      audit({ tab: t.id, project: projectId, ability: 'run', call: 'run-renewed', run: r.id, why: 'a core tab’s run carries on (TOOL-30)' })
      deps.changed?.(t.id)
      return r
    }
    const last = s.ownerGo?.[k]
    const covers = (['agents', 'images'] as const).filter((x) => !!t.abilities?.[x])
    const budget = { ...(t.abilities.agents ? { agents: { ...t.abilities.agents.budget } } : {}), ...(t.abilities.images ? { images: { ...t.abilities.images.budget } } : {}) }
    if (last?.parallel !== undefined && budget.agents) budget.agents.parallel = Math.min(last.parallel, PARALLEL_MAX)
    const run: RunGrant = { id: `run-${crypto.randomBytes(6).toString('hex')}`, key: keyOf(t), abilities: snap(t.abilities), tabId: t.id, projectId, at: now, until: now + runMinutes(t) * 60_000, by: 'standing', covers, accounts: unpaid(last?.accounts ?? []), budget, ...(last?.parallel !== undefined && budget.agents ? { parallelSet: budget.agents.parallel } : {}), used: { agents: 0, turns: 0, usd: 0, images: 0 } }
    s.runs = { ...(s.runs ?? {}), [k]: run }
    write()
    audit({ tab: t.id, project: projectId, ability: 'run', call: 'run-standing', run: run.id, why: 'a core tab’s own Go is the owner’s word (TOOL-30)', accounts: run.accounts })
    deps.changed?.(t.id)
    return run
  }

  // Inside a run: null when the call may go ahead with no card. Past a budget, or for an account the run didn't
  // name, the owner's card (the only cards a run shows); his Yes renews that part or adds the account.
  async function runGate(ctx: Ctx, t: AbilityTab, run: RunGrant, add: { agents?: number; turns?: number; images?: number }, ability: 'agents' | 'images', accountKey = 'auto', depth = 0): Promise<Reply | null> {
    const over = runOver(run, add)
    let newAccount = accountKey !== 'auto' && !run.accounts.includes(accountKey)
    if (free(t)) {
      // TOOL-30: a limit (only if COMMONS_LIMITS sets one) stops with a plain message, never a card; the owner's own
      // subscriptions join the run quietly; only an account that spends money asks him.
      if (over) return overErr(`Evani.commons stopped at its limit: ${over.text}. Nothing was started; press Go to carry on.`, over)
      if (newAccount && deps.accounts().find((a) => a.id === accountKey)?.provider !== 'credit') {
        run.accounts = [...new Set([...run.accounts, accountKey])]
        write()
        newAccount = false
      }
    }
    if (!over && !newAccount) return null
    if (depth > 1) return over ? overErr(`Over this run’s budget: ${over.text}. Nothing was started.`, over) : err(ABILITY_RPC.overBudget, 'Over this run’s budget: another account. Nothing was started.')
    const why: AbilityAsk['why'] = over ? 'budget' : 'account'
    const dk = pkey(t.id, ability, ctx.projectId)
    if (!ctx.gesture && deps.now() - (read().declined?.[dk] ?? 0) < DECLINE_QUIET_MS) return overErr(`The owner said not now (${over?.text ?? 'another account'}). Ask again from a click on the tab.`, over, true)
    const all = deps.accounts()
    const named = [...new Set([...run.accounts, accountKey])].filter((id) => id !== 'auto').map((id) => all.find((a) => a.id === id)).filter((a): a is AccountChoice => !!a)
    const askedAt = deps.now()
    // The card stays open until the owner answers it or the run ends: this call waits meanwhile (no timeout).
    const ans = await askOwner(ctx.projectId, t, why, named.map((a) => ({ name: a.name, openai: a.provider === 'openai', credit: a.provider === 'credit' })), ability)
    const s = read()
    if (ans === 'ended') return err(RPC.notApproved, 'The run ended while the owner was asked. Nothing was started.')
    if (ans === 'no') {
      s.declined = { ...(s.declined ?? {}), [dk]: deps.now() }
      write()
      const words = `The owner didn’t allow it (${over ? 'this run’s budget is used up' : 'another account'}). Nothing was started.`
      return why === 'budget' ? overErr(words, over, true) : err(RPC.notApproved, words)
    }
    if (s.declined) delete s.declined[dk]
    const cur = s.runs?.[runKey(t.id, ctx.projectId)]
    if (!cur || cur.id !== run.id || !covered(cur, t, clampRun)) return err(RPC.notApproved, 'Another Go or a change to the tab replaced this run while the owner was asked. Try again.')
    if (over && !(cur.renewedAt && cur.renewedAt >= askedAt)) {
      // "Allow more": that part of the run starts again, and its time is renewed.
      if (ability === 'agents') {
        Object.assign(cur.used, { agents: 0, turns: 0, usd: 0 })
        delete cur.used.equivalentUsd
      } else cur.used.images = 0
      cur.until = deps.now() + runMinutes(t) * 60_000
      cur.renewedAt = deps.now()
    }
    if (newAccount) cur.accounts = [...new Set([...cur.accounts, accountKey])]
    write()
    audit({ tab: t.id, project: ctx.projectId, ability, call: 'grant', why, run: cur.id, by: 'owner', ...(over ? { budget: ability === 'agents' ? cur.budget.agents : cur.budget.images } : { account: all.find((a) => a.id === accountKey)?.name ?? accountKey }) })
    return runGate(ctx, t, cur, add, ability, accountKey, depth + 1)
  }

  // evani.run.start({ accounts? }) from the Go button's click (the owner's consent for this run, no card), or from an
  // agent's action in this project (TOOL-26): the same run within the same budgets, logged with who pressed it.
  function runStart(ctx: Ctx, t: AbilityTab, p: Record<string, unknown>, entry: Record<string, unknown>): Reply {
    const byAgent = ctx.runId && ctx.agent && !ctx.agent.own ? ctx.agent.who : null
    if (ctx.runId && !byAgent) return err(RPC.notAllowed, `A helper this tab started can’t start a run or helpers through it (no chains), and a read can’t either. Only the owner’s click on the tab’s Go, or another agent’s action, can start a run.`)
    const extra = Object.keys(p).find((k) => k !== 'accounts' && k !== 'budget' && k !== 'purpose')
    if (extra) return err(RPC.invalidParams, `"${extra.slice(0, 40)}" isn’t a run field; use accounts (the account names the owner picked in the tab’s setup) and budget: { parallel } (helpers working at once).`)
    // purpose (2026-11-12, Bible REPO-22): "commons-send" opens Evani.commons' run for its packers with no click.
    if (p.purpose !== undefined && !(RUN_PURPOSES as readonly unknown[]).includes(p.purpose)) return err(RPC.invalidParams, `"${String(p.purpose).slice(0, 40)}" isn’t a run purpose this Evani.App knows (${RUN_PURPOSES.join(', ')}).`, { reason: 'unknown-purpose' })
    // Evani.commons sending on its own (the owner's card, 2026-11-12: "Yes, send on its own"): its own copy, visible or
    // background, opens (or reuses) its standing run (TOOL-30) with no click and no card, on the accounts of his last Go
    // (never one that spends money: that still asks on its own card). Always: there is no "Ask before sending" switch any
    // more (the owner, 2026-11-21; REPO-09). Its packers
    // ("Evani.commons: pack #…") work at most COMMONS_PACKERS_AT_ONCE at once (agents.start). A refusal is an error code.
    if (!ctx.gesture && !byAgent && free(t) && t.abilities?.run && (p.purpose === 'commons-send' || Object.keys(p).length === 0)) {
      const r = standingRun(t, ctx.projectId)
      if (!r) return err(ABILITY_RPC.needsClick, 'Evani.commons has no run to open here; press Go.')
      const all = deps.accounts()
      const names = r.accounts.filter((id) => id !== 'auto').map((id) => all.find((a) => a.id === id)?.name ?? id)
      Object.assign(entry, { run: r.id, by: 'Evani.commons sending on its own (no click)', purpose: 'commons-send', accounts: names.length ? names : ['auto'], until: new Date(r.until).toISOString() })
      deps.changed?.(t.id)
      return ok({ run: r.id, at: r.at, until: r.until, covers: r.covers, accounts: names.length ? names : ['auto'], budget: r.budget, purpose: 'commons-send', standing: true, packersAtOnce: COMMONS_PACKERS_AT_ONCE })
    }
    // budget.parallel: how many helpers may work at once in this run (the owner's choice in the tab's setup, up to the
    // host's top, PARALLEL_MAX), without widening the manifest. Nothing else of the budget can be set here.
    let wantParallel: number | undefined
    if (p.budget !== undefined) {
      const b = p.budget
      if (!b || typeof b !== 'object' || Array.isArray(b)) return err(RPC.invalidParams, 'budget must be an object: { parallel: the number of helpers working at once }.')
      const bad = Object.keys(b).find((k) => k !== 'parallel')
      if (bad) return err(RPC.invalidParams, `"${bad.slice(0, 40)}" isn’t a run budget field; only parallel (helpers working at once) can be set when a run starts.`)
      const v = (b as Record<string, unknown>).parallel
      if (v !== undefined) {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return err(RPC.invalidParams, 'budget.parallel must be a whole number of 1 or more.')
        if (v > PARALLEL_MAX) return err(RPC.invalidParams, `This build runs at most ${PARALLEL_MAX} helpers at once; ${v} is too many. Nothing was started.`, { reason: 'parallel-max', max: PARALLEL_MAX })
        if (!t.abilities?.agents) return err(RPC.invalidParams, 'budget.parallel is for helpers; this tab doesn’t declare the agents ability.')
        wantParallel = v
      }
    }
    if (!ctx.gesture && !byAgent) return err(ABILITY_RPC.needsClick, 'A run starts only from the owner’s real click on the tab’s Go button (call evani.run.start() in its click handler), or from an agent’s action.')
    const list = p.accounts === undefined ? [] : p.accounts
    if (!Array.isArray(list) || list.length > MAX_RUN_ACCOUNTS || list.some((a) => typeof a !== 'string' || !a.trim() || a.length > 80))
      return err(RPC.invalidParams, `accounts must be a list of up to ${MAX_RUN_ACCOUNTS} account names from evani.accounts.list() (or "auto"), or left out for Evani.App’s pick in the Claude bundle.`)
    const all = deps.accounts()
    const ids = ['auto']
    const names: string[] = []
    for (const raw of list as string[]) {
      const name = raw.trim()
      if (name.toLowerCase() === 'auto') continue
      const a = all.find((x) => x.name.toLowerCase() === name.toLowerCase()) ?? all.find((x) => x.id === name)
      if (!a) return err(RPC.invalidParams, `There is no account called "${name.slice(0, 80)}". The accounts: ${all.map((x) => x.name).join(', ') || 'none'} (or "auto").`)
      if (a.provider === 'own') return err(RPC.notAllowed, `${a.name} is a model of your own; a tab’s run can use Claude, OpenAI or credit accounts only.`)
      // TOOL-30: a core Go tab's run never takes a paid account from the Go alone: its first use asks on the card.
      if (free(t) && a.provider === 'credit') continue
      if (!ids.includes(a.id)) {
        ids.push(a.id)
        names.push(a.name)
      }
    }
    const s = read()
    const k = runKey(t.id, ctx.projectId)
    // An agent's Go (see TOOL-26): the ids in ownerGo[k], all of them when p.accounts is missing, else the overlap; the
    // rest go to leftOut (runGate's account card covers a start that uses one). ownerGo is written by the owner's click only.
    const leftOut: string[] = []
    let reused: { at: number } | null = null
    if (byAgent) {
      const last = s.ownerGo?.[k]
      const mine = (last?.accounts ?? []).filter((id) => all.some((a) => a.id === id && a.provider !== 'own'))
      const pick = p.accounts === undefined ? mine : ids.filter((id) => id !== 'auto' && mine.includes(id))
      for (const id of ids) if (id !== 'auto' && !pick.includes(id)) leftOut.push(all.find((a) => a.id === id)?.name ?? id)
      ids.splice(1, ids.length, ...pick)
      names.splice(0, names.length, ...pick.map((id) => all.find((a) => a.id === id)!.name))
      if (pick.length && last) reused = { at: last.at }
      // Helpers at once: exactly the owner's last choice (or the manifest's own, when he set none), never more.
      const top = last?.parallel ?? t.abilities?.agents?.budget.parallel
      if (wantParallel !== undefined && top !== undefined && wantParallel > top)
        return err(RPC.notAllowed, `The owner’s last Go chose ${top} helper${top === 1 ? '' : 's'} at once; an agent’s Go can’t use more (${wantParallel}). Ask for ${top} or fewer.`, { reason: 'parallel-owner', max: top })
      if (wantParallel === undefined && last?.parallel !== undefined) wantParallel = last.parallel
    } else s.ownerGo = { ...(s.ownerGo ?? {}), [k]: { accounts: ids.filter((id) => id !== 'auto'), at: deps.now(), ...(wantParallel !== undefined ? { parallel: wantParallel } : {}) } }
    const covers = (['agents', 'images'] as const).filter((k) => !!t.abilities?.[k])
    const budget = { ...(t.abilities?.agents ? { agents: { ...t.abilities.agents.budget } } : {}), ...(t.abilities?.images ? { images: { ...t.abilities.images.budget } } : {}) }
    // Only this run's limit changes; helpers already working are not touched, and the manifest stays as it is.
    if (wantParallel !== undefined && budget.agents) budget.agents.parallel = wantParallel
    const prev = s.runs?.[k]
    if (prev && deps.now() < prev.until) audit({ tab: t.id, project: ctx.projectId, ability: 'run', call: 'run-end', run: prev.id, why: 'a new Go' })
    if (prev) endAsks(t.id, ctx.projectId)
    const now = deps.now()
    const run: RunGrant = { id: `run-${crypto.randomBytes(6).toString('hex')}`, key: keyOf(t), abilities: snap(t.abilities), tabId: t.id, projectId: ctx.projectId, at: now, until: now + runMinutes(t) * 60_000, by: byAgent ? 'agent' : 'owner-click', ...(byAgent ? { agent: byAgent } : {}), covers, accounts: ids, budget, ...(wantParallel !== undefined && budget.agents ? { parallelSet: wantParallel } : {}), used: { agents: 0, turns: 0, usd: 0, images: 0 } }
    s.runs = { ...(s.runs ?? {}), [k]: run }
    write()
    // The grant itself, in the log: who, when, what it covers, its budget and accounts.
    Object.assign(entry, {
      run: run.id,
      by: byAgent ? `agent ${byAgent} (its action in this project)` : 'owner click on Go',
      covers,
      budget,
      accounts: names.length ? names : ['auto'],
      until: new Date(run.until).toISOString(),
      ...(reused ? { reused: `the owner’s last Go (${new Date(reused.at).toISOString()})` } : {}),
      ...(leftOut.length ? { leftOut } : {})
    })
    deps.changed?.(t.id)
    return ok({ run: run.id, at: run.at, until: run.until, covers, accounts: names.length ? names : ['auto'], budget, ...(reused ? { reused: true } : {}), ...(leftOut.length ? { leftOut } : {}) })
  }

  function runEnd(ctx: Ctx, t: AbilityTab, entry: Record<string, unknown>): Reply {
    const s = read()
    const k = runKey(t.id, ctx.projectId)
    const r = s.runs?.[k]
    if (r) {
      delete s.runs![k]
      write()
      entry.run = r.id
      // A card still open for this run is closed: the calls waiting on it get "the run ended", not a No.
      endAsks(t.id, ctx.projectId)
      deps.changed?.(t.id)
      settleHelpers(ctx.projectId)
    }
    return ok({ ended: !!r })
  }

  // The owner's card: one at a time per tab and ability (calls that need it meanwhile wait for the same answer).
  // No timeout on this card (see TOOL-26): the answer is yes, no, or ended (the run or the tab's permission went away).
  function askOwner(projectId: string, t: AbilityTab, why: AbilityAsk['why'], accounts: { name: string; openai: boolean; credit?: boolean }[], ability: 'agents' | 'images' = 'agents'): Promise<Answer> {
    const k = pkey(t.id, ability, projectId)
    const open = pending.get(k)
    const project = deps.projectName?.(projectId) ?? undefined
    if (open) return open.promise
    let words: ReturnType<typeof askCardWords>
    let reason: string
    if (ability === 'images') {
      const ab = t.abilities!.images!
      words = imageCardWords({ tabName: t.name, why, reason: ab.reason, budget: ab.budget, ...(project ? { project } : {}) })
      reason = ab.reason
    } else {
      const ab = t.abilities!.agents!
      words = askCardWords({ tabName: t.name, why, reason: ab.reason, ...(ab.workers ? { workers: ab.workers } : {}), accounts, budget: ab.budget, ...(project ? { project } : {}), ...(free(t) ? { spendOnly: true } : {}) })
      reason = ab.reason
    }
    const ask: AbilityAsk = { id: `ask-${crypto.randomBytes(8).toString('hex')}`, projectId, tabId: t.id, tabName: plainNote(t.name), ability, why, reason: plainNote(reason), at: deps.now(), ...words }
    let resolve!: (a: Answer) => void
    const promise = new Promise<Answer>((r) => {
      resolve = r
    })
    pending.set(k, { ask, promise, resolve })
    audit({ tab: t.id, project: projectId, ability, call: 'ask', why })
    deps.ask(ask)
    if (why === 'budget' || why === 'account') deps.notify?.(projectId, `The ${ask.tabName} tab is waiting for your OK: open the tab to answer.`)
    deps.changed?.(t.id)
    return promise
  }

  function settle(key: string, askId: string, answer: Answer, by: 'owner' | 'revoked' | 'run-ended'): boolean {
    const p = pending.get(key)
    if (!p || p.ask.id !== askId) return false
    pending.delete(key)
    audit({ tab: p.ask.tabId, project: p.ask.projectId, ability: p.ask.ability, call: 'answer', outcome: answer === 'yes' ? 'allowed' : answer === 'no' ? 'declined' : 'ended', by })
    deps.closeAsk?.(p.ask)
    p.resolve(answer)
    deps.changed?.(p.ask.tabId)
    return true
  }
  // The run (or the tab's permission) ended: its open cards close, and the calls waiting on them are told so.
  function endAsks(tabId: string, projectId: string): void {
    for (const [k, p] of [...pending]) if (p.ask.tabId === tabId && p.ask.projectId === projectId) settle(k, p.ask.id, 'ended', 'run-ended')
  }

  // ---- Helpers' records ----

  function view(a: AgentRec): Record<string, unknown> {
    // Threads already says it ended (its terminal event may still be a moment away): ended is what the tab reads here.
    const e = endedInThreads(a)
    const endedAt = e?.at ?? a.endedAt
    const note = e ? endNote(e.how) : a.note
    // Waiting on its own background job: its turn ended and the command it started still runs (it stays working).
    const bg = !e && (a.state === 'working' || a.state === 'starting') ? a.bg : undefined
    // Its last sign of life: its last message or step here, its Threads row's last move, or when it ended.
    const shownNote = bg ? plainNote(`Waiting on a background job${bg.what.length ? `: ${bg.what[0]}` : ''}`) : note
    const lastActivityAt = Math.max(a.lastActivityAt ?? 0, deps.lastMove?.(a.projectId, a.thread ?? a.id) ?? 0, endedAt ?? 0, a.startedAt)
    return {
      agentId: a.id,
      title: a.title,
      ...(a.role ? { role: a.role } : {}),
      worker: a.worker,
      ...(a.account ? { account: a.account } : {}),
      state: shownAgentState(e ? e.how : a.state),
      startedAt: a.startedAt,
      ...(endedAt ? { endedAt } : {}),
      turns: a.turns,
      lastActivityAt,
      steps: stepsOf(a),
      ...carriedFields(a),
      ...(e ? {} : toolFields(a)),
      ...(e ? {} : computerFields(a)),
      ...(bg ? { waitingOn: WAITING_ON_JOB, waitingSince: bg.since, jobs: bg.what.slice(0, MAX_JOBS_SHOWN) } : {}),
      ...(a.queued?.length ? { queued: a.queued.length } : {}),
      ...(shownNote ? { note: shownNote } : {}),
      ...(a.endCause ? { cause: a.endCause } : {}),
      ...(a.result ? { result: a.result } : {}),
      ...(a.parent ? { parent: { ...a.parent } } : {}),
      ...(a.continues ? { continues: a.continues } : {}),
      ...(a.replacedBy ? { replacedBy: a.replacedBy } : {})
    }
  }

  // The tool it runs now (the earliest still running) and when it last reported progress; none once its turn ended.
  function toolFields(a: AgentRec): Record<string, unknown> {
    if (a.state !== 'working' && a.state !== 'starting') return {}
    const t = running.get(a.id)?.[0]
    if (!t) return {}
    return { runningTool: { name: t.name, startedAt: t.startedAt }, ...(t.outputAt ? { toolOutputAt: t.outputAt } : {}) }
  }
  // Its heavy step's place in the computer queue (waiting, or its job running there), while it works; read only, never its command.
  function computerFields(a: AgentRec): Record<string, unknown> {
    if ((a.state !== 'working' && a.state !== 'starting') || !deps.computerQueue) return {}
    let q: AgentComputerQueue | null = null
    try { q = deps.computerQueue(a.projectId, a.thread ?? a.id) } catch { q = null }
    if (!q) return {}
    return { computer: q.state === 'waiting' ? { state: 'waiting', place: Math.max(0, Math.floor(q.place) || 0), since: q.since } : { state: 'running', since: q.since } }
  }
  // Forget what it runs (its turn ended, it stopped, a new turn began). True: a tool was showing, so the tab must be told.
  function clearTools(a: AgentRec): boolean {
    return running.delete(a.id)
  }

  // extra: fields for this one event only (notCurrent's currentRun / superseded record).
  function progress(a: AgentRec, force = false, extra: Record<string, unknown> = {}): void {
    const now = deps.now()
    if (!force && now - (lastNote.get(a.id) ?? 0) < NOTE_EVERY_MS) return
    lastNote.set(a.id, now)
    deps.emit(a.projectId, a.tabId, { agentId: a.id, type: 'progress', state: shownAgentState(a.state), ...toolFields(a),...(a.note ? { note: a.note } : {}), ...(a.role ? { role: a.role } : {}), ...(a.bg && (a.state === 'working' || a.state === 'starting') ? { waitingOn: WAITING_ON_JOB } : {}), lastActivityAt: a.lastActivityAt ?? now, steps: stepsOf(a), ...(a.carriedOn ? { carriedBy: a.carriedOn.by } : {}), ...extra, at: now })
  }

  // ---- Carried on: one helper to the tab, whoever carries its thread on (src/shared/carriedOn.ts) ----
  // The tab keeps the id it started. A fresh worker that carries the helper's thread on (the tab's own wake, a memory
  // hand-over, a usage-limit move, a restart pick-up, the orchestrator's carry-on) is linked in Threads (its `continues`, or
  // the old run's `carriedOnBy`); the record follows that link here, in linkCarrier only, so its messages, progress, end,
  // lastActivityAt and steps come to the tab under its id, agents.send reaches the worker that runs, and agents.stop stops
  // that worker. Before (11 Nov 2026, Evani.commons columns 68 and 76) only the wake's own answer linked one: a carrier any
  // other path started was never heard, so the tab saw silence on the old id and its watchdog stopped the working carrier.

  // Tool steps, all turns: the ones seen here, or (a carrier whose messages don't pass through here) its steps before the
  // carry-on plus the carrier's own Threads count.
  const stepsOf = (a: AgentRec): number => Math.max(a.steps ?? 0, a.carriedOn && a.thread ? a.carriedOn.base + (deps.runSteps?.(a.projectId, a.thread) ?? 0) : 0)
  const carriedFields = (a: AgentRec): Record<string, unknown> =>
    a.carriedOn && a.thread ? { carriedBy: a.thread, carriedOn: { by: a.thread, from: a.carriedOn.from, at: a.carriedOn.at, ...(a.carriedOn.title ? { title: a.carriedOn.title } : {}) } } : {}

  // The one place a tab's helper record takes a new carrier. live: the carrier is at work, so the helper is working again
  // (a new turn: its end is the tab's next result) even if the old run's hand-over end was already reported.
  function linkCarrier(a: AgentRec, runId: string, how: 'wake' | 'threads', o: { title?: string; live?: boolean } = {}): boolean {
    const from = a.thread ?? a.id
    if (from === runId || runId === a.id) return false
    const s = read()
    a.thread = runId
    a.carriedOn = { by: runId, from, at: deps.now(), how, ...(o.title ? { title: plainNote(o.title).slice(0, 120) } : {}), base: a.steps ?? 0 }
    s.carried = { ...(s.carried ?? {}), [runId]: a.id }
    if (o.live && a.state !== 'working' && a.state !== 'starting' && a.state !== 'stopped') {
      a.state = 'working'
      a.activeAt = Math.max(deps.now(), turnKey(a) + 1)
      a.wokenAt = a.activeAt
      delete a.endedAt
      delete a.endCause
    }
    if (how === 'threads') {
      a.note = 'Carried on by a fresh worker'
      a.lastActivityAt = Math.max(a.lastActivityAt ?? 0, deps.lastMove?.(a.projectId, runId) ?? 0)
    }
    write()
    audit({ tab: a.tabId, project: a.projectId, ability: 'agents', call: 'carried-on', agent: a.id, by: runId, from, how })
    try {
      deps.syncHelper?.(a.projectId, runId, a.tabId, false)
    } catch {
      // best effort
    }
    if (how === 'threads') {
      progress(a, true)
      deps.changed?.(a.tabId)
    }
    return true
  }

  // Follow the helper's Threads chain on to the worker that carries it now, if another one does. Never for a helper the tab
  // replaced or stopped (its thread goes on in the replacement, or not at all), and never onto another record of the tab's.
  function followCarrier(a: AgentRec): boolean {
    if (!deps.carrierNow || a.replacedBy || a.state === 'stopped') return false
    let c: ReturnType<NonNullable<TabAbilitiesDeps['carrierNow']>>
    try {
      c = deps.carrierNow(a.projectId, a.thread ?? a.id)
    } catch {
      return false
    }
    if (!c || c.id === (a.thread ?? a.id)) return false
    const s = read()
    if ((s.agents[c.id] && c.id !== a.id) || claimed.has(c.id) || (s.carried?.[c.id] && s.carried[c.id] !== a.id)) return false
    return linkCarrier(a, c.id, 'threads', { title: c.title, live: c.live })
  }

  // A carrier whose messages don't pass through here (one the orchestrator started in its own session) still moves in Threads:
  // its last move reaches the tab as progress under the helper's id (throttled like any note).
  function pulseCarrier(a: AgentRec): void {
    if (!a.carriedOn || !a.thread || (a.state !== 'working' && a.state !== 'starting')) return
    const moved = deps.lastMove?.(a.projectId, a.thread) ?? 0
    if (moved <= (a.lastActivityAt ?? 0)) return
    a.lastActivityAt = moved
    write()
    progress(a)
  }

  const mine = (tabId: string, projectId: string, id: unknown): AgentRec | null => {
    const a = typeof id === 'string' ? read().agents[id] : undefined
    if (!a || a.tabId !== tabId || a.projectId !== projectId) return null
    syncWithThreads(a, true)
    return a
  }

  const USAGE_END_NOTE = 'Its turn was refused for a Claude usage limit before it finished; nothing of it counts. It carries on once an account in the Claude bundle has room.'
  const endNote = (how: 'done' | 'failed' | 'stopped') => (how === 'done' ? 'Finished its turn' : how === 'failed' ? 'Its turn failed' : 'Stopped')
  // The turn a terminal event belongs to: a wake starts the next one.
  const turnKey = (a: AgentRec): number => a.activeAt ?? a.startedAt
  // A Threads end older than this belongs to an earlier turn (the helper was woken since). A helper never woken has no
  // floor: its run row can be made just before the tab's record, and a restart-interrupted row ends at its start.
  const turnFloor = (a: AgentRec): number => a.wokenAt ?? ((a.activeAt ?? a.startedAt) - a.startedAt > 5000 ? (a.activeAt ?? 0) : 0)

  // What Threads says now, for a helper the tab thinks is still going: ended since its last wake (its turn's end,
  // Threads' Stop, a failure, a restart that ended it, an archive) means it is done, stopped or failed. Read only.
  function endedInThreads(a: AgentRec): { how: 'done' | 'failed' | 'stopped'; at: number } | null {
    if (a.state !== 'working' && a.state !== 'starting') return null
    const r = deps.runState?.(a.projectId, a.thread ?? a.id)
    if (!r || !r.ended || r.at < turnFloor(a)) return null
    return { how: r.how, at: r.at }
  }

  // ---- The one terminal event ----

  // A helper's turn ended, however it ended (its own end, Stop, a kill, a close, a restart, an archive, a start that never
  // happened): its record shows it ended (which also frees its place in the run's parallel count), the tab gets ONE
  // `result` event for that turn (event.cause and event.reason say why), and it waits in the tab's outbox until a
  // page or background copy of the tab confirms it (replay). False: this turn's event was already sent.
  function endTurn(a: AgentRec, how: 'done' | 'failed' | 'stopped', cause: AgentEndCause, reason: string, o: { at?: number; text?: string } = {}): boolean {
    const key = turnKey(a)
    if (a.reported === key) return false
    a.reported = key
    a.turns++
    a.result = agentResult(a.turns, how, o.text ?? reason)
    a.state = how
    a.endedAt = o.at ?? deps.now()
    a.endCause = cause
    a.lastActivityAt = Math.max(a.lastActivityAt ?? 0, a.endedAt)
    clearTools(a)
    delete a.bg
    a.note = plainNote(cause === 'turn' ? endNote(how) : reason)
    noteWork(a.tabId, a.projectId) // its tab will act on the result: work in its run
    const event: Record<string, unknown> = {
      eventId: crypto.randomBytes(8).toString('hex'),
      agentId: a.id,
      type: 'result',
      state: a.state,
      ...(a.role ? { role: a.role } : {}),
      result: a.result,
      cause,
      reason: plainNote(reason),
      at: deps.now()
    }
    const s = read()
    const k = gkey(a.tabId, a.projectId)
    s.outbox = { ...(s.outbox ?? {}), [k]: [...(s.outbox?.[k] ?? []), { id: event.eventId as string, at: deps.now(), event }].slice(-MAX_TAB_EVENTS_KEPT) }
    write()
    audit({ tab: a.tabId, project: a.projectId, ability: 'agents', call: 'result', agent: a.id, how, cause, resultBytes: a.result.bytes, ...(a.result.cut ? { cut: true } : {}) })
    // Sent now; if no page of the tab (nor its background copy) is ready to take it, the window doesn't confirm it and it stays
    // in the outbox until one is (replay).
    deps.emit(a.projectId, a.tabId, event)
    deps.changed?.(a.tabId)
    settleQueued(a, how)
    return true
  }

  // Messages the tab sent while the helper waited on a background job (agents.send queued them): its turn ended, so they go
  // now as one wake. A stopped helper can't be woken: they are dropped with a note the tab reads in agents.status.
  function settleQueued(a: AgentRec, how: 'done' | 'failed' | 'stopped'): void {
    if (!a.queued?.length) return
    if (how === 'stopped') {
      const n = a.queued.length
      delete a.queued
      a.note = plainNote(`Stopped; ${n} queued message${n === 1 ? ' was' : 's were'} not delivered`)
      write()
      audit({ tab: a.tabId, project: a.projectId, ability: 'agents', call: 'queued-dropped', agent: a.id, messages: n })
      return
    }
    // After the worker path has finished closing the helper's session (it can't be woken a moment earlier).
    later(() => void flushQueued(a.id), QUEUE_FLUSH_DELAY_MS)
  }

  const later = (fn: () => void, ms: number): void => {
    if (deps.later) return deps.later(fn, ms)
    const t = setTimeout(fn, ms)
    t.unref?.()
  }

  async function flushQueued(id: string, attempt = 0): Promise<void> {
    const a = read().agents[id]
    if (!a?.queued?.length || a.state === 'working' || a.state === 'starting') return
    const t = tabNow(a.tabId)
    const queued = a.queued
    delete a.queued
    write()
    const fail = (why: string): void => {
      audit({ tab: a.tabId, project: a.projectId, ability: 'agents', call: 'queued-failed', agent: a.id, messages: queued.length, why: why.slice(0, 200) })
      a.note = plainNote(`${queued.length} queued message${queued.length === 1 ? ' was' : 's were'} not delivered: ${why}`)
      write()
      deps.emit(a.projectId, a.tabId, { agentId: a.id, type: 'progress', state: shownAgentState(a.state), note: a.note, queuedFailed: queued.length, at: deps.now() })
      deps.changed?.(a.tabId)
    }
    if (!t) return fail('the tab is no longer here')
    if (a.state === 'stopped') return fail('the helper was stopped')
    const text = queued.map((m) => m.text).join('\n\n---\n\n').slice(0, MAX_MESSAGE)
    const entry: Record<string, unknown> = { tab: t.id, project: a.projectId, ability: 'agents', call: 'agents/send', queued: queued.length, agent: a.id }
    const r = await wake({ projectId: a.projectId, tabId: t.id }, t, a, text, entry).catch((e) => err(RPC.internal, plain(e)))
    if ('error' in r) {
      // Still shown as working in Threads for a moment: the messages wait and go again shortly.
      if (r.error.code === ABILITY_RPC.busy && attempt < QUEUE_FLUSH_TRIES) {
        const b = read().agents[id]
        if (b) {
          b.queued = [...queued, ...(b.queued ?? [])].slice(0, MAX_QUEUED_MESSAGES)
          write()
          later(() => void flushQueued(id, attempt + 1), QUEUE_FLUSH_RETRY_MS)
          return
        }
      }
      audit({ ...entry, outcome: 'refused', code: r.error.code, why: r.error.message.slice(0, 200) })
      return fail(r.error.message)
    }
    audit({ ...entry, outcome: 'ok' })
  }

  // The window confirmed it gave the event to the tab's frame.
  function delivered(eventId: string): void {
    const s = read()
    let hit = false
    for (const k of Object.keys(s.outbox ?? {})) {
      const left = s.outbox![k].filter((e) => e.id !== eventId)
      if (left.length !== s.outbox![k].length) {
        hit = true
        if (left.length) s.outbox![k] = left
        else delete s.outbox![k]
      }
    }
    if (hit) write()
  }

  // A page of the tab (or its background copy) is ready for events: the ones it missed go out now (replayed: true).
  function replay(projectId: string, tabId: string): number {
    const s = read()
    const k = gkey(tabId, projectId)
    const cutoff = deps.now() - TAB_EVENT_KEPT_MS
    const list = (s.outbox?.[k] ?? []).filter((e) => e.at >= cutoff)
    if (s.outbox?.[k] && list.length !== s.outbox[k].length) {
      if (list.length) s.outbox[k] = list
      else delete s.outbox[k]
      write()
    }
    for (const e of list) deps.emit(projectId, tabId, { ...e.event, replayed: true })
    return list.length
  }

  // What Threads says about a helper the tab thinks is still going, turned into its terminal event when it ended.
  // grace: wait a few seconds first, so the worker path's own end (with the helper's real output) comes first.
  // startup: nothing in this window ran before, so any end counts (a restart-interrupted row ends at its start).
  function settleFromThreads(a: AgentRec, o: { grace: boolean; startup?: boolean }): boolean {
    // The worker carrying it on now first: the old run's hand-over end is not the helper's end.
    followCarrier(a)
    if (a.state !== 'working' && a.state !== 'starting') return false
    // A start that did begin is working, whatever the record kept (see provenAlive).
    if (a.state === 'starting' && provenAlive(a)) markWorking(a)
    const r = deps.runState?.(a.projectId, a.thread ?? a.id)
    if (r === undefined) return false
    const now = deps.now()
    if (r === null) {
      // No such row. Its row is made just after the tab claims it, so a start only now begun isn't gone yet.
      if (!o.startup && now - Math.max(a.startedAt, a.activeAt ?? 0) < NO_ROW_GRACE_MS) return false
      return a.state === 'starting'
        ? endTurn(a, 'failed', 'start-failed', 'Its start was cut off (Evani.App closed or restarted while it started), so it never ran.')
        : endTurn(a, 'failed', 'gone', 'Evani.App no longer has this helper’s thread.')
    }
    if (!r.ended) return false
    if (!o.startup && r.at < turnFloor(a)) return false
    const wait = r.how === 'done' ? (o.grace ? QUIET_DONE_MS : SETTLE_GRACE_MS) : o.grace ? SETTLE_GRACE_MS : 0
    if (!o.startup && wait && now - r.at < wait) return false
    if (r.how === 'done') return endTurn(a, 'done', 'quiet', 'Its turn ended; no report reached the tab.', { at: r.at })
    const cause: AgentEndCause = r.cause ?? (r.how === 'stopped' ? 'stopped' : 'failed')
    return endTurn(a, r.how, cause, r.why ?? (r.how === 'stopped' ? 'It was stopped.' : 'It failed before it reported back.'), { at: r.at })
  }
  const syncWithThreads = (a: AgentRec, force = false): boolean => settleFromThreads(a, { grace: !force })

  // ---- Is it live? (one author per column) ----
  // The 2026-11-19 Holy Hell case (Evani.commons columns 18 and 28): a helper's "starting" became "working" only in memory
  // (its first message), so a restart soon after its start read the saved "starting" back. Its engine ran on through the
  // restart, but agents.list said "starting, 0 turns" for minutes, the tab's dead-start rule (5 minutes) stopped it, and
  // its stop never reached the engine (taken back from the helper host a moment later): the tab started a second author
  // beside the first. So a start counts as working once there is proof it began (a step or message of its own, a step in
  // its Threads run, or its engine running now, in this window or on the helper host), and that is saved at once.
  function provenAlive(a: AgentRec): boolean {
    const run = a.thread ?? a.id
    if ((a.steps ?? 0) > 0 || (a.lastActivityAt ?? 0) > a.startedAt) return true
    try {
      if ((deps.runSteps?.(a.projectId, run) ?? 0) > 0) return true
    } catch {
      // unknown: the next look
    }
    try {
      return deps.engineLive?.(a.projectId, run) === true
    } catch {
      return false
    }
  }
  function markWorking(a: AgentRec): void {
    if (a.state !== 'starting') return
    a.state = 'working'
    write()
  }
  // Is this helper's engine still going, whatever the tab's record says? Its engine runs (this window, or the helper host
  // after a restart), or its Threads run (the one carrying it on now) has no end. A paused run is still the column's.
  function engineGoing(x: AgentRec): boolean {
    const run = x.thread ?? x.id
    try {
      if (deps.engineLive?.(x.projectId, run)) return true
    } catch {
      // the Threads row decides
    }
    let r: RunStateOf | null | undefined
    try {
      r = deps.runState?.(x.projectId, run)
    } catch {
      r = undefined
    }
    if (r === undefined) return (x.state === 'working' || x.state === 'starting') && !endedInThreads(x)
    // No row yet: a start only now begun (its row is made just after the claim).
    if (r === null) return x.state === 'starting' && deps.now() - Math.max(x.startedAt, x.activeAt ?? 0) < NO_ROW_GRACE_MS
    return !r.ended
  }
  // The tab's helpers of one role in one column (its parent row), in this project.
  const columnPeers = (tabId: string, projectId: string, key: string, role: string): AgentRec[] =>
    Object.values(read().agents).filter((x) => x.tabId === tabId && x.projectId === projectId && x.parent?.key === key && (x.role ?? '') === role)

  // A start for a column (spec.parent): never a second helper of the same role beside a live one (the owner's rule after
  // columns 18 and 28). The tab's own live one is the column's: the start gets it back (duplicate, as a repeated start
  // does), so the tab attaches to it. One the tab already stopped or replaced whose engine still runs is superseded first
  // (stopped again, its Threads run ended as stopped, so the take-back can't revive it); while it hasn't ended, nothing
  // starts (busy: the tab tries again). null: the start may go ahead.
  async function columnGuard(ctx: Ctx, t: AbilityTab, spec: AgentStartSpec, entry: Record<string, unknown>): Promise<Reply | null> {
    const key = spec.parent?.key
    if (!key) return null
    const role = spec.role ?? ''
    const peers = () => columnPeers(t.id, ctx.projectId, key, role).filter((x) => x.id !== spec.continues)
    const live = peers()
      .filter((x) => x.state !== 'stopped' && !x.replacedBy)
      .filter((x) => (syncWithThreads(x, true), x.state !== 'stopped' && engineGoing(x)))
      .sort((x, y) => x.startedAt - y.startedAt)
    if (live.length) {
      const a = live[0]
      entry.agent = a.id
      entry.duplicate = true
      entry.column = 'live'
      audit({ tab: t.id, project: ctx.projectId, ability: 'agents', call: 'column-live', agent: a.id, column: key.slice(0, 80), role })
      return ok({ agentId: a.id, state: shownAgentState(a.state), title: a.title, worker: a.worker, account: a.account ?? 'auto', duplicate: true, columnLive: true })
    }
    // The one a replacement names (continues) is superseded the same way when its engine still runs.
    const ghosts = columnPeers(t.id, ctx.projectId, key, role).filter((x) => (x.state === 'stopped' || !!x.replacedBy || x.id === spec.continues) && engineGoing(x))
    for (const g of ghosts) {
      await deps.stopAgent(ctx.projectId, g.thread ?? g.id).catch(() => {})
      audit({ tab: t.id, project: ctx.projectId, ability: 'agents', call: 'superseded', agent: g.id, run: g.thread ?? g.id, column: key.slice(0, 80), role })
    }
    const still = ghosts.filter((g) => engineGoing(g))
    if (still.length)
      return busy(
        `The column’s previous ${role || 'helper'} (${still[0].id}) is still being stopped, so nothing was started yet: a column has one ${role || 'helper'} at a time. Try again in a moment.`,
        { reason: 'helper-busy', agentId: still[0].id, retryAfterMs: BUSY_RETRY_AFTER_MS }
      )
    return null
  }

  // A tab's helper that is no longer the current one for its place (replaced, stopped, carried on by a newer run, or a
  // newer duplicate in a column an older live one holds): its actions on the tab (a round, a review) are refused, so only
  // the column's current run is counted. The tab hears which one is current (a progress note on that helper).
  // null: not one of this tab's helpers, or it is the current one.
  function notCurrent(tabId: string, projectId: string, who: string): string | null {
    const a = recOf(who, projectId)
    if (!a || a.tabId !== tabId || a.projectId !== projectId) return null
    let cur: AgentRec | undefined
    let why = ''
    if (a.replacedBy) {
      cur = a
      for (let n = 0; cur?.replacedBy && n < 20; n++) cur = read().agents[cur.replacedBy] ?? undefined
      why = 'the tab replaced you'
    } else if (a.state === 'stopped') {
      why = 'the tab stopped you'
      // For the record only: the column's live one of the same role (if any) is the current run the tab is told about.
      if (a.parent)
        cur = columnPeers(a.tabId, a.projectId, a.parent.key, a.role ?? '')
          .filter((x) => x.id !== a.id && x.state !== 'stopped' && !x.replacedBy && engineGoing(x))
          .sort((x, y) => x.startedAt - y.startedAt)[0]
    } else if ((a.thread ?? a.id) !== who) {
      cur = a
      why = `a newer run (${a.thread ?? a.id}) carries your work on`
    } else if (a.parent) {
      // Two live ones of a role in one column (neither stopped nor replaced): the OLDEST holds it, as columnGuard hands
      // back the oldest live one and the tab keeps the oldest (Holy Hell column 30, 2026-11-19: a second author started
      // beside a first that was still building; the first's round is the column's). The newer duplicate is refused.
      const older = columnPeers(a.tabId, a.projectId, a.parent.key, a.role ?? '')
        .filter((x) => x.id !== a.id && x.startedAt < a.startedAt && x.state !== 'stopped' && !x.replacedBy && engineGoing(x))
        .sort((x, y) => x.startedAt - y.startedAt)[0]
      if (older) {
        cur = older
        why = 'an older live one already holds your column'
      }
    }
    if (!why) return null
    const curRun = cur ? cur.thread ?? cur.id : ''
    audit({ tab: tabId, project: projectId, ability: 'agents', call: 'not-current', agent: a.id, run: who, current: curRun || null })
    // The record the tab keeps in the column's history (Evani.commons 1.5.101 runnote.js; older tabs ignore it): which run
    // is current, and which one it superseded. column: the parent key the tab started it under ("as-col<n>").
    const record = {
      currentRun: curRun || null,
      superseded: { run: who, agentId: a.id, by: curRun || null, why, role: a.role ?? '', column: a.parent?.key ?? null },
    }
    if (cur && cur.id !== a.id) {
      cur.note = plainNote(`Current ${cur.role ?? 'helper'} of this column: ${curRun}. A post from ${who} was refused (it is no longer current).`)
      write()
      progress(cur, true, record)
    } else if (cur) {
      // Carried on by a newer run of the same helper: the tab's id stays; the note says which run counts.
      deps.emit(a.projectId, a.tabId, { agentId: a.id, type: 'progress', state: shownAgentState(a.state), note: plainNote(`Current run: ${curRun}. A post from the older run ${who} was refused.`), ...record, at: deps.now() })
    } else {
      // Stopped with no live one in its column: the tab still records the refusal (no current run).
      deps.emit(a.projectId, a.tabId, { agentId: a.id, type: 'progress', state: shownAgentState(a.state), note: plainNote(`A post from ${who} was refused: ${why}.`), ...record, at: deps.now() })
    }
    return `Not accepted: you are no longer the current ${a.role ?? 'helper'} here (${why}${curRun && curRun !== who ? `; the current one is ${curRun}` : ''}), so this post was not counted. Take no more steps: end your turn now with one short line saying so.`
  }

  // Every helper the tab thinks is still going, against real Threads state: the ones that ended (closed, killed, stopped,
  // failed, interrupted by a restart, archived, removed, never started) get their terminal event. startup: Evani.App just
  // began, so what was working or starting before it closed has ended unless the helper host kept it running.
  function reconcile(o: { projectId?: string; startup?: boolean } = {}): number {
    let n = 0
    for (const a of Object.values(read().agents)) {
      if (o.projectId && a.projectId !== o.projectId) continue
      if (settleFromThreads(a, { grace: true, startup: o.startup })) n++
      else pulseCarrier(a)
    }
    settleHelpers(o.projectId)
    return n
  }

  // Can the tab still wake this helper? A helper started inside a run: while a run of the tab is open in that project (its
  // end settles it, even with an older grant). One started without a run: while the owner's Yes for the tab's helpers stands
  // or a run is open. A removed tab can't.
  function mayWake(a: AgentRec): boolean {
    const t = tabNow(a.tabId)
    if (!t) return deps.tabKnown?.(a.tabId) === true
    // A core Go tab can always wake its helpers: its next call opens its run again (standingRun, TOOL-30).
    if (free(t) && t.abilities?.run) return true
    if (runOpen(liveRun(t, a.projectId))) return true
    return !a.run && !!validGrant(t, a.projectId)
  }

  // Every helper's Threads run says whether its tab can still wake it (tabHelper.ts): idle between rounds while it can, done
  // once it can't (the tab's run ended, its permission was turned off, the tab was removed). Stopped and archived ones settle
  // by themselves. Cheap and idempotent: Threads is only touched when something differs.
  function settleHelpers(projectId?: string): void {
    if (!deps.syncHelper) return
    for (const a of Object.values(read().agents)) {
      if (projectId && a.projectId !== projectId) continue
      syncRound(a)
    }
  }
  const syncRound = (a: AgentRec): void => {
    try {
      const round = roundOf(a)
      deps.syncHelper?.(a.projectId, a.thread ?? a.id, a.tabId, round === 'over', round === 'stalled')
    } catch {
      // best effort: the next sweep tries again
    }
  }

  const busyRec = (x: AgentRec): boolean => (x.state === 'working' || x.state === 'starting') && !endedInThreads(x)
  // Its last move counts the end Threads shows now, before the tab's own record of the turn's end (endTurn) is written: a
  // helper whose long turn just ended is not "quiet for the stall time" for the seconds between the two (28 Nov 2026).
  const lastMoveOf = (x: AgentRec): number => Math.max(x.endedAt ?? 0, endedInThreads(x)?.at ?? 0, x.activeAt ?? 0, x.wokenAt ?? 0, x.startedAt)
  // A hand-in of this helper's is being checked (flow seat): its column is moving, whatever its turn did meanwhile.
  const handingIn = (x: AgentRec): boolean => {
    if (!deps.flowSeatHandingIn || !/^cc-[0-9]{1,9}$/.test(x.parent?.key ?? '')) return false
    try {
      return deps.flowSeatHandingIn(x.projectId, x.id) === true
    } catch {
      return false
    }
  }
  // Its column: the tab's helpers in this project under the same parent row (parent.key); helpers with no parent row share
  // one (a tab without columns runs one round at a time: its worker waits while its reviewer works).
  // Has the tab closed this helper's column (its board, read through deps.closedColumns)? Unknown is not closed.
  // A helper of Evani.commons' new flow: what the flow's own record says (24 Nov 2026, column 90). undefined: not such a
  // helper; null: not known yet (right after a restart, before the flow's ledger is open: asking opens it), which is never
  // read as stalled (24 Nov 2026: 21 "its tab needs a look" alarms for finished column helpers after Restart & update).
  const flowSeatOf = (a: AgentRec): boolean | null | undefined => {
    if (!/^cc-[0-9]{1,9}$/.test(a.parent?.key ?? '') || !deps.flowSeatClosed) return undefined
    try {
      const v = deps.flowSeatClosed(a.projectId, a.id)
      return v === true || v === false ? v : null
    } catch {
      return null
    }
  }
  const columnClosedFor = (a: AgentRec): boolean => {
    const f = flowSeatOf(a)
    if (f !== undefined) return f === true
    const id = columnIdOfKey(a.parent?.key)
    if (!id || !deps.closedColumns) return false
    try {
      return deps.closedColumns(a.tabId, a.projectId)?.has(id) === true
    } catch {
      return false
    }
  }
  const columnOf = (a: AgentRec): AgentRec[] =>
    Object.values(read().agents).filter((x) => x.tabId === a.tabId && x.projectId === a.projectId && x.parent?.key === a.parent?.key && !x.replacedBy && x.state !== 'stopped')

  // Is this helper's round open, stalled or over? The tab sends no "column finished" signal (Evani.commons leaves idle helpers
  // idle to reuse them and ends its run only when every column is done), so it is read from the facts:
  //   over     nothing will wake it: its tab can't (mayWake), it was replaced or stopped, a newer run opened and the tab hasn't
  //            used it since, or a one-off job with no run (a pack's auto-send) has been quiet for the stall time.
  //   open     its column runs: a helper of it works or starts, a message waits for it, it moved within the stall time, or the
  //            run's places are all taken (it waits for a free one, not stalled).
  //   stalled  its column is in the open run, but nothing of it has run or moved for the stall time (threadHelp.ts STALL_MS).
  //   A column the tab's own board shows closed (goal reached, max rounds, stopped: columnClosed) is over once nothing of this
  //   helper runs or waits: the tab finished it, so it never reads stalled (Holy Hell, 19 Nov 2026: nine "its round is still
  //   open" alarms in a minute for columns at max rounds, and their helpers in Pending action). Woken again later (a closing
  //   step, Run again), it is open while it works.
  function roundOf(a: AgentRec): 'open' | 'stalled' | 'over' {
    if (a.replacedBy || a.state === 'stopped' || !mayWake(a)) return 'over'
    if (busyRec(a) || a.queued?.length) return 'open'
    // Its hand-in is being checked: the helper was told to end its turn meanwhile. Open until the outcome is known: the proof
    // lands (the seat closes: over), or the hand-in is refused (nothing is checked any more: the stall clock decides).
    if (handingIn(a)) return 'open'
    const now = deps.now()
    // A new-flow helper the flow cannot speak for yet: never stalled (quiet for the stall time: over, as with no open run).
    if (flowSeatOf(a) === null) return now - lastMoveOf(a) >= STALL_MS ? 'over' : 'open'
    if (columnClosedFor(a)) return 'over'
    const t = tabNow(a.tabId)
    const live = t ? liveRun(t, a.projectId) : null
    if (!runOpen(live)) return now - lastMoveOf(a) >= STALL_MS ? 'over' : 'open'
    if (a.run !== live.id && Math.max(a.startedAt, a.activeAt ?? 0, a.wokenAt ?? 0) < live.at) return 'over'
    const col = columnOf(a)
    if (col.some((x) => busyRec(x) || !!x.queued?.length || handingIn(x))) return 'open'
    if (now - Math.max(...col.map(lastMoveOf)) < STALL_MS) return 'open'
    const parallel = live.budget.agents?.parallel
    if (parallel && workingNow(a.tabId).filter((x) => x.projectId === a.projectId).length >= parallel) return 'open'
    return 'stalled'
  }

  // ---- The calls ----

  // One start per request: the same requestId in this tab and project (any time it is on record), or the same task while
  // it is still starting or working, gets that helper back; calls that come while one is being started (waiting on the
  // same card, a retry) wait for it and get the same helper. Nothing is counted twice.
  async function start(ctx: Ctx, t: AbilityTab, p: Record<string, unknown>, entry: Record<string, unknown>): Promise<Reply> {
    if (ctx.runId && !agentInRun(ctx, t)) return err(RPC.notAllowed, ctx.agent && !ctx.agent.own ? 'An agent’s action starts helpers only inside a run: call evani.run.start() first (the tab’s Go).' : `A helper this tab started can’t start a run or helpers through it (no chains), and a read can’t either. Start them from the tab’s own page.`)
    const read1 = readStartSpec(p)
    if (!read1.ok) return err(RPC.invalidParams, read1.error)
    const spec = read1.spec
    // The built-in Evani.commons's briefs point at docs/ASSET_STUDIO_GUIDE.md in the project; where the project has none they
    // point at Evani.App's own copy instead (a helper reads that, never a missing file).
    if (t.id === COMMONS_TAB_ID && spec.brief.includes(ASSET_STUDIO_GUIDE_REL)) {
      const root = deps.projectRoot?.(ctx.projectId)
      if (root && !projectHasGuide(root)) spec.brief = pointBriefAtGuide(spec.brief, root, ensureGuideCopy(deps.dataDir, deps.guideRoots?.() ?? []), false)
    }
    // A replacement (continues): only for a helper this tab started in this project, and not while it still works. It
    // keeps that helper's column unless it names its own.
    if (spec.continues) {
      let old = mine(t.id, ctx.projectId, spec.continues)
      if (!old) return err(RPC.invalidParams, 'continues names a helper this tab didn’t start in this project (evani.agents.list shows them). Nothing was started.', { reason: CONTINUES_UNKNOWN })
      // Already carried on by a later helper of this tab (CT-R1): the new one carries on the helper that holds the work
      // now, never a second copy of the old one beside it (src/shared/carriedOn.ts).
      for (let n = 0; old.replacedBy && n < 20; n++) {
        const next = mine(t.id, ctx.projectId, old.replacedBy)
        if (!next || next.id === old.id) break
        old = next
      }
      spec.continues = old.id
      if (old.state === 'working' || old.state === 'starting') return busy(`That helper (“${old.title}”) is still working: stop it first (evani.agents.stop), or wake it with agents.send.`, { reason: 'helper-busy', agentId: old.id, retryAfterMs: BUSY_RETRY_AFTER_MS })
      // Another worker already carries its thread on now (the orchestrator's carry-on, or a run linked onto it): never a
      // second author beside it (10 Nov 2026, Evani.Dev columns 68, 69, 71). Busy, not invalid: a tab retries this later.
      const carrier = deps.liveCarrier?.(ctx.projectId, old.thread ?? old.id)
      if (carrier) return busy(`That helper (“${old.title}”) is already carried on by ${carrier.id} (“${carrier.title}”), which is still at work: nothing was started. Its result goes to whoever started it; try again once it has ended.`, { reason: 'helper-busy', agentId: old.id, carrier: carrier.id, retryAfterMs: BUSY_RETRY_AFTER_MS })
      if (!spec.parent && old.parent) spec.parent = { ...old.parent }
    }
    if (!spec.parent) return startSpec(ctx, t, spec, entry)
    // A column's helper: one start at a time per column and role, so two starts at once can't both find it free (columnGuard).
    const lane = `${gkey(t.id, ctx.projectId)}#col:${spec.parent.key}#${spec.role ?? ''}`
    const before = starting.get(lane)
    if (before) await before.catch(() => null)
    const once = startSpec(ctx, t, spec, entry, true)
    starting.set(lane, once)
    try {
      return await once
    } finally {
      if (starting.get(lane) === once) starting.delete(lane)
    }
  }

  async function startSpec(ctx: Ctx, t: AbilityTab, spec: AgentStartSpec, entry: Record<string, unknown>, column = false): Promise<Reply> {
    const specKey = crypto.createHash('sha256').update([spec.title, spec.brief, spec.worker ?? '', (spec.account ?? 'auto').toLowerCase(), spec.role ?? '', ...(spec.parent ? [`parent:${spec.parent.key}`] : []), ...(spec.continues ? [`continues:${spec.continues}`] : [])].join('\0')).digest('hex').slice(0, 24)
    const k = `${gkey(t.id, ctx.projectId)}#${spec.requestId ? `req:${spec.requestId}` : `task:${specKey}`}`
    const again = Object.values(read().agents).find(
      (a) => a.tabId === t.id && a.projectId === ctx.projectId && (spec.requestId ? a.requestId === spec.requestId : a.specKey === specKey && (a.state === 'starting' || a.state === 'working') && !endedInThreads(a))
    )
    if (again) {
      entry.agent = again.id
      entry.duplicate = true
      return ok({ agentId: again.id, state: shownAgentState(again.state), title: again.title, worker: again.worker, account: again.account ?? 'auto', duplicate: true })
    }
    // Never a second author (or reviewer) beside a live one in the same column.
    if (column) {
      const held = await columnGuard(ctx, t, spec, entry)
      if (held) return held
    }
    // One helper per kind in this tab and project (its reviewer, across Go and restarts): starts for it wait their turn.
    const hk = helperKeyOf(spec)
    if (hk) {
      const lane = `${gkey(t.id, ctx.projectId)}#helper:${hk}`
      const before = starting.get(lane)
      if (before) await before.catch(() => null)
      const once = startKept(ctx, t, spec, specKey, hk, entry)
      starting.set(lane, once)
      try {
        return await once
      } finally {
        if (starting.get(lane) === once) starting.delete(lane)
      }
    }
    const open = starting.get(k)
    if (open) {
      entry.duplicate = true
      const r = await open
      if ('result' in r) entry.agent = (r.result as { agentId?: string })?.agentId
      return 'result' in r ? ok({ ...(r.result as object), duplicate: true }) : r
    }
    const once = startNow(ctx, t, spec, specKey, entry)
    starting.set(k, once)
    try {
      return await once
    } finally {
      starting.delete(k)
    }
  }

  // The helpers of one kind in this tab and project that aren't closed, newest first.
  const keptOf = (t: AbilityTab, projectId: string, hk: string): AgentRec[] =>
    Object.values(read().agents)
      .filter((a) => a.tabId === t.id && a.projectId === projectId && a.state !== 'stopped' && helperKeyOf(a) === hk)
      .sort((x, y) => y.startedAt - x.startedAt)

  // A start for a helper the tab keeps (helperKeyOf): its helper, woken with the new brief; a fresh one only when there is
  // none, it was set up differently (another worker or account) or it can't be woken. The others of that kind are closed.
  async function startKept(ctx: Ctx, t: AbilityTab, spec: AgentStartSpec, specKey: string, hk: string, entry: Record<string, unknown>): Promise<Reply> {
    const again = spec.requestId ? Object.values(read().agents).find((a) => a.tabId === t.id && a.projectId === ctx.projectId && a.requestId === spec.requestId) : undefined
    if (again) {
      entry.agent = again.id
      entry.duplicate = true
      return ok({ agentId: again.id, state: shownAgentState(again.state), title: again.title, worker: again.worker, account: again.account ?? 'auto', duplicate: true })
    }
    const kept = keptOf(t, ctx.projectId, hk)
    const keep = kept[0]
    // A replacement for a named helper starts fresh on that helper's thread (another of its kind is closed below).
    if (keep && (!spec.continues || keep.id === spec.continues)) {
      syncWithThreads(keep)
      const sameSetup = (!spec.worker || spec.worker === keep.worker) && (spec.account ?? 'auto').toLowerCase() === (keep.account ?? 'auto').toLowerCase()
      if (sameSetup && (keep.state === 'working' || keep.state === 'starting')) {
        entry.agent = keep.id
        return busy(`This tab’s ${keep.role ?? 'helper'} (“${keep.title}”) is still working on its last brief. Start it again when its result comes (evani.on("agent")): it stays one helper.`, { reason: 'helper-busy', agentId: keep.id, retryAfterMs: BUSY_RETRY_AFTER_MS })
      }
      if (sameSetup) {
        entry.agent = keep.id
        entry.reused = true
        const r = await wake(ctx, t, keep, `A new brief from the tab: ${spec.title}\n\n${spec.brief}`, entry)
        if ('result' in r) {
          const s = read()
          const b = s.agents[keep.id]
          if (b) {
            if (spec.requestId) b.requestId = spec.requestId
            b.specKey = specKey
            write()
          }
          closeOthers(kept.slice(1), keep.id)
          return ok({ agentId: keep.id, state: 'working', title: keep.title, worker: keep.worker, account: keep.account ?? 'auto', reused: true })
        }
        // The owner's card, a budget, a click or a pause: that answer as it is (a fresh start would go round it).
        if (r.error.code !== RPC.toolFailed) return r
        audit({ tab: t.id, project: ctx.projectId, ability: 'agents', call: 'wake-failed', agent: keep.id, why: r.error.message.slice(0, 300) })
      }
    }
    const r = await startNow(ctx, t, spec, specKey, entry)
    if ('result' in r) {
      const id = (r.result as { agentId?: string })?.agentId
      if (id) closeOthers(kept, id)
    }
    return r
  }

  // Close helpers a newer one of the same kind replaced: stopped here (never woken again) and ended truthfully in Threads.
  function closeOthers(others: readonly AgentRec[], by: string): void {
    for (const o of others) {
      if (o.id === by) continue
      const s = read()
      const a = s.agents[o.id]
      if (!a || a.state === 'stopped') continue
      followCarrier(a) // the worker that holds it now is the one closed
      const running = a.state === 'working' || a.state === 'starting'
      a.replacedBy = by
      if (!endTurn(a, 'stopped', 'replaced', 'Replaced by the tab’s newer helper of the same kind.')) {
        // Its turn's event is already out (it finished first): it just reads stopped from now on.
        a.state = 'stopped'
        a.endedAt = deps.now()
        a.note = 'Replaced by the tab’s newer helper of the same kind'
        write()
        progress(a, true)
      }
      audit({ tab: a.tabId, project: a.projectId, ability: 'agents', call: 'replaced', agent: a.id, by })
      deps.changed?.(a.tabId)
      void deps.closeAgent?.(a.projectId, a.thread ?? a.id, running, `The ${a.role ?? 'helper'} “${a.title}” was replaced by a newer one of the same kind (the tab keeps one per project)`).catch(() => {})
    }
  }

  // Duplicates already on record (from before one per kind): the newest of each kind stays (a working one, if any), the
  // rest are closed. Returns how many were closed.
  function closeDuplicates(): number {
    const groups = new Map<string, AgentRec[]>()
    for (const a of Object.values(read().agents)) {
      const hk = a.state === 'stopped' ? null : helperKeyOf(a)
      if (!hk) continue
      const g = `${a.tabId}@${a.projectId}#${hk}`
      groups.set(g, [...(groups.get(g) ?? []), a])
    }
    let n = 0
    for (const list of groups.values()) {
      if (list.length < 2) continue
      list.sort((x, y) => y.startedAt - x.startedAt)
      const keep = list.find((a) => a.state === 'working' || a.state === 'starting') ?? list[0]
      const others = list.filter((a) => a.id !== keep.id)
      n += others.length
      closeOthers(others, keep.id)
    }
    return n
  }

  async function startNow(ctx: Ctx, t: AbilityTab, spec: AgentStartSpec, specKey: string, entry: Record<string, unknown>): Promise<Reply> {
    const ab = t.abilities!.agents!
    const roster = deps.roster(ctx.projectId)
    const worker = spec.worker ?? ab.workers?.[0] ?? roster[0]
    if (!worker) return err(RPC.invalidParams, 'This project has no helper types to start.')
    if (ab.workers && !ab.workers.includes(worker)) return err(RPC.notAllowed, `"${worker}" isn’t in this tab’s abilities.agents.workers (${ab.workers.join(', ')}).`)
    const off = deps.workerOff?.(ctx.projectId, worker)
    if (off) return err(RPC.notAllowed, off)
    if (!roster.includes(worker)) return err(RPC.invalidParams, `There is no helper type "${worker}" in this project (it has ${roster.slice(0, 12).join(', ')}).`)
    let account: AccountChoice | undefined
    if (spec.account && spec.account.toLowerCase() !== 'auto') {
      const all = deps.accounts()
      account = all.find((a) => a.name.toLowerCase() === spec.account!.toLowerCase()) ?? all.find((a) => a.id === spec.account)
      if (!account) return err(RPC.invalidParams, `There is no account called "${spec.account}". The accounts: ${all.map((a) => a.name).join(', ') || 'none'} (or leave account out).`)
      if (account.provider === 'own') return err(RPC.notAllowed, `${account.name} is a model of your own; a tab can start helpers on Claude, OpenAI or credit accounts only.`)
      if (!account.usable) return err(RPC.invalidParams, `${account.name} isn’t signed in or can’t take helpers right now.`)
    }
    if ((spec.model || spec.effort) && account?.provider !== 'openai') return err(RPC.invalidParams, 'model and effort are only for a helper on an OpenAI account; a Claude helper’s worker name sets them.')
    entry.args = argsSummary({ title: spec.title, worker, account: account?.name ?? 'auto', role: spec.role, briefChars: spec.brief.length })
    const accountKey = account?.id ?? 'auto'
    // A run the owner started with his click on Go: no card, within its budget and accounts (runGate). A core Go tab
    // always has one (standingRun, TOOL-30).
    let run = standingRun(t, ctx.projectId)
    if (run) {
      const stop = await runGate(ctx, t, run, { agents: 1, turns: 1 }, 'agents', accountKey)
      if (stop) return stop
      run = liveRun(t, ctx.projectId)
      if (!run) return err(RPC.notApproved, 'The run ended meanwhile. Nothing was started.')
    }
    // The owner: a click and a card for the first start; a card again past the budget or for a new account.
    let g = run ? null : validGrant(t, ctx.projectId)
    const gk = gkey(t.id, ctx.projectId)
    const dk = pkey(t.id, 'agents', ctx.projectId)
    const before = read().grants[gk]
    let why: AbilityAsk['why'] | null = null
    if (run) why = null
    else if (!g) why = before ? 'changed' : 'first'
    else if (overBudget(g, { agents: 1, turns: 1 })) why = 'budget'
    else if (!g.accounts.includes(accountKey) && accountKey !== 'auto') why = 'account'
    if (why) {
      if ((why === 'first' || why === 'changed') && !ctx.gesture)
        return err(ABILITY_RPC.needsClick, 'Starting the first helper needs a real click on the tab (a Go button); then Evani.App asks the owner once.')
      const declinedAt = read().declined?.[dk] ?? 0
      if (!ctx.gesture && deps.now() - declinedAt < DECLINE_QUIET_MS) {
        const lim = g ? overBudget(g, { agents: 1, turns: 1 }) : null
        return overErr(`The owner said not now${g ? ` (${lim?.text ?? 'a new account'})` : ''}. Ask again from a click on the tab.`, lim, true)
      }
      const all = deps.accounts()
      const named = [...new Set([...(g?.accounts ?? []), accountKey])].filter((id) => id !== 'auto').map((id) => all.find((a) => a.id === id)).filter((a): a is AccountChoice => !!a)
      const askedAt = deps.now()
      const limAsked = why === 'budget' && g ? overBudget(g, { agents: 1, turns: 1 }) : null
      // The card stays open until the owner answers it (no timeout); this call waits meanwhile.
      const ans = await askOwner(ctx.projectId, t, why, named.map((a) => ({ name: a.name, openai: a.provider === 'openai', credit: a.provider === 'credit' })))
      if (ans === 'ended') return err(RPC.notApproved, 'The owner’s permission for this tab ended while he was asked. Nothing was started.')
      if (ans === 'no') {
        const s = read()
        s.declined = { ...(s.declined ?? {}), [dk]: deps.now() }
        write()
        const words = `The owner didn’t allow it${why === 'budget' ? ' (the budget is used up)' : ''}. Nothing was started.`
        return why === 'budget' ? overErr(words, limAsked, true) : err(RPC.notApproved, words)
      }
      const s = read()
      if (s.declined) delete s.declined[dk]
      const cur0 = s.grants[gk]?.projectId === ctx.projectId ? s.grants[gk] : undefined
      const cur = cur0 ? covered(cur0, t, clampGrant) : undefined
      // Another start waiting on the same card already recorded this Yes: it counts once.
      const meanwhile = cur && cur.at >= askedAt
      if ((why === 'account' || meanwhile) && cur) cur.accounts = [...new Set([...cur.accounts, accountKey])]
      else s.grants[gk] = { key: keyOf(t), abilities: snap(t.abilities), projectId: ctx.projectId, at: deps.now(), until: deps.now() + ab.budget.minutes * 60_000, budget: { ...ab.budget }, accounts: [...new Set(['auto', ...(why === 'budget' && cur ? cur.accounts : []), accountKey])], used: { agents: 0, turns: 0, usd: 0 } }
      write()
      audit({ tab: t.id, project: ctx.projectId, ability: 'agents', call: 'grant', why, budget: ab.budget })
      g = validGrant(t, ctx.projectId)
      if (!g) return err(RPC.notApproved, 'The tab changed while the owner was asked. Nothing was started; try again.')
    }
    const over = run ? runOver(run, { agents: 1, turns: 1 }) : overBudget(g!, { agents: 1, turns: 1 })
    if (over) return overErr(`Over its budget: ${over.text}. Nothing was started.`, over)
    const parallel = run ? run.budget.agents!.parallel : g!.budget.parallel
    // A packer (isPackerSpec) has one extra place of its own, outside budget.parallel: a send never waits for a column helper.
    const busyNow = workingNow(t.id)
    const nowWorking = busyNow.length
    // Evani.commons' packers: at most COMMONS_PACKERS_AT_ONCE at once (the owner's card, 2026-11-12; Bible REPO-22).
    if (free(t) && isPackerSpec(spec) && busyNow.filter(isPackerSpec).length >= COMMONS_PACKERS_AT_ONCE) return busy(`${COMMONS_PACKERS_AT_ONCE} of Evani.commons’ packers are already working (its limit at a time). Start this one when one has finished.`, { reason: 'packers', working: busyNow.filter(isPackerSpec).length, limit: COMMONS_PACKERS_AT_ONCE, retryAfterMs: BUSY_RETRY_AFTER_MS })
    if (!parallelRoom(nowWorking, busyNow.filter(isPackerSpec).length, parallel, isPackerSpec(spec))) return busy(`${parallel} of this tab’s helpers are already working (its limit at a time). Start this one when one has finished.`, { reason: 'parallel', working: nowWorking, limit: parallel, retryAfterMs: BUSY_RETRY_AFTER_MS })
    // Counted before it starts (a refusal gives it back), so two starts at once can't pass the limit together.
    const used = run ? run.used : g!.used
    used.agents++
    used.turns++
    if (run) entry.run = run.id
    write()
    let claimedId = ''
    // The helper it replaces: its Threads run now (a fresh helper may already carry it on).
    const old = spec.continues ? read().agents[spec.continues] : undefined
    const extra = { ...(spec.parent ? { parent: { ...spec.parent } } : {}), ...(old ? { continues: old.id } : {}) }
    const r = await deps
      .startAgent({
        projectId: ctx.projectId,
        tabId: t.id,
        tabName: t.name,
        spec: { ...spec, worker },
        ...(account ? { account } : {}),
        ...(spec.parent ? { parent: { ...spec.parent } } : {}),
        ...(old ? { continuesRun: old.thread ?? old.id } : {}),
        // OpenAI only when the owner allowed that account: named by the run his Go started, or on his card.
        openAiByOwner: account?.provider === 'openai' && (run ? run.accounts : g!.accounts).includes(account.id),
        // Money is spent only on an account the owner named (his card, or the setup of the Go he pressed).
        creditByOwner: account?.provider === 'credit' && (run ? run.accounts : g!.accounts).includes(account.id),
        claim: (runId) => {
          claimedId = runId
          claimed.set(runId, ctx.projectId)
          const s = read()
          s.agents[runId] = { id: runId, tabId: t.id, projectId: ctx.projectId, ...(run ? { run: run.id } : {}), title: spec.title, ...(spec.role ? { role: spec.role } : {}), worker, ...(account ? { account: account.name } : {}), startedAt: deps.now(), turns: 0, state: 'starting', activeAt: deps.now(), specKey, ...(account?.provider === 'credit' ? { credit: true } : {}), ...(spec.requestId ? { requestId: spec.requestId } : {}), ...(spec.key ? { key: spec.key } : {}), ...extra }
          write()
        }
      })
      .catch((e) => ({ ok: false as const, error: plain(e) }))
    if (!r.ok) {
      const s = read()
      const gg = run ? used : s.grants[gk]?.used
      if (gg) {
        gg.agents = Math.max(0, gg.agents - 1)
        gg.turns = Math.max(0, gg.turns - 1)
      }
      if (claimedId) delete s.agents[claimedId]
      claimed.delete(claimedId)
      write()
      deps.changed?.(t.id)
      // The thread it would carry on is paused (F-61): a wait, never a failed try. The tab asks again after retryAfterMs.
      if ('paused' in r && r.paused) return busy(`The helper didn’t start yet: ${plainNote(r.error).slice(0, 300) || 'its thread is paused'}`, { reason: 'paused', retryAfterMs: 'retryAfterMs' in r && typeof r.retryAfterMs === 'number' && r.retryAfterMs > 0 ? Math.round(r.retryAfterMs) : PAUSED_RETRY_AFTER_MS })
      // Held for room in the Claude bundle: not a failure. The tab tries again after retryAfterMs (or when a result
      // comes); Evani.App never hands a tab's start to the orchestrator as a "room again" to-do.
      if ('retryAfterMs' in r && typeof r.retryAfterMs === 'number' && r.retryAfterMs > 0)
        return busy(`The helper didn’t start yet: ${keepReset(plainNote(r.error), 300) || 'there is no room in the Claude bundle for it now'} Try again later; nothing was started.`, { reason: 'room', retryAfterMs: Math.round(r.retryAfterMs) })
      return err(RPC.toolFailed, `The helper didn’t start: ${plainNote(r.error).slice(0, 300) || 'no reason given'}`)
    }
    const s = read()
    let a = s.agents[r.agentId]
    if (!a) a = s.agents[r.agentId] = { id: r.agentId, tabId: t.id, projectId: ctx.projectId, ...(run ? { run: run.id } : {}), title: spec.title, ...(spec.role ? { role: spec.role } : {}), worker, ...(account ? { account: account.name } : {}), startedAt: deps.now(), turns: 0, state: 'starting', activeAt: deps.now(), specKey, ...(account?.provider === 'credit' ? { credit: true } : {}), ...(spec.requestId ? { requestId: spec.requestId } : {}), ...(spec.key ? { key: spec.key } : {}), ...extra }
    claimed.delete(r.agentId)
    // The helper it replaces is carried on by this one now: never woken again (that would fork its thread).
    const was = old ? s.agents[old.id] : undefined
    if (was && was.id !== r.agentId) {
      was.replacedBy = r.agentId
      if (was.state !== 'stopped') was.endedAt = was.endedAt ?? deps.now()
      was.state = 'stopped'
      was.note = 'Carried on by the tab’s replacement helper'
      audit({ tab: t.id, project: ctx.projectId, ability: 'agents', call: 'continued', agent: was.id, by: r.agentId })
    }
    noteWork(t.id, ctx.projectId)
    write()
    if (was && was.id !== r.agentId) progress(was, true)
    progress(a, true)
    deps.changed?.(t.id)
    entry.agent = r.agentId
    return ok({ agentId: r.agentId, state: shownAgentState(a.state), title: a.title, worker, account: account?.name ?? 'auto' })
  }

  async function send(ctx: Ctx, t: AbilityTab, p: Record<string, unknown>, entry: Record<string, unknown>): Promise<Reply> {
    const a = mine(t.id, ctx.projectId, p.agentId)
    if (!a) return err(RPC.invalidParams, 'That isn’t a helper this tab started in this project (evani.agents.list shows them).')
    const text = typeof p.text === 'string' ? p.text.trim() : ''
    if (!text || text.length > MAX_MESSAGE) return err(RPC.invalidParams, `text is needed: the message (up to ${MAX_MESSAGE} characters).`)
    entry.agent = a.id
    entry.args = argsSummary({ agentId: a.id, chars: text.length })
    if (a.state === 'stopped') return err(RPC.notAllowed, 'That helper was stopped; start a new one.')
    if (a.state === 'working' || a.state === 'starting') {
      // Its turn ended but a command it started in the background still runs: the message is kept and goes as its next wake
      // when its turn ends (settleQueued), instead of being refused.
      if (a.bg && a.state === 'working') {
        if (!mayWake(a)) return err(RPC.notApproved, 'The tab can’t wake this helper now (its run ended or its permission was turned off), so the message wasn’t queued.')
        const q = a.queued ?? []
        if (q.length >= MAX_QUEUED_MESSAGES) return busy(`${MAX_QUEUED_MESSAGES} messages are already waiting for this helper’s background job to finish. Send again when its result comes (evani.on("agent")).`, { reason: 'helper-busy', agentId: a.id, retryAfterMs: BUSY_RETRY_AFTER_MS })
        a.queued = [...q, { text, at: deps.now() }]
        entry.queued = a.queued.length
        write()
        deps.changed?.(t.id)
        return ok({ agentId: a.id, state: 'working', queued: true, queuedMessages: a.queued.length, waitingOn: WAITING_ON_JOB, jobs: a.bg.what.slice(0, MAX_JOBS_SHOWN), ...(a.thread ? { carriedBy: a.thread } : {}) })
      }
      return busy('It is working. Send again when its result comes (evani.on("agent")).', { reason: 'helper-busy', agentId: a.id, retryAfterMs: BUSY_RETRY_AFTER_MS })
    }
    return wake(ctx, t, a, text, entry)
  }

  // Wake one of the tab's helpers with a message (send, or a start for a helper it keeps), within its run or grant.
  async function wake(ctx: Ctx, t: AbilityTab, a: AgentRec, text: string, entry: Record<string, unknown>): Promise<Reply> {
    let run = standingRun(t, ctx.projectId)
    if (run && run.budget.agents) {
      const stop = await runGate(ctx, t, run, { turns: 1 }, 'agents')
      if (stop) return stop
      run = liveRun(t, ctx.projectId)
      if (!run) return err(RPC.notApproved, 'The run ended meanwhile. The helper wasn’t woken.')
      entry.run = run.id
    } else run = null
    let g = run ? null : validGrant(t, ctx.projectId)
    const gk = gkey(t.id, ctx.projectId)
    const dk = pkey(t.id, 'agents', ctx.projectId)
    const over = run ? null : g ? overBudget(g, { agents: 0, turns: 1 }) : null
    if (!run && (!g || over)) {
      if (!g && !ctx.gesture) return err(ABILITY_RPC.needsClick, 'Waking a helper after the tab changed needs a click on the tab; then Evani.App asks the owner once.')
      const declinedAt = read().declined?.[dk] ?? 0
      if (!ctx.gesture && deps.now() - declinedAt < DECLINE_QUIET_MS) return overErr(`The owner said not now (${over?.text ?? 'nothing is allowed yet'}). Ask again from a click on the tab.`, over, true)
      const askedAt = deps.now()
      const ans = await askOwner(ctx.projectId, t, g ? 'budget' : 'changed', [])
      if (ans === 'ended') return err(RPC.notApproved, 'The owner’s permission for this tab ended while he was asked. The helper wasn’t woken.')
      if (ans === 'no') {
        const s = read()
        s.declined = { ...(s.declined ?? {}), [dk]: deps.now() }
        write()
        return overErr('The owner didn’t allow more. The helper wasn’t woken.', over, true)
      }
      const s = read()
      if (s.declined) delete s.declined[dk]
      const prev0 = s.grants[gk]?.projectId === ctx.projectId ? s.grants[gk] : undefined
      const prev = prev0 ? covered(prev0, t, clampGrant) : undefined
      if (!(prev && prev.at >= askedAt)) s.grants[gk] = { key: keyOf(t), abilities: snap(t.abilities), projectId: ctx.projectId, at: deps.now(), until: deps.now() + t.abilities!.agents!.budget.minutes * 60_000, budget: { ...t.abilities!.agents!.budget }, accounts: prev?.accounts ?? ['auto'], used: { agents: 0, turns: 0, usd: 0 } }
      write()
      audit({ tab: t.id, project: ctx.projectId, ability: 'agents', call: 'grant', why: 'budget' })
      g = validGrant(t, ctx.projectId)
      if (!g) return err(RPC.notApproved, 'The tab changed while the owner was asked. Try again.')
    }
    const used = run ? run.used : g!.used
    used.turns++
    const was = { state: a.state, endedAt: a.endedAt, activeAt: a.activeAt, wokenAt: a.wokenAt, endCause: a.endCause }
    a.state = 'working'
    a.activeAt = Math.max(deps.now(), turnKey(a) + 1)
    a.wokenAt = a.activeAt
    delete a.endedAt
    delete a.endCause
    a.note = 'Woken with a message from the tab'
    write()
    // It is working again: its tab can wake it (tabHelper.ts), so it is never read as done in between.
    try {
      deps.syncHelper?.(ctx.projectId, a.thread ?? a.id, t.id, false)
    } catch {
      // best effort
    }
    const r = await deps.wakeAgent(ctx.projectId, a.thread ?? a.id, text, t.name).catch((e) => ({ ok: false as const, error: plain(e) }))
    if (!r.ok) {
      const s = read()
      used.turns = Math.max(0, used.turns - 1)
      const b = s.agents[a.id]
      if (b && b.state === 'working') {
        b.state = (r as { busy?: boolean }).busy ? 'working' : was.state
        if (was.endedAt && b.state !== 'working') b.endedAt = was.endedAt
        if (b.state !== 'working') {
          b.activeAt = was.activeAt
          if (was.wokenAt === undefined) delete b.wokenAt
          else b.wokenAt = was.wokenAt
          if (was.endCause) b.endCause = was.endCause
        }
        delete b.note
      }
      write()
      deps.changed?.(t.id)
      const woken = `It wasn’t woken: ${plainNote(r.error).slice(0, 300)}`
      // Its thread is paused (F-61): a wait, never a failed wake (the helper is back as it was, above).
      if ((r as { paused?: boolean }).paused) return busy(woken, { reason: 'paused', retryAfterMs: PAUSED_RETRY_AFTER_MS })
      return (r as { busy?: boolean }).busy ? busy(woken, { reason: 'helper-busy', agentId: a.id, retryAfterMs: BUSY_RETRY_AFTER_MS }) : err(RPC.toolFailed, woken)
    }
    // Its conversation couldn't be picked back up: a fresh helper carries it on. To the tab it is the same helper, woken.
    if (r.carriedBy && r.carriedBy !== (a.thread ?? a.id)) {
      const b = read().agents[a.id]
      if (b) linkCarrier(b, r.carriedBy, 'wake')
    }
    noteWork(t.id, ctx.projectId)
    write()
    progress(a, true)
    deps.changed?.(t.id)
    // carriedBy: the worker the message reached, when a fresh one carries the helper on (old tabs read agentId and state only).
    return ok({ agentId: a.id, state: 'working', ...(a.thread ? { carriedBy: a.thread } : {}) })
  }

  async function stop(ctx: Ctx, t: AbilityTab, p: Record<string, unknown>, entry: Record<string, unknown>): Promise<Reply> {
    const a = mine(t.id, ctx.projectId, p.agentId)
    if (!a) return err(RPC.invalidParams, 'That isn’t a helper this tab started in this project.')
    entry.agent = a.id
    const wasWorking = a.state === 'working' || a.state === 'starting'
    // Also one whose record says its turn ended while its engine still runs (a stop that never reached it before).
    if (wasWorking || engineGoing(a)) await deps.stopAgent(ctx.projectId, a.thread ?? a.id).catch(() => {})
    const b = read().agents[a.id]
    if (b && b.state !== 'stopped') {
      if (b.state === 'working' || b.state === 'starting') endTurn(b, 'stopped', 'stopped', 'The tab stopped it.')
      else {
        b.state = 'stopped'
        b.endedAt = b.endedAt ?? deps.now()
        write()
        progress(b, true)
      }
    }
    deps.changed?.(t.id)
    return ok({ agentId: a.id, state: 'stopped', ...(a.thread ? { carriedBy: a.thread } : {}) })
  }

  // evani.threads.open(agentId): the window switches to Threads and opens that helper's chat (CustomTabPage.tsx acts on
  // this answer only). Only a helper this tab started in this project, only from the owner's click in the visible tab
  // (never a hidden copy or an agent's action), no card: it opens a view, nothing more.
  function openThread(ctx: Ctx, t: AbilityTab, p: Record<string, unknown>, entry: Record<string, unknown>): Reply {
    if (ctx.runId) return err(RPC.notAllowed, 'Only the owner’s click on the tab opens a helper’s chat in Threads; an agent’s action or a read can’t.')
    const extra = Object.keys(p).find((k) => k !== 'agentId')
    if (extra) return err(RPC.invalidParams, `"${extra.slice(0, 40)}" isn’t a field here; use agentId.`)
    const a = mine(t.id, ctx.projectId, p.agentId)
    if (!a) return err(RPC.notAllowed, 'That isn’t a helper this tab started in this project, so the tab can’t open it (evani.agents.list shows its helpers).')
    entry.agent = a.id
    if (!ctx.gesture) return err(ABILITY_RPC.needsClick, 'Opening a helper’s chat needs the owner’s real click on the tab (call evani.threads.open in its click handler).')
    const run = a.thread ?? a.id
    if (deps.runState && deps.runState(ctx.projectId, run) === null) return err(RPC.invalidParams, 'That helper isn’t in Threads any more.')
    return ok({ opened: true, agentId: a.id, show: { agentId: run } })
  }

  // ---- evani.notify: a short notice from the tab to its own project's orchestrator (TOOL-26) ----

  const noticing = new Set<string>() // tab, project, id and text while the chat is being reached (the same notice in flight is one)
  const textHash = (text: string): string => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)

  // The id is sent once, unless its text changes; at most NOTICE_RATE.max per window; plain text only; marked as the tab's.
  // It is part of the agents ability (declared), so it needs no card and no click. Nothing is sent for a project that is gone.
  async function notify(ctx: Ctx, t: AbilityTab, p: Record<string, unknown>, entry: Record<string, unknown>): Promise<Reply> {
    const n = readNotice(p)
    if (!n.ok) return err(RPC.invalidParams, n.error)
    entry.args = argsSummary({ id: n.id, chars: n.text.length })
    const k = gkey(t.id, ctx.projectId)
    const now = deps.now()
    const h = textHash(n.text)
    const s = read()
    const sent = s.notices?.[k]?.[n.id]
    if (sent && sent.h === h && now - sent.at < NOTICE_KEPT_MS) {
      entry.duplicate = true
      return ok({ sent: false, duplicate: true, id: n.id })
    }
    const flight = `${k}\u0000${n.id}\u0000${h}`
    if (noticing.has(flight)) return ok({ sent: false, duplicate: true, id: n.id })
    const times = (s.noticeTimes?.[k] ?? []).filter((x) => now - x < NOTICE_RATE.perMs)
    if (times.length >= NOTICE_RATE.max) {
      const retryAfterMs = Math.max(1000, times[0] + NOTICE_RATE.perMs - now)
      return busy(`This tab has sent ${NOTICE_RATE.max} notices in the last ${Math.round(NOTICE_RATE.perMs / 60_000)} minutes. Try again in about ${Math.ceil(retryAfterMs / 60_000)} minute${retryAfterMs > 60_000 ? 's' : ''} (same id).`, { reason: 'notice-rate', limit: NOTICE_RATE.max, retryAfterMs })
    }
    if (!deps.tellOrchestrator) return err(RPC.toolFailed, 'There is no orchestrator chat to send it to.')
    noticing.add(flight)
    try {
      await deps.tellOrchestrator(ctx.projectId, `${tabNoticeLead(t.name)} ${n.text}`, `Notice from the “${plainNote(t.name).slice(0, 60)}” tab: ${n.text}`)
    } catch (e) {
      return err(RPC.toolFailed, `The notice wasn’t sent: ${plainNote(plain(e)).slice(0, 200)}. Try again later (same id).`)
    } finally {
      noticing.delete(flight)
    }
    const s2 = read()
    const mine = { ...(s2.notices?.[k] ?? {}), [n.id]: { at: now, h } }
    const keep = Object.entries(mine)
      .filter(([, v]) => now - v.at < NOTICE_KEPT_MS)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_NOTICES_KEPT)
    s2.notices = { ...(s2.notices ?? {}), [k]: Object.fromEntries(keep) }
    s2.noticeTimes = { ...(s2.noticeTimes ?? {}), [k]: [...times, now] }
    write()
    return ok({ sent: true, id: n.id })
  }

  // ---- The files ability: reads inside the project, and copy into the tab's own folder (tabFilesCore.ts) ----

  function files(ctx: Ctx, method: string, p: Record<string, unknown>, entry: Record<string, unknown>): Reply {
    const root = deps.projectRoot?.(ctx.projectId)
    if (!root) return err(RPC.invalidParams, 'This project is no longer in Evani.App.')
    if (method === FILE_METHODS.copy) {
      entry.args = argsSummary({ from: p.from ?? '', to: p.to ?? '' })
      const extra = Object.keys(p).find((k) => !['from', 'to'].includes(k))
      if (extra) return err(RPC.invalidParams, `"${extra.slice(0, 40)}" isn’t a field here; use from and to.`)
      const c = copyProjectFile(root, ctx.tabId, p.from, p.to)
      if (!c.ok) return err(c.code === 'secret' || c.code === 'outside' || c.code === 'bad-target' ? RPC.notAllowed : RPC.invalidParams, c.error, { reason: c.code })
      entry.path = c.path
      entry.size = c.size
      entry.sha256 = c.sha256
      return ok({ path: c.path, size: c.size, sha256: c.sha256 })
    }
    // A read may ask for one part of a bigger file (offset, length, and the version earlier parts gave): tabFilesCore.ts readPart.
    const ranged = method === FILE_METHODS.read && (p.offset !== undefined || p.length !== undefined || p.version !== undefined)
    entry.args = argsSummary({ path: p.path ?? '', ...(p.as ? { as: p.as } : {}), ...(ranged ? { offset: p.offset ?? 0, length: p.length ?? '' } : {}) })
    const fields = method === FILE_METHODS.read ? ['path', 'as', 'offset', 'length', 'version'] : ['path']
    const extra = Object.keys(p).find((k) => !fields.includes(k))
    if (extra) return err(RPC.invalidParams, `"${extra.slice(0, 40)}" isn’t a field here; use path${method === FILE_METHODS.read ? ', as, and offset, length and version for a part of a bigger file' : ''}. Tabs can only read project files.`)
    let r = method === FILE_METHODS.read ? readProjectFile(root, p.path, p.as, ranged ? { offset: p.offset, length: p.length, version: p.version } : undefined) : listProjectFolder(root, p.path)
    // Evani.commons: a reference picture (or its kept copy) this project doesn't have comes from the global store, the same
    // in every project (commonsGlobalCore.ts). Only a path a stored reference names, only the built-in tab.
    if (!r.ok && r.code === 'missing' && method === FILE_METHODS.read && !ranged && ctx.tabId === COMMONS_TAB_ID) {
      const g = commonsGlobalFor(deps.dataDir).readPicture(p.path, p.as)
      if (g && g.ok) {
        entry.global = true
        r = g
      }
    }
    // The Evani.commons guide: a project that isn't an Evani.Dev checkout has none, yet the helpers' briefs name it.
    if (!r.ok && r.code === 'missing' && method === FILE_METHODS.read && !ranged && ctx.tabId === COMMONS_TAB_ID && p.path === ASSET_STUDIO_GUIDE_REL) {
      const text = shippedGuideText(deps.guideRoots?.() ?? [])
      if (text !== null) {
        entry.shippedGuide = true
        r = { ok: true, path: ASSET_STUDIO_GUIDE_REL, size: Buffer.byteLength(text), mime: 'text/markdown', text }
      }
    }
    if (!r.ok) {
      // error.data names the cause (and, for a file too big or one that changed, its size, the most a read takes and its version).
      const fr = r as { code?: string; size?: number; max?: number; version?: string }
      const data = { reason: fr.code, ...(typeof fr.size === 'number' ? { size: fr.size } : {}), ...(typeof fr.max === 'number' ? { max: fr.max } : {}), ...(typeof fr.version === 'string' ? { version: fr.version } : {}) }
      return err(r.code === 'secret' || r.code === 'outside' ? RPC.notAllowed : RPC.invalidParams, r.error, data)
    }
    if (ranged && 'length' in r) {
      entry.offset = r.offset
      entry.size = r.length
    }
    const { ok: _ok, ...rest } = r
    return ok(rest)
  }

  // ---- The images ability: a picture on the owner's ChatGPT plan, within its budget ----

  async function image(ctx: Ctx, t: AbilityTab, p: Record<string, unknown>, entry: Record<string, unknown>): Promise<Reply> {
    const ab = t.abilities!.images!
    if (ctx.runId && !agentInRun(ctx, t)) return err(RPC.notAllowed, ctx.agent && !ctx.agent.own ? 'An agent’s action makes pictures only inside a run: call evani.run.start() first (the tab’s Go).' : `A helper this tab started can’t start a run or helpers through it (no chains), and a read can’t either. Ask from the tab’s own page.`)
    const extra = Object.keys(p).find((k) => !['prompt', 'transparent', 'style', 'reference_images'].includes(k))
    if (extra) return err(RPC.invalidParams, `"${extra.slice(0, 40)}" isn’t a picture field; use prompt, transparent, style and reference_images.`)
    let prompt = typeof p.prompt === 'string' ? p.prompt.trim() : ''
    if (!prompt || prompt.length > MAX_IMAGE_PROMPT) return err(RPC.invalidParams, `prompt is needed: what the picture shows (up to ${MAX_IMAGE_PROMPT} characters).`)
    if (!deps.generateImage) return err(RPC.methodNotFound, 'Pictures aren’t available here.')
    const others = p.reference_images
    if (others !== undefined && (!Array.isArray(others) || others.some((r) => typeof r !== 'string' || !r.trim()))) return err(RPC.invalidParams, 'reference_images is a list of picture paths in this project.')
    // An Evani art style (TOOL-38): its official picture goes in as the first image input, with the rule line in front of the
    // prompt, or no picture is made: never a words-only picture of a named style. Resolved before any budget is spent.
    let refs: string[] = Array.isArray(others) ? (others as string[]).map((r) => r.trim()) : []
    let styleRef: StyleRef | undefined
    if (p.style !== undefined && p.style !== null && p.style !== '') {
      const root = deps.projectRoot?.(ctx.projectId)
      if (!root) return err(RPC.toolFailed, 'No picture was made: this project’s folder isn’t known, so its style reference can’t be found.')
      const s = resolveStyleRef({ style: p.style, projectRoot: root, roots: deps.guideRoots?.() ?? [] })
      if (!s.ok) return err(RPC.toolFailed, s.error.slice(0, 600))
      if ('ref' in s) {
        const ref = s.ref
        styleRef = ref
        refs = [ref.rel, ...refs.filter((r) => r.replace(/\\/g, '/') !== ref.rel)]
        const asked = prompt.length
        prompt = styledPrompt(prompt, ref)
        if (prompt.length > MAX_IMAGE_PROMPT) return err(RPC.invalidParams, `With the style reference line in front the prompt is over ${MAX_IMAGE_PROMPT} characters: keep the request to ${MAX_IMAGE_PROMPT - (prompt.length - asked)}.`)
      }
    }
    entry.args = argsSummary({ promptChars: prompt.length, transparent: p.transparent === true, ...(styleRef ? { style: styleRef.id, style_sha256: styleRef.sha256.slice(0, 16) } : {}), ...(refs.length ? { references: refs.length } : {}) })
    if (styleRef) entry.style_ref = { id: styleRef.id, sha256: styleRef.sha256 }
    // A run the owner started with his click on Go: no card (nor generate_image's first-use card) within its budget. A
    // core Go tab always has one (standingRun, TOOL-30).
    let run = standingRun(t, ctx.projectId)
    if (run && run.budget.images) {
      const stop = await runGate(ctx, t, run, { images: 1 }, 'images')
      if (stop) return stop
      run = liveRun(t, ctx.projectId)
      if (!run) return err(RPC.notApproved, 'The run ended meanwhile. No picture was made.')
      run.used.images++
      entry.run = run.id
      write()
      deps.changed?.(t.id)
      return picture(ctx, prompt, p.transparent === true, entry, run.used, true, refs, styleRef)
    }
    const key = keyOf(t)
    const dk = pkey(t.id, 'images', ctx.projectId)
    const ik = gkey(t.id, ctx.projectId)
    const overI = (g: ImageGrant): Limit | null =>
      deps.now() >= g.until ? { reason: 'time', used: mins(g.at, deps.now()), limit: mins(g.at, g.until), text: 'its time is up' } : g.used.images >= g.budget.images ? { reason: 'images', used: g.used.images, limit: g.budget.images, text: `it has made ${g.used.images} of ${g.budget.images} pictures` } : null
    const before = read().images?.[ik]
    let g = before && before.projectId === ctx.projectId ? covered(before, t, clampImage) : undefined
    const why: AbilityAsk['why'] | null = !g ? (before ? 'changed' : 'first') : overI(g) ? 'budget' : null
    if (why) {
      if ((why === 'first' || why === 'changed') && !ctx.gesture) return err(ABILITY_RPC.needsClick, 'The first picture needs a real click on the tab; then Evani.App asks the owner once.')
      const limAsked = g ? overI(g) : null
      if (!ctx.gesture && deps.now() - (read().declined?.[dk] ?? 0) < DECLINE_QUIET_MS) return overErr('The owner said not now. Ask again from a click on the tab.', limAsked, true)
      const askedAt = deps.now()
      const ans = await askOwner(ctx.projectId, t, why, [], 'images')
      const s = read()
      if (ans === 'ended') return err(RPC.notApproved, 'The owner’s permission for this tab ended while he was asked. No picture was made.')
      if (ans === 'no') {
        s.declined = { ...(s.declined ?? {}), [dk]: deps.now() }
        write()
        return why === 'budget' ? overErr('The owner didn’t allow it. No picture was made.', limAsked, true) : err(RPC.notApproved, 'The owner didn’t allow it. No picture was made.')
      }
      if (s.declined) delete s.declined[dk]
      const cur0 = s.images?.[ik]
      const cur = cur0 && cur0.projectId === ctx.projectId ? covered(cur0, t, clampImage) : undefined
      if (!(cur && cur.at >= askedAt))
        s.images = { ...(s.images ?? {}), [ik]: { key, abilities: snap(t.abilities), projectId: ctx.projectId, at: deps.now(), until: deps.now() + ab.budget.minutes * 60_000, budget: { ...ab.budget }, used: { images: 0 } } }
      write()
      audit({ tab: t.id, project: ctx.projectId, ability: 'images', call: 'grant', why, budget: ab.budget })
      g = read().images![ik]
    }
    const over = overI(g!)
    if (over) return overErr(`Over its picture budget: ${over.text}.`, over)
    g!.used.images++
    write()
    deps.changed?.(t.id)
    return picture(ctx, prompt, p.transparent === true, entry, g!.used, false, refs, styleRef)
  }

  // One picture, counted already in `used` (a failure gives it back).
  async function picture(ctx: Ctx, prompt: string, transparent: boolean, entry: Record<string, unknown>, used: { images: number }, ownerClick: boolean, refs: string[] = [], styleRef?: StyleRef): Promise<Reply> {
    const r = await deps.generateImage!(ctx.projectId, prompt, transparent, ownerClick, refs.length ? refs : undefined).catch((e) => ({ ok: false as const, error: plain(e) }))
    if (!r.ok) {
      used.images = Math.max(0, used.images - 1)
      write()
      deps.changed?.(ctx.tabId)
      return err(RPC.toolFailed, `No picture was made: ${plainNote(r.error).slice(0, 300)}`)
    }
    let size: number | undefined
    try {
      const root = deps.projectRoot?.(ctx.projectId)
      if (root) size = fs.statSync(path.join(root, ...r.path.split('/'))).size
    } catch {
      size = undefined
    }
    entry.path = r.path
    // Which style picture this one was made from, so a later check can see it (TOOL-38).
    return ok({ path: r.path, ...(size !== undefined ? { size } : {}), ...(styleRef ? { style_ref: { id: styleRef.id, sha256: styleRef.sha256 } } : {}) })
  }

  // evani.images.style(key): the style's official reference picture for an author's or reviewer's brief, checked against its
  // recorded fingerprint and put where the helper can open it (TOOL-38). Free and local: no budget, no card. A key that names
  // no Evani art style (a code item's) says applies: false; a missing or changed picture says available: false and why.
  function styleReference(ctx: Ctx, p: Record<string, unknown>, entry: Record<string, unknown>): Reply {
    const extra = Object.keys(p).find((k) => k !== 'style')
    if (extra) return err(RPC.invalidParams, `"${extra.slice(0, 40)}" isn’t a field here; use style.`)
    const root = deps.projectRoot?.(ctx.projectId)
    if (!root) return ok({ applies: true, available: false, error: 'This project’s folder isn’t known, so its style reference can’t be found.' })
    const s = resolveStyleRef({ style: p.style, projectRoot: root, roots: deps.guideRoots?.() ?? [] })
    entry.args = argsSummary({ style: typeof p.style === 'string' ? p.style.slice(0, 40) : null })
    if (!s.ok) return ok({ applies: true, available: false, error: s.error.slice(0, 600) })
    if ('none' in s && s.none) return ok({ applies: false, available: false })
    const r = (s as { ref: StyleRef }).ref
    entry.style_ref = { id: r.id, sha256: r.sha256 }
    return ok({ applies: true, available: true, id: r.id, name: r.name, path: r.rel, sha256: r.sha256, url: r.url, source: r.source })
  }

  // ---- The accounts ability: names only ----

  function accountNames(ctx: Ctx): Reply {
    const raw = deps.accountList?.(ctx.projectId) ?? { accounts: [], workers: [] }
    const text = (v: unknown, max = 80) => (typeof v === 'string' ? v.slice(0, max) : '')
    // The models a helper on an OpenAI account can run (for a tab's model drop-down): a model id, its name and its efforts, nothing else.
    const modelChoices = (list: unknown[]) =>
      list
        .map((c) => (c && typeof c === 'object' ? (c as { id?: unknown; name?: unknown; efforts?: unknown }) : {}))
        .map((c) => ({ id: text(c.id, 60), name: text(c.name, 60), efforts: (Array.isArray(c.efforts) ? c.efforts : []).map((e) => text(e, 20)).filter(Boolean).slice(0, 8) }))
        .filter((c) => c.id)
        .map((c) => ({ ...c, name: c.name || c.id }))
        .slice(0, 40)
    // A helper type's model as family@major.minor ("fable@5.2", platform/protocol/commons.ts modelIdentity, from the exact
    // model id it starts on); null when its version can't be told. Every helper type carries it (2026-11-14, asked for by
    // Evani.Dev so Evani.commons knows a Fable or Settings-moved author's model version).
    const identityOf = (v: unknown) => (typeof v === 'string' && /^[a-z]{2,20}@\d{1,3}\.\d{1,3}$/.test(v) ? v : null)
    // Whatever the list holds, only these fields leave: never an id, an email, a folder, a key or a token.
    return ok({
      accounts: (raw.accounts ?? []).map((a) => ({ name: text(a.name), kind: a.kind === 'openai' ? 'openai' : a.kind === 'credit' ? 'credit' : 'claude', ...(a.kind === 'credit' ? { credit: true } : {}), signedIn: a.signedIn === true, models: (Array.isArray(a.models) ? a.models : []).map((m) => text(m, 60)).filter(Boolean).slice(0, 40), ...(a.kind === 'openai' && Array.isArray(a.choices) ? { choices: modelChoices(a.choices) } : {}) })),
      workers: (raw.workers ?? []).map((w) => ({ name: text(w.name, 40), model: text(w.model, 60), ...(w.effort ? { effort: text(w.effort, 20) } : {}), model_identity: identityOf(w.model_identity) }))
    })
  }

  // This tab's grant in this project; with no project (Settings › Tabs), its newest one in any project.
  function grantFor<G extends { key: string; abilities?: TabAbilities; projectId?: string; at: number }>(map: Record<string, G> | undefined, t: AbilityTab, projectId: string | undefined, clamp: (g: G, to: TabAbilities) => void): G | undefined {
    if (projectId) {
      const g = covered(map?.[gkey(t.id, projectId)], t, clamp)
      return g && g.projectId === projectId ? g : undefined
    }
    return Object.entries(map ?? {})
      .filter(([k, g]) => ofTab(k, t.id) && !!g.projectId && k === gkey(t.id, g.projectId))
      .map(([, g]) => covered(g, t, clamp))
      .filter((g): g is G => !!g)
      .sort((a, b) => b.at - a.at)[0]
  }
  // What a counter shows: money really spent, and (when there is any) what subscription use would have cost at API prices.
  const shownUsed = <U extends { usd: number; equivalentUsd?: number }>(u: U): U => {
    const { equivalentUsd, ...rest } = u
    return { ...rest, usd: round2(u.usd), ...(equivalentUsd && equivalentUsd > 0 ? { equivalentUsd: round2(equivalentUsd) } : {}) } as U
  }
  const asking = (t: AbilityTab, ability: 'agents' | 'images', projectId?: string) =>
    projectId ? pending.has(pkey(t.id, ability, projectId)) : [...pending.values()].some((p) => p.ask.tabId === t.id && p.ask.ability === ability)

  function status(t: AbilityTab, projectId?: string): TabAbilityStatus {
    const declared = (Object.keys(t.abilities ?? {}) as TabAbilityName[]).filter((k) => t.abilities?.[k])
    const out: TabAbilityStatus = { declared }
    const ab = t.abilities?.agents
    // A core Go tab (TOOL-30) is always allowed: no grant, card or counter of its own.
    const always = free(t) && !!t.abilities?.run
    if (ab) {
      const g = always ? undefined : grantFor(read().grants, t, projectId, clampGrant)
      out.agents = {
        reason: ab.reason,
        ...(ab.workers ? { workers: ab.workers } : {}),
        budget: g?.budget ?? ab.budget,
        granted: !!g || always,
        ...(g ? { until: g.until } : {}),
        used: g ? shownUsed(g.used) : { agents: 0, turns: 0, usd: 0 },
        working: working(t.id),
        asking: asking(t, 'agents', projectId),
        options: [...AGENT_OPTIONS],
        limits: { parallelMax: PARALLEL_MAX }
      }
    }
    if (t.abilities?.run) {
      const r = projectId ? liveRun(t, projectId) : null
      const all = deps.accounts()
      out.run = runOpen(r)
        ? { reason: t.abilities.run.reason, open: true, id: r.id, at: r.at, until: r.until, accounts: r.accounts.map((id) => (id === 'auto' ? 'auto' : all.find((a) => a.id === id)?.name ?? id)), budget: r.budget, used: shownUsed(r.used) }
        : { reason: t.abilities.run.reason, open: false }
      // The run purposes this build takes with no click (runStart): Evani.commons' "commons-send".
      if (free(t)) Object.assign(out.run, { purposes: [...RUN_PURPOSES] })
    }
    if (t.abilities?.files) out.files = { reason: t.abilities.files.reason, methods: ['read', 'list', 'copy'], copy: { to: tabCopyFolder(t.id), maxBytes: FILE_COPY_MAX_BYTES } }
    if (t.abilities?.accounts) out.accounts = { reason: t.abilities.accounts.reason }
    const im = t.abilities?.images
    if (im) {
      const live = always ? undefined : grantFor(read().images, t, projectId, clampImage)
      out.images = { reason: im.reason, budget: live?.budget ?? im.budget, granted: !!live || always, ...(live ? { until: live.until } : {}), used: { images: live?.used.images ?? 0 }, asking: asking(t, 'images', projectId) }
    }
    return out
  }

  type Ctx = { projectId: string; tabId: string; gesture?: boolean; runId?: string; agent?: { who: string; own: boolean } }

  // One ability call from a tab's frame (customTabsCore.ts has checked the tab first). Always answers.
  async function call(ctx: Ctx, tab: AbilityTab, method: string, params: Record<string, unknown>): Promise<Reply> {
    const t = eff(tab) // a core Go tab runs under COMMONS_LIMITS, not its manifest's caps (TOOL-30)
    const entry: Record<string, unknown> = { tab: t.id, project: ctx.projectId, call: method.replace(/^evani\//, ''), ...(ctx.runId ? { hidden: true } : {}), ...(ctx.agent ? { agent: ctx.agent.who } : {}), ...(ctx.gesture ? { click: true } : {}) }
    const done = (r: Reply): Reply => {
      let bytes = 0
      try {
        bytes = 'result' in r ? JSON.stringify(r.result ?? null).length : 0
      } catch {
        bytes = 0
      }
      // Status reads aren't worth a line each; everything that starts, wakes, stops or is refused is.
      if (!('result' in r) || ![ABILITIES_METHOD, AGENT_METHODS.status, AGENT_METHODS.list].includes(method)) audit({ ...entry, ...('error' in r ? { outcome: 'refused', code: r.error.code, why: r.error.message.slice(0, 200) } : { outcome: 'ok', resultBytes: bytes }) })
      return r
    }
    if (method === ABILITIES_METHOD) return done(ok(status(t, ctx.projectId)))
    const ability = abilityOfMethod(method)
    if (!ability) return done(err(RPC.methodNotFound, `There is no "${method}" ability call.`))
    entry.ability = ability
    const what = { agents: 'start or message helpers', files: 'read project files', images: 'make pictures', accounts: 'list accounts', run: 'start a run from its Go button', commons: 'use Evani.commons', chat: 'post finished cards to your chat', service: 'start, stop or install E.Mesh' }[ability]
    if (!t.abilities?.[ability]) return done(err(RPC.notAllowed, `This tab’s manifest doesn’t declare abilities.${ability}, so it can’t ${what} (custom_tab_guide, "Abilities").`))
    try {
      switch (method) {
        case NOTIFY_METHOD:
          return done(await notify(ctx, t, params, entry))
        case AGENT_METHODS.start:
          return done(await start(ctx, t, params, entry))
        case AGENT_METHODS.send:
          return done(await send(ctx, t, params, entry))
        case AGENT_METHODS.stop:
          return done(await stop(ctx, t, params, entry))
        case AGENT_METHODS.status: {
          const a = mine(t.id, ctx.projectId, params.agentId)
          return done(a ? ok(view(a)) : err(RPC.invalidParams, 'That isn’t a helper this tab started in this project.'))
        }
        case AGENT_METHODS.list:
          return done(ok({ agents: Object.values(read().agents).filter((a) => a.tabId === t.id && a.projectId === ctx.projectId).sort((a, b) => a.startedAt - b.startedAt).map((a) => (syncWithThreads(a), view(a))) }))
        case FILE_METHODS.read:
        case FILE_METHODS.list:
        case FILE_METHODS.copy:
          return done(files(ctx, method, params, entry))
        case IMAGE_METHODS.generate:
          return done(await image(ctx, t, params, entry))
        case IMAGE_METHODS.style:
          return done(styleReference(ctx, params, entry))
        case ACCOUNT_METHODS.list:
          return done(accountNames(ctx))
        case RUN_METHODS.start:
          return done(runStart(ctx, t, params, entry))
        case RUN_METHODS.end:
          return done(runEnd(ctx, t, entry))
        case THREAD_METHODS.open:
          return done(openThread(ctx, t, params, entry))
        default:
          return done(err(RPC.methodNotFound, `There is no "${method}" ability call.`))
      }
    } catch (e) {
      return done(err(RPC.internal, `It didn’t work: ${plain(e)}`.slice(0, 400)))
    }
  }

  // ---- What the worker paths report (tabAgentSink.ts) ----

  // A Threads run id -> the tab's helper: itself, the one a fresh helper carries on (s.carried), or, for a run no link here
  // names yet, the helper its Threads chain leads back to (any path that carried it on: linkCarrier records it then).
  // projectId: where the run is (else every project with tab helpers is looked in).
  const missed = new Map<string, number>() // `${project}:${run}` -> when its chain led to no tab helper (every worker's messages pass here)
  const recOf = (runId: string, projectId?: string, fresh = false): AgentRec | undefined => {
    const s = read()
    const hit = s.agents[runId] ?? (s.carried?.[runId] ? s.agents[s.carried[runId]] : undefined)
    // A run the tab is starting itself (its replacement, before its record is written) is its own helper, never a carrier.
    if (hit || !deps.carriedFrom || claimed.has(runId)) return hit
    const projects = projectId ? [projectId] : [...new Set(Object.values(s.agents).map((a) => a.projectId))]
    for (const p of projects) {
      if (!Object.values(s.agents).some((a) => a.projectId === p)) continue
      const mk = `${p}:${runId}`
      if (!fresh && deps.now() - (missed.get(mk) ?? -Infinity) < CHAIN_MISS_MS) continue
      const found = carriedRec(p, runId)
      if (found) {
        missed.delete(mk)
        return found
      }
      if (missed.size > 500) missed.clear()
      missed.set(mk, deps.now())
    }
    return undefined
  }
  // The tab's helper this run carries on (its chain back through Threads), linked to it when the run is the newest worker
  // on that chain; an older run of the chain (a late message) is the helper's too, but never takes the link back.
  function carriedRec(projectId: string, runId: string): AgentRec | undefined {
    let back: string[]
    try {
      back = deps.carriedFrom?.(projectId, runId) ?? []
    } catch {
      return undefined
    }
    const s = read()
    for (const id of back) {
      const a = s.agents[id] ?? (s.carried?.[id] ? s.agents[s.carried[id]] : undefined)
      if (!a || a.projectId !== projectId) continue
      if (a.replacedBy || a.state === 'stopped') return undefined
      const cur = a.thread ?? a.id
      if (cur === id || back.includes(cur)) {
        let title: string | undefined
        try {
          const c = deps.carrierNow?.(projectId, cur)
          title = c?.id === runId ? c.title : undefined
        } catch {
          // its title is only for the tab's status
        }
        // A message or end of its own is coming in: it is at work.
        linkCarrier(a, runId, 'threads', { ...(title ? { title } : {}), live: true })
      }
      return a
    }
    return undefined
  }
  const owns = (projectId: string, runId: string): boolean => claimed.get(runId) === projectId || recOf(runId, projectId)?.projectId === projectId

  function message(projectId: string, runId: string, m: unknown): void {
    if (!owns(projectId, runId)) return
    const a = recOf(runId)
    if (!a || !m || typeof m !== 'object') return
    const msg = m as { type?: string; subtype?: string; total_cost_usd?: unknown; message?: { content?: unknown }; tool_use_id?: unknown; parent_tool_use_id?: unknown; heartbeat?: unknown }
    a.lastActivityAt = deps.now()
    // Any message of its own proves its start began: saved now, so a restart never reads it back as "starting" (provenAlive).
    if (a.state === 'starting' && !(msg.type === 'system' && msg.subtype === 'init')) markWorking(a)
    if (msg.type === 'system' && msg.subtype === 'init') {
      clearTools(a) // a new turn: nothing runs yet
      a.usdSeen = 0
      delete a.bg // a new turn: whatever it waited on woke it
      // It runs again after its end was reported (Evani.App picked it back up after a restart): a new turn, with its own event.
      if (a.reported === turnKey(a) && a.state !== 'stopped') {
        a.activeAt = turnKey(a) + 1
        a.wokenAt = a.activeAt
        delete a.endCause
        delete a.endedAt
      }
      if (a.state !== 'stopped') a.state = 'working'
      a.note = 'Working'
      write() // saved now: a restart a moment later reads "working", never the "starting" of its start (provenAlive)
      progress(a, true)
      return
    }
    // The tool it runs (TOOL-26 "tool-activity"): set on its tool_use, cleared on its tool_result, and the tool's last
    // progress report noted (the SDK's tool_progress; a keep-alive heartbeat is not one). The name only, never its input.
    const parent = typeof msg.parent_tool_use_id === 'string' ? msg.parent_tool_use_id : ''
    const tools = running.get(a.id)
    if (msg.type === 'tool_progress' || (msg.type === 'system' && msg.subtype === 'task_progress')) {
      const id = typeof msg.tool_use_id === 'string' ? msg.tool_use_id : ''
      const t = tools?.find((x) => x.id === id || (!!parent && x.id === parent))
      if (t && msg.heartbeat !== true) {
        t.outputAt = deps.now()
        progress(a)
      }
      return
    }
    if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
      if (tools?.length) {
        if (parent) {
          const t = tools.find((x) => x.id === parent) // a subagent's own step: its tool is alive
          if (t) t.outputAt = deps.now()
          return
        }
        const done = new Set((msg.message!.content as { type?: string; tool_use_id?: unknown }[]).filter((c) => c?.type === 'tool_result' && typeof c.tool_use_id === 'string').map((c) => c.tool_use_id as string))
        const rest = tools.filter((x) => !done.has(x.id))
        if (rest.length !== tools.length) {
          if (rest.length) running.set(a.id, rest)
          else running.delete(a.id)
          progress(a, true) // a tool's end always reaches the tab
        }
      }
      return
    }
    if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
      const parts = msg.message!.content as { type?: string; name?: string; text?: string; id?: unknown }[]
      let toolChanged = false
      if (!parent) {
        for (const c of parts) {
          if (c?.type !== 'tool_use' || typeof c.name !== 'string' || typeof c.id !== 'string') continue
          const list = running.get(a.id) ?? []
          if (list.some((x) => x.id === c.id)) continue
          list.push({ id: c.id, name: plainNote(c.name.replace(/^mcp__\w+?__/, '')).slice(0, 80), startedAt: deps.now() })
          running.set(a.id, list)
          toolChanged = true
        }
      } else {
        const t = tools?.find((x) => x.id === parent) // a subagent's own step: its tool is alive
        if (t) t.outputAt = deps.now()
      }
      const tool = parts.find((c) => c?.type === 'tool_use' && typeof c.name === 'string')
      const used = parts.filter((c) => c?.type === 'tool_use').length
      if (used) a.steps = (a.steps ?? 0) + used
      if (a.bg && used) delete a.bg // it took a step: it is not waiting any more
      const said = parts.find((c) => c?.type === 'text' && typeof c.text === 'string' && c.text.trim())
      const note = tool ? `Using ${String(tool.name).replace(/^mcp__\w+?__/, '')}` : said ? said.text!.split('\n')[0] : ''
      if (note) a.note = plainNote(note)
      // A tool's start always reaches the tab; the note alone is throttled (NOTE_EVERY_MS).
      if (toolChanged) progress(a, true)
      else if (note) progress(a)
      return
    }
    if (msg.type === 'result') clearTools(a) // its turn is over: nothing runs
    if (msg.type === 'result' && typeof msg.total_cost_usd === 'number' && Number.isFinite(msg.total_cost_usd)) {
      const delta = Math.max(0, msg.total_cost_usd - (a.usdSeen ?? 0))
      a.usdSeen = msg.total_cost_usd
      // Claude Code prices every turn at API rates, even on a subscription. Only a helper on an account that costs money
      // (Evani Cloud credit, a paid key) spends dollars against budget.usd; subscription use is kept for display only.
      if (!a.credit && deps.runCredit?.(projectId, a.thread ?? a.id) === true) a.credit = true
      const g = runOf(a.run) ?? read().grants[gkey(a.tabId, a.projectId)]
      if (g && delta > 0) {
        if (a.credit) g.used.usd += delta
        else g.used.equivalentUsd = (g.used.equivalentUsd ?? 0) + delta
        write()
        deps.changed?.(a.tabId)
      }
    }
  }

  // Its turn ended: one result event for the tab (untrusted agent output), and no orchestrator report.
  function finished(projectId: string, runId: string, outcome: string): boolean {
    const a = claimed.get(runId) === projectId ? recOf(runId) : recOf(runId, projectId, true)
    if (claimed.get(runId) !== projectId && a?.projectId !== projectId) return false
    if (!a) return true
    if ((a.thread ?? a.id) !== runId) return true // an older run's late end: the fresh helper carries it on now
    // Its turn's end is a round done, not an unfinished task (tabHelper.ts): mark its Threads run now, before anything judges it.
    try {
      deps.syncHelper?.(projectId, runId, a.tabId, !mayWake(a))
    } catch {
      // best effort
    }
    const how = deps.runEnd?.(projectId, runId) ?? (a.state === 'stopped' ? 'stopped' : 'done')
    // A turn refused for a usage limit is not the helper's failure: the tab is told 'usage' and keeps it for a later wake.
    const rs = how === 'failed' ? deps.runState?.(projectId, runId) : null
    const usage = how === 'failed' && ((!!rs && rs.ended && rs.cause === 'usage') || isLimitHit(outcome))
    // Its turn's end: done (the tab may wake it with agents.send, or offer Go again), failed or stopped.
    // This turn's one terminal event may already be out (the tab stopped it, or Threads ended it first): then only the
    // helper's real output is kept in place of the plain reason, so agents.status shows what it said.
    if (!endTurn(a, how, how === 'stopped' ? 'stopped' : usage ? 'usage' : how === 'failed' ? 'failed' : 'turn', usage ? USAGE_END_NOTE : endNote(how), { text: outcome })) {
      if (a.endCause !== 'turn' && a.result && outcome) {
        a.result = agentResult(a.result.turn, a.result.how, outcome)
        write()
      }
    }
    // Ended now: is its round still open (tabHelper.ts)? A helper of an older run settles at once.
    syncRound(a)
    return true
  }

  // Its turn ended while commands it started in the background still run (jobs: their short names), or it woke (null).
  // The helper stays working; the tab is told it waits on a job (agents.status / list, the progress event) and agents.send queues.
  function background(projectId: string, runId: string, jobs: readonly string[] | null): void {
    if (!owns(projectId, runId)) return
    const a = recOf(runId)
    if (!a || (a.thread ?? a.id) !== runId) return
    if (jobs === null) {
      if (!a.bg) return
      delete a.bg
      a.lastActivityAt = deps.now()
      a.note = 'Working'
      write()
      progress(a, true)
      deps.changed?.(a.tabId)
      return
    }
    if (a.state !== 'working' && a.state !== 'starting') return
    const what = jobs.map((j) => plainNote(j).slice(0, 80)).filter(Boolean).slice(0, MAX_JOBS_SHOWN)
    clearTools(a)
    a.bg = { since: deps.now(), what }
    a.lastActivityAt = deps.now()
    a.note = plainNote(`Waiting on a background job${what.length ? `: ${what[0]}` : ''}`)
    write()
    progress(a, true)
    deps.changed?.(a.tabId)
  }

  // ---- A stalled tab ----

  // The tabs whose run is open and whose helpers sit idle between rounds with the tab silent (src/main/stuckNoticeCore.ts
  // decides how long is too long and what to do). A helper counts when it ended its turn normally, is of the open run and has
  // been sent nothing since; quietSince is the tab's last move for the run (a start, a wake, a result, the run's own work).
  // None while one of the tab's helpers in that run is working: the tab is then waiting for it, not stalled.
  function stalls(): TabStall[] {
    const out: TabStall[] = []
    const runs = Object.values(read().runs ?? {})
    for (const r of runs) {
      const t = tabNow(r.tabId)
      const live = t ? liveRun(t, r.projectId) : null
      if (!t || !runOpen(live)) continue
      const mineAll = Object.values(read().agents).filter((a) => a.tabId === t.id && a.projectId === live.projectId && a.run === live.id && !a.replacedBy)
      for (const a of mineAll) syncWithThreads(a)
      const idle = (a: AgentRec) => (a.state === 'done' || a.state === 'waiting') && !!a.endedAt && !a.queued?.length && mayWake(a)
      const helperOf = (a: AgentRec) => ({ id: a.thread ?? a.id, title: a.title, ...(a.role ? { role: a.role } : {}), waitingSince: a.endedAt! })
      if (mineAll.some(busyRec)) {
        // Other columns work, so the run isn't stalled as a whole; a column of it can be (roundOf): one entry per such column.
        const cols = new Map<string, AgentRec[]>()
        for (const a of Object.values(read().agents)) {
          if (a.tabId !== t.id || a.projectId !== live.projectId || !idle(a) || roundOf(a) !== 'stalled') continue
          const k = a.parent?.key ?? 'no-column'
          cols.set(k, [...(cols.get(k) ?? []), a])
        }
        for (const [k, hs] of cols) {
          out.push({
            tabId: t.id,
            tabName: t.name,
            projectId: live.projectId,
            runId: live.id,
            quietSince: Math.max(...columnOf(hs[0]).map(lastMoveOf)),
            helpers: hs.map(helperOf),
            tabBusy: true,
            column: { key: k, title: hs[0].parent?.title ?? hs[0].title }
          })
        }
        continue
      }
      // A hand-in of the run’s is being checked: the tab waits for its outcome (the proof moves the column on; a refusal starts the
      // quiet time from its turn’s end), so the run is not quiet.
      if (mineAll.some(handingIn)) continue
      // A helper of a column the tab closed (max rounds, goal reached, stopped) waits for nothing: never named as waiting.
      // (Nor is a new-flow helper the flow cannot speak for yet.)
      const waiting = mineAll.filter((a) => idle(a) && !columnClosedFor(a) && flowSeatOf(a) !== null)
      if (!waiting.length) continue
      const quietSince = Math.max(live.workAt ?? live.at, ...mineAll.map(lastMoveOf))
      out.push({
        tabId: t.id,
        tabName: t.name,
        projectId: live.projectId,
        runId: live.id,
        quietSince,
        helpers: waiting.map(helperOf)
      })
    }
    // The periodic sweep (stuckNoticeCore.ts) keeps every helper's round in Threads current: a column goes stalled, or over.
    settleHelpers()
    return out
  }

  // ---- The owner's own clicks (the window; never a tab's frame) ----

  function answer(askId: string, yes: boolean): boolean {
    for (const [k, p] of pending) if (p.ask.id === askId) return settle(k, askId, yes ? 'yes' : 'no', 'owner')
    return false
  }

  // "Turn off": the grant goes (and an open card is answered no); helpers already working carry on as normal
  // helpers in Threads (the owner can stop them there), but the tab can't start or wake any until allowed again.
  function revoke(tabId: string): void {
    for (const [k, p] of [...pending]) if (p.ask.tabId === tabId) settle(k, p.ask.id, 'ended', 'revoked')
    const s = read()
    const runs = Object.keys(s.runs ?? {}).filter((k) => s.runs![k].tabId === tabId)
    const grants = Object.keys(s.grants).filter((k) => ofTab(k, tabId))
    const images = Object.keys(s.images ?? {}).filter((k) => ofTab(k, tabId))
    // The owner's last Go goes too: an agent's Go after Turn off reuses none of his accounts.
    const gos = Object.keys(s.ownerGo ?? {}).filter((k) => ofTab(k, tabId))
    if (grants.length || images.length || runs.length || gos.length) {
      for (const k of grants) delete s.grants[k]
      for (const k of images) delete s.images![k]
      for (const k of runs) delete s.runs![k]
      for (const k of gos) delete s.ownerGo![k]
      write()
    }
    audit({ tab: tabId, ability: 'all', call: 'revoke', ...(runs.length ? { runs: runs.length } : {}) })
    deps.changed?.(tabId)
    settleHelpers()
  }

  // A tab that was removed: its grant and records go too.
  function forget(tabId: string): void {
    for (const [k, p] of [...pending]) if (p.ask.tabId === tabId) settle(k, p.ask.id, 'ended', 'revoked')
    const s = read()
    for (const k of Object.keys(s.grants)) if (ofTab(k, tabId)) delete s.grants[k]
    for (const k of Object.keys(s.images ?? {})) if (ofTab(k, tabId)) delete s.images![k]
    for (const k of Object.keys(s.runs ?? {})) if (s.runs![k].tabId === tabId) delete s.runs![k]
    for (const k of Object.keys(s.ownerGo ?? {})) if (ofTab(k, tabId)) delete s.ownerGo![k]
    for (const id of Object.keys(s.agents)) {
      if (s.agents[id].tabId !== tabId) continue
      // The tab is gone, so it can't wake the helper: done in Threads (tabHelper.ts).
      try {
        deps.syncHelper?.(s.agents[id].projectId, s.agents[id].thread ?? id, tabId, true)
      } catch {
        // best effort
      }
      delete s.agents[id]
    }
    for (const k of Object.keys(s.outbox ?? {})) if (ofTab(k, tabId)) delete s.outbox![k]
    write()
  }

  // A helper this tab started, in this project, while the owner's Yes for the tab's helpers stands (customTabActionsCore.ts).
  const ownHelper = (tab: AbilityTab, projectId: string, who: string): boolean => {
    const a = recOf(who)
    const t = eff(tab)
    return !!a && a.tabId === t.id && a.projectId === projectId && ((free(t) && !!t.abilities?.run) || !!validGrant(t, projectId) || runOpen(liveRun(t, projectId)))
  }

  // Any helper a custom tab started, whatever its state (no chains: its actions can't start a run or helpers).
  const tabHelper = (who: string): boolean => !!recOf(who)
  // The tab a helper (or the fresh helper carrying it on) belongs to.
  const tabOfHelper = (who: string): string | null => recOf(who)?.tabId ?? null
  // A helper a tab started here: its tab, project and the Threads run carrying it now (signed reviews read that run's own
  // session to see which model reviewed: commonsAttestCore.ts). null: not one Evani.App started for a tab.
  // agentId: the helper as its tab knows it (a fresh helper that carries it on still answers as that one).
  const helperOf = (who: string): { tabId: string; projectId: string; runId: string; agentId: string } | null => {
    const a = recOf(who)
    return a ? { tabId: a.tabId, projectId: a.projectId, runId: a.thread ?? a.id, agentId: a.id } : null
  }

  // The runs open now, for the window's background copies of their tabs (customTabs:openRuns; src/shared/tabKeepAlive.ts).
  // A subscription-only run with work renews here too, so its copy stays while it works.
  function openRuns(tabOf: (id: string) => AbilityTab | null): { tabId: string; projectId: string; at: number }[] {
    const out: { tabId: string; projectId: string; at: number }[] = []
    for (const r of Object.values(read().runs ?? {})) {
      const tab = tabOf(r.tabId)
      const t = tab ? eff(tab) : null
      const live = t ? liveRun(t, r.projectId) : null
      if (runOpen(live)) out.push({ tabId: live.tabId, projectId: live.projectId, at: live.at })
    }
    return out
  }

  // The last move of a tab's working helpers in a project (0: none working): the account's block leases (commonsBlocksCore.ts)
  // count a project as alive on its block while one of its helpers works, the same busy test the stall sweep uses.
  function helperAliveAt(projectId: string, tabId: string): number {
    let at = 0
    for (const a of Object.values(read().agents)) {
      if (a.tabId !== tabId || a.projectId !== projectId || a.replacedBy || !busyRec(a)) continue
      at = Math.max(at, a.lastActivityAt ?? 0, deps.lastMove?.(a.projectId, a.thread ?? a.id) ?? 0, a.startedAt ?? 0)
    }
    return at
  }

  return {
    call,
    helperAliveAt,
    openRuns,
    tabHelper,
    tabOfHelper,
    helperOf,
    status: (t: AbilityTab, projectId?: string) => status(eff(t), projectId),
    ownHelper,
    notCurrent,
    answer,
    revoke,
    forget,
    recent,
    asks: (): AbilityAsk[] => [...pending.values()].map((p) => p.ask),
    sink: { owns, message, finished, background },
    stalls,
    flushQueued,
    reconcile,
    replay,
    delivered,
    closeDuplicates,
    paths: { file, log: logFile }
  }
}

// A tab whose run is open while its helpers wait for it (stalls() above).
export interface TabStall {
  tabId: string
  tabName: string
  projectId: string
  runId: string
  quietSince: number
  helpers: { id: string; title: string; role?: string; waitingSince: number }[]
  // One stalled column while other helpers of the run work (the tab itself is alive): the notice names the column and
  // never reloads the tab's copy (stuckNoticeCore.ts sweepTabs).
  tabBusy?: true
  column?: { key: string; title: string }
}

export type TabAbilitiesCore = ReturnType<typeof createTabAbilities>
