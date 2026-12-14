// Project sync's engine (docs/sync-with.md): bindings, the messages between PCs, "run once" and the cards.
// Electron-free; the wiring is projectSync.ts. tests/syncRunOnce.test.mjs runs several of these against a stand-in
// of Evani.Link (syncLinkCore.ts createStubNet).
//
// Run once (section 3). The PC a prompt was typed on is the only one that decides where it runs:
//   - it offers the job to one PC with a job id and an epoch, and nothing else may take it until that PC answers:
//     a claim (it runs there), a decline or release (it never started there), or the answer to a cancel;
//   - an offer with no answer is cancelled, and the job goes on to another PC only after "cancelled, never started".
//     While the cancel has no answer the job waits; "Run elsewhere" is the owner's own decision on its card;
//   - the running PC saves its claim before it answers, hands a job to its queue once, refuses an offer it has a
//     cancel for or whose epoch is older than one it saw, and never runs a job it already ran;
//   - a job whose PC goes away is never run again by itself: its card asks.
// Every decision is made from this PC's own saved records and from messages whose sender Evani.Link stamped from
// the pinned key. The logs are for showing only: nothing here acts on an entry another PC wrote.
//
// Who is listened to: a message is acted on only when its sender is a PC this project is synced with on this PC
// (state 'on'), and a job's messages only from the PC that job is with. `bind.ask` alone comes from a PC that is
// only paired: all it can do is raise this PC's own Windows box. A PC's log entries are taken only from that PC
// itself, and a job's start and end are believed only from the PC that claimed it, for that epoch.
//
// Stop syncing ends that PC's jobs here that have not started: they are taken out of this PC's queue and never
// run. Caps bound what one synced PC can make this PC do (jobs waiting, offers, files expected, boxes, log size).
// A prompt runs at most once whatever fails: once its record exists, an error ends in "it runs here" (the caller
// queues it once) or "it is with another PC", never in both.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { cleanName, type OwnerQuestion } from '../shared/linkPair'
import {
  COMMIT,
  EMPTY_SYNC_VIEW,
  HEX32,
  PC_ID,
  SHA256,
  SYNC_LIMITS,
  bindAskedQuestion,
  bindQuestion,
  bringInRequest,
  cardId,
  cleanText,
  fromOtherPcLead,
  heldWords,
  jobLine,
  pcName,
  pcNote,
  sizeWords,
  submissionJob,
  syncTrusts,
  trustedSendWords,
  jobIdFor,
  jobSubmissionId,
  jobTypedOn,
  type JobOutcome,
  type RunOnChoice,
  type SyncAsk,
  type SyncJob,
  type SyncJobCard,
  type SyncPcView,
  type SyncProblem,
  type SyncStepView,
  type SyncView,
  type ThreadState,
  type WaitWhy
} from '../shared/projectSync'
import { PARK_SAFE_MS, parkLine, parkStep, shortTitle, type DrainJob } from '../shared/linkResources'
import { MAX_EPOCH, textsOf, type SyncLogs } from './syncLogCore'
import { placeJob, type PcFacts, type Placement } from './syncPlaceCore'
import { linkProblemOf, outboxFull, refusalWords, type SyncLink, type SyncPeer } from './syncLinkCore'
import { NO_FACTS, gitWhyOf, gitWhyWords, stepBranch, syncNote, type FolderFacts, type GitWhy, type PackResult, type SyncFiles, type UnpackResult } from './syncFilesCore'
import { STEP_KINDS, createGitStep, parseStepMessage, type GitStep, type StepGit, type StepMessage, type StepView } from './syncGitStepCore'
import { TOO_SLOW } from './syncScreenCore'
import { UNCHECKED_RULE, createRedactor, uncheckedText, type Redacted, type Redactor } from './syncRedactCore'
import { PEER_TIMEOUT_MS, type PeerReply, type PeerState as PeerJobsState, type PeerThreadsResult } from '../shared/peerThreads'
import type { HandoffPeerFacts } from '../shared/jobHandoff'
import { parseHealth, type PcHealth, type PeerHealthFacts } from '../shared/pcHealth'

// ---- What the engine is given ----

export interface SyncProject {
  id: string
  name: string
  folder: string
}

export type StoreName = 'bindings' | 'jobs' | 'hosts' | 'cursor'

export interface RunThread {
  id: string
  title: string
  state: ThreadState
  report: string
  submissionId: string
}

export interface EngineDeps {
  link: SyncLink
  logs: SyncLogs
  // `protect` and `removeSync` (fresh review SF-5, SF-6) are left out by stand-ins that don't need them.
  files: Pick<SyncFiles, 'facts' | 'commonBase' | 'pack' | 'unpack' | 'removeWork' | 'repoOf'> & Partial<Pick<SyncFiles, 'protect' | 'removeSync' | 'stepPack' | 'stepTake'>>
  // Keeping the project's own git in step with the PCs it is synced with (syncGitStepCore.ts): git in the owner's
  // folder (through its allow-list), and whether rules files and git's settings files may come across with commits.
  // Left out (or the files code without stepPack/stepTake): git is never kept in step.
  step?: { git: StepGit; rulesTravel?(): boolean; waitMs?: number }
  store: { load(name: StoreName): unknown; save(name: StoreName, value: unknown): void }
  now(): number
  newId(): string // 32 hex digits
  // This Evani.App: its version, a hash of the Evani account it is signed in to, and whether it takes work now.
  app(): { version: string; account: string; takes: boolean }
  linkOff?(): SyncProblem | null // 'off' while Evani.Link is switched off
  // "Let my other PC run jobs on this PC" (linkJobsGate.ts jobsAllowedFrom): whether this PC takes jobs from that PC
  // now. false: its offers are declined, and every hello to it says so (its card shows the mirrored line). Left out:
  // always.
  jobsFrom?(pc: string): boolean
  // A linked PC's hello changed whether it takes jobs from this one, or who this PC is synced with changed.
  jobsChanged?(): void
  projects: {
    get(id: string): SyncProject | null // null: not a project that can be synced (EVANI AI, a quick chat, gone)
    list(): SyncProject[]
    create(name: string): Promise<SyncProject | null> // an empty project, the way "New project" makes one
  }
  // The main process's own Windows box. `signal`: closes the box as if No was pressed (the other PC's box for a sync
  // request closes by itself after `bindBoxMs`; fresh review SF-7).
  ask(q: OwnerQuestion, o?: { signal?: AbortSignal }): Promise<boolean>
  bindBoxMs?: number // how long the box for another PC's sync request stays up (tests). Left out: BIND_BOX_MS
  // CEO mode (OWN-13, docs/ceo-mode.md) in a project: whether it is on now, and where its decisions on sync cards are
  // written down (the CEO log, shown under "While you were away"). Left out: never on.
  ceo?: { on(projectId: string): boolean; log(e: { projectId: string; card: string; question: string; options: string[]; choice: string; reason: string }): void }
  run: {
    // Hands a prompt to this PC's own queue, once. `own`: typed on this PC (the owner's words here); false: typed
    // on another PC: a request under every rule of this PC, never the owner's last word here.
    start(projectId: string, text: string, job: string, o: { own: boolean }): Promise<void>
    // Takes a job that has not started out of this PC's queue. true: it was there and is gone, so it never runs
    // here. false: it isn't waiting any more (it started, or was never queued).
    cancel(projectId: string, job: string): boolean
    // The owner's Stop, sent from the PC a job was typed on (fresh review MF-1): what his Stop does here for that
    // job: its helpers end, and so does its turn when `turn` (the chat's turn is still the one that job began).
    // Left out: only a job still waiting in the queue can be ended.
    stop?(projectId: string, job: string, o: { turn: boolean }): Promise<void>
    // The PC a job was typed on turned off "Use Remote Computer's Resources" (src/shared/linkResources.ts): the job is
    // parked here. Its helpers stop at a safe step (within `ms`; past it they are ended), then end, and so does its turn
    // when `turn`. Its work folder stays: its changes go back as usual. Left out: as `stop`.
    park?(projectId: string, job: string, o: { turn: boolean; ms: number }): Promise<void>
    request(projectId: string, text: string): Promise<void> // a plain request to this project's own orchestrator
    busy(projectId: string): boolean
    open(projectId: string): boolean // this project takes work now (not paused)
    waiting(projectId: string): number // what it is running or has queued
    replies(projectId: string): string[] // the answers of the turn that just ended
  }
  load?(): { cpuFreePercent: number; mains: boolean }
  // "Use Remote Computer's Resources" (src/main/linkResourcesCore.ts): whether a job typed here may be placed on
  // another PC now. false: every job typed here runs here. Left out: yes.
  remoteOk?(): boolean
  // Who checks the texts that travel for keys and passwords: a process of its own, never this one (review 4, SF-2).
  // Left out: the app's own reader for texts (syncRedactCore.ts).
  redact?: Redactor
  packageMs?: number // how long one package may take (tests). Left out: SYNC_LIMITS.packageMs
  card(projectId: string, card: SyncJobCard): void
  changed(projectId: string): void
  log(line: string): void
  // The other PC's jobs (ORCH-38, src/shared/peerThreads.ts): what this PC answers a synced PC that asks for its jobs in
  // a project, read-only: the views its own list_threads and get_thread give, secrets scrubbed, within `maxBytes`.
  // Left out: this PC answers "unavailable".
  jobs?: {
    list(projectId: string, filter: string | undefined, maxBytes: number): Promise<{ text: string; isError: boolean }>
    get(projectId: string, id: string, maxBytes: number): Promise<{ text: string; isError: boolean }>
  }
  // Moving a running job to another PC (docs/job-handoff.md): a `handoff` message from a PC this project is synced
  // with, signed in to the same Evani account, for the handoff's own controller (jobHandoffCore.ts). Left out: dropped.
  handoff?: { receive(from: string, projectId: string, body: unknown): void }
  // The account's Evani.commons block state (docs/as-account-blocks.md, commonsBlocksCore.ts): a `blocks` message from a PC
  // synced with this one in any project, signed in to the same Evani account, with the same checks as a handoff. Left out: dropped.
  blocks?: { receive(from: string, body: unknown): void }
  // The project's mail domains and their sign-ins (SAFE-45, mailSyncCore.ts): a `mail` message from a PC this project is
  // synced with, signed in to the same Evani account, with the same checks as a handoff; and the Sync with… window's
  // mail line for each PC. Left out: dropped, and no line.
  mail?: { receive(from: string, projectId: string, body: unknown): void; view?(projectId: string, pc: string): SyncStepView | undefined }
  // This PC's health note for its hello (shared/pcHealth.ts): uptime, load, memory, jobs, last unexpected close.
  // Left out (or null): the hello carries none, as from an older Evani.App.
  health?(): PcHealth | null
  // A synced PC's hello brought its health note. `knownCloseAt`: its last unexpected close this PC knew of before it
  // (0: none), so a new one can be said once. Left out: nothing is told.
  // `projectIds`: the projects synced with it (where a notice about it goes).
  healthHeard?(pc: string, name: string, h: PcHealth, knownCloseAt: number, projectIds: string[]): void
}

// ---- Saved records ----

export type PeerState = 'asked' | 'on' | 'declined'

export interface PeerRec {
  name: string
  state: PeerState
  holds: boolean
  head: string
  gitWhy?: string // its head is '': why, as that PC said (syncFilesCore.ts GitWhy; left out: an older Evani.App)
  branch?: string // the branch its folder is on ('' or left out: none, or an older Evani.App that didn't say)
  recent: string[]
  dirty: boolean
  version: string
  account: string
  takes: boolean
  open: boolean
  jobs: number
  jobsOff?: boolean // its "Let my other PC run jobs on this PC" is off for this PC (its hello said so)
  helloAt: number
  health?: PcHealth // its last hello's health note (shared/pcHealth.ts); absent: an older Evani.App, or none yet
  askedAt: number
  late?: boolean // 'declined' because nobody answered the box on that PC in time (fresh review SF-7), not a No
}

export interface Binding {
  syncId: string
  projectId: string
  peers: Record<string, PeerRec>
  runOn: string // 'auto', 'here' or a PC id
  members: Record<string, string> // PCs known only through a synced PC (their entries are passed on): id -> name
  cleared?: boolean // synced with no PC any more, and sync's own folder for it was removed (fresh review SF-6)
  gone?: boolean // its project was removed from Evani.App: the binding goes once its folder could be cleared (MF-1)
}

export interface OfferFiles {
  fileId: string
  size: number
  sha256: string
  commit: string
  base: string
  approved: string[]
  transferApproved: boolean
}

// 'packing': the PC is chosen and the files it lacks are being read through and packed, beside the engine's line
// (review 4, SF-1). Nothing has been offered yet: no epoch is used, and no other PC knows of it.
type JobState = 'deciding' | 'packing' | 'ask-files' | 'offered' | 'cancelling' | 'placed' | 'here' | 'held' | 'lost' | 'ended'

// A prompt typed on this PC.
export interface JobRec {
  job: string
  syncId: string
  projectId: string
  text: string
  // What Send knew, kept until the prompt's copy is in the log (review 4, SF-1: Send answers at once; the copy is
  // checked for keys and passwords beside the line and written down afterwards). `logged` false: not written yet
  // (after a restart it is done again). Left out on a record from before: it was written when it was typed.
  shown?: string
  pictures?: number
  logged?: boolean
  card?: boolean // its card was shown when Send answered "elsewhere": it stays a card, wherever the job ends up
  runOn: string
  // A Reply to an answer another PC gave (prompt's `replyTo`): `runOn` is that PC and only that PC. While it can't
  // take it the job waits for it (placeJob `pinned`) and is delivered once when it is back. The owner's Run elsewhere
  // or Stop syncing lifts it. Left out on every other job.
  pin?: boolean
  stay: string // why it must run here, '' when it needn't
  at: number
  epoch: number
  state: JobState
  on: string
  why: string
  pack?: string // while 'packing': which packing this record waits for; any other's result is thrown away
  offeredAt: number
  heldKey: string
  heldAt: number
  declined: string[] // PCs that can't or won't take it in this round
  started: boolean // its PC said it started
  forceHere: boolean
  waitChosen: boolean
  awaySince: number // when its PC was first seen off, 0 while it is there
  unbound?: boolean // sync with its PC was stopped while the job was with it
  files: OfferFiles | null
  filesSent: boolean
  filesChoice: '' | 'send' | 'without'
  approved: string[]
  transferApproved: boolean
  // The PC the owner's answer on the files card was about (review 3, SF-3): "Send these files to <PC>?" is a yes
  // for that PC and this job only. '' while there is no answer.
  approvedFor?: string
  // Files that went without asking because this project is synced with the PC (SAFE-41, syncTrusts): what the card
  // would have asked about, in plain words, for the job's card. '' or left out: nothing of that kind went.
  trustNote?: string
  ask: { files: { path: string; why: string; size: number }[]; bytes: number; over: boolean } | null
  // Its changes on their way back. 'refused': they couldn't be taken here; the PC that ran it keeps its work folder
  // until this PC says they were taken (files.taken), so "Try again" asks it to send them once more ('again'; fresh
  // review SF-1). `tries`: how often that was asked.
  back: { fileId: string; size: number; sha256: string; commit: string; base: string; state: 'expected' | 'kept' | 'refused' | 'brought' | 'again'; ref: string; files: number; why: string; at: number; tries?: number } | null
  ceo?: boolean // typed while CEO mode was on in this project (fresh review SF-2 to SF-4)
  // The job's own mode changed after it was offered (setJobMode): sent to its PC again on every tick until that PC
  // says it follows it (`done`). Switching CEO mode itself on or off changes no job already asked for (OWN-13).
  mode?: { ceo: boolean; at: number; done: boolean }
  // Stop (fresh review MF-1). 'owner': his Stop, for this job: it never runs anywhere after this. 'sync': Stop syncing
  // with the PC that had it: there it ends, started or not; the owner can still run it again. `done`: that PC
  // confirmed (`ran`: it had started there). The stop is sent again until it is confirmed.
  stop?: { kind: 'owner' | 'sync'; at: number; done: boolean; ran: boolean }
  // "Use Remote Computer's Resources" was turned off while this job was with another PC (parkRemote): that PC was
  // asked to park it, for this epoch. `done`: it answered (`ran`: it had started there; `files`: its changes are on
  // their way back). The request is sent again until it is answered.
  park?: { epoch: number; pc: string; at: number; done: boolean; ran: boolean; files: boolean }
}

type HostState = 'files' | 'handed' | 'finished' | 'cancelled' | 'released' | 'declined'

// A job this PC took (or one typed here that runs here: `local`).
export interface HostRec {
  job: string
  syncId: string
  projectId: string
  from: string
  epoch: number
  seenEpoch: number
  cancelled: number[]
  state: HostState
  answer: 'accepted' | 'queued'
  why: string
  text: string
  local: boolean
  loose: boolean // a message that steers or carries on a turn here: it ends with that turn
  at: number
  files: OfferFiles | null
  work: string
  branch: string
  commit: string
  started: boolean
  turnEnded: boolean
  outcome: JobOutcome
  replies: string[] // hashes of the answers already written
  threads: Record<string, string> // run -> state and a hash of what was written for it
  back: { fileId: string; size: number; sha256: string; state: 'offered' | 'sending' | 'done'; held: boolean } | null
  // The typing PC said its changes were taken (files.taken): only then does the job's work folder go (fresh review
  // SF-1). Until then the work stays here, so the typing PC can ask for it again.
  moved?: boolean // handed over by the owner while it ran (job-handoff icon), not placed by a prompt typed there
  taken?: boolean
  stopped?: boolean // the owner's Stop came from the PC it was typed on (fresh review MF-1): nothing more of it starts
  // The PC it was typed on asked for it back (job.park): it stops at a safe step here; `parkTold`: that PC was told
  // it is parked, once its answers, its helpers' last states and its changes were on their way (tellParked).
  parked?: boolean
  parkTold?: boolean
  // Typed in CEO mode on a PC signed in to the same Evani account: its cards here are decided by CEO mode's rules,
  // as they would be there (fresh review SF-4).
  ceo?: boolean
}

// ---- Messages (channel evani.sync): every one checked, unknown kinds dropped ----

interface HelloSync {
  holds: boolean
  head: string
  gitWhy?: GitWhy // head is '': why (left out when there is a head, or by an older Evani.App)
  branch: string // the branch its folder is on (git in step, syncGitStepCore.ts); '' when none
  recent: string[]
  dirty: boolean
  open: boolean
  jobs: number
  have: Record<string, number>
  members: { id: string; name: string }[]
}

export type SyncMessage =
  // `health`: optional (shared/pcHealth.ts); an older Evani.App neither sends nor reads it.
  | { k: 'hello'; app: string; acct: string; takes: boolean; jobsHere: boolean; syncs: Record<string, HelloSync>; health?: PcHealth }
  | { k: 'bind.ask'; syncId: string; project: string; roots: string[] }
  | { k: 'bind.yes'; syncId: string; holds: boolean; head: string; gitWhy?: GitWhy }
  | { k: 'bind.no'; syncId: string; late: boolean } // `late`: nobody answered the box in time (SF-7)
  | { k: 'bind.end'; syncId: string }
  | { k: 'log.have'; syncId: string; have: Record<string, number> }
  | { k: 'log.entries'; syncId: string; entries: unknown[]; floor: number } // `floor`: the sender's own log starts after this number now
  // `ceo`: typed while CEO mode was on there (SF-4).
  | { k: 'job.offer'; syncId: string; job: string; epoch: number; text: string; files: OfferFiles | null; ceo: boolean }
  // The owner's Stop, from the PC the job was typed on (MF-1), and the running PC's answer once nothing of it runs
  // there any more (`ran`: it had started there).
  | { k: 'job.stop'; syncId: string; job: string; epoch: number }
  | { k: 'job.stopped'; job: string; epoch: number; ran: boolean }
  // The job's own mode (CEO mode or not) changed on the PC it was typed on, for that job only (OWN-13: a job keeps the
  // mode it was requested in; re-review 4, SF-2), and the running PC's answer once it follows it.
  | { k: 'job.mode'; syncId: string; job: string; epoch: number; ceo: boolean }
  | { k: 'job.moded'; job: string; epoch: number; ceo: boolean }
  // The owner turned off "Use Remote Computer's Resources" on the PC the job was typed on (src/shared/linkResources.ts):
  // the running PC parks it at a safe step and sends its progress back; its answer once it has (`ran`: it had started
  // there; `files`: its changed files are on their way, files.back).
  | { k: 'job.park'; syncId: string; job: string; epoch: number }
  | { k: 'job.parked'; job: string; epoch: number; ran: boolean; files: boolean }
  // The typing PC took the job's changes (its work folder there can go), or asks for them once more (SF-1).
  | { k: 'files.taken'; job: string; epoch: number; fileId: string }
  | { k: 'files.again'; job: string; epoch: number; n: number }
  | { k: 'job.claim'; job: string; epoch: number; state: 'accepted' | 'queued' }
  | { k: 'job.decline'; job: string; epoch: number; why: string }
  | { k: 'job.cancel'; syncId: string; job: string; epoch: number }
  | { k: 'job.cancelled'; job: string; epoch: number; started: boolean }
  | { k: 'job.release'; job: string; epoch: number; why: string }
  | { k: 'files.back'; job: string; epoch: number; files: OfferFiles }
  | { k: 'files.want'; job: string; epoch: number; fileId: string }
  // The other PC's jobs, read-only (ORCH-38): a question about this sync's project, and its answer (`q` pairs them).
  | { k: 'jobs.ask'; syncId: string; q: string; what: 'list' | 'get'; filter: string; id: string }
  | { k: 'jobs.answer'; q: string; state: PeerJobsState; text: string; isError: boolean }
  // Moving a running job (docs/job-handoff.md): its own messages, checked by shared/jobHandoff.ts parseHandoff.
  | { k: 'handoff'; syncId: string; body: unknown }
  // The account's block state (docs/as-account-blocks.md): snapshots, pick-up asks and answers.
  | { k: 'blocks'; syncId: string; body: unknown }
  // The project's mail domains and sign-ins (SAFE-45, mailSyncCore.ts): poke, ask, sealed state, done. An older
  // Evani.App drops this kind unread.
  | { k: 'mail'; syncId: string; body: unknown }
  // Keeping the project's own git in step (syncGitStepCore.ts): git.want, git.pack, git.get.
  | StepMessage

const hex32 = (v: unknown): v is string => typeof v === 'string' && HEX32.test(v)
const epochOf = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_EPOCH ? (v as number) : null)
const commitOf = (v: unknown, orEmpty = false): string | null => (typeof v === 'string' && (COMMIT.test(v) || (orEmpty && v === '')) ? v : null)
const words = (v: unknown, max: number): string => cleanText(typeof v === 'string' ? v : '', max).replace(/\s+/g, ' ')

function haveOf(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, number> = {}
  let n = 0
  for (const [pc, count] of Object.entries(v as Record<string, unknown>)) {
    if (++n > 64) break
    if (PC_ID.test(pc) && Number.isSafeInteger(count) && (count as number) >= 0) out[pc] = count as number
  }
  return out
}

function filesOf(f: any): OfferFiles | null {
  if (!f || typeof f !== 'object' || !hex32(f.fileId)) return null
  const commit = commitOf(f.commit)
  const base = commitOf(f.base, true)
  if (!commit || base === null || typeof f.sha256 !== 'string' || !SHA256.test(f.sha256)) return null
  if (!Number.isSafeInteger(f.size) || f.size <= 0 || f.size > SYNC_LIMITS.hardTransferBytes) return null
  const approved = Array.isArray(f.approved) ? f.approved.filter((p: unknown) => typeof p === 'string' && p.length <= 400).slice(0, 2000) : []
  return { fileId: f.fileId, size: f.size, sha256: f.sha256, commit, base, approved, transferApproved: f.transferApproved === true }
}

// What another PC may answer about its jobs (ORCH-38); offline, not running and no answer are only ever this PC's words.
const PEER_STATES: readonly PeerJobsState[] = ['answered', 'not-synced-there', 'other-account', 'refused', 'unavailable']
const JOB_ASKS_PER_10_MIN = 120 // what one PC may ask about this PC's jobs in ten minutes
const JOB_ANSWERS_AT_ONCE = 2 // answers being made for one PC at a time

export function parseMessage(raw: unknown): SyncMessage | null {
  if (typeof raw !== 'string' || raw.length > SYNC_LIMITS.messageBytes) return null
  let m: any
  try {
    m = JSON.parse(raw)
  } catch {
    return null
  }
  if (!m || typeof m !== 'object' || m.v !== 1 || typeof m.k !== 'string') return null
  if (STEP_KINDS.has(m.k)) return parseStepMessage(m)
  const epoch = epochOf(m.epoch)
  switch (m.k) {
    case 'hello': {
      if (!m.syncs || typeof m.syncs !== 'object' || Array.isArray(m.syncs)) return null
      const syncs: Record<string, HelloSync> = {}
      let n = 0
      for (const [id, raw] of Object.entries(m.syncs as Record<string, any>)) {
        if (++n > 200) break
        const have = haveOf(raw?.have)
        if (!hex32(id) || !raw || typeof raw !== 'object' || !have) continue
        const members = (Array.isArray(raw.members) ? raw.members : [])
          .filter((x: any) => x && typeof x.id === 'string' && PC_ID.test(x.id))
          .slice(0, 16)
          .map((x: any) => ({ id: x.id as string, name: pcName(x.name) }))
        syncs[id] = {
          holds: raw.holds === true,
          head: commitOf(raw.head) ?? '',
          ...(commitOf(raw.head) || !gitWhyOf(raw.gitWhy) ? {} : { gitWhy: gitWhyOf(raw.gitWhy) as GitWhy }),
          branch: stepBranch(raw.branch) ? raw.branch : '',
          recent: (Array.isArray(raw.recent) ? raw.recent : []).filter((c: unknown) => typeof c === 'string' && COMMIT.test(c)).slice(0, 64),
          dirty: raw.dirty === true,
          open: raw.open === true,
          jobs: Number.isSafeInteger(raw.jobs) && raw.jobs >= 0 ? Math.min(raw.jobs, 1000) : 0,
          have,
          members
        }
      }
      // jobsHere: false only when that PC's own jobs switch is off for this one (an older hello has no such word).
      const health = m.health === undefined ? null : parseHealth(m.health, Date.now())
      return { k: 'hello', app: words(m.app, 40), acct: words(m.acct, 80), takes: m.takes === true, jobsHere: m.jobsHere !== false, syncs, ...(health ? { health } : {}) }
    }
    case 'bind.ask': {
      if (!hex32(m.syncId)) return null
      const roots = (Array.isArray(m.roots) ? m.roots : []).filter((c: unknown) => typeof c === 'string' && COMMIT.test(c)).slice(0, 8)
      return { k: 'bind.ask', syncId: m.syncId, project: cleanName(m.project) || 'Project', roots }
    }
    case 'bind.yes':
      return hex32(m.syncId) ? { k: 'bind.yes', syncId: m.syncId, holds: m.holds === true, head: commitOf(m.head) ?? '', ...(commitOf(m.head) || !gitWhyOf(m.gitWhy) ? {} : { gitWhy: gitWhyOf(m.gitWhy) as GitWhy }) } : null
    case 'bind.no':
      return hex32(m.syncId) ? { k: 'bind.no', syncId: m.syncId, late: m.late === true } : null
    case 'bind.end':
      return hex32(m.syncId) ? { k: 'bind.end', syncId: m.syncId } : null
    case 'log.have': {
      const have = haveOf(m.have)
      return hex32(m.syncId) && have ? { k: 'log.have', syncId: m.syncId, have } : null
    }
    case 'log.entries':
      return hex32(m.syncId) && Array.isArray(m.entries) && m.entries.length <= SYNC_LIMITS.entriesPerMessage * 2
        ? { k: 'log.entries', syncId: m.syncId, entries: m.entries, floor: Number.isSafeInteger(m.floor) && m.floor > 0 ? m.floor : 0 }
        : null
    case 'job.offer': {
      if (!hex32(m.syncId) || !hex32(m.job) || epoch === null || typeof m.text !== 'string' || !m.text.trim()) return null
      const files = m.files === undefined || m.files === null ? null : filesOf(m.files)
      if (m.files && !files) return null
      return { k: 'job.offer', syncId: m.syncId, job: m.job, epoch, text: cleanText(m.text, SYNC_LIMITS.promptChars), files, ceo: m.ceo === true }
    }
    case 'job.stop':
      return hex32(m.syncId) && hex32(m.job) && epoch !== null ? { k: 'job.stop', syncId: m.syncId, job: m.job, epoch } : null
    case 'job.stopped':
      return hex32(m.job) && epoch !== null && typeof m.ran === 'boolean' ? { k: 'job.stopped', job: m.job, epoch, ran: m.ran } : null
    case 'job.park':
      return hex32(m.syncId) && hex32(m.job) && epoch !== null ? { k: 'job.park', syncId: m.syncId, job: m.job, epoch } : null
    case 'job.parked':
      return hex32(m.job) && epoch !== null && typeof m.ran === 'boolean' && typeof m.files === 'boolean' ? { k: 'job.parked', job: m.job, epoch, ran: m.ran, files: m.files } : null
    case 'job.mode':
      return hex32(m.syncId) && hex32(m.job) && epoch !== null && typeof m.ceo === 'boolean' ? { k: 'job.mode', syncId: m.syncId, job: m.job, epoch, ceo: m.ceo } : null
    case 'job.moded':
      return hex32(m.job) && epoch !== null && typeof m.ceo === 'boolean' ? { k: 'job.moded', job: m.job, epoch, ceo: m.ceo } : null
    case 'files.taken':
      return hex32(m.job) && epoch !== null && hex32(m.fileId) ? { k: 'files.taken', job: m.job, epoch, fileId: m.fileId } : null
    case 'files.again':
      return hex32(m.job) && epoch !== null && Number.isSafeInteger(m.n) && m.n >= 0 && m.n < 1000 ? { k: 'files.again', job: m.job, epoch, n: m.n } : null
    case 'job.claim':
      return hex32(m.job) && epoch !== null && (m.state === 'accepted' || m.state === 'queued') ? { k: 'job.claim', job: m.job, epoch, state: m.state } : null
    case 'job.decline':
    case 'job.release':
      return hex32(m.job) && epoch !== null ? { k: m.k, job: m.job, epoch, why: words(m.why, 200) } : null
    case 'job.cancel':
      return hex32(m.syncId) && hex32(m.job) && epoch !== null ? { k: 'job.cancel', syncId: m.syncId, job: m.job, epoch } : null
    case 'job.cancelled':
      return hex32(m.job) && epoch !== null && typeof m.started === 'boolean' ? { k: 'job.cancelled', job: m.job, epoch, started: m.started } : null
    case 'files.back': {
      const files = filesOf(m.files)
      return hex32(m.job) && epoch !== null && files ? { k: 'files.back', job: m.job, epoch, files } : null
    }
    case 'files.want':
      return hex32(m.job) && epoch !== null && hex32(m.fileId) ? { k: 'files.want', job: m.job, epoch, fileId: m.fileId } : null
    case 'jobs.ask':
      if (!hex32(m.syncId) || !hex32(m.q) || (m.what !== 'list' && m.what !== 'get')) return null
      return { k: 'jobs.ask', syncId: m.syncId, q: m.q, what: m.what, filter: words(m.filter, 40), id: words(m.id, 200) }
    case 'jobs.answer':
      if (!hex32(m.q) || typeof m.state !== 'string' || !(PEER_STATES as readonly string[]).includes(m.state) || typeof m.text !== 'string') return null
      return { k: 'jobs.answer', q: m.q, state: m.state as PeerJobsState, text: cleanText(m.text, SYNC_LIMITS.messageBytes), isError: m.isError === true }
    case 'handoff':
      return hex32(m.syncId) && m.body && typeof m.body === 'object' && !Array.isArray(m.body) ? { k: 'handoff', syncId: m.syncId, body: m.body } : null
    case 'blocks':
      return hex32(m.syncId) && m.body && typeof m.body === 'object' && !Array.isArray(m.body) ? { k: 'blocks', syncId: m.syncId, body: m.body } : null
    case 'mail':
      return hex32(m.syncId) && m.body && typeof m.body === 'object' && !Array.isArray(m.body) ? { k: 'mail', syncId: m.syncId, body: m.body } : null
    default:
      return null
  }
}

// ---- The engine ----

const hash = (...parts: (string | number)[]): string => createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32)
const MAX_CARDS = 60
const KEEP_MS = 30 * 24 * 3600_000 // a finished job's records
const ASK_AGAIN_MS = 10 * 60_000 // a PC that was told No isn't shown a box again this soon
const SYNC_ID_ALIKE = 12 // two sync ids that share this many first digits are too alike to both be taken
const AWAY_MS = 45_000 // a running PC off this long: its card asks
const FILE_WAIT_MS = 15 * 60_000
export const BIND_BOX_MS = 5 * 60_000 // the box for another PC's sync request closes as No after this (SF-7)
const CEO_HELD_MS = 60_000 // CEO mode lets a job wait this long for a PC before it runs it on this PC (SF-2)
const CEO_RETRIES = 2 // how often CEO mode asks again by itself for changes that couldn't be taken (SF-1)

const TEN_MIN = 10 * 60_000

export const STAY_TOO_LONG = 'It is too long to send to another PC.'
export const STAY_SECRET = 'It holds a key or password, and those stay on this PC.'
export const STAY_UNCHECKED = 'It couldn’t be checked for keys and passwords, so it stays on this PC.'
export const STAY_PICTURES = 'It has pictures, and those stay on this PC.'
export const STAY_STEER = 'It steers work that is running on this PC.'
export const STAY_CONTINUES = 'It carries on work that is running on this PC.'

const newPeer = (name: string, state: PeerState, at: number): PeerRec => ({ name, state, holds: false, head: '', recent: [], dirty: false, version: '', account: '', takes: false, open: false, jobs: 0, helloAt: 0, askedAt: at })

// An offer declined because "Let my other PC run jobs on this PC" is off here (the typing PC runs it elsewhere).
export const JOBS_OFF_HERE = 'Jobs from other PCs are switched off on this PC.'

// How a PC's git stands, for the window (nothing shown while there is nothing to say).
const stepOf = (v: StepView): SyncStepView | undefined => (v.kind === 'none' || !v.line ? undefined : { kind: v.kind, line: v.line })

export function createSyncEngine(d: EngineDeps) {
  // Keeping the project's own git in step: made at the end, once everything it uses is there (null: not wired).
  let gitStep: GitStep | null = null
  let me: { id: string; name: string } | null = null
  let problem: SyncProblem | null = null
  let stopped = false
  const linkPeers = new Map<string, SyncPeer>()
  const missing = new Map<string, number>() // a bound PC that Evani.Link no longer lists: how many times in a row
  let lastHello = 0
  const theirHave = new Map<string, number>() // `${syncId}:${pc}` -> how much of this PC's own log that PC holds, as far as known
  const myFacts = new Map<string, { at: number; facts: FolderFacts }>()
  const cardSigs = new Map<string, string>()
  const refused = new Map<string, number>() // pc -> when this PC last said No to a request of its
  // What Evani.Link last refused a send for: Premium or the token (shown in the window until a send goes through),
  // and the PCs whose outbox is full.
  let sendProblem: SyncProblem | null = null
  const outboxFullFor = new Set<string>()
  // Caps on what one PC can make this PC do: when it last did each thing.
  const offersBy = new Map<string, number[]>() // pc -> its new job offers
  const asksBy = new Map<string, number[]>() // pc -> the boxes it raised here
  const cardsBy = new Map<string, number[]>() // pc -> new chat cards for jobs typed on it
  const endsBy = new Map<string, number[]>() // pc -> the "not synced here" answers it was sent
  const endedAt = new Map<string, number>() // `${pc}:${syncId}` -> when it was last told so
  const within = (m: Map<string, number[]>, pc: string, max: number): boolean => {
    const recent = (m.get(pc) ?? []).filter((t) => d.now() - t < TEN_MIN)
    if (recent.length >= max) {
      m.set(pc, recent)
      return false
    }
    m.set(pc, [...recent, d.now()])
    return true
  }
  let floodLogged = 0
  // The other PC's jobs (ORCH-38): questions this PC asked, waiting for their answer, and what it answers others.
  const jobAsks = new Map<string, { pc: string; done: (r: Extract<SyncMessage, { k: 'jobs.answer' }>) => void }>()
  const jobAsksBy = new Map<string, number[]>()
  const answering = new Map<string, number>()
  const askQueue: { from: string; m: Extract<SyncMessage, { k: 'bind.ask' }> }[] = []
  // A box still on the screen after its time ran out (re-review 4, SF-1): pc -> the sync id it asks about. A request
  // from that PC meanwhile raises no second box: for the same sync the box on the screen answers it; another one
  // waits (the latest only) until that box is answered.
  const lateBoxes = new Map<string, string>()
  const heldAsks = new Map<string, { from: string; m: Extract<SyncMessage, { k: 'bind.ask' }> }>()
  const slots: string[] = [] // the PCs the window was shown, each by its number (numberOf)
  let asking = false
  let askDrain: Promise<void> = Promise.resolve()

  const list = <T>(name: StoreName): T[] => {
    try {
      const v = d.store.load(name)
      return Array.isArray(v) ? (v as T[]) : []
    } catch {
      return []
    }
  }
  const bindings: Binding[] = list<Binding>('bindings').filter((b) => b && hex32(b.syncId) && typeof b.projectId === 'string' && b.peers && typeof b.peers === 'object')
  for (const b of bindings) b.members ??= {}
  const jobs = new Map<string, JobRec>(list<JobRec>('jobs').filter((r) => r && hex32(r.job)).map((r) => [r.job, r]))
  const hosts = new Map<string, HostRec>(list<HostRec>('hosts').filter((r) => r && hex32(r.job)).map((r) => [r.job, r]))
  let cursor = Number(d.store.load('cursor')) || 0

  const save = (name: 'bindings' | 'jobs' | 'hosts'): void => {
    try {
      d.store.save(name, name === 'bindings' ? bindings : name === 'jobs' ? [...jobs.values()] : [...hosts.values()])
    } catch (e) {
      d.log(`sync: saving ${name} failed: ${String((e as Error)?.message ?? e)}`)
    }
  }

  // One thing at a time: every message, tick and request runs to its end before the next.
  let chain: Promise<unknown> = Promise.resolve()
  const lock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => undefined)
    return next
  }
  // What never waits in that line (review 4, SF-1 and SF-2): anything that waits for the reader, which may take
  // seconds over one text and minutes over a package's files. Such a step runs beside the line: it catches its own
  // errors, looks at `stopped` before it changes anything, takes the line only for the short step that uses its
  // result (and checks there that the result is still wanted), and is counted here so `idle` can wait for it.
  const aside = new Set<Promise<void>>()
  const beside = (what: string, fn: () => Promise<void>): void => {
    const p: Promise<void> = (async () => {
      try {
        await fn()
      } catch (e) {
        d.log(`sync: ${what} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      }
    })()
    aside.add(p)
    void p.then(() => aside.delete(p))
  }
  // Evani.App's own process never works long at a stretch on what other PCs sent: after 15 ms of it, whatever else
  // waits for this process (the window, the chat, a Send) gets its turn before the next message is looked at.
  let sliceAt = performance.now()
  const breathe = async (): Promise<void> => {
    if (performance.now() - sliceAt < 15) return
    await new Promise<void>((resolve) => setImmediate(resolve))
    sliceAt = performance.now()
  }
  const redact: Redactor = d.redact ?? createRedactor()

  // Packages (review 4, SF-1): the files that go with a job, a package that arrived, a job's changes on their way
  // back. Reading them through, packing and opening take as long as the reader needs, file by file, so none of it
  // happens in the engine's line: it runs beside it, one package at a time, in a line of its own. The engine's line
  // is taken only before (the record says what is under way) and after (the result is used only if the record still
  // waits for exactly that step: a cancel, a Stop syncing or a restart in between wins).
  const packageMs = d.packageMs ?? SYNC_LIMITS.packageMs
  let fileChain: Promise<unknown> = Promise.resolve()
  const fileWork = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = fileChain.then(fn, fn)
    fileChain = next.catch(() => undefined)
    return next
  }
  // The files code keeps to a package's time itself. Should a step still not have answered a while after that, the
  // engine stops waiting for it: `late` stands in for its answer, so the job moves on (it runs where it was typed).
  // The caller still waits for the step's real end before the next package's turn, and clears away what it left.
  async function inTime<T>(op: Promise<T>, late: T): Promise<{ r: T; gaveUp: boolean }> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const tooLate = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), packageMs + Math.min(30_000, packageMs / 10))
      timer.unref?.()
    })
    try {
      const r = await Promise.race([op, tooLate])
      return r === null ? { r: late, gaveUp: true } : { r, gaveUp: false }
    } finally {
      clearTimeout(timer)
    }
  }
  const failWords = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200)
  // A packed bundle, into Evani.Link's own folder for sending. Not in one step that holds this process up: a
  // package may be a gigabyte.
  async function toOutbox(file: string, fileId: string): Promise<boolean> {
    try {
      const out = d.link.outDir()
      await fs.promises.mkdir(out, { recursive: true })
      await fs.promises.copyFile(file, path.join(out, `${fileId}.bundle`))
      await fs.promises.rm(file, { force: true })
      return true
    } catch (e) {
      d.log(`sync: the package couldn’t be put in Evani.Link’s folder: ${failWords(e)}`)
      await fs.promises.rm(file, { force: true }).catch(() => undefined)
      return false
    }
  }
  const fromOutbox = async (fileId: string): Promise<void> => {
    try {
      await fs.promises.rm(path.join(d.link.outDir(), `${fileId}.bundle`), { force: true })
    } catch {}
  }
  const packing = new Set<string>() // the packings under way for jobs typed here, each by its own token (JobRec.pack)
  const opening = new Set<string>() // jobs whose package is being opened here
  const takingBack = new Set<string>() // jobs typed here whose changes are being opened
  const packingBack = new Set<string>() // jobs that ran here whose changes are being packed

  const bySync = (syncId: string): Binding | undefined => bindings.find((b) => b.syncId === syncId)
  const byProject = (projectId: string): Binding | undefined => bindings.find((b) => b.projectId === projectId)
  const isOn = (b: Binding | undefined, pc: string): boolean => !!b && b.peers[pc]?.state === 'on'
  // This PC's jobs switch for that PC (fails closed when the switch can't be asked).
  const jobsFrom = (pc: string): boolean => {
    if (!d.jobsFrom) return true
    try {
      return d.jobsFrom(pc) === true
    } catch {
      return false
    }
  }
  const onPeers = (b: Binding): string[] => Object.keys(b.peers).filter((pc) => b.peers[pc].state === 'on')
  const synced = (b: Binding | undefined): b is Binding => !!b && onPeers(b).length > 0
  const nameOf = (b: Binding | undefined, pc: string): string => (me && pc === me.id ? me.name : b?.peers[pc]?.name || b?.members[pc] || linkPeers.get(pc)?.name || 'Another PC')
  // "Use Remote Computer's Resources" (linkResourcesCore.ts), read live. Unreadable: off (a job then runs here).
  const remoteOk = (): boolean => {
    try {
      return d.remoteOk?.() !== false
    } catch {
      return false
    }
  }
  // CEO mode in a project, read live (OWN-13). Unreadable: off.
  const ceoNow = (projectId: string): boolean => {
    try {
      return !!d.ceo?.on(projectId)
    } catch {
      return false
    }
  }
  const flood = (what: string): void => {
    if (d.now() - floodLogged < 60_000) return
    floodLogged = d.now()
    d.log(`sync: ${what}`)
  }

  // ---- Talking to Evani.Link ----

  const note = (e: unknown, what: string): void => {
    const p = linkProblemOf(e)
    // Premium and a refused token are about sending: they show until a send goes through (post).
    if (p === 'needs-premium' || p === 'link-refused') sendProblem = p
    else if (p) problem = p
    d.log(`sync: ${what} failed: ${String((e as { code?: string })?.code ?? (e as Error)?.message ?? e).slice(0, 120)}`)
  }

  // `idParts`: what makes this message itself, so a resend is the same message for Evani.Link. None: sent afresh.
  async function post(to: string, m: Record<string, unknown>, idParts?: (string | number)[]): Promise<boolean> {
    const body = JSON.stringify({ v: 1, ...m })
    if (Buffer.byteLength(body) > SYNC_LIMITS.messageBytes) {
      d.log(`sync: a ${String(m.k)} message was too big to send (${Buffer.byteLength(body)} bytes)`)
      return false
    }
    try {
      await d.link.send(to, idParts ? hash(...idParts) : hash(String(m.k), d.newId()), body)
      sendProblem = null
      outboxFullFor.delete(to)
      return true
    } catch (e) {
      if (outboxFull(e)) outboxFullFor.add(to)
      note(e, `sending ${String(m.k)} (${refusalWords(e, 'message')})`)
      return false
    }
  }

  async function init(): Promise<boolean> {
    if (me) return true
    if (d.linkOff?.()) return false
    try {
      me = await d.link.me()
      if (me) problem = null
    } catch (e) {
      note(e, 'asking Evani.Link who this PC is')
    }
    return !!me
  }

  async function refreshPeers(): Promise<boolean> {
    try {
      const peers = await d.link.peers()
      linkPeers.clear()
      for (const p of peers) linkPeers.set(p.id, p)
      if (problem !== 'old-link') problem = null
      return true
    } catch (e) {
      note(e, 'listing the linked PCs')
      return false
    }
  }

  // ---- This PC's own copy of a project ----

  const lastWhy = new Map<string, string>() // project id: why its copy last showed no saved version ('' : it did)
  // What a hello or bind.yes says beside an empty commit: why (nothing when there is a commit).
  const whyOf = (f: FolderFacts): { gitWhy?: GitWhy } => (f.head ? {} : { gitWhy: f.why ?? 'git-failed' })
  // What another PC said about why its copy shows no saved version: kept, and logged here once each time it changes.
  function peerWhy(b: Binding, p: PeerRec, head: string, said: GitWhy | undefined): string {
    const why = head ? '' : (said ?? '')
    if (why && why !== 'not-repo' && why !== (p.gitWhy ?? '')) d.log(`sync: ${p.name} shows no saved version of ${d.projects.get(b.projectId)?.name ?? 'the project'}: ${gitWhyWords(why)}`)
    return why
  }
  async function factsOf(projectId: string, fresh = false): Promise<FolderFacts> {
    const had = myFacts.get(projectId)
    // A copy git couldn't read (it timed out, couldn't start, refused the folder) is read again, never kept.
    const settled = (f: FolderFacts): boolean => f.git || f.why === 'not-repo' || f.why === 'no-folder' || f.why === 'no-project'
    if (had && !fresh && d.now() - had.at < 10_000 && settled(had.facts)) return had.facts
    const proj = d.projects.get(projectId)
    let facts: FolderFacts = { ...NO_FACTS, why: 'no-project' }
    try {
      if (proj) facts = await d.files.facts(proj.folder)
    } catch (e) {
      facts = { ...NO_FACTS, why: 'git-failed' }
      d.log(`sync: reading this PC's copy of ${proj?.name ?? 'a project'} failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`)
    }
    if (!facts.git && !facts.why) facts = { ...facts, why: 'git-failed' }
    // Why this PC's copy shows no saved version: logged here once each time it changes (the other PCs are told too).
    const why = facts.git ? '' : (facts.why ?? '')
    if (why !== (lastWhy.get(projectId) ?? '')) {
      lastWhy.set(projectId, why)
      if (why && why !== 'not-repo') d.log(`sync: this PC's copy of ${proj?.name ?? 'a project'} shows no saved version: ${gitWhyWords(why)}`)
    }
    myFacts.set(projectId, { at: d.now(), facts })
    return facts
  }
  const hasFiles = (projectId: string, f: FolderFacts): boolean => {
    if (f.git) return true
    const proj = d.projects.get(projectId)
    try {
      return !!proj && fs.readdirSync(proj.folder).some((n) => n !== '.git')
    } catch {
      return false
    }
  }

  // ---- The logs: writing, sending what a PC lacks, the cards ----

  const dirty = new Set<string>() // sync ids with something new to send or show

  // An entry of this PC's own log that holds no text of anyone's (where a job is, how it stands). Should one with
  // text ever come this way, its text is replaced by the note: nothing unchecked is written.
  function write(b: Binding, body: Exclude<Parameters<SyncLogs['write']>[2], { kind: 'prompt' | 'reply' | 'thread' }>): void {
    if (!me) return
    d.logs.write(b.syncId, me.id, body, d.now(), uncheckedText)
    dirty.add(b.syncId)
  }

  // An entry with text in it (a prompt's copy, an answer, a helper's title and report): the text is checked for keys
  // and passwords first, in a process of its own, and what is found is replaced by the rule's name. `checked`: the
  // answers, when the caller had the texts checked already. false: nothing was written (Evani.App is closing: a
  // text that could no longer be checked is never written down as "couldn't be checked").
  async function writeText(b: Binding, body: Extract<Parameters<SyncLogs['write']>[2], { kind: 'prompt' | 'reply' | 'thread' }>, checked?: (text: string) => string): Promise<boolean> {
    if (!me || stopped) return false
    const stand = checked ?? (await redact.many(textsOf(body), { budgetMs: SYNC_LIMITS.redactMs }))
    if (!me || stopped) return false
    d.logs.write(b.syncId, me.id, body, d.now(), stand)
    dirty.add(b.syncId)
    return true
  }

  // A prompt's own texts, checked one by one: what was found in each, and what stands in each one's place.
  async function checked(texts: string[]): Promise<{ found: Map<string, Redacted>; stand: (text: string) => string }> {
    const found = new Map<string, Redacted>()
    for (const t of texts) if (!found.has(t)) found.set(t, await redact.one(t))
    return { found, stand: (text) => found.get(text)?.text ?? uncheckedText() }
  }

  // This PC's own log, to a PC that lacks some of it. Only its own: every PC's entries come from that PC itself.
  // An entry always fits a message (its text was cut to fit when it was written), so nothing here can stall.
  async function sendLog(b: Binding, pc: string): Promise<void> {
    if (!me) return
    const key = `${b.syncId}:${pc}`
    for (let i = 0; i < 6; i++) {
      let { entries, floor } = d.logs.missingFor(b.syncId, me.id, theirHave.get(key) ?? 0)
      if (!entries.length) return
      const body = () => ({ k: 'log.entries', syncId: b.syncId, entries, ...(floor ? { floor } : {}) })
      while (entries.length > 1 && Buffer.byteLength(JSON.stringify({ v: 1, ...body() })) > SYNC_LIMITS.messageBytes) entries = entries.slice(0, Math.ceil(entries.length / 2))
      if (!(await post(pc, body()))) return
      theirHave.set(key, entries[entries.length - 1].n)
    }
  }

  async function flush(): Promise<void> {
    for (const syncId of [...dirty]) {
      dirty.delete(syncId)
      const b = bySync(syncId)
      if (!b) continue
      for (const pc of onPeers(b)) await sendLog(b, pc)
      emitCards(b)
    }
    await tellParked()
  }

  // A job parked here (job.park) is answered once it has ended here: after its answers and its helpers' last states
  // went out in this PC's log (just above), with its changes on their way (files.back) or none to send. Again on every
  // tick until it was sent.
  async function tellParked(): Promise<void> {
    for (const h of hosts.values()) {
      if (!h.parked || h.parkTold || h.local || h.state !== 'finished') continue
      if (!(await post(h.from, { k: 'job.parked', job: h.job, epoch: h.epoch, ran: true, files: !!h.back && !h.taken }, ['job.parked', h.job, h.epoch]))) continue
      h.parkTold = true
      save('hosts')
    }
  }

  function askOf(b: Binding, rec: JobRec | undefined): SyncAsk | null {
    if (!rec) return null
    const pc = rec.on ? nameOf(b, rec.on) : 'another PC'
    // Its changes came back: bring them in. Or they couldn't be taken here: that PC still holds them (SF-1).
    const changes: SyncAsk | null =
      rec.back?.state === 'kept'
        ? {
            kind: 'changes',
            question: `${pc} changed ${rec.back.files === 1 ? '1 file' : `${rec.back.files} files`}. Bring them into this project?`,
            detail: 'The changes are in Evani.App’s own sync folder; your project folder is untouched. Bringing them in asks this project’s orchestrator to review and merge them by the project’s usual rules. Nothing is pushed.',
            options: [{ id: 'bring', label: 'Bring them in', what: 'This PC’s orchestrator reviews and merges them.' }]
          }
        : rec.back?.state === 'refused' && rec.on
          ? {
              kind: 'retry',
              question: `${pc}’s changes couldn’t be taken here. Try again?`,
              detail: `They couldn’t be taken: ${rec.back.why}. Nothing is lost: ${pc} still holds them in its work folder for this job.${isOn(b, rec.on) ? '' : ` This project isn’t synced with ${pc} any more, so they can’t be asked for again.`}`,
              options: isOn(b, rec.on) ? [{ id: 'again', label: 'Try again', what: `${pc} sends them once more, and this PC checks them again.` }] : []
            }
          : null
    // After the owner's own Stop nothing more is asked about where it runs.
    if (rec.stop?.kind === 'owner') return changes
    if (rec.state === 'ask-files' && rec.ask) {
      const shown = rec.ask.files.slice(0, 12).map((f) => `${f.path} (${sizeWords(f.size)}, ${heldWords(f.why)})`)
      const more = rec.ask.files.length > shown.length ? ` and ${rec.ask.files.length - shown.length} more` : ''
      return {
        kind: 'files',
        question: rec.ask.files.length ? `Send ${rec.ask.files.length === 1 ? 'this file' : `these ${rec.ask.files.length} files`} to ${pc}?` : `Send ${sizeWords(rec.ask.bytes)} to ${pc}?`,
        detail: `${pc} doesn’t have everything this job needs. ${rec.ask.files.length ? `Only code and documents within the size limits go by themselves; these need your yes: ${shown.join('; ')}${more}.` : ''}${rec.ask.over ? ` The whole transfer is ${sizeWords(rec.ask.bytes)}, over the ${sizeWords(SYNC_LIMITS.transferBytes)} limit.` : ''}`.trim(),
        options: [
          { id: 'send', label: 'Send them', what: `They go to ${pc}, into Evani.App’s own work folder there.` },
          { id: 'without', label: 'Send without them', what: `The job runs on ${pc} without those files.` },
          { id: 'here', label: 'Run it on this PC', what: 'Nothing is sent.' }
        ]
      }
    }
    if (rec.waitChosen) return changes
    // Sync with its PC was stopped while the job was with it: it was taken out of that PC's queue there, or, when it
    // had started, stopped there (MF-1). Its result no longer comes back.
    if (rec.unbound && (rec.state === 'cancelling' || rec.state === 'lost'))
      return {
        kind: 'lost',
        question: `Sync with ${pc} was stopped while it had this. Run it again?`,
        detail: rec.stop?.done
          ? `${pc} confirmed it ${rec.stop.ran ? `stopped it there. What it had done stays on ${pc}; sync never clears a job’s changes nobody has taken` : 'never started it'}. Running it again starts it afresh.`
          : `${pc} was told to stop it: it is taken out of its queue there, or stopped if it had started, as soon as ${pc} hears of it. Running it again before ${pc} confirms could run it twice.`,
        options: [
          { id: 'elsewhere', label: 'Run it again', what: 'Another synced PC, or this one, runs it now.' },
          { id: 'wait', label: 'Leave it', what: 'Nothing more is run for it.' }
        ]
      }
    if (rec.state === 'cancelling')
      return {
        kind: 'silent',
        question: `${pc} hasn’t answered. Run this somewhere else?`,
        detail: `It was offered to ${pc}, which may be off. If ${pc} did start it, running it elsewhere runs it twice; the earlier result is then marked replaced.`,
        options: [
          { id: 'wait', label: `Wait for ${pc}`, what: 'It carries on as soon as that PC answers.' },
          { id: 'elsewhere', label: 'Run elsewhere', what: 'Another synced PC, or this one, runs it now.' }
        ]
      }
    if (rec.state === 'lost')
      return {
        kind: 'lost',
        question: `${pc} went offline after it took this. Wait, or run it again?`,
        detail: `Evani.App never runs a job a second time by itself. If ${pc} finishes it after all, the earlier result is marked replaced.`,
        options: [
          { id: 'wait', label: `Wait for ${pc}`, what: 'Its result shows here when that PC is back.' },
          { id: 'elsewhere', label: 'Run it again', what: 'Another synced PC, or this one, runs it now.' }
        ]
      }
    if (rec.state === 'held')
      return {
        kind: 'waiting',
        question: rec.on ? `Waiting for ${pc}. Run it somewhere else instead?` : 'No synced PC can run this right now. Run it on this PC?',
        detail: rec.on ? (rec.pin ? `It is your reply to ${pc}’s answer, so it goes to ${pc} once, as soon as that PC is back.` : `You picked ${pc} and no other synced PC has the files, so it waits until that PC is back.`) : 'It is tried again by itself.',
        options: [...(rec.on ? [{ id: 'elsewhere', label: 'Run elsewhere', what: 'Evani.App picks another PC; files it lacks are sent within the limits.' }] : []), { id: 'here', label: 'Run it on this PC', what: 'It starts here now.' }]
      }
    return changes
  }

  // The card's Stop (MF-1): a job typed here that may still run, or wait, somewhere.
  const canStop = (rec: JobRec | undefined): boolean => !!rec && !rec.stop && ['deciding', 'packing', 'ask-files', 'held', 'offered', 'cancelling', 'placed', 'lost'].includes(rec.state)
  function stopWords(b: Binding, rec: JobRec): string {
    const s = rec.stop
    if (!s || s.kind !== 'owner') return ''
    const pc = rec.on && me && rec.on !== me.id ? nameOf(b, rec.on) : ''
    if (!pc) return ' You stopped it before it started.'
    if (!s.done) return ` You stopped it. Waiting for ${pc} to confirm; it never starts there after this.`
    return s.ran ? ` You stopped it, and ${pc} ended it there.` : ` You stopped it before it started on ${pc}.`
  }

  function cardOf(b: Binding, j: SyncJob): SyncJobCard | null {
    if (!me) return null
    const rec = j.typedOn === me.id ? jobs.get(j.job) : undefined
    const typedHere = j.typedOn === me.id
    const onHere = j.on === me.id
    const ask = askOf(b, rec)
    // A job that got its card when Send answered "elsewhere" keeps it, wherever it ends up: no card is left
    // behind saying "Choosing the PC…" for a job that then ran here.
    const carded = !!rec?.card
    if (onHere && !ask && j.epoch === 0 && !j.replaced.length && !carded) return null // it shows as this chat's own message
    if (typedHere && j.state === 'deciding' && !ask && !carded) return null
    const typedOn = nameOf(b, j.typedOn)
    const on = j.on ? nameOf(b, j.on) : ''
    let line = jobLine({ state: j.state, on, onHere, typedOn, typedHere, waitWhy: j.waitWhy, placedWhy: j.placedWhy })
    if (rec?.back?.state === 'refused') line += ` Its changed files couldn’t be taken: ${rec.back.why}. ${on || 'That PC'} still holds them.`
    if (rec?.back?.state === 'again') line += ` Its changed files were asked for again from ${on || 'that PC'}.`
    if (rec?.back?.state === 'brought') line += ' Its changes were handed to this project’s orchestrator.'
    if (rec?.trustNote) line += ` ${rec.trustNote}`
    if (rec) line += stopWords(b, rec)
    if (rec?.park) line += parkLine(rec, nameOf(b, rec.park.pc))
    return {
      id: cardId(j.job),
      projectId: b.projectId,
      job: j.job,
      typedOn,
      typedHere,
      on,
      onHere,
      text: cleanText(j.shown || j.text, 4000),
      pictures: j.pictures,
      state: j.state,
      line,
      replies: j.replies.slice(-3).map((t) => cleanText(t, 6000)),
      threads: j.threads.slice(-30).map((t) => ({ title: t.title, state: t.state, report: cleanText(t.report, 3000) })),
      held: j.held.slice(0, 50).map((h) => ({ path: h.path, why: heldWords(h.why) })),
      replaced: j.replaced.map((r) => ({ on: nameOf(b, r.on), text: cleanText(r.text, 1500) })),
      changed: rec?.back?.files || j.changed,
      ask,
      // Only on the PC it was typed on, while it may still run or wait somewhere (and its log doesn't say it ended).
      canStop: canStop(rec) && !['done', 'failed', 'stopped'].includes(j.state),
      at: j.at
    }
  }

  // Send answered "it is with another PC, or waits": the job's card is in the chat at once, from the record itself
  // (its copy for the log is written a moment later, and the card then follows the log like any other).
  function firstCard(b: Binding, rec: JobRec): void {
    if (!me) return
    rec.card = true
    save('jobs')
    const c = cardOf(b, { job: rec.job, typedOn: me.id, at: rec.at, text: rec.text, shown: rec.shown ?? rec.text, pictures: rec.pictures ?? 0, runOn: rec.runOn, epoch: 0, on: '', state: 'deciding', waitWhy: null, placedWhy: '', replies: [], threads: [], changed: 0, held: [], replaced: [], order: 0 })
    if (!c) return
    cardSigs.set(c.id, JSON.stringify(c))
    try {
      d.card(b.projectId, c)
      d.changed(b.projectId)
    } catch {}
  }

  function emitCards(b: Binding): void {
    for (const j of d.logs.jobs(b.syncId).slice(-MAX_CARDS)) {
      const c = cardOf(b, j)
      if (!c) continue
      const sig = JSON.stringify(c)
      if (cardSigs.get(c.id) === sig) continue
      // A new card for a job typed on another PC: only so many in ten minutes from one PC (the rest show later).
      if (!cardSigs.has(c.id) && me && j.typedOn !== me.id && !within(cardsBy, j.typedOn, SYNC_LIMITS.cardsPer10Min)) {
        flood(`too many new jobs from ${nameOf(b, j.typedOn)} at once: their cards show later`)
        dirty.add(b.syncId)
        continue
      }
      cardSigs.set(c.id, sig)
      try {
        d.card(b.projectId, c)
      } catch {}
    }
    try {
      d.changed(b.projectId)
    } catch {}
  }

  // ---- Hello: how this PC stands, to every PC it is synced with ----

  async function sayHello(only?: string): Promise<void> {
    if (!me) return
    lastHello = d.now()
    const to = new Map<string, Record<string, HelloSync>>()
    for (const b of bindings) {
      const peers = onPeers(b).filter((pc) => !only || pc === only)
      if (!peers.length) continue
      const f = await factsOf(b.projectId, true)
      const waiting = [...hosts.values()].filter((h) => h.projectId === b.projectId && h.state === 'files').length
      const mine: HelloSync = {
        holds: hasFiles(b.projectId, f),
        head: f.head,
        ...whyOf(f),
        branch: f.branch ?? '',
        recent: f.recent.slice(0, 64),
        dirty: f.dirty,
        open: !!d.projects.get(b.projectId) && d.run.open(b.projectId),
        jobs: d.run.waiting(b.projectId) + waiting,
        have: d.logs.have(b.syncId),
        members: onPeers(b).map((id) => ({ id, name: b.peers[id].name }))
      }
      for (const pc of peers) to.set(pc, { ...(to.get(pc) ?? {}), [b.syncId]: mine })
    }
    const app = d.app()
    let health: PcHealth | null = null
    try {
      health = d.health?.() ?? null
    } catch {}
    // A PC with many synced projects says hello in several messages, each well inside what one message may hold.
    for (const [pc, syncs] of to) {
      let part: Record<string, HelloSync> = {}
      let bytes = 0
      const send = async (): Promise<void> => {
        if (Object.keys(part).length) await post(pc, { k: 'hello', app: app.version, acct: app.account, takes: app.takes, jobsHere: jobsFrom(pc), syncs: part, ...(health ? { health } : {}) })
        part = {}
        bytes = 0
      }
      for (const [syncId, mine] of Object.entries(syncs)) {
        const size = Buffer.byteLength(JSON.stringify(mine)) + 40
        if (bytes && bytes + size > SYNC_LIMITS.helloBytes) await send()
        part[syncId] = mine
        bytes += size
      }
      await send()
    }
  }

  // ---- Placing a job typed here ----

  const pcFacts = async (b: Binding, rec: JobRec): Promise<PcFacts[]> => pcFactsWith(b, rec, await factsOf(b.projectId))
  // The same from what is known of this PC's folder already: nothing is asked of git (Send's own answer).
  function pcFactsWith(b: Binding, rec: JobRec, mine: FolderFacts): PcFacts[] {
    const app = d.app()
    const load = d.load?.() ?? { cpuFreePercent: 50, mains: true }
    const iHold = hasFiles(b.projectId, mine)
    // "Use Remote Computer's Resources" off (or turning off): no other PC is a candidate, so it runs here.
    const others: PcFacts[] = (remoteOk() ? onPeers(b) : []).map((id) => {
      const p = b.peers[id]
      const lp = linkPeers.get(id)
      const sameCommit = mine.git && p.holds && !!p.head && p.head === mine.head && !mine.dirty && !p.dirty
      return {
        id,
        name: p.name,
        here: false,
        linked: !!lp?.linked,
        sameNetwork: !!lp?.sameNetwork,
        bound: true,
        running: d.now() - p.helloAt < SYNC_LIMITS.helloStaleMs,
        appVersion: p.version,
        account: p.account,
        openOk: p.takes && p.open,
        holds: p.holds,
        sameCommit,
        missingBytes: sameCommit ? 0 : p.holds ? 1024 * 1024 : 20 * 1024 * 1024,
        canReceive: iHold || p.holds,
        mains: lp?.mains ?? true,
        cpuFreePercent: lp?.cpuFreePercent ?? 50,
        jobs: p.jobs,
        jobsOff: p.jobsOff === true,
        declined: rec.declined.includes(id)
      }
    })
    // A PC with nothing of the project doesn't run a job that a PC with the files can take.
    const elsewhereHolds = others.some((o) => o.holds && !o.declined)
    return [
      { id: me!.id, name: me!.name, here: true, linked: true, sameNetwork: true, bound: true, running: true, appVersion: app.version, account: app.account, openOk: true, holds: iHold, sameCommit: true, missingBytes: 0, canReceive: true, mains: load.mains, cpuFreePercent: load.cpuFreePercent, jobs: d.run.waiting(b.projectId), declined: !iHold && elsewhereHolds && !rec.forceHere && !rec.stay },
      ...others
    ]
  }

  const waitWhy = (why: Extract<Placement, { kind: 'hold' }>['why']): WaitWhy => (why === 'offline' || why === 'not-running' ? 'off' : why === 'declined' ? 'declined' : 'no-pc')

  function hostLocal(rec: JobRec, loose: boolean): HostRec {
    const h: HostRec = { job: rec.job, syncId: rec.syncId, projectId: rec.projectId, from: me!.id, epoch: rec.epoch, seenEpoch: rec.epoch, cancelled: [], state: 'handed', answer: 'accepted', why: '', text: '', local: true, loose, at: d.now(), files: null, work: '', branch: '', commit: '', started: false, turnEnded: false, outcome: 'ok', replies: [], threads: {}, back: null }
    hosts.set(rec.job, h)
    return h
  }

  // "It runs here", saved and said, in one step that waits for nothing (Send's own answer uses it as it is).
  function runHereNow(b: Binding | undefined, rec: JobRec, why: string): HostRec | null {
    rec.state = 'here'
    rec.on = me?.id ?? ''
    rec.why = why
    const loose = rec.stay === STAY_STEER || rec.stay === STAY_CONTINUES
    const h = me ? hostLocal(rec, loose) : null
    save('jobs')
    save('hosts')
    if (b && me) {
      write(b, { kind: 'placed', job: rec.job, epoch: rec.epoch, on: me.id, why })
      if (h && loose) {
        h.started = true
        write(b, { kind: 'started', job: rec.job, epoch: rec.epoch })
      }
    }
    return h
  }

  // The job runs on this PC. `first`: the caller (the message box's own path) queues it; otherwise it is handed to
  // the queue here. Either way exactly once: the state is saved as 'here' before anything is queued.
  async function runHere(b: Binding | undefined, rec: JobRec, why: string, first: boolean): Promise<'here'> {
    const h = runHereNow(b, rec, why)
    if (!first) {
      try {
        await d.run.start(rec.projectId, rec.text, rec.job, { own: true })
      } catch (e) {
        d.log(`sync: starting a job here failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
        if (b && h) finish(b, h, 'error')
      }
    }
    return 'here'
  }

  function hold(b: Binding, rec: JobRec, p: Extract<Placement, { kind: 'hold' }>): void {
    const why = waitWhy(p.why)
    const key = `${rec.epoch}:${p.on}:${why}`
    if (rec.state === 'held' && rec.heldKey === key) return
    rec.state = 'held'
    rec.on = p.on
    if (rec.heldKey !== key) {
      rec.heldKey = key
      rec.heldAt = d.now()
      rec.waitChosen = false
      write(b, { kind: 'waiting', job: rec.job, epoch: rec.epoch, on: p.on, why })
    }
    save('jobs')
  }

  const offerBody = (rec: JobRec): Record<string, unknown> => ({ k: 'job.offer', syncId: rec.syncId, job: rec.job, epoch: rec.epoch, text: rec.text, ...(rec.files ? { files: rec.files } : {}), ...(rec.ceo ? { ceo: true } : {}) })

  // The job goes to `pc`. When that PC lacks files this PC has, they are packed first, beside the line (startPack):
  // the offer follows when the package is ready. 'cannot': nothing was offered to it, and nothing is under way.
  async function offer(b: Binding, rec: JobRec, pc: PcFacts, why: string): Promise<'sent' | 'cannot'> {
    dropPackage(rec)
    // The owner's answer about files was for the PC the card named. Offered to any other PC, the job asks again.
    if ((rec.approvedFor ?? '') !== pc.id && (rec.filesChoice || rec.approved.length || rec.transferApproved)) {
      rec.filesChoice = ''
      rec.approved = []
      rec.transferApproved = false
      rec.approvedFor = ''
      save('jobs')
    }
    if (!pc.sameCommit) {
      if (!d.projects.get(b.projectId) || !b.peers[pc.id]) return 'cannot'
      // Nothing here to send: it runs with what that PC has.
      if (hasFiles(b.projectId, await factsOf(b.projectId))) {
        startPack(b, rec, pc.id, why)
        return 'sent'
      }
    }
    return sendOffer(rec, pc.id, why)
  }

  async function sendOffer(rec: JobRec, pc: string, why: string): Promise<'sent' | 'cannot'> {
    if (Buffer.byteLength(JSON.stringify({ v: 1, ...offerBody(rec) })) > SYNC_LIMITS.messageBytes) {
      dropPackage(rec)
      return 'cannot'
    }
    // Saved as offered before it is sent: from here only that PC's answer moves it on.
    rec.state = 'offered'
    rec.on = pc
    rec.why = why
    rec.offeredAt = d.now()
    rec.started = false
    rec.awaySince = 0
    delete rec.pack
    save('jobs')
    await post(pc, offerBody(rec), ['job.offer', rec.job, rec.epoch])
    return 'sent'
  }

  // The files `pc` lacks are packed beside the line. The record says so first ('packing', with a token of this
  // packing's own), and its card says "Getting the files ready". Nothing is offered until the package is ready.
  function startPack(b: Binding, rec: JobRec, pc: string, why: string): void {
    const token = d.newId()
    rec.state = 'packing'
    rec.on = pc
    rec.why = why
    rec.pack = token
    delete rec.trustNote
    save('jobs')
    write(b, { kind: 'waiting', job: rec.job, epoch: rec.epoch, on: pc, why: 'files' })
    packing.add(token)
    beside('packing a job’s files', () => fileWork(() => packFor(rec, token, pc)).finally(() => void packing.delete(token)))
  }

  // What the picked PC lacks, as one screened commit, ready in Evani.Link's own folder for sending. Beside the line:
  // reading the files through and packing them, within a package's time. Then, in the line, and only if the record
  // still waits for this very packing (the sync with that PC wasn't stopped, Evani.App isn't closing): the offer
  // goes out with the package; or the owner's card asks about files that need a yes; or, when the files couldn't be
  // packed (in time), the job goes on to the next PC, which in the end is this one.
  async function packFor(rec: JobRec, token: string, pc: string): Promise<void> {
    const wanted = (): boolean => !stopped && jobs.get(rec.job) === rec && rec.state === 'packing' && rec.pack === token
    if (!wanted()) return
    const proj = d.projects.get(rec.projectId)
    const peer = bySync(rec.syncId)?.peers[pc]
    let res: PackResult = { kind: 'failed', why: 'the project or that PC is gone' }
    let op: Promise<PackResult> | null = null
    let gaveUp = false
    // This project is synced with that very PC (both said yes): the owner's trust is given, nothing asks (SAFE-41).
    const trusted = syncTrusts(bySync(rec.syncId), rec.projectId, pc)
    if (proj && peer) {
      const o = { syncId: rec.syncId, folder: proj.folder, approved: [...rec.approved], transferApproved: rec.transferApproved, without: rec.filesChoice === 'without', trusted, note: syncNote('files', rec.job), budgetMs: packageMs }
      const recent = peer.holds ? [...peer.recent] : []
      op = (async (): Promise<PackResult> => {
        const mine = await factsOf(rec.projectId)
        const base = mine.git && recent.length ? await d.files.commonBase(rec.syncId, proj.folder, recent) : ''
        return d.files.pack({ ...o, base })
      })().catch((e): PackResult => ({ kind: 'failed', why: failWords(e) }))
      const got = await inTime(op, { kind: 'failed', why: TOO_SLOW })
      res = got.r
      gaveUp = got.gaveUp
    }
    // A package (`kind` anything but these three): into Evani.Link's folder.
    const made = res.kind !== 'failed' && res.kind !== 'empty' && res.kind !== 'ask' ? res : null
    const moved = made ? await toOutbox(made.file, made.fileId) : false
    let used = false
    if (!stopped)
      await lock(async () => {
        const b = bySync(rec.syncId)
        if (!wanted() || !b || !me) return
        delete rec.pack
        const next = async (): Promise<void> => {
          // Nothing was offered to that PC: no epoch is used up.
          if (!rec.declined.includes(pc)) rec.declined.push(pc)
          rec.state = 'deciding'
          save('jobs')
          await place(rec)
        }
        try {
          if (res.kind !== 'failed' && res.held.length) write(b, { kind: 'held', job: rec.job, epoch: rec.epoch, files: res.held.slice(0, 200).map((h) => ({ path: h.path, why: h.why })) })
          if (!isOn(b, pc)) await next()
          else if (res.kind === 'failed') {
            d.log(`sync: packing files failed: ${res.why.slice(0, 200)}`)
            await next()
          } else if (res.kind === 'ask') {
            rec.ask = { files: res.ask.slice(0, 200).map((a) => ({ path: a.path, why: a.why, size: a.size })), bytes: res.bytes, over: res.overTransfer }
            rec.state = 'ask-files'
            write(b, { kind: 'waiting', job: rec.job, epoch: rec.epoch, on: pc, why: 'ask-files' })
            save('jobs')
          } else if (made && !moved) await next()
          else {
            if (made) {
              // Packed for a synced PC: still that PC, still synced (isOn above). Over the usual limit it goes
              // anyway, and the receiver takes it only because it is marked approved, within its own hard limit.
              const trustedNow = trusted && syncTrusts(b, rec.projectId, pc)
              rec.files = { fileId: made.fileId, size: made.size, sha256: made.sha256, commit: made.commit, base: made.base, approved: made.approved, transferApproved: !!rec.transferApproved || (trustedNow && !!made.trustedOver) }
              const note = trustedNow ? trustedSendWords(nameOf(b, pc), made.trusted ?? [], !!made.trustedOver) : ''
              if (note) {
                rec.trustNote = note
                const found = (made.trusted ?? []).filter((t) => t.why === 'maybe-secret').length
                d.log(`sync: job ${rec.job.slice(0, 8)}: ${note}${found ? ` (${found} flagged as maybe holding a password; sent because this project is synced)` : ''}`)
              }
              used = true
            }
            if ((await sendOffer(rec, pc, rec.why)) === 'cannot') {
              used = false
              await next()
            }
          }
        } catch (e) {
          d.log(`sync: placing a job after its files were packed failed: ${failWords(e)}`)
          // Nothing was offered to anyone: it runs here, handed to the queue once.
          if (rec.state === 'deciding' || rec.state === 'packing') await runHere(bySync(rec.syncId), rec, '', false)
        }
        await flush().catch((e) => d.log(`sync: sending after packing failed: ${failWords(e)}`))
      })
    if (made && moved && !used) await fromOutbox(made.fileId)
    // A step the engine stopped waiting for: the next package's turn comes when it has really ended, and a bundle
    // it still made goes.
    if (gaveUp && op) {
      const late = await op
      if (late.kind !== 'failed' && late.kind !== 'empty' && late.kind !== 'ask') await fs.promises.rm(late.file, { force: true }).catch(() => undefined)
    }
  }

  async function place(rec: JobRec, first = false): Promise<'here' | 'elsewhere'> {
    for (let i = 0; i < 24; i++) {
      const b = bySync(rec.syncId)
      if (!b || !me) return runHere(b, rec, '', first)
      if (rec.epoch >= MAX_EPOCH - 1) return runHere(b, rec, 'It was moved too many times.', first)
      const p = placeJob({ job: rec.job, pcs: await pcFacts(b, rec), runOn: rec.forceHere ? 'here' : rec.runOn, stayHere: rec.stay || undefined, pinned: !!rec.pin && !rec.forceHere })
      if (p.kind === 'hold') {
        hold(b, rec, p)
        return 'elsewhere'
      }
      if (p.pc.here) return runHere(b, rec, p.why, first)
      const r = await offer(b, rec, p.pc, p.why)
      if (r !== 'cannot') return 'elsewhere'
      rec.declined.push(p.pc.id) // nothing was offered to it: no epoch is used up
    }
    return runHere(bySync(rec.syncId), rec, '', first)
  }

  // A package that is no longer needed leaves Evani.Link's folder.
  function dropPackage(rec: JobRec): void {
    delete rec.trustNote // what that package carried no longer goes anywhere
    if (!rec.files) return
    try {
      fs.rmSync(path.join(d.link.outDir(), `${rec.files.fileId}.bundle`), { force: true })
    } catch {}
    rec.files = null
    rec.filesSent = false
  }

  // The job is free again: that PC never started it. The next offer carries a higher epoch. After the owner's Stop
  // it goes nowhere else: it ends (MF-1).
  async function nextRound(b: Binding, rec: JobRec, pc: string): Promise<void> {
    if (rec.stop?.kind === 'owner') {
      Object.assign(rec.stop, { done: true, ran: false })
      return endStopped(b, rec)
    }
    if (!rec.declined.includes(pc)) rec.declined.push(pc)
    rec.epoch += 1
    rec.state = 'deciding'
    rec.started = false
    rec.waitChosen = false
    rec.unbound = false
    dropPackage(rec)
    save('jobs')
    await place(rec)
  }

  // ---- The owner's Stop for a job typed here (fresh review MF-1) ----

  // A job typed here that the owner stopped ends with no PC running it: its log says it was stopped here, so every
  // synced PC's card says so too.
  function endStopped(b: Binding, rec: JobRec): void {
    rec.state = 'ended'
    delete rec.pack
    dropPackage(rec)
    save('jobs')
    if (me) {
      write(b, { kind: 'placed', job: rec.job, epoch: rec.epoch, on: me.id, why: '' })
      write(b, { kind: 'finished', job: rec.job, epoch: rec.epoch, outcome: 'stopped' })
    }
  }

  const stopBody = (rec: JobRec): Record<string, unknown> => ({ k: 'job.stop', syncId: rec.syncId, job: rec.job, epoch: rec.epoch })

  // Stop a job typed here, wherever it is. Nothing offered yet: it simply ends. With another PC (offered, taken,
  // running, or not answering): that PC is told to stop it, now and again on every tick until it confirms, so a stop
  // made while the link is down arrives when it is back, and the job never starts there after it. `kind` 'sync':
  // Stop syncing with that PC (the owner may still run the job again elsewhere).
  async function stopRec(b: Binding, rec: JobRec, kind: 'owner' | 'sync'): Promise<boolean> {
    if (rec.stop?.kind === 'owner' || rec.state === 'ended' || rec.state === 'here') return false
    if (rec.stop && kind === 'sync') return false
    if (['deciding', 'packing', 'ask-files', 'held'].includes(rec.state)) {
      if (kind === 'sync') return false
      rec.stop = { kind, at: d.now(), done: true, ran: false }
      rec.ask = null
      endStopped(b, rec)
      d.log(`sync: job ${rec.job.slice(0, 8)} stopped by the owner before it was offered`)
      return true
    }
    rec.stop = { kind, at: d.now(), done: false, ran: false }
    save('jobs')
    dirty.add(b.syncId)
    d.log(`sync: job ${rec.job.slice(0, 8)}: ${kind === 'owner' ? 'the owner’s Stop' : 'Stop syncing'} sent to ${nameOf(b, rec.on)}`)
    await post(rec.on, stopBody(rec), ['job.stop', rec.job, rec.epoch])
    return true
  }

  // The running PC confirmed: nothing of the job runs there any more.
  function stopConfirmed(b: Binding, rec: JobRec, ran: boolean): void {
    if (!rec.stop || rec.stop.done) return
    Object.assign(rec.stop, { done: true, ran })
    // Never started there: it ends here (after Stop syncing it stays the owner's to run again).
    if (rec.stop.kind === 'owner' && !ran) endStopped(b, rec)
    else save('jobs')
    dirty.add(b.syncId)
  }

  // ---- A stop that came from the PC a job was typed on ----

  // The owner's Stop for a job this PC took. Only the PC the job was typed on can send it, and only for the epoch this
  // PC holds: one for an older epoch is dropped; one for a newer epoch (an offer this PC never got) is remembered, so
  // that offer never starts here. Accepted after the sync ended too (Stop syncing sends it just before it ends): a stop
  // only ever ends work. Answered once nothing of the job runs here.
  async function onStop(from: string, m: Extract<SyncMessage, { k: 'job.stop' }>): Promise<void> {
    if (!jobTypedOn(m.job, from)) return
    let h = hosts.get(m.job)
    if (h && (h.from !== from || h.local)) return
    const b = bySync(m.syncId)
    if (!h) {
      // A stop before its offer: the offer is refused when it comes. (Only from a PC this project is synced with.)
      if (!b || !isOn(b, from) || !roomForRecord()) return
      h = { ...blankHost(m, from), state: 'cancelled', cancelled: [m.epoch], stopped: true }
      hosts.set(m.job, h)
      save('hosts')
      await post(from, { k: 'job.stopped', job: m.job, epoch: m.epoch, ran: false }, ['job.stopped', m.job, m.epoch])
      return
    }
    if (h.syncId !== m.syncId || m.epoch < h.epoch) return // an older epoch's stop: dropped
    if (m.epoch > h.epoch) {
      if (!h.cancelled.includes(m.epoch)) h.cancelled = [...h.cancelled.slice(-50), m.epoch]
      h.seenEpoch = Math.max(h.seenEpoch, m.epoch)
      save('hosts')
      await post(from, { k: 'job.stopped', job: m.job, epoch: m.epoch, ran: false }, ['job.stopped', m.job, m.epoch])
      return
    }
    const first = !h.stopped
    h.stopped = true
    if (!h.cancelled.includes(m.epoch)) h.cancelled = [...h.cancelled.slice(-50), m.epoch]
    let ran = false
    if (h.state === 'files' || (h.state === 'handed' && !h.started)) ran = !unqueue(h)
    else if (h.state === 'handed' || h.state === 'finished') ran = true
    save('hosts')
    if (ran && first) {
      d.log(`sync: job ${h.job.slice(0, 8)} stopped on the owner’s word from ${nameOf(b, from)}`)
      try {
        await d.run.stop?.(h.projectId, h.job, { turn: h.state === 'handed' && !h.turnEnded })
      } catch (e) {
        d.log(`sync: stopping a job failed: ${failWords(e)}`)
      }
    }
    await post(from, { k: 'job.stopped', job: m.job, epoch: m.epoch, ran }, ['job.stopped', m.job, m.epoch])
  }

  // ---- A job's own mode (re-review 4, SF-2; OWN-13: a job keeps the mode it was requested in) ----

  const modeBody = (rec: JobRec): Record<string, unknown> => ({ k: 'job.mode', syncId: rec.syncId, job: rec.job, epoch: rec.epoch, ceo: rec.mode?.ceo ?? !!rec.ceo })

  // The hook for a change to one job's own mode on the PC it was typed on (CEO mode's per-job permission: the owner
  // changes the mode of a job he asked for). Switching CEO mode itself on or off is not such a change: every job keeps
  // the mode it was requested in, here and on the PC that runs it. Its record follows at once (ceoStep's choices
  // here); the PC that has it is told, again on every tick until it confirms. false: no such job typed here, or one
  // that has ended or runs here (this PC's own mode for it is then the CEO-mode helper's to set).
  async function setJobMode(job: string, ceo: boolean): Promise<boolean> {
    return lock(async () => {
      const rec = jobs.get(job)
      if (!rec || rec.state === 'ended' || rec.state === 'here' || rec.stop?.kind === 'owner') return false
      if (!!rec.ceo === ceo && (!rec.mode || rec.mode.ceo === ceo)) return true
      if (ceo) rec.ceo = true
      else delete rec.ceo
      rec.mode = { ceo, at: d.now(), done: false }
      save('jobs')
      d.log(`sync: job ${rec.job.slice(0, 8)} now runs ${ceo ? 'in CEO mode' : 'without CEO mode'}, as its owner set it`)
      if (rec.on && ['offered', 'cancelling', 'placed', 'lost'].includes(rec.state)) await post(rec.on, modeBody(rec), ['job.mode', rec.job, rec.epoch, rec.mode.at])
      return true
    })
  }

  // The job's mode, from the PC it was typed on, for the epoch this PC holds. CEO mode is taken on only when that PC is
  // proven signed in to the same Evani account (SF-3); switching it off is always followed.
  async function onMode(from: string, m: Extract<SyncMessage, { k: 'job.mode' }>): Promise<void> {
    if (!jobTypedOn(m.job, from)) return
    const h = hosts.get(m.job)
    const b = bySync(m.syncId)
    if (!h || h.local || h.from !== from || h.syncId !== m.syncId || h.epoch !== m.epoch || !b) return
    const ceo = m.ceo && sameAccount(b, from)
    if (ceo) h.ceo = true
    else delete h.ceo
    save('hosts')
    if (m.ceo && !ceo) d.log(`sync: job ${m.job.slice(0, 8)}: CEO mode asked for by ${nameOf(b, from)}, which isn’t proven signed in to the same Evani account; it stays under this PC’s own mode`)
    await post(from, { k: 'job.moded', job: m.job, epoch: m.epoch, ceo: m.ceo })
  }

  // ---- "Use Remote Computer's Resources" turned off (src/shared/linkResources.ts) ----

  const PARKABLE: JobState[] = ['offered', 'cancelling', 'placed', 'lost']
  const parkBody = (rec: JobRec): Record<string, unknown> => ({ k: 'job.park', syncId: rec.syncId, job: rec.job, epoch: rec.epoch })
  const parkAsked = (rec: JobRec): boolean => !!rec.park && rec.park.epoch === rec.epoch && rec.park.pc === rec.on

  // On the PC the owner turned it off on: every job typed here that another PC has, or may still start, is asked to
  // park (job.park, sent again on every tick until it is answered). Jobs not handed to another PC yet (their files
  // being packed or asked about, waiting for a PC) are decided again at once: with the switch off, here. Nothing is
  // stopped or deleted here: the other PC keeps each job's work folder until this PC has its changes. Answers the jobs
  // on their way back.
  async function parkRemote(): Promise<DrainJob[]> {
    return lock(async () => {
      const out: DrainJob[] = []
      for (const rec of [...jobs.values()]) {
        const b = bySync(rec.syncId)
        if (!b || rec.stop?.kind === 'owner' || (me && rec.on === me.id)) continue
        if (rec.state === 'packing' || rec.state === 'ask-files' || rec.state === 'held') {
          rec.state = 'deciding'
          rec.ask = null
          delete rec.pack
          dropPackage(rec)
          save('jobs')
          await place(rec)
          continue
        }
        if (!rec.on || !PARKABLE.includes(rec.state)) continue
        if (!parkAsked(rec)) {
          rec.park = { epoch: rec.epoch, pc: rec.on, at: d.now(), done: false, ran: false, files: false }
          save('jobs')
          dirty.add(b.syncId)
          d.log(`sync: job ${rec.job.slice(0, 8)}: asked ${nameOf(b, rec.on)} to park it (Use Remote Computer’s Resources is off)`)
          await post(rec.on, parkBody(rec), ['job.park', rec.job, rec.epoch])
        }
        out.push(drainOf(b, rec))
      }
      await flush()
      return out
    })
  }

  function drainOf(b: Binding | undefined, rec: JobRec): DrainJob {
    const pc = rec.park?.pc || rec.on
    return { job: rec.job, projectId: rec.projectId, title: shortTitle(rec.shown || rec.text), pc: nameOf(b, pc), step: parkStep(rec, !!linkPeers.get(pc)?.linked) }
  }

  // Where those jobs stand now (the switch looks every second while it drains). A record that is gone: not listed.
  function parkStatus(ids: string[]): DrainJob[] {
    return ids.flatMap((id) => {
      const rec = jobs.get(id)
      return rec ? [drainOf(bySync(rec.syncId), rec)] : []
    })
  }

  // The other PC's answer. Not started there: it never starts there now (that PC has it as cancelled), so it is free
  // again and is decided once more: with the switch off, it runs here (as after Stop syncing). Started there: parked;
  // its last answers and helper states are in the log, and its changes follow (files.back) when `files`. Accepted from
  // the PC the job is with, for its epoch, also after the sync with it ended.
  async function onParked(from: string, m: Extract<SyncMessage, { k: 'job.parked' }>): Promise<void> {
    const rec = jobs.get(m.job)
    const b = rec ? bySync(rec.syncId) : undefined
    if (!rec || !b || rec.on !== from || rec.epoch !== m.epoch || !parkAsked(rec) || rec.park!.done) return
    Object.assign(rec.park!, { done: true, ran: m.ran, files: m.files })
    save('jobs')
    dirty.add(b.syncId)
    d.log(`sync: job ${rec.job.slice(0, 8)}: ${m.ran ? `parked on ${nameOf(b, from)}${m.files ? '; its changes are on their way' : ''}` : `${nameOf(b, from)} hadn’t started it: it comes back here`}`)
    if (!m.ran) {
      if (PARKABLE.includes(rec.state) && !rec.stop) await nextRound(b, rec, from)
      return
    }
    if (rec.state === 'offered' || rec.state === 'cancelling') placedThere(b, rec)
  }

  // On the PC that runs a job: its PC asks for it back. Only that PC can, for the epoch this PC holds (an older one's
  // is dropped; a newer one's makes that epoch's offer refused). Not started here: out of the queue for good, answered
  // at once. Started: parked beside the line (its helpers get a safe step, then end, and its turn ends), then answered
  // by tellParked once it has ended here. Nothing of its work folder is removed: its changes go back as usual.
  async function onPark(from: string, m: Extract<SyncMessage, { k: 'job.park' }>): Promise<void> {
    if (!jobTypedOn(m.job, from)) return
    let h = hosts.get(m.job)
    if (h && (h.from !== from || h.local)) return
    const notHere = (): Promise<boolean> => post(from, { k: 'job.parked', job: m.job, epoch: m.epoch, ran: false, files: false }, ['job.parked', m.job, m.epoch])
    if (!h) {
      // Before its offer: the offer is refused when it comes. (Only from a PC this project is synced with.)
      const b = bySync(m.syncId)
      if (!b || !isOn(b, from) || !roomForRecord()) return
      h = { ...blankHost(m, from), state: 'cancelled', cancelled: [m.epoch] }
      hosts.set(m.job, h)
      save('hosts')
      await notHere()
      return
    }
    if (h.syncId !== m.syncId || m.epoch < h.epoch) return
    const cancel = (epoch: number): void => {
      if (!h!.cancelled.includes(epoch)) h!.cancelled = [...h!.cancelled.slice(-50), epoch]
      h!.seenEpoch = Math.max(h!.seenEpoch, epoch)
    }
    if (m.epoch > h.epoch || ['cancelled', 'released', 'declined'].includes(h.state)) {
      cancel(m.epoch)
      save('hosts')
      await notHere()
      return
    }
    if ((h.state === 'files' || (h.state === 'handed' && !h.started)) && unqueue(h)) {
      cancel(m.epoch)
      save('hosts')
      d.log(`sync: job ${h.job.slice(0, 8)} hadn’t started: given back to ${nameOf(bySync(h.syncId), from)}`)
      await notHere()
      return
    }
    if (!h.parked) {
      h.parked = true
      save('hosts')
      if (h.state === 'handed') {
        const job = h.job
        const projectId = h.projectId
        const turn = !h.turnEnded
        d.log(`sync: job ${job.slice(0, 8)}: parking it at a safe step for ${nameOf(bySync(h.syncId), from)}`)
        beside('parking a job', async () => {
          if (d.run.park) await d.run.park(projectId, job, { turn, ms: PARK_SAFE_MS })
          else await d.run.stop?.(projectId, job, { turn })
        })
      }
    }
    await tellParked() // already ended here: answered at once
  }

  function placedThere(b: Binding, rec: JobRec): void {
    rec.state = 'placed'
    rec.waitChosen = false
    rec.awaySince = 0
    save('jobs')
    write(b, { kind: 'placed', job: rec.job, epoch: rec.epoch, on: rec.on, why: rec.why })
  }

  async function sendJobFiles(rec: JobRec): Promise<void> {
    if (!rec.files || rec.filesSent || rec.stop) return // a stopped job's files no longer go
    try {
      await d.link.sendFile(rec.on, rec.files.fileId, `${rec.files.fileId}.bundle`, rec.files.size, rec.files.sha256)
      rec.filesSent = true
      save('jobs')
    } catch (e) {
      note(e, `sending a job’s files (${refusalWords(e, 'file')})`)
      // Evani.Link will never take this package (it changed, it is too big, the request was wrong): the job is
      // taken back from that PC, which hasn't started it, and placed again. Anything else is tried again next tick.
      const code = String((e as { code?: string })?.code ?? '')
      const b = bySync(rec.syncId)
      if (b && ['conflict', 'too_large', 'bad_request'].includes(code) && rec.state === 'placed' && !rec.started) {
        rec.state = 'cancelling'
        save('jobs')
        write(b, { kind: 'waiting', job: rec.job, epoch: rec.epoch, on: rec.on, why: 'no-answer' })
        await post(rec.on, { k: 'job.cancel', syncId: rec.syncId, job: rec.job, epoch: rec.epoch }, ['job.cancel', rec.job, rec.epoch])
      }
    }
  }

  // ---- A job on this PC: handing it to the queue once, and telling the others how it goes ----

  function finish(b: Binding, h: HostRec, outcome: JobOutcome, changed = 0): void {
    if (h.state !== 'handed') return
    h.state = 'finished'
    h.outcome = outcome
    save('hosts')
    write(b, { kind: 'finished', job: h.job, epoch: h.epoch, outcome, ...(changed ? { changed } : {}) })
    const rec = h.local ? jobs.get(h.job) : undefined
    if (rec && rec.state === 'here') {
      rec.state = 'ended'
      save('jobs')
    }
  }

  // Saved as handed first: after this, a cancel is answered "it started", and nothing hands it over again.
  function markHanded(h: HostRec): void {
    h.state = 'handed'
    hosts.set(h.job, h)
    save('hosts')
  }

  async function handToQueue(b: Binding, h: HostRec): Promise<void> {
    // A job of a PC this project isn't synced with any more, or one the owner stopped, never starts here.
    if (!isOn(b, h.from) || h.stopped) {
      h.state = 'cancelled'
      h.text = ''
      save('hosts')
      return
    }
    if (h.state !== 'handed') markHanded(h)
    const lead = fromOtherPcLead(nameOf(b, h.from), h.work || null, h.branch || null)
    const text = `${lead}\n\n${h.text}`
    h.text = '' // handed over: the record needn't carry the prompt any more
    save('hosts')
    try {
      await d.run.start(h.projectId, text, h.job, { own: false })
    } catch (e) {
      d.log(`sync: handing a job to the queue failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      await writeText(b, { kind: 'reply', job: h.job, epoch: h.epoch, text: `It couldn’t be started on ${me?.name ?? 'that PC'}.` })
      finish(b, h, 'error')
    }
  }

  async function release(h: HostRec, why: string): Promise<void> {
    h.state = 'released'
    h.why = why.slice(0, 200)
    save('hosts')
    h.text = ''
    if (h.files) await d.link.unexpectFile(h.files.fileId).catch(() => undefined)
    if (isOn(bySync(h.syncId), h.from)) await post(h.from, { k: 'job.release', job: h.job, epoch: h.epoch, why: h.why }, ['job.release', h.job, h.epoch])
  }

  // A job another PC handed to this PC's queue that has not started: taken out of the queue, for good. true when it
  // will never run here (it was waiting and is gone, or its files had not arrived yet).
  function unqueue(h: HostRec): boolean {
    if (h.local) return false
    if (h.state === 'files') {
      h.state = 'cancelled'
      h.text = ''
      if (h.files) void d.link.unexpectFile(h.files.fileId).catch(() => undefined)
      return true
    }
    if (h.state !== 'handed' || h.started) return false
    let gone = false
    try {
      gone = d.run.cancel(h.projectId, h.job)
    } catch (e) {
      d.log(`sync: taking a job out of the queue failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
    }
    if (!gone) return false
    h.state = 'cancelled'
    if (!h.cancelled.includes(h.epoch)) h.cancelled = [...h.cancelled.slice(-50), h.epoch]
    if (h.work) dropWork(h.syncId, h.job)
    return true
  }

  // The job's work folder, when it had one: its changes go back as one screened commit. Packed beside the line,
  // within a package's time; the job is marked finished, in the line, when that is done (with the package on its
  // way, or without one when nothing changed or the changes couldn't be packed: they stay in the work folder).
  // `again`: the typing PC couldn't take them and asked for them once more (SF-1): the job ended already; they are
  // packed again from its work folder, which stays here until that PC says they were taken.
  function packBack(h: HostRec, again = false): void {
    packingBack.add(h.job)
    beside('packing a job’s changes', () =>
      fileWork(async () => {
        const wanted = (): boolean => !stopped && hosts.get(h.job) === h && (again ? h.state === 'finished' : h.state === 'handed') && !h.back
        if (!wanted()) return
        const o = { syncId: h.syncId, folder: h.work, base: h.commit, note: syncNote('changes', h.job) }
        const until = performance.now() + packageMs
        const op = (async (): Promise<PackResult> => {
          const res = await d.files.pack({ ...o, budgetMs: packageMs })
          return res.kind === 'ask' ? d.files.pack({ ...o, without: true, budgetMs: Math.max(0, until - performance.now()) }) : res
        })().catch((e): PackResult => ({ kind: 'failed', why: failWords(e) }))
        const { r: res, gaveUp } = await inTime(op, { kind: 'failed', why: TOO_SLOW })
        if (res.kind === 'failed') d.log(`sync: packing a job’s changes failed: ${res.why.slice(0, 200)}`)
        const usable = res.kind !== 'failed' && res.kind !== 'ask'
        const made = res.kind !== 'failed' && res.kind !== 'ask' && res.kind !== 'empty' ? res : null
        const stayed = usable && res.held.length > 0
        // What stayed behind is said in the job's own answers; its words are checked like every text that travels.
        const said = stayed ? { kind: 'reply' as const, job: h.job, epoch: h.epoch, text: `Some changed files stayed on ${me?.name ?? 'that PC'} (${res.held.slice(0, 20).map((x) => `${x.path}: ${heldWords(x.why)}`).join('; ')}). They are in its work folder for this job.` } : null
        const stand = said ? await redact.many(textsOf(said), { budgetMs: SYNC_LIMITS.redactMs }) : undefined
        const moved = made ? await toOutbox(made.file, made.fileId) : false
        let used = false
        let emptied = false
        if (!stopped)
          await lock(async () => {
            const b = bySync(h.syncId)
            if (!wanted() || !b) return
            let changed = 0
            // Nothing goes to a PC this project isn't synced with any more.
            if (usable && isOn(b, h.from)) {
              if (said && !again) await writeText(b, said, stand)
              if (made && moved) {
                h.back = { fileId: made.fileId, size: made.size, sha256: made.sha256, state: 'offered', held: stayed }
                save('hosts')
                used = true
                const files: OfferFiles = { fileId: made.fileId, size: made.size, sha256: made.sha256, commit: made.commit, base: made.base, approved: [], transferApproved: false }
                await post(h.from, { k: 'files.back', job: h.job, epoch: h.epoch, files }, ['files.back', h.job, h.epoch, files.fileId])
                changed = made.files
              } else if (!made && !stayed && !again) {
                // Nothing changed: the work folder holds nothing of the job's, and goes.
                emptied = true
                h.work = ''
              }
            }
            if (!again) finish(b, h, h.outcome, changed)
            else if (!used) d.log(`sync: job ${h.job.slice(0, 8)}: its changes couldn’t be packed again`)
            save('hosts')
            await flush()
          })
        if (made && moved && !used) await fromOutbox(made.fileId)
        if (emptied) await d.files.removeWork(h.syncId, h.job).catch(() => undefined)
        if (gaveUp) {
          const late = await op
          if (late.kind !== 'failed' && late.kind !== 'ask' && late.kind !== 'empty') await fs.promises.rm(late.file, { force: true }).catch(() => undefined)
        }
      }).finally(() => void packingBack.delete(h.job))
    )
  }

  function maybeFinish(b: Binding, h: HostRec, fromTurnEnd: boolean): void {
    if (h.state !== 'handed' || !h.started || !h.turnEnded || packingBack.has(h.job)) return
    if (Object.values(h.threads).some((s) => s.startsWith('working:'))) return
    if (!fromTurnEnd && d.run.busy(h.projectId)) return
    // Nothing to send back: it ran in this PC's own project, it had no work folder, or its PC is no longer synced.
    if (h.local || !h.work || !h.commit || h.back || !isOn(b, h.from)) finish(b, h, h.outcome)
    else packBack(h)
  }

  async function writeReplies(b: Binding, h: HostRec): Promise<void> {
    let texts: string[] = []
    try {
      texts = d.run.replies(h.projectId)
    } catch {}
    for (const t of texts) {
      const key = hash(t)
      if (!t.trim() || h.replies.includes(key)) continue
      if (!(await writeText(b, { kind: 'reply', job: h.job, epoch: h.epoch, text: t }))) return
      h.replies = [...h.replies.slice(-200), key]
    }
  }

  // ---- Messages in ----

  async function onHello(from: string, m: Extract<SyncMessage, { k: 'hello' }>): Promise<void> {
    let ends = 0
    const knownCloseAt = closeKnownAt(from)
    let heard = false
    for (const [syncId, s] of Object.entries(m.syncs)) {
      const b = bySync(syncId)
      if (!me) continue
      if (!b || !b.peers[from] || b.peers[from].state === 'declined') {
        // It believes it is synced here and isn't: it is told so. A hello can name 200 sync ids, and a PC that is
        // only paired can send many (review 2, SF-5): each (PC, sync id) is answered once in ten minutes, a few
        // to one hello, and so many to one PC in ten minutes. The rest wait for a later hello.
        const key = `${from}:${syncId}`
        if (d.now() - (endedAt.get(key) ?? -TEN_MIN) < TEN_MIN || ends >= SYNC_LIMITS.endsPerHello) continue
        if (!within(endsBy, from, SYNC_LIMITS.endsPer10Min)) {
          flood(`too many unknown sync ids from ${linkPeers.get(from)?.name ?? 'a PC'}: no more answers for now`)
          break
        }
        ends++
        if (endedAt.size >= 2000) for (const [k, at] of endedAt) if (d.now() - at >= TEN_MIN || endedAt.size >= 2000) endedAt.delete(k)
        endedAt.set(key, d.now())
        await post(from, { k: 'bind.end', syncId })
        continue
      }
      if (!isOn(b, from)) continue
      const p = b.peers[from]
      const wasOff = p.jobsOff === true
      Object.assign(p, { holds: s.holds, head: s.head, gitWhy: peerWhy(b, p, s.head, s.gitWhy), branch: s.branch, recent: s.recent, dirty: s.dirty, open: s.open, jobs: s.jobs, version: m.app, account: m.acct, takes: m.takes, jobsOff: !m.jobsHere, helloAt: d.now(), health: m.health })
      heard = true
      // Its git: what it has that this PC lacks is asked for and brought in when that is safe (beside the line).
      gitStep?.seen(syncId, from)
      if (wasOff !== !m.jobsHere) {
        d.log(`sync: ${linkPeers.get(from)?.name ?? 'a linked PC'} ${m.jobsHere ? 'takes jobs from this PC again' : 'switched off jobs from this PC'}`)
        try {
          d.jobsChanged?.()
        } catch {}
      }
      const linkName = linkPeers.get(from)?.name
      if (linkName) p.name = linkName
      // Names only, for a PC this one hears of through another: its entries are never taken from anyone but itself.
      for (const x of s.members) if (x.id !== me.id && !b.peers[x.id] && (b.members[x.id] || Object.keys(b.members).length < 16)) b.members[x.id] = x.name
      theirHave.set(`${syncId}:${from}`, s.have[me.id] ?? 0)
      const mine = d.logs.have(syncId)
      if ((s.have[from] ?? 0) > (mine[from] ?? 0)) await post(from, { k: 'log.have', syncId, have: mine })
      await sendLog(b, from)
      dirty.add(syncId)
    }
    save('bindings')
    if (heard && m.health && d.healthHeard) {
      try {
        d.healthHeard(from, linkPeers.get(from)?.name ?? peerName(from), m.health, knownCloseAt, bindings.filter((b) => isOn(b, from)).map((b) => b.projectId))
      } catch {}
    }
  }

  // ---- The other PCs' health (shared/pcHealth.ts) ----

  // The newest of what each binding knows of that PC (they are told the same hello).
  function healthRec(pc: string): PeerRec | null {
    let best: PeerRec | null = null
    for (const b of bindings) {
      const p = b.peers[pc]
      if (p && p.state === 'on' && (!best || p.helloAt > best.helloAt)) best = p
    }
    return best
  }
  function closeKnownAt(pc: string): number {
    let at = 0
    for (const b of bindings) at = Math.max(at, b.peers[pc]?.health?.lastClose?.at ?? 0)
    return at
  }
  function peerName(pc: string): string {
    for (const b of bindings) if (b.peers[pc]?.name) return b.peers[pc].name
    return ''
  }

  // Another PC asks to sync a project with this one: only this PC's own Windows box can say yes.
  async function answerBindAsk(from: string, m: Extract<SyncMessage, { k: 'bind.ask' }>): Promise<void> {
    const peer = linkPeers.get(from)
    if (!me || !peer) return
    const state = await lock(async () => {
      const b = bySync(m.syncId)
      // An id that starts like the id of a sync this PC already has is not taken (review 3, SF-2): each sync's
      // folder is named by its whole id, and no two ids may be mistaken for each other where one is shown short.
      if (bindings.some((x) => x.syncId !== m.syncId && x.syncId.slice(0, SYNC_ID_ALIKE) === m.syncId.slice(0, SYNC_ID_ALIKE))) {
        await post(from, { k: 'bind.no', syncId: m.syncId })
        return 'done'
      }
      // A sync whose project was removed here, its folder waiting to be cleared (MF-1): not joined again.
      if (b?.gone) {
        await post(from, { k: 'bind.no', syncId: m.syncId })
        return 'done'
      }
      if (isOn(b, from)) {
        const f = await factsOf(b!.projectId)
        await post(from, { k: 'bind.yes', syncId: m.syncId, holds: hasFiles(b!.projectId, f), head: f.head, ...whyOf(f) })
        return 'done'
      }
      if (!refused.has(from) || d.now() - refused.get(from)! >= ASK_AGAIN_MS) return 'ask'
      await post(from, { k: 'bind.no', syncId: m.syncId }) // it was told No a moment ago: no second box yet
      return 'done'
    })
    if (state === 'done') return
    // The project here: the one already in this sync, else one that shares a first commit and isn't synced under
    // another id with a PC that is on.
    let proj: SyncProject | null = null
    const own = bySync(m.syncId)
    if (own) proj = d.projects.get(own.projectId)
    let taken = false
    if (!proj && m.roots.length) {
      for (const p of d.projects.list()) {
        let f = NO_FACTS
        try {
          f = await d.files.facts(p.folder)
        } catch {}
        if (!f.roots.some((r) => m.roots.includes(r))) continue
        if (synced(byProject(p.id))) {
          taken = true
          continue
        }
        proj = p
        break
      }
    }
    if (!proj && taken) {
      // It is already synced here under another id: joining two syncs isn't done by a message from outside.
      await post(from, { k: 'bind.no', syncId: m.syncId })
      return
    }
    // The box closes by itself as No after a few minutes (fresh review SF-7): while it is up, this PC's own "Sync
    // with…" waits, and the other PC shows "waiting for a yes" for good otherwise. Nobody said No, so that PC may ask
    // again at once, and its window says nobody answered.
    const ac = new AbortController()
    let late = false
    const timer = setTimeout(() => {
      late = true
      ac.abort()
    }, d.bindBoxMs ?? BIND_BOX_MS)
    timer.unref?.()
    const closed = new Promise<boolean>((resolve) => ac.signal.addEventListener('abort', () => resolve(false), { once: true }))
    const asked = d.ask(bindAskedQuestion({ project: proj?.name ?? m.project, pc: peer.name, has: !!proj, folder: proj?.folder ?? '' }), { signal: ac.signal }).catch(() => false)
    let yes = false
    try {
      yes = await Promise.race([asked, closed])
    } finally {
      clearTimeout(timer)
    }
    if (late) {
      yes = false
      // The box may still be on the screen (re-review 4, SF-1): Windows' own box in the shipped app can't be closed
      // from here. Whatever it is answered later still counts, so the owner is never ignored: a Yes is taken as a
      // fresh yes (lateAnswer), a No or a box that did close changes nothing more (the asking PC already says nobody
      // answered). While it is up, that PC raises no second box.
      lateBoxes.set(from, m.syncId)
      const at = proj
      void asked.then((y) => lateAnswer(from, m, at, y)).catch(() => undefined).finally(() => {
        if (lateBoxes.get(from) === m.syncId) lateBoxes.delete(from)
        const held = heldAsks.get(from)
        heldAsks.delete(from)
        if (held) {
          askQueue.push(held)
          drainAsks()
        }
      })
    }
    await lock(async () => {
      if (!yes) {
        if (!late) refused.set(from, d.now())
        else d.log(`sync: nobody answered ${peer.name}’s sync request in time; the asking PC was told so`)
        await post(from, { k: 'bind.no', syncId: m.syncId, ...(late ? { late: true } : {}) })
        return
      }
      await bindAccepted(from, m, proj, peer.name)
    })
  }

  // A Yes given in a box after the asking PC was told nobody answered: the same yes as an answer in time, if it
  // still means something (the PC is still paired, this PC isn't synced with it for this project already, and the
  // request is still one this PC would take). The asking PC takes it only while it still asks or shows "nobody
  // answered" (bind.yes): a sync its owner stopped asking for meanwhile stays off.
  async function lateAnswer(from: string, m: Extract<SyncMessage, { k: 'bind.ask' }>, proj: SyncProject | null, yes: boolean): Promise<void> {
    if (!yes || stopped) return
    await lock(async () => {
      const peer = linkPeers.get(from)
      if (!me || !peer) return
      if (bindings.some((x) => x.syncId !== m.syncId && x.syncId.slice(0, SYNC_ID_ALIKE) === m.syncId.slice(0, SYNC_ID_ALIKE))) return
      const b = bySync(m.syncId)
      if (b?.gone || isOn(b, from)) return
      d.log(`sync: ${peer.name}’s sync request was answered Yes after the time limit; taken as a fresh yes`)
      await bindAccepted(from, m, proj && d.projects.get(proj.id) ? proj : null, peer.name)
    })
  }

  // This PC's owner said Yes to another PC's request: the project is synced with it here (in the line).
  async function bindAccepted(from: string, m: Extract<SyncMessage, { k: 'bind.ask' }>, proj: SyncProject | null, peerName: string): Promise<void> {
    {
      const peer = { name: peerName }
      if (!proj) proj = await d.projects.create(m.project).catch(() => null)
      if (!proj || !d.projects.get(proj.id)) {
        await post(from, { k: 'bind.no', syncId: m.syncId })
        return
      }
      let b = byProject(proj.id)
      if (b && b.syncId !== m.syncId) {
        if (synced(b)) {
          await post(from, { k: 'bind.no', syncId: m.syncId })
          return
        }
        bindings.splice(bindings.indexOf(b), 1) // a sync nobody joined: this one takes its place
        b = undefined
      }
      if (!b) {
        b = { syncId: m.syncId, projectId: proj.id, peers: {}, runOn: 'auto', members: {} }
        bindings.push(b)
      }
      b.peers[from] = newPeer(peer.name, 'on', d.now())
      delete b.members[from]
      delete b.cleared
      save('bindings')
      const f = await factsOf(proj.id, true)
      await post(from, { k: 'bind.yes', syncId: m.syncId, holds: hasFiles(proj.id, f), head: f.head, ...whyOf(f) })
      await sayHello(from)
      dirty.add(b.syncId)
      await flush()
      d.changed(proj.id)
    }
  }

  function drainAsks(): void {
    if (asking) return
    asking = true
    askDrain = (async () => {
      try {
        for (let next = askQueue.shift(); next; next = askQueue.shift()) await answerBindAsk(next.from, next.m).catch((e) => d.log(`sync: a sync request failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`))
      } finally {
        asking = false
      }
    })()
  }

  async function onOffer(from: string, m: Extract<SyncMessage, { k: 'job.offer' }>): Promise<void> {
    const b = bySync(m.syncId)
    if (!b || !isOn(b, from) || !me) return
    // A job's id names the PC it was typed on, and only that PC offers it (review 2, SF-1): an offer under another
    // PC's job id is dropped without a record or an answer.
    if (!jobTypedOn(m.job, from)) return
    // Every answer leaves a record first, so the same offer always gets the same answer.
    const decline = async (why: string): Promise<void> => {
      const had = hosts.get(m.job)
      const kept = had && (had.state === 'handed' || had.state === 'finished' || had.state === 'files')
      hosts.set(m.job, { ...(had ?? blankHost(m, from)), ...(kept ? {} : { state: 'declined' as const, epoch: m.epoch, why }), seenEpoch: Math.max(had?.seenEpoch ?? 0, m.epoch) })
      save('hosts')
      await post(from, { k: 'job.decline', job: m.job, epoch: m.epoch, why }, ['job.decline', m.job, m.epoch])
    }
    const had = hosts.get(m.job)
    if (had) {
      if (had.from !== from || had.local) return // a job is only ever offered by the PC it was typed on
      if (had.epoch === m.epoch && !had.cancelled.includes(m.epoch)) {
        // The same offer again: the same answer.
        if (had.state === 'files' || had.state === 'handed' || had.state === 'finished') await post(from, { k: 'job.claim', job: m.job, epoch: m.epoch, state: had.answer }, ['job.claim', m.job, m.epoch])
        else if (had.state === 'released') await post(from, { k: 'job.release', job: m.job, epoch: m.epoch, why: had.why }, ['job.release', m.job, m.epoch])
        else await post(from, { k: 'job.decline', job: m.job, epoch: m.epoch, why: had.why || 'declined' }, ['job.decline', m.job, m.epoch])
        return
      }
      if (had.cancelled.includes(m.epoch) || m.epoch < had.seenEpoch) return decline('It was cancelled or replaced.')
      if (had.state === 'handed' || had.state === 'finished') return decline('This PC already ran it.') // never twice on one PC
      if (had.state === 'files') return decline('This PC is still busy with an earlier offer of it.')
    }
    // Caps on what one PC can make this PC do. A flood of new jobs is dropped without a record or an answer (the
    // offer times out there); too many waiting at once, or too many packages expected at once, are declined.
    if (!had) {
      if (!within(offersBy, from, SYNC_LIMITS.offersPer10Min)) return flood(`too many new jobs offered by ${nameOf(b, from)} at once: the rest are dropped`)
      pruneHosts()
      if (hosts.size >= SYNC_LIMITS.hostRecords) return flood('too many job records are kept on this PC: a new offer was dropped')
    }
    const theirs = [...hosts.values()].filter((x) => !x.local && x.from === from && x.job !== m.job)
    if (theirs.filter((x) => (x.state === 'files' || (x.state === 'handed' && !x.turnEnded)) && d.now() - x.at < 24 * 3600_000).length >= SYNC_LIMITS.jobsFromPc) return decline('This PC already has as many of that PC’s jobs waiting as it takes at a time.')
    if (m.files) {
      const waiting = theirs.filter((x) => x.state === 'files' && x.files)
      if (waiting.length >= SYNC_LIMITS.filesFromPc || waiting.reduce((n, x) => n + (x.files?.size ?? 0), 0) + m.files.size > SYNC_LIMITS.hardTransferBytes) return decline('This PC is already waiting for as many files from that PC as it takes at a time.')
    }
    // "Let my other PC run jobs on this PC" (linkJobsGate.ts): the owner's Off here refuses every job from another PC.
    if (!jobsFrom(from)) return decline(JOBS_OFF_HERE)
    const proj = d.projects.get(b.projectId)
    if (!proj || !d.app().takes || !d.run.open(b.projectId)) return decline('This PC isn’t taking jobs for that project right now.')
    // Typed in CEO mode there (SF-4): it runs under CEO mode's rules here too, when both PCs are signed in to the same
    // Evani account (the same owner). Spending still waits for him, as CEO mode always keeps it.
    const ceo = m.ceo && sameAccount(b, from)
    if (m.ceo && !ceo) d.log(`sync: job ${m.job.slice(0, 8)} was typed in CEO mode on ${nameOf(b, from)}, which isn’t proven signed in to the same Evani account: it runs under this PC’s own mode`)
    const h: HostRec = { ...blankHost(m, from), syncId: b.syncId, projectId: b.projectId, cancelled: had?.cancelled ?? [], seenEpoch: Math.max(had?.seenEpoch ?? 0, m.epoch), text: m.text, files: m.files, answer: m.files || d.run.busy(b.projectId) ? 'queued' : 'accepted', ...(ceo ? { ceo: true } : {}) }
    if (m.files) {
      h.state = 'files'
      hosts.set(m.job, h)
      save('hosts') // the claim, saved before it is answered
      try {
        await d.link.expectFile(m.files.fileId, from, m.files.size, m.files.sha256)
      } catch (e) {
        note(e, 'getting ready for a job’s files')
        return release(h, `This PC couldn’t get ready to take the files: ${refusalWords(e, 'expect')}.`)
      }
      await post(from, { k: 'job.claim', job: m.job, epoch: m.epoch, state: h.answer }, ['job.claim', m.job, m.epoch])
      return
    }
    markHanded(h) // the claim, saved before it is answered
    await post(from, { k: 'job.claim', job: m.job, epoch: m.epoch, state: h.answer }, ['job.claim', m.job, m.epoch])
    await handToQueue(b, h)
  }

  const blankHost = (m: { job: string; epoch: number; syncId?: string }, from: string): HostRec => ({ job: m.job, syncId: m.syncId ?? '', projectId: bySync(m.syncId ?? '')?.projectId ?? '', from, epoch: m.epoch, seenEpoch: m.epoch, cancelled: [], state: 'declined', answer: 'queued', why: '', text: '', local: false, loose: false, at: d.now(), files: null, work: '', branch: '', commit: '', started: false, turnEnded: false, outcome: 'ok', replies: [], threads: {}, back: null })

  // The saved records of jobs offered to this PC stay bounded: past the limit, the oldest that are over and done
  // with (declined, cancelled, released, finished) go first. One still waiting or running is never dropped.
  function pruneHosts(): void {
    if (hosts.size < SYNC_LIMITS.hostRecords) return
    const over = [...hosts.values()].filter((h) => h.state !== 'files' && h.state !== 'handed' && d.now() - h.at > 3600_000).sort((x, y) => x.at - y.at)
    for (const h of over.slice(0, Math.max(1, Math.floor(SYNC_LIMITS.hostRecords / 4)))) hosts.delete(h.job)
    save('hosts')
  }

  // A cancel for a job this PC hasn't handed to its queue: remembered at once, so that offer is refused.
  function noteCancel(from: string, m: Extract<SyncMessage, { k: 'job.cancel' }>): void {
    const b = bySync(m.syncId)
    if (!b || !isOn(b, from) || !jobTypedOn(m.job, from)) return // only the PC a job was typed on cancels it
    const h = hosts.get(m.job)
    if (h && (h.from !== from || h.local)) return
    if (h && h.epoch === m.epoch && (h.state === 'handed' || h.state === 'finished' || h.state === 'files')) return // onCancel answers for it
    if (!h) {
      if (!roomForRecord()) return
      hosts.set(m.job, { ...blankHost(m, from), state: 'cancelled', cancelled: [m.epoch] })
    } else if (!h.cancelled.includes(m.epoch)) h.cancelled = [...h.cancelled.slice(-50), m.epoch]
    save('hosts')
  }
  const roomForRecord = (): boolean => {
    pruneHosts()
    if (hosts.size < SYNC_LIMITS.hostRecords) return true
    flood('too many job records are kept on this PC: a cancel for an unknown job was dropped')
    return false
  }

  async function onCancel(from: string, m: Extract<SyncMessage, { k: 'job.cancel' }>): Promise<void> {
    const b = bySync(m.syncId)
    if (!b || !isOn(b, from) || !jobTypedOn(m.job, from)) return // only the PC a job was typed on cancels it
    let h = hosts.get(m.job)
    if (h && (h.from !== from || h.local)) return
    if (!h) {
      // The cancel got here before its offer: that offer is refused when it arrives. (No room for the record: no
      // answer either, so the job stays where it is and its card asks the owner.)
      if (!roomForRecord()) return
      h = { ...blankHost(m, from), state: 'cancelled' }
      hosts.set(m.job, h)
    }
    let started = false
    if (h.epoch === m.epoch) {
      // Waiting for its files, or waiting in this PC's queue: taken out, so it never starts here. Only a job the
      // chat has begun (or one that is no longer in the queue) is answered "it started".
      if (h.state === 'files' || (h.state === 'handed' && !h.started)) started = !unqueue(h)
      else if (h.state === 'handed' || h.state === 'finished') started = true
    }
    if (!started && !h.cancelled.includes(m.epoch)) h.cancelled = [...h.cancelled.slice(-50), m.epoch]
    h.seenEpoch = Math.max(h.seenEpoch, m.epoch)
    save('hosts')
    await post(from, { k: 'job.cancelled', job: m.job, epoch: m.epoch, started }, ['job.cancelled', m.job, m.epoch])
  }

  // An answer about a job typed here: only from the PC it is with, and only for the epoch it has now.
  const mine = (from: string, m: { job: string; epoch: number }): { b: Binding; rec: JobRec } | null => {
    const rec = jobs.get(m.job)
    const b = rec ? bySync(rec.syncId) : undefined
    return rec && b && isOn(b, from) && rec.on === from && rec.epoch === m.epoch ? { b, rec } : null
  }

  // ---- Log entries from another PC: checked beside the line, taken in it ----

  // Messages of log entries wait here, each PC's in a line of its own, in the order they came. At most so many and
  // so much from one PC at a time (SYNC_LIMITS): more are dropped, and that PC sends them again after the next
  // hello, which says how far this PC's copy of its log goes.
  type EntriesMessage = Extract<SyncMessage, { k: 'log.entries' }>
  const inbox = new Map<string, { list: { m: EntriesMessage; bytes: number }[]; bytes: number }>()
  function queueEntries(from: string, m: EntriesMessage, bytes: number): void {
    const had = inbox.get(from)
    const box = had ?? { list: [], bytes: 0 }
    if (box.list.length >= SYNC_LIMITS.inboxMessages || box.bytes + bytes > SYNC_LIMITS.inboxBytes) return flood(`too many log entries from ${nameOf(bySync(m.syncId), from)} at once: the rest are asked for again later`)
    box.list.push({ m, bytes })
    box.bytes += bytes
    if (had) return // its line is being worked through already
    inbox.set(from, box)
    beside('taking log entries', async () => {
      try {
        for (let next = box.list[0]; next && !stopped; next = box.list[0]) {
          try {
            await takeEntries(from, next.m, box.list.length === 1)
          } catch (e) {
            d.log(`sync: taking log entries failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
          }
          box.list.shift()
          box.bytes -= next.bytes
          await breathe()
        }
      } finally {
        inbox.delete(from)
      }
    })
  }

  // One message of a PC's log entries. Beside the line: which of them would be taken now (nothing else is even
  // cleaned), and their texts checked in the reader, within the time one message gets; what isn't checked by then
  // becomes a note. In the line: the entries are taken, with the checked texts, if that PC is still synced.
  async function takeEntries(from: string, m: EntriesMessage, last: boolean): Promise<void> {
    if (!me || !isOn(bySync(m.syncId), from)) return
    const want = d.logs.wanted(m.syncId, me.id, from, m.entries, { floor: m.floor, now: d.now() })
    await breathe()
    const stand = want.texts.length ? await redact.many(want.texts, { budgetMs: SYNC_LIMITS.redactMs }) : uncheckedText
    if (stopped) return // Evani.App is closing: nothing is taken with a text that could no longer be checked
    await lock(async () => {
      const b = bySync(m.syncId)
      if (!me || stopped || !b || !isOn(b, from)) return
      // Only that PC's own entries: nobody passes on, or writes, another PC's log.
      const r = d.logs.take(m.syncId, me.id, from, m.entries, { floor: m.floor, now: d.now(), redact: stand })
      if (r.gaps.length) await post(from, { k: 'log.have', syncId: m.syncId, have: d.logs.have(m.syncId) })
      for (const e of r.taken) {
        // A job typed here: its start and its end are believed only from the PC that claimed it, for that epoch.
        // What runs where is never decided from an entry.
        const rec = jobs.get(e.body.job)
        if (!rec || rec.on !== from || e.pc !== from || e.body.kind === 'prompt' || !('epoch' in e.body) || e.body.epoch !== rec.epoch) continue
        if (rec.state !== 'placed' && rec.state !== 'lost') continue // no claim from it yet
        if (e.body.kind === 'started') rec.started = true
        if (e.body.kind === 'finished') rec.state = 'ended'
      }
      if (r.taken.length) {
        save('jobs')
        dirty.add(m.syncId)
      }
      // What is new is shown, and sent on, once that PC's line is empty.
      if (last) await flush()
    })
  }

  // Another PC asks for this PC's jobs in a project (ORCH-38). Read-only: nothing here runs or changes anything. Answered
  // only for a sync this PC has with that PC ('on' here), only about that sync's own project, only when both PCs are
  // signed in to the same Evani account (the hash its hello gave), at most so often, beside the engine's line.
  function onJobsAsk(from: string, m: Extract<SyncMessage, { k: 'jobs.ask' }>): void {
    const answer = (state: PeerJobsState, text = '', isError = false): Promise<boolean> => post(from, { k: 'jobs.answer', q: m.q, state, text, isError }, ['jobs.answer', m.q])
    const b = bySync(m.syncId)
    if (!linkPeers.has(from) && !b?.peers[from]) return // not a PC this one knows: no answer at all
    if (!within(jobAsksBy, from, JOB_ASKS_PER_10_MIN)) return void answer('refused')
    if (!b || !isOn(b, from)) return void answer('not-synced-there')
    const mine = d.app().account
    if (!mine || b.peers[from].account !== mine) return void answer('other-account')
    if (!d.jobs || !d.projects.get(b.projectId)) return void answer('unavailable')
    if ((answering.get(from) ?? 0) >= JOB_ANSWERS_AT_ONCE) return void answer('refused')
    answering.set(from, (answering.get(from) ?? 0) + 1)
    const { projectId } = b
    const jobsOf = d.jobs
    const room = SYNC_LIMITS.messageBytes - 4000
    beside('answering a question about this PC’s jobs', async () => {
      try {
        const r = m.what === 'list' ? await jobsOf.list(projectId, m.filter || undefined, room) : await jobsOf.get(projectId, m.id, room)
        if (stopped || !isOn(bySync(m.syncId), from)) return
        await answer('answered', r.text, r.isError)
      } catch {
        if (!stopped) await answer('unavailable')
      } finally {
        answering.set(from, Math.max(0, (answering.get(from) ?? 1) - 1))
      }
    })
  }

  async function handle(from: string, raw: string): Promise<void> {
    const m = parseMessage(raw)
    if (!m || !me || from === me.id) return
    switch (m.k) {
      case 'jobs.ask':
        return onJobsAsk(from, m)
      case 'jobs.answer': {
        // Only the answer to a question this PC asked, and only from the PC it asked.
        const w = jobAsks.get(m.q)
        if (w && w.pc === from) w.done(m)
        return
      }
      case 'hello':
        return onHello(from, m)
      case 'handoff': {
        // Only from a PC this project is synced with here, signed in to the same Evani account (the hash its hello gave).
        const b = bySync(m.syncId)
        const mine = d.app().account
        if (!b || !isOn(b, from) || !mine || b.peers[from].account !== mine || !d.projects.get(b.projectId)) return
        d.handoff?.receive(from, b.projectId, m.body)
        return
      }
      case 'blocks': {
        // The same checks as a handoff: a PC synced with this one (in the project the message names), same Evani account.
        const b = bySync(m.syncId)
        const mine = d.app().account
        if (!b || !isOn(b, from) || !mine || b.peers[from].account !== mine) return
        d.blocks?.receive(from, m.body)
        return
      }
      case 'mail': {
        // The same checks as a handoff: a PC this project is synced with here, same Evani account, a project here.
        const b = bySync(m.syncId)
        const mine = d.app().account
        if (!b || !isOn(b, from) || !mine || b.peers[from].account !== mine || !d.projects.get(b.projectId)) return
        d.mail?.receive(from, b.projectId, m.body)
        return
      }
      case 'bind.ask':
        // One request waiting from a PC at a time, and only so many boxes from it in ten minutes, whatever it sends.
        if (!linkPeers.has(from) || askQueue.length >= 4 || askQueue.some((a) => a.from === from)) return
        if (lateBoxes.has(from)) {
          if (lateBoxes.get(from) !== m.syncId) heldAsks.set(from, { from, m })
          return
        }
        if (!isOn(bySync(m.syncId), from) && !within(asksBy, from, SYNC_LIMITS.asksPer10Min)) return flood(`too many sync requests from ${linkPeers.get(from)?.name ?? 'a PC'}: no more boxes for now`)
        askQueue.push({ from, m })
        drainAsks()
        return
      case 'bind.yes': {
        const b = bySync(m.syncId)
        const p = b?.peers[from]
        // Still asked; or shown as "nobody answered in time", and its owner said Yes in the box after all (SF-1).
        if (!b || !p || !(p.state === 'asked' || (p.state === 'declined' && p.late))) return
        delete p.late
        Object.assign(p, { state: 'on', holds: m.holds, head: m.head, gitWhy: peerWhy(b, p, m.head, m.gitWhy) })
        delete b.members[from]
        save('bindings')
        await sayHello(from)
        dirty.add(b.syncId)
        return
      }
      case 'bind.no': {
        const b = bySync(m.syncId)
        const p = b?.peers[from]
        if (!b || !p || p.state !== 'asked') return
        p.state = 'declined'
        p.late = m.late // nobody answered there in time (SF-7): the window says so, not "said No"
        save('bindings')
        d.changed(b.projectId)
        return
      }
      case 'bind.end': {
        const b = bySync(m.syncId)
        if (!b || !b.peers[from]) return
        await dropPeer(b, from, false)
        return
      }
      case 'log.have': {
        const b = bySync(m.syncId)
        if (!b || !isOn(b, from)) return
        theirHave.set(`${m.syncId}:${from}`, m.have[me.id] ?? 0)
        return sendLog(b, from)
      }
      case 'log.entries': {
        const b = bySync(m.syncId)
        if (!b || !isOn(b, from)) return
        // Their texts are checked for keys and passwords before they are taken, and that never happens here, in
        // the one line everything else waits in: the message joins that PC's own line (takeEntries).
        queueEntries(from, m, raw.length)
        return
      }
      case 'job.offer':
        return onOffer(from, m)
      case 'job.cancel':
        return onCancel(from, m)
      case 'job.claim': {
        const x = mine(from, m)
        if (!x || (x.rec.state !== 'offered' && x.rec.state !== 'cancelling')) return
        placedThere(x.b, x.rec)
        return sendJobFiles(x.rec)
      }
      case 'job.decline': {
        const x = mine(from, m)
        if (!x || (x.rec.state !== 'offered' && x.rec.state !== 'cancelling')) return
        return nextRound(x.b, x.rec, from)
      }
      case 'job.release': {
        const x = mine(from, m)
        if (!x || !['offered', 'cancelling', 'placed', 'lost'].includes(x.rec.state) || x.rec.started) return
        return nextRound(x.b, x.rec, from)
      }
      case 'job.cancelled': {
        const x = mine(from, m)
        if (!x || (x.rec.state !== 'cancelling' && x.rec.state !== 'offered')) return
        if (m.started) return placedThere(x.b, x.rec)
        return nextRound(x.b, x.rec, from)
      }
      case 'job.stop':
        return onStop(from, m)
      case 'job.park':
        return onPark(from, m)
      case 'job.parked':
        return onParked(from, m)
      case 'job.stopped': {
        // From the PC the job is with, for its epoch, after a stop this PC sent: also once the sync with it ended
        // (Stop syncing sends the stop just before it ends). It can only mark the stop as done.
        const rec = jobs.get(m.job)
        const b = rec ? bySync(rec.syncId) : undefined
        if (!rec || !b || rec.on !== from || rec.epoch !== m.epoch || !rec.stop) return
        return stopConfirmed(b, rec, m.ran)
      }
      case 'job.mode':
        return onMode(from, m)
      case 'job.moded': {
        // From the PC the job is with, for its epoch: it now follows the job's mode this PC sent.
        const rec = jobs.get(m.job)
        if (!rec || rec.on !== from || rec.epoch !== m.epoch || !rec.mode || rec.mode.ceo !== m.ceo || rec.mode.done) return
        rec.mode.done = true
        save('jobs')
        return
      }
      case 'files.taken': {
        // The typing PC has the job's changes: its work folder here can go.
        const h = hosts.get(m.job)
        if (!h || h.local || h.from !== from || h.epoch !== m.epoch || !h.back || h.back.fileId !== m.fileId || h.taken) return
        h.taken = true
        save('hosts')
        // (Files that stayed behind are in that folder: it stays for them, until the job's record goes.)
        if (h.work && h.back.state !== 'offered' && !h.back.held) dropWork(h.syncId, h.job)
        return
      }
      case 'files.again': {
        // The typing PC couldn't take the changes: they are packed once more from the work folder kept for it.
        const h = hosts.get(m.job)
        if (!h || h.local || h.from !== from || h.epoch !== m.epoch || h.taken || !h.work || !h.commit || h.state !== 'finished' || !isOn(bySync(h.syncId), from)) return
        if (packingBack.has(h.job) || h.back?.state === 'offered') return
        if (h.back) {
          await fromOutbox(h.back.fileId)
          if (h.back.state === 'sending') await d.link.deleteFile(h.back.fileId).catch(() => undefined)
        }
        h.back = null
        save('hosts')
        packBack(h, true)
        return
      }
      case 'files.back': {
        const x = mine(from, m)
        if (!x || (x.rec.back && x.rec.back.state !== 'again') || !['placed', 'lost', 'ended'].includes(x.rec.state)) return
        const tries = x.rec.back?.tries ?? 0
        try {
          await d.link.expectFile(m.files.fileId, from, m.files.size, m.files.sha256)
        } catch (e) {
          note(e, 'getting ready for a job’s changes')
          // Said on the job's card, in plain words: the changes stay on that PC, in its work folder for the job.
          x.rec.back = { fileId: m.files.fileId, size: m.files.size, sha256: m.files.sha256, commit: m.files.commit, base: m.files.base, state: 'refused', ref: '', files: 0, why: refusalWords(e, 'expect'), at: d.now(), tries }
          save('jobs')
          dirty.add(x.rec.syncId)
          return
        }
        x.rec.back = { fileId: m.files.fileId, size: m.files.size, sha256: m.files.sha256, commit: m.files.commit, base: m.files.base, state: 'expected', ref: '', files: 0, why: '', at: d.now(), tries }
        save('jobs')
        dirty.add(x.rec.syncId)
        await post(from, { k: 'files.want', job: m.job, epoch: m.epoch, fileId: m.files.fileId }, ['files.want', m.job, m.epoch, m.files.fileId])
        return
      }
      case 'files.want': {
        const h = hosts.get(m.job)
        if (!h || h.local || h.from !== from || h.epoch !== m.epoch || !h.back || h.back.fileId !== m.fileId || h.back.state !== 'offered' || !isOn(bySync(h.syncId), from)) return
        try {
          await d.link.sendFile(from, h.back.fileId, `${h.back.fileId}.bundle`, h.back.size, h.back.sha256)
          h.back.state = 'sending'
          save('hosts')
        } catch (e) {
          note(e, 'sending a job’s changes')
        }
        return
      }
      // The project's own git, kept in step: only from a PC this project is synced with; the work runs beside the line.
      case 'git.want':
      case 'git.pack':
      case 'git.get':
        if (gitStep && isOn(bySync(m.syncId), from)) gitStep.onMessage(from, m)
        return
    }
  }

  // ---- Bindings ----

  // Sync with one PC ends, on this PC's own word (`tell`: that PC is told) or on that PC's.
  async function dropPeer(b: Binding, pc: string, tell: boolean): Promise<void> {
    const was = isOn(b, pc)
    // 1. That PC's jobs here that have not started never start: out of this PC's queue, their files no longer
    //    expected. When this PC is the one stopping, that PC is told first that they never started, so it can run
    //    them elsewhere. A job the chat has already begun carries on here; its result goes nowhere.
    for (const h of hosts.values()) {
      if (h.local || h.from !== pc || h.syncId !== b.syncId || (h.state !== 'files' && h.state !== 'handed') || h.started) continue
      if (!unqueue(h)) continue
      h.why = 'Sync with that PC was stopped before it started.'
      if (tell && was) await post(pc, { k: 'job.release', job: h.job, epoch: h.epoch, why: h.why }, ['job.release', h.job, h.epoch])
    }
    save('hosts')
    // 2. This PC's own jobs with that PC end there, started or not (fresh review MF-1): told before the sync ends, so
    //    that PC still takes it from this one; one that hadn't started is taken out of its queue, one that had is
    //    stopped. Sent again until that PC confirms (tickJob), so a stop made while it is off arrives when it is back.
    if (tell && was)
      for (const rec of jobs.values()) {
        if (rec.syncId !== b.syncId || rec.on !== pc || !['offered', 'cancelling', 'placed', 'lost'].includes(rec.state)) continue
        await stopRec(b, rec, 'sync')
      }
    if (tell && b.peers[pc]) await post(pc, { k: 'bind.end', syncId: b.syncId })
    delete b.peers[pc]
    gitStep?.forget(b.syncId, pc)
    theirHave.delete(`${b.syncId}:${pc}`)
    outboxFullFor.delete(pc)
    if (b.runOn === pc) b.runOn = 'auto'
    save('bindings')
    // A job that was with that PC can get no answer from it any more: it waits for the owner's own word, and its
    // card says the sync was stopped.
    for (const rec of jobs.values()) {
      if (rec.syncId !== b.syncId || rec.on !== pc) continue
      if (rec.state === 'offered') {
        rec.state = 'cancelling'
        rec.unbound = true
        rec.waitChosen = false
        write(b, { kind: 'waiting', job: rec.job, epoch: rec.epoch, on: pc, why: 'no-answer' })
      } else if (rec.state === 'cancelling') {
        rec.unbound = true
        rec.waitChosen = false
      } else if (rec.state === 'placed' && me) {
        rec.state = 'lost'
        rec.unbound = true
        rec.waitChosen = false
        write(b, { kind: 'lost', job: rec.job, epoch: rec.epoch, on: pc })
      } else if (rec.state === 'lost') {
        rec.unbound = true
      } else if (rec.state === 'ask-files' || rec.state === 'held' || rec.state === 'packing') {
        // Nothing was offered. (A packing still under way finds its record no longer waits for it.)
        rec.state = 'deciding'
        rec.runOn = 'auto'
        delete rec.pin
        delete rec.pack
        dropPackage(rec)
      }
    }
    save('jobs')
    dirty.add(b.syncId)
    d.changed(b.projectId)
  }

  // ---- The clock: what is checked every few seconds ----

  async function fileState(id: string) {
    try {
      return await d.link.file(id)
    } catch (e) {
      note(e, 'asking about a file')
      return undefined // not known right now
    }
  }

  // One job's trouble never stops the others' turn.
  async function tickJobs(): Promise<void> {
    for (const rec of [...jobs.values()]) {
      try {
        await tickJob(rec)
      } catch (e) {
        d.log(`sync: a job’s check failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      }
    }
  }

  async function tickJob(rec: JobRec): Promise<void> {
    const now = d.now()
    {
      const b = bySync(rec.syncId)
      if (!b) return
      const linked = !!linkPeers.get(rec.on)?.linked
      switch (rec.state) {
        case 'deciding': // decided again after a restart: nothing was offered at this epoch
          // Its copy for the log first, when Evani.App closed before that was written (beside the line).
          if (rec.logged === false) logPrompt(rec)
          else await place(rec)
          break
        case 'packing': // Evani.App closed while its files were being packed: nothing was offered, so it is decided again
          if (!rec.pack || !packing.has(rec.pack)) {
            rec.state = 'deciding'
            delete rec.pack
            save('jobs')
            await place(rec)
          }
          break
        case 'held':
          if (now - rec.heldAt > 60_000) rec.declined = []
          await place(rec)
          break
        case 'offered':
          if (now - rec.offeredAt >= SYNC_LIMITS.offerAnswerMs || !linked || !isOn(b, rec.on)) {
            rec.state = 'cancelling'
            save('jobs')
            write(b, { kind: 'waiting', job: rec.job, epoch: rec.epoch, on: rec.on, why: 'no-answer' })
            if (isOn(b, rec.on)) await post(rec.on, { k: 'job.cancel', syncId: rec.syncId, job: rec.job, epoch: rec.epoch }, ['job.cancel', rec.job, rec.epoch])
          } else await post(rec.on, offerBody(rec), ['job.offer', rec.job, rec.epoch]) // the same message: sent once however often
          break
        case 'cancelling':
          if (isOn(b, rec.on)) await post(rec.on, { k: 'job.cancel', syncId: rec.syncId, job: rec.job, epoch: rec.epoch }, ['job.cancel', rec.job, rec.epoch])
          break
        case 'placed':
          await sendJobFiles(rec)
          if (linked) rec.awaySince = 0
          else if (!rec.awaySince) rec.awaySince = now
          else if (now - rec.awaySince >= AWAY_MS) {
            rec.state = 'lost'
            rec.waitChosen = false
            save('jobs')
            write(b, { kind: 'lost', job: rec.job, epoch: rec.epoch, on: rec.on })
          }
          break
        case 'lost':
          if (linked && isOn(b, rec.on)) placedThere(b, rec) // it is back: the same job, the same epoch
          break
      }
      // A stop that isn't confirmed yet goes again (the same message: Evani.Link carries it once), so one made while
      // the link was down reaches that PC when it is back (MF-1). A job that ended there meanwhile needs none.
      if (rec.stop && !rec.stop.done) {
        if (rec.state === 'ended') Object.assign(rec.stop, { done: true, ran: true })
        else if (rec.on && linked) await post(rec.on, stopBody(rec), ['job.stop', rec.job, rec.epoch])
      }
      // The job's own mode changed (setJobMode): sent again until its PC follows it.
      if (rec.mode && !rec.mode.done && rec.on && linked && ['offered', 'cancelling', 'placed', 'lost'].includes(rec.state)) await post(rec.on, modeBody(rec), ['job.mode', rec.job, rec.epoch, rec.mode.at])
      // A park that isn't answered yet goes again (the same message), so one asked while the link was down reaches
      // that PC when it is back.
      if (parkAsked(rec) && !rec.park!.done && linked && PARKABLE.includes(rec.state)) await post(rec.on, parkBody(rec), ['job.park', rec.job, rec.epoch])
      if (rec.back?.state === 'again' && now - rec.back.at > FILE_WAIT_MS) {
        Object.assign(rec.back, { state: 'refused', why: `${nameOf(b, rec.on)} didn’t send them again` })
        save('jobs')
        dirty.add(rec.syncId)
      }
      // A job's changes that are on their way back: opened beside the line (takeBack).
      if (rec.back?.state === 'expected' && !takingBack.has(rec.job)) {
        const f = await fileState(rec.back.fileId)
        if (f?.state === 'done' && f.path) takeBack(rec, f.path)
        else if ((f && (f.state === 'failed' || f.state === 'cancelled')) || now - rec.back.at > FILE_WAIT_MS) {
          Object.assign(rec.back, { state: 'refused', why: 'the transfer didn’t finish' })
          await d.link.unexpectFile(rec.back.fileId)
          save('jobs')
          dirty.add(rec.syncId)
        }
      }
      // A package this PC sent with an offer: gone from Evani.Link's folder once it arrived, or once it never will.
      if (rec.files && rec.filesSent && rec.state !== 'offered') {
        const f = await fileState(rec.files.fileId)
        if (f === null || (f && f.state !== 'queued' && f.state !== 'sending')) {
          fs.rmSync(path.join(d.link.outDir(), `${rec.files.fileId}.bundle`), { force: true })
          if (f) await d.link.deleteFile(rec.files.fileId)
          rec.files = null
          save('jobs')
        }
      }
      // A record whose changes are kept here and not brought in (or still on their way) stays: it is what keeps them
      // in sync's own folder (re-review 4, MF-1).
      if (rec.state === 'ended' && now - rec.at > KEEP_MS && !keepsChanges(rec)) jobs.delete(rec.job)
      else if (jobs.get(rec.job) === rec) await ceoStep(b, rec)
    }
  }

  // A job's changes have arrived: checked and kept under a ref of sync's own repository, beside the line and within
  // a package's time. The record is changed in the line, and only if it still waits for exactly these changes.
  function takeBack(rec: JobRec, bundle: string): void {
    const back = rec.back
    if (!back) return
    takingBack.add(rec.job)
    beside('opening a job’s changes', () =>
      fileWork(async () => {
        const wanted = (): boolean => !stopped && jobs.get(rec.job) === rec && rec.back === back && back.state === 'expected'
        if (!wanted()) return
        const proj = d.projects.get(rec.projectId)
        const op = (async (): Promise<UnpackResult> => d.files.unpack({ syncId: rec.syncId, folder: proj?.folder ?? null, bundle, fileId: back.fileId, commit: back.commit, base: back.base, job: rec.job, work: false, budgetMs: packageMs }))().catch((e): UnpackResult => ({ kind: 'refused', why: failWords(e) }))
        const { r, gaveUp } = await inTime(op, { kind: 'refused', why: TOO_SLOW })
        // Kept: everything the kept commit needs is copied into sync's own store, so the owner's own git clean-up
        // (a rebase, then gc) can't take away a commit it builds on (fresh review SF-5). Before the other PC is told
        // the changes were taken, so it keeps them until they are safe here.
        let safe = true
        if (r.kind === 'kept' && d.files.protect && !stopped && wanted()) safe = await d.files.protect(rec.syncId).catch(() => false)
        if (!stopped)
          await lock(async () => {
            if (!wanted()) return
            const b = bySync(rec.syncId)
            if (r.kind === 'kept') {
              // The commit kept here is one this PC built itself; what the other PC's commit said is only noted.
              Object.assign(back, { state: 'kept', ref: r.ref, files: r.files, commit: r.commit })
              d.log(`sync: changes of job ${rec.job.slice(0, 8)} kept as ${r.commit.slice(0, 12)}; the other PC's commit (data only): ${JSON.stringify(r.theirs)}`)
              // That PC's work folder for the job can go now (SF-1). Not while the copy here isn't whole yet.
              if (safe) await post(rec.on, { k: 'files.taken', job: rec.job, epoch: rec.epoch, fileId: back.fileId }, ['files.taken', rec.job, rec.epoch, back.fileId])
              else d.log(`sync: changes of job ${rec.job.slice(0, 8)} couldn’t all be copied into sync’s own store; the other PC keeps its work folder for it`)
            } else {
              // Refused here (too slow on a busy PC, the reader failed, the base is missing …): never final. The other
              // PC keeps the job's work folder, and the card says so and offers "Try again" (SF-1).
              Object.assign(back, { state: 'refused', why: r.kind === 'refused' ? r.why.slice(0, 200) : 'it couldn’t be read' })
              d.log(`sync: changes of job ${rec.job.slice(0, 8)} couldn’t be taken (${back.why}); they stay on ${nameOf(b, rec.on)} until they are`)
            }
            await d.link.deleteFile(back.fileId).catch(() => undefined)
            save('jobs')
            dirty.add(rec.syncId)
            if (b) await ceoStep(b, rec)
            await flush()
          })
        if (gaveUp) await op // the next package's turn comes when this one has really ended
      }).finally(() => void takingBack.delete(rec.job))
    )
  }

  async function tickHosts(): Promise<void> {
    for (const h of [...hosts.values()]) {
      try {
        await tickHost(h)
      } catch (e) {
        d.log(`sync: a job’s check failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      }
    }
  }

  async function tickHost(h: HostRec): Promise<void> {
    const now = d.now()
    {
      const b = bySync(h.syncId)
      // A job waiting for its files from a PC this project isn't synced with any more: it never starts.
      if (h.state === 'files' && (!b || !isOn(b, h.from))) {
        unqueue(h)
        save('hosts')
      }
      // Its package: opened beside the line once it has arrived (openPackage). While that is under way nothing here
      // looks at it again, and "the files didn't arrive" is not said of it.
      if (h.state === 'files' && h.files && b && !opening.has(h.job)) {
        const f = await fileState(h.files.fileId)
        if (f?.state === 'done' && f.path) openPackage(h, f.path)
        else if ((f && (f.state === 'failed' || f.state === 'cancelled')) || now - h.at > FILE_WAIT_MS) await release(h, 'The files didn’t arrive.')
      }
      // Its turn ended and it isn't marked finished (the chat was busy then, or Evani.App closed while its changes
      // were being packed): now.
      if (b && !h.local && h.state === 'handed' && h.started && h.turnEnded) maybeFinish(b, h, false)
      if (h.back && h.back.state === 'sending') {
        const f = await fileState(h.back.fileId)
        if (f === null || (f && f.state !== 'queued' && f.state !== 'sending')) {
          fs.rmSync(path.join(d.link.outDir(), `${h.back.fileId}.bundle`), { force: true })
          if (f) await d.link.deleteFile(h.back.fileId)
          // The work folder stays until the typing PC says it took the changes (files.taken; SF-1): if they can't
          // be taken there, it can ask for them again.
          if (f?.state === 'done' && !h.back.held && h.taken) dropWork(h.syncId, h.job)
          h.back.state = 'done'
          save('hosts')
        }
      }
      // An old record goes, and with it a work folder nothing needs any more (SF-6). Never one still under way, and
      // never one holding changes the typing PC hasn't confirmed it took (re-review 4, MF-1): its record stays, and
      // so does the folder (fail safe), until they are taken.
      if (now - h.at > KEEP_MS && !hostLive(h) && !holdsWork(h)) {
        hosts.delete(h.job)
        save('hosts')
        if (h.work && !h.local) dropWork(h.syncId, h.job)
      }
    }
  }

  // A job's work folder that is no longer needed goes, beside the line, in the packages' own line (so never while
  // another package is being opened or packed).
  function dropWork(syncId: string, job: string): void {
    beside('removing a job’s work folder', () => fileWork(() => d.files.removeWork(syncId, job)))
  }

  // A package for a job this PC took has arrived. Beside the line, within a package's time: the same screening as
  // the sender's on the bytes that arrived, and the job's own work folder. Then, in the line, and only if the record
  // still waits for exactly this package: the job is handed to the queue, once; or, when the package was refused,
  // the job is given back (it runs where it was typed). A cancel that came meanwhile wins: the job never starts
  // here, and the work folder that was made for it is removed.
  function openPackage(h: HostRec, bundle: string): void {
    const files = h.files
    if (!files) return
    const epoch = h.epoch
    opening.add(h.job)
    beside('opening a package', () =>
      fileWork(async () => {
        const wanted = (): boolean => !stopped && hosts.get(h.job) === h && h.state === 'files' && h.epoch === epoch && h.files?.fileId === files.fileId
        if (!wanted()) return
        const proj = d.projects.get(h.projectId)
        const op = (async (): Promise<UnpackResult> => {
          const mineFacts = await factsOf(h.projectId)
          return d.files.unpack({ syncId: h.syncId, folder: proj && mineFacts.git ? proj.folder : null, own: proj?.folder ?? null, bundle, fileId: files.fileId, commit: files.commit, base: files.base, approved: files.approved, transferApproved: files.transferApproved, job: h.job, work: true, budgetMs: packageMs })
        })().catch((e): UnpackResult => ({ kind: 'refused', why: failWords(e) }))
        const { r, gaveUp } = await inTime(op, { kind: 'refused', why: TOO_SLOW })
        let used = false
        if (!stopped)
          await lock(async () => {
            const b = bySync(h.syncId)
            if (!wanted()) return
            await d.link.deleteFile(files.fileId).catch(() => undefined)
            if (r.kind === 'ready' && b && isOn(b, h.from)) {
              // The work folder is at a commit this PC built itself; `commit` is the other PC's own (what the job's
              // changes are packed against). What that commit said about itself is only noted.
              Object.assign(h, { work: r.work, branch: r.branch, commit: r.commit })
              d.log(`sync: files of job ${h.job.slice(0, 8)} opened at ${r.head.slice(0, 12)}; the other PC's commit (data only): ${JSON.stringify(r.theirs)}`)
              used = true
              await handToQueue(b, h)
            } else await release(h, r.kind === 'refused' ? r.why : 'The files couldn’t be opened.')
            await flush()
          })
        // A work folder nobody will use (the job was cancelled meanwhile, Evani.App is closing, or the engine had
        // stopped waiting for the step that made it) is removed before the next package's turn.
        const real = gaveUp ? await op : r
        if (!used && real.kind === 'ready') await d.files.removeWork(h.syncId, h.job).catch(() => undefined)
      }).finally(() => void opening.delete(h.job))
    )
  }

  async function tick(): Promise<void> {
    if (stopped) return
    await lock(async () => {
      if (!(await init())) return
      const listed = await refreshPeers()
      if (listed) {
        // A PC that was unpaired: its syncs end here too.
        for (const b of bindings)
          for (const pc of Object.keys(b.peers)) {
            const key = `${b.syncId}:${pc}`
            if (linkPeers.has(pc)) missing.delete(key)
            else {
              missing.set(key, (missing.get(key) ?? 0) + 1)
              if ((missing.get(key) ?? 0) >= 3) {
                missing.delete(key)
                await dropPeer(b, pc, false)
              }
            }
          }
        // A PC that was asked while it was away is asked again when it is back (the same request, sent once).
        for (const b of bindings) for (const [pc, p] of Object.entries(b.peers)) if (p.state === 'asked' && linkPeers.get(pc)?.linked) await sendBindAsk(b, pc)
      }
      await tickJobs()
      await tickHosts()
      if (gitStep) await gitStep.tick().catch((e) => d.log(`sync: keeping git in step failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`))
      sweepSyncs()
      if (d.now() - lastHello >= SYNC_LIMITS.helloEveryMs) await sayHello()
      await flush()
    })
  }

  // Sync's own folder for a project (its repository, kept refs, work folders) goes once the project is synced with
  // no PC any more and nothing in it is still wanted (fresh review SF-6; re-review 4, MF-1): only when every job of
  // it that ran here has finished and its changes were confirmed taken by the PC it was typed on (or it never had a
  // work folder), and no job typed here has changes on their way, kept or being brought in. When in doubt it stays.
  // Syncing again makes a fresh one.
  function sweepSyncs(): void {
    if (!d.files.removeSync) return
    for (const b of [...bindings]) {
      if (b.cleared && b.gone) {
        bindings.splice(bindings.indexOf(b), 1)
        save('bindings')
        continue
      }
      if (b.cleared || Object.keys(b.peers).length) continue
      const busyHere = [...hosts.values()].some((h) => h.syncId === b.syncId && (hostLive(h) || holdsWork(h)))
      const wanted = [...jobs.values()].some((r) => r.syncId === b.syncId && keepsChanges(r))
      if (busyHere || wanted || takingBack.size) continue
      b.cleared = true
      save('bindings')
      clearSync(b.syncId)
    }
  }
  // That PC is signed in to this PC's own Evani account, as far as something it can't make up says (re-review 4,
  // SF-3). Its hello's account hash is only its own claim, which any paired PC could repeat: what counts is Evani.Link's
  // check of its signed account proof on the link that is up now (SyncPeer.accountProof). The claim must match too
  // (the same account signed in to Evani.App there). Anything else, an Evani.Link that doesn't say (its preview's
  // stand-in proofs), a link that is down, no account here: not the same account (fail closed).
  function sameAccount(b: Binding, from: string): boolean {
    const account = d.app().account
    return !!account && b.peers[from]?.account === account && linkPeers.get(from)?.accountProof === true
  }

  // A job from another PC that is still under way here, in any form: waiting for its files or in the queue, running,
  // paused, or with its turn ended while its helpers still work (`handed` lasts until maybeFinish has seen every one
  // of them finish), its package being opened, or its changes being packed. Its work folder is in use.
  function hostLive(h: HostRec): boolean {
    if (h.local) return false
    // A parked job (job.park) until its PC was told it is parked: its work is on its way back.
    return h.state === 'files' || h.state === 'handed' || packingBack.has(h.job) || opening.has(h.job) || (!!h.back && h.back.state !== 'done' && !h.taken) || (!!h.parked && !h.parkTold && h.state !== 'cancelled')
  }
  // A finished job from another PC whose work folder holds what it did, and the PC it was typed on hasn't confirmed
  // it took the changes (files.taken): its only copy may be here. Never cleared by sync itself.
  function holdsWork(h: HostRec): boolean {
    return !h.local && h.state === 'finished' && !!h.work && !h.taken
  }
  // A job typed here whose changes are on their way, kept here and not brought in yet, asked for again, or brought in
  // within the last day (the orchestrator may still be merging them).
  function keepsChanges(r: JobRec): boolean {
    const s = r.back?.state
    return s === 'expected' || s === 'kept' || s === 'again' || (s === 'brought' && d.now() - r.back!.at < 24 * 3600_000)
  }
  function clearSync(syncId: string): void {
    const remove = d.files.removeSync
    if (!remove) return
    beside('clearing sync’s own folder', () =>
      fileWork(async () => {
        // Synced again meanwhile: it is in use once more.
        const b = bySync(syncId)
        if (b && (!b.cleared || Object.keys(b.peers).length)) return
        await remove(syncId)
        d.log(`sync: sync’s own folder for ${syncId.slice(0, 8)} was cleared`)
      })
    )
  }

  async function sendBindAsk(b: Binding, pc: string): Promise<void> {
    const proj = d.projects.get(b.projectId)
    if (!proj) return
    const f = await factsOf(b.projectId)
    await post(pc, { k: 'bind.ask', syncId: b.syncId, project: proj.name, roots: f.roots }, ['bind.ask', b.syncId, pc, b.peers[pc].askedAt])
  }

  // Messages waiting in Evani.Link's inbox. `waitMs`: how long Evani.Link may hold the request open for one.
  let polling = false
  async function poll(waitMs = 0): Promise<number> {
    if (stopped || polling) return 0
    polling = true
    try {
      if (!(await lock(init))) return 0
      let r
      try {
        r = await d.link.receive(cursor, waitMs)
      } catch (e) {
        note(e, 'reading messages')
        return -1
      }
      if (problem === 'old-link') problem = null // its routes are there now
      if (!r.messages.length) return 0
      // Evani.Link hands over a couple of messages at a time. Everything that is waiting is collected first (within
      // a bound), so a cancel that waits behind its offer is seen before that offer is acted on.
      for (let bytes = r.messages.reduce((n, m) => n + m.body.length, 0); r.messages.length < 400 && bytes < 8 * 1024 * 1024; ) {
        let more
        try {
          more = await d.link.receive(r.next, 0)
        } catch {
          break
        }
        if (!more.messages.length) break
        r = { messages: [...r.messages, ...more.messages], next: more.next }
        bytes += more.messages.reduce((n, m) => n + m.body.length, 0)
      }
      await lock(async () => {
        if (!linkPeers.size) await refreshPeers()
        // A cancel that arrives together with its offer (a PC that was off gets both at once) wins: the offer is
        // refused, and the cancel is answered "never started". Only what can be a cancel is read for this (a
        // cancel is a few hundred characters): megabytes of other messages aren't read twice.
        // The owner's Stop (MF-1) is seen first the same way: an offer that comes with it never starts.
        for (const m of r.messages) {
          if (m.body.length > 4096 || !(m.body.includes('"job.cancel"') || m.body.includes('"job.stop"'))) continue
          const c = parseMessage(m.body)
          if (c?.k === 'job.cancel') noteCancel(m.from, c)
          else if (c?.k === 'job.stop') noteCancel(m.from, { k: 'job.cancel', syncId: c.syncId, job: c.job, epoch: c.epoch })
        }
        for (const m of r.messages) {
          await breathe()
          try {
            await handle(m.from, m.body)
          } catch (e) {
            d.log(`sync: a message failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
          }
        }
        cursor = r.next
        try {
          d.store.save('cursor', cursor)
        } catch {}
        await d.link.ack(cursor).catch((e) => note(e, 'acknowledging messages'))
        await flush()
      })
      return r.messages.length
    } finally {
      polling = false
    }
  }

  // ---- What the app calls ----

  // A prompt typed in this project on this PC. null: the project isn't synced: nothing changes for it. 'here': the
  // caller queues it itself, as it always did, under `job` as its request id. 'elsewhere': the caller queues nothing.
  // Where a Reply to job `jobId`'s answer goes: 'here' (it ran on this PC), the id of the synced PC that ran it, or
  // null (not a job of this sync, not placed yet, or its PC is no longer synced: placed as usual).
  function replyTarget(b: Binding, jobId: unknown): string | null {
    if (typeof jobId !== 'string' || !jobId || jobId.length > 200 || !me) return null
    let on = ''
    try {
      on = d.logs.jobs(b.syncId).find((j) => j.job === jobId)?.on ?? ''
    } catch {}
    if (!on) on = jobs.get(jobId)?.syncId === b.syncId ? (jobs.get(jobId)?.on ?? '') : ''
    if (!on) return null
    if (on === me.id) return 'here'
    return isOn(b, on) ? on : null
  }

  // `replyTo`: the job whose answer the owner replied to (Reply on a synced job's answer, SyncJobCard.tsx). The reply
  // goes back to the chat that did that work: here when it ran here, otherwise pinned to the PC that ran it (it waits
  // for that PC while it is off). It is an ordinary prompt on the wire: nothing new is sent, so an older PC takes it
  // as any prompt. An unknown job, or one whose PC is no longer synced, is placed as usual.
  // `ceo`: the owner picked CEO in the message box for this one prompt (OWN-13): the job runs in CEO mode wherever it
  // runs, as one typed while the project's CEO switch was on.
  async function prompt(projectId: string, text: string, o: { shown?: string; pictures?: number; steer?: boolean; continuation?: boolean; replyTo?: string; ceo?: boolean } = {}): Promise<{ where: 'here' | 'elsewhere'; job: string } | null> {
    if (stopped || !synced(byProject(projectId))) return null
    // Send never waits (review 4, SF-1): not in the engine's line, not for git, not for the reader, not for
    // Evani.Link. It answers from what this PC knows already, in one step; everything slow comes after it, beside
    // the line (logPrompt). Only when Evani.App has just started and doesn't know yet which PC this is does it wait
    // a blink for that; without it the prompt runs here as an ordinary message.
    if (!me) {
      await Promise.race([lock(init).catch(() => false), new Promise((resolve) => setTimeout(resolve, 80))])
      if (!me) return null
    }
    {
      const b = byProject(projectId)
      if (stopped || !synced(b)) return null
      const clean = cleanText(text, SYNC_LIMITS.promptChars)
      if (!clean.trim()) return null
      const job = jobIdFor(me.id, d.newId()) // the id says which PC typed it; every PC checks that
      const pictures = Math.max(0, Math.min(100, Math.floor(o.pictures ?? 0)))
      // Text that would be cut on its way (by characters, or by the bytes one message holds) can't run anywhere
      // else as it was typed. Text that holds a key or password never leaves this PC either: that is found out
      // after Send has answered (logPrompt), before anything of it is written down, offered or sent.
      const tooLong = clean !== cleanText(text, Number.MAX_SAFE_INTEGER) || Buffer.byteLength(JSON.stringify(clean)) > SYNC_LIMITS.messageBytes - 8000
      const target = replyTarget(b, o.replyTo)
      // A reply to another PC's answer is for that PC's chat: it neither steers nor carries on a turn running here.
      const remoteReply = !!target && target !== 'here'
      const stay = tooLong ? STAY_TOO_LONG : pictures ? STAY_PICTURES : o.steer && !remoteReply ? STAY_STEER : o.continuation && !remoteReply ? STAY_CONTINUES : ''
      const shown = o.shown && o.shown !== clean ? cleanText(o.shown, SYNC_LIMITS.promptChars) : ''
      const rec: JobRec = { job, syncId: b.syncId, projectId, text: clean, ...(shown ? { shown } : {}), pictures, logged: false, runOn: target ?? b.runOn, ...(remoteReply ? { pin: true } : {}), stay, at: d.now(), epoch: 0, state: 'deciding', on: '', why: '', offeredAt: 0, heldKey: '', heldAt: 0, declined: [], started: false, forceHere: false, waitChosen: false, awaySince: 0, files: null, filesSent: false, filesChoice: '', approved: [], transferApproved: false, ask: null, back: null, ...(ceoNow(projectId) || o.ceo === true ? { ceo: true } : {}) }
      jobs.set(job, rec)
      save('jobs')
      // From here the record exists, so whatever fails the answer is one of two: "here" (the caller queues it,
      // once, under this job's id, and no tick places it again) or "elsewhere" (it is with another PC or waits on
      // a card, and the caller queues nothing). Never an error: the caller would run it here as an ordinary
      // message while a later tick placed the record too.
      // "Here" is answered only when this PC is the one to run it by what is known now: it must stay (too long,
      // pictures, it steers or carries on work here), the owner picked this PC, or this PC ranks first by the
      // facts already held (this PC's folder as it was last looked at, the others' last hellos). Every other
      // outcome is "elsewhere": the job is decided beside the line, with fresh facts, and if that ends at this PC
      // after all, the engine hands it to the queue here itself, once.
      let where: 'here' | 'elsewhere' = 'elsewhere'
      try {
        const p = placeJob({ job, pcs: pcFactsWith(b, rec, myFacts.get(projectId)?.facts ?? NO_FACTS), runOn: rec.runOn, stayHere: stay || undefined, pinned: !!rec.pin })
        if (p.kind === 'run' && p.pc.here) {
          runHereNow(b, rec, p.why)
          where = 'here'
        }
      } catch (e) {
        d.log(`sync: placing a prompt failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
        if (rec.state === 'deciding') {
          // Nothing was offered to anyone: it runs here.
          try {
            runHereNow(bySync(rec.syncId), rec, '')
          } catch {
            rec.state = 'here'
            rec.on = me?.id ?? ''
            save('jobs')
          }
        }
        where = rec.state === 'here' ? 'here' : 'elsewhere'
      }
      try {
        if (where === 'elsewhere') firstCard(b, rec)
      } catch {}
      logPrompt(rec)
      return { where, job }
    }
  }

  // After Send has answered, beside the line: the prompt's copy for the log is checked for keys and passwords in
  // the reader's process. Then, in the line: the copy is written down (what was found replaced by the rule's name);
  // a prompt that holds a key or password, or couldn't be checked, stays on this PC; and a job that has no PC yet
  // gets one, with fresh facts. Nothing of a prompt is written, offered or sent before its check is done. After a
  // restart a record whose copy isn't written yet goes through here again (tickJob).
  const logging = new Set<string>()
  function logPrompt(rec: JobRec): void {
    if (stopped || logging.has(rec.job)) return
    logging.add(rec.job)
    beside('writing a prompt down', async () => {
      try {
        // Not in Send's own turn: whoever waits for Send's answer gets it before anything here begins (starting
        // the reader's process alone can take tens of milliseconds).
        await new Promise<void>((resolve) => setImmediate(resolve))
        const body = { kind: 'prompt' as const, job: rec.job, text: rec.text, ...(rec.shown ? { shown: rec.shown } : {}), pictures: rec.pictures ?? 0, runOn: rec.runOn }
        const own = textsOf(body)
        const texts = await checked(own)
        if (stopped) return
        await lock(async () => {
          if (stopped || jobs.get(rec.job) !== rec) return
          if (rec.logged === false) {
            const b = bySync(rec.syncId)
            if (b && me && !(await writeText(b, body, texts.stand))) return
            const rules = texts.found.get(own[0])?.rules ?? [UNCHECKED_RULE]
            if (!rec.stay && rules.length) rec.stay = rules.includes(UNCHECKED_RULE) ? STAY_UNCHECKED : STAY_SECRET
            rec.logged = true
            save('jobs')
          }
          if (rec.state === 'deciding') {
            try {
              if (!linkPeers.size) await refreshPeers()
              await factsOf(rec.projectId, true)
              await place(rec)
            } catch (e) {
              d.log(`sync: placing a prompt failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
              // Nothing was offered to anyone: it runs here, handed to the queue once.
              if (rec.state === 'deciding') await runHere(bySync(rec.syncId), rec, '', false)
            }
          }
          await flush().catch((e) => d.log(`sync: sending after a prompt failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`))
        })
      } finally {
        logging.delete(rec.job)
      }
    })
  }

  // The chat sent a message to its orchestrator. `auto`: one Evani.App sent by itself within the same work.
  function sent(projectId: string, submissionId: string | undefined, auto: boolean): void {
    void lock(async () => {
      const job = submissionId ? submissionJob(submissionId) : null
      const h = job ? hosts.get(job) : undefined
      const b = h ? bySync(h.syncId) : undefined
      void auto
      if (!h || !b || h.projectId !== projectId || h.state !== 'handed') return
      if (!h.started) {
        h.started = true
        save('hosts')
        write(b, { kind: 'started', job: h.job, epoch: h.epoch })
      }
      await flush()
    })
  }

  function turnEnd(projectId: string, outcome: JobOutcome): void {
    void lock(async () => {
      // A chat has one turn at a time: every job that has started here and not ended was part of the turn that just
      // ended (the job the turn began with, and any message that steered it). All of them end with it, so a steer
      // typed here during another PC's job never leaves that job running for ever.
      // (A job whose changes are still being packed ended with an earlier turn: this turn's answers aren't its.)
      const ending = [...hosts.values()].filter((h) => h.projectId === projectId && h.state === 'handed' && h.started && !packingBack.has(h.job))
      for (const h of ending) {
        const b = bySync(h.syncId)
        if (!b) continue
        await writeReplies(b, h)
        h.turnEnded = true
        h.outcome = outcome
        save('hosts')
        maybeFinish(b, h, true)
      }
      await flush()
    })
  }

  // This project's helper threads, as they stand now.
  function activity(projectId: string, runs: RunThread[]): void {
    void lock(async () => {
      const touched = new Set<HostRec>()
      for (const r of runs) {
        const job = submissionJob(r.submissionId)
        const h = job ? hosts.get(job) : undefined
        const b = h ? bySync(h.syncId) : undefined
        if (!h || !b || h.projectId !== projectId || (h.state !== 'handed' && h.state !== 'finished')) continue
        const sig = `${r.state}:${hash(r.title, r.report)}`
        if (h.threads[r.id] === sig) continue
        if (h.state === 'finished' && !h.threads[r.id]) continue
        if (!(await writeText(b, { kind: 'thread', job: h.job, epoch: h.epoch, run: r.id.slice(0, 120), title: r.title, state: r.state, ...(r.report ? { report: r.report } : {}) }))) break
        h.threads[r.id] = sig
        touched.add(h)
      }
      if (touched.size) save('hosts')
      for (const h of touched) maybeFinish(bySync(h.syncId)!, h, false)
      await flush()
    })
  }

  // The window names a PC by a number: its place in `slots`, the same for as long as this Evani.App runs, whatever
  // order a list shows the PCs in. Never an id.
  const numberOf = (pc: string): number => {
    let i = slots.indexOf(pc)
    if (i < 0) i = slots.push(pc) - 1
    return i + 1
  }
  function order(b: Binding | undefined): string[] {
    const ids = new Set<string>([...linkPeers.keys(), ...Object.keys(b?.peers ?? {})])
    return [...ids].sort((x, y) => nameOf(b, x).localeCompare(nameOf(b, y)) || (x < y ? -1 : 1))
  }

  // `quick`: from what is known already, without asking Evani.Link (the line above the message box).
  async function view(projectId: string, quick = false): Promise<SyncView> {
    const proj = d.projects.get(projectId)
    if (!proj) return { ...EMPTY_SYNC_VIEW, projectId, problem: 'not-a-project' }
    const off = d.linkOff?.() ?? null
    if (!off && !quick) await lock(async () => void ((await init()) && (await refreshPeers())))
    const b = byProject(projectId)
    const ids = order(b)
    const app = d.app()
    const pcs: SyncPcView[] = ids.map((id) => {
      const p = b?.peers[id]
      const lp = linkPeers.get(id)
      const state = p?.state ?? 'none'
      const fresh = !!p && d.now() - p.helloAt < SYNC_LIMITS.helloStaleMs
      const hasFilesThere = p?.state === 'on' && p.helloAt ? p.holds : null
      return {
        n: numberOf(id),
        name: nameOf(b, id),
        linked: !!lp?.linked,
        state,
        note: pcNote({ state, linked: !!lp?.linked, hasFiles: hasFilesThere, sameVersion: fresh ? p!.version === app.version : null, sameAccount: fresh ? p!.account === app.account : null, running: p?.state === 'on' && lp?.linked ? fresh : null, full: outboxFullFor.has(id), late: !!p?.late, pc: nameOf(b, id) }),
        hasFiles: hasFilesThere,
        // How its git stands against this PC's (syncGitStepCore.ts): the sync line's word and the window's line.
        ...(b && p?.state === 'on' && gitStep ? { step: stepOf(gitStep.view(b.syncId, id)) } : {}),
        // Its mail domains against this PC's (mailSyncCore.ts): left out while there is nothing to say.
        ...((): { mail?: SyncStepView } => {
          const v = b && p?.state === 'on' ? d.mail?.view?.(projectId, id) : undefined
          return v ? { mail: { kind: v.kind, line: v.line } } : {}
        })()
      }
    })
    const runOn: RunOnChoice = !b || b.runOn === 'auto' ? 'auto' : b.runOn === 'here' ? 'here' : isOn(b, b.runOn) ? numberOf(b.runOn) : 'auto'
    // Where each job that came from another PC was asked (the Threads tab's PC badge, src/shared/jobOrigin.ts).
    const origins: Record<string, { pc: string; moved?: boolean }> = {}
    if (b) for (const h of hosts.values()) if (h.projectId === projectId && !h.local && hex32(h.job)) origins[jobSubmissionId(h.job)] = { pc: nameOf(b, h.from), ...(h.moved ? { moved: true } : {}) }
    return { projectId, projectName: proj.name, problem: off ?? (me ? (problem ?? sendProblem ?? (ids.length ? null : 'no-pcs')) : (problem ?? 'not-running')), thisPc: me?.name ?? '', pcs, synced: synced(b), runOn, busy: asking, origins }
  }

  const pcAt = (_projectId: string, n: unknown): string | null => (Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= slots.length ? slots[(n as number) - 1] : null)

  // Tick a PC in the window: this PC's own Windows box first, then the other PC is asked.
  async function bind(projectId: string, n: unknown): Promise<SyncView> {
    const proj = d.projects.get(projectId)
    const pc = pcAt(projectId, n)
    const peer = pc ? linkPeers.get(pc) : undefined
    if (!proj || !pc || !peer || !me || asking || d.linkOff?.() || problem || sendProblem) return view(projectId)
    const had = byProject(projectId)?.peers[pc]?.state
    if (had === 'on' || had === 'asked') return view(projectId)
    asking = true
    let yes = false
    try {
      yes = await d.ask(bindQuestion(proj.name, peer.name)).catch(() => false)
    } finally {
      asking = false
      drainAsks()
    }
    if (yes)
      await lock(async () => {
        if (!d.projects.get(projectId) || !linkPeers.has(pc)) return
        let b = byProject(projectId)
        if (!b) {
          b = { syncId: d.newId(), projectId, peers: {}, runOn: 'auto', members: {} }
          bindings.push(b)
        }
        b.peers[pc] = newPeer(peer.name, 'asked', d.now())
        delete b.cleared
        save('bindings')
        await sendBindAsk(b, pc)
      })
    return view(projectId)
  }

  // Stop syncing with one PC (its place in the list) or with all of them (null). Nobody's permission is needed.
  async function unbind(projectId: string, n: unknown): Promise<SyncView> {
    await lock(async () => {
      const b = byProject(projectId)
      if (!b) return
      const pcs = n === null || n === undefined ? Object.keys(b.peers) : [pcAt(projectId, n)].filter((x): x is string => !!x && !!b.peers[x])
      for (const pc of pcs) await dropPeer(b, pc, true)
      await flush()
    })
    return view(projectId)
  }

  async function projectRemoved(projectId: string): Promise<void> {
    await lock(async () => {
      const b = byProject(projectId)
      if (!b) return
      for (const pc of Object.keys(b.peers)) await dropPeer(b, pc, true)
      // The project is gone: so is sync's own folder for it (SF-6), but only once nothing in it is still wanted
      // (re-review 4, MF-1: never under a job that still works there, never with changes nobody took). Until then
      // the binding stays, synced with no PC, so the sweep looks at it again; it goes with its folder.
      b.gone = true
      save('bindings')
      sweepSyncs()
    })
  }

  async function setRunOn(projectId: string, choice: unknown): Promise<SyncView> {
    await lock(async () => {
      const b = byProject(projectId)
      if (!b) return
      const pc = choice === 'auto' || choice === 'here' ? choice : pcAt(projectId, choice)
      if (!pc || (pc !== 'auto' && pc !== 'here' && !isOn(b, pc))) return
      b.runOn = pc
      save('bindings')
    })
    return view(projectId)
  }

  // A button on a job's card. Only for a job typed on this PC: the PC that decides.
  async function answer(projectId: string, card: unknown, option: unknown): Promise<boolean> {
    return lock(async () => {
      const job = typeof card === 'string' && card.startsWith('sync-job-') ? card.slice(9) : ''
      const rec = jobs.get(job)
      const b = rec ? bySync(rec.syncId) : undefined
      if (!rec || !b || rec.projectId !== projectId || !me) return false
      return choose(b, rec, option)
    })
  }

  // The owner's Stop in this project's chat (stopWork.ts): every job typed here that is with, or waits for, another
  // PC is stopped there too (MF-1). How many were.
  async function stopTyped(projectId: string): Promise<number> {
    return lock(async () => {
      const b = byProject(projectId)
      if (!b || !me) return 0
      let n = 0
      for (const rec of [...jobs.values()]) if (rec.projectId === projectId && rec.syncId === b.syncId && (await stopRec(b, rec, 'owner'))) n++
      if (n) await flush()
      return n
    })
  }

  // CEO mode answers a job's card for the owner (fresh review SF-2, SF-3), each choice written to the CEO log: files
  // go to the synced PC; a job no PC can take runs here after a minute; a PC that doesn't answer is waited for (a
  // second run could repeat a job's outward steps, so that stays the owner's call); changes that came back are
  // brought in (also for a job typed while CEO mode was on); changes that couldn't be taken are asked for again, twice.
  async function ceoStep(b: Binding, rec: JobRec): Promise<void> {
    const on = ceoNow(rec.projectId)
    if ((!on && !rec.ceo) || !me) return
    const ask = askOf(b, rec)
    if (!ask) return
    let choice = ''
    let reason = ''
    if (ask.kind === 'files' && on) [choice, reason] = ['send', 'This project is synced with that PC, so its files may go there.']
    else if (ask.kind === 'waiting' && on && d.now() - rec.heldAt >= CEO_HELD_MS) [choice, reason] = ['here', 'No synced PC could take it for a minute; on this PC nothing leaves the PC.']
    else if ((ask.kind === 'silent' || ask.kind === 'lost') && on) [choice, reason] = ['wait', 'Running a job a second time could repeat its outward steps, so that stays the owner’s call.']
    else if (ask.kind === 'changes') [choice, reason] = ['bring', 'This project’s orchestrator reviews and merges them by the project’s usual rules; nothing is pushed.']
    else if (ask.kind === 'retry' && on && (rec.back?.tries ?? 0) < CEO_RETRIES && ask.options.some((o) => o.id === 'again')) [choice, reason] = ['again', 'The other PC still holds them; asking once more loses nothing.']
    if (!choice) return
    const label = ask.options.find((o) => o.id === choice)?.label ?? choice
    try {
      d.ceo?.log({ projectId: rec.projectId, card: cardId(rec.job), question: ask.question, options: ask.options.map((o) => o.label), choice: label, reason })
    } catch {}
    d.log(`sync: CEO mode answered “${ask.question}” with “${label}” for job ${rec.job.slice(0, 8)}`)
    await choose(b, rec, choice)
  }

  // A choice on a job's card, in the engine's line: the owner's click, or CEO mode's.
  async function choose(b: Binding, rec: JobRec, option: unknown): Promise<boolean> {
    {
      const projectId = rec.projectId
      if (option === 'stop') {
        if (!canStop(rec) || !(await stopRec(b, rec, 'owner'))) return false
        await flush()
        return true
      }
      if (rec.back?.state === 'refused' && option === 'again') {
        if (!rec.on || !isOn(b, rec.on)) return false
        const tries = (rec.back.tries ?? 0) + 1
        Object.assign(rec.back, { state: 'again', why: '', at: d.now(), tries })
        save('jobs')
        dirty.add(b.syncId)
        await post(rec.on, { k: 'files.again', job: rec.job, epoch: rec.epoch, n: tries }, ['files.again', rec.job, rec.epoch, tries])
        await flush()
        return true
      }
      if (rec.stop?.kind === 'owner' && option !== 'bring') return false
      const again = async (): Promise<void> => {
        rec.state = 'deciding'
        rec.waitChosen = false
        rec.unbound = false
        save('jobs')
        await place(rec)
      }
      if (rec.state === 'ask-files' && (option === 'send' || option === 'without' || option === 'here')) {
        if (option === 'here') rec.forceHere = true
        else {
          rec.filesChoice = option
          rec.approvedFor = rec.on // the PC the card named
          if (option === 'send') {
            rec.approved = (rec.ask?.files ?? []).map((f) => f.path)
            rec.transferApproved = true
          }
        }
        rec.ask = null
        await again()
      } else if (rec.state === 'held' && (option === 'here' || option === 'elsewhere')) {
        if (option === 'here') rec.forceHere = true
        else {
          if (rec.on && !rec.declined.includes(rec.on)) rec.declined.push(rec.on)
          rec.runOn = 'auto'
          delete rec.pin
        }
        await again()
      } else if ((rec.state === 'cancelling' || rec.state === 'lost') && option === 'elsewhere') {
        // The owner's own decision: that PC may have started it. The job moves on under a higher epoch, and
        // whatever that PC still reports is kept as "replaced".
        const from = rec.on
        if (isOn(b, from)) await post(from, { k: 'job.cancel', syncId: rec.syncId, job: rec.job, epoch: rec.epoch }, ['job.cancel', rec.job, rec.epoch])
        if (rec.epoch >= MAX_EPOCH - 1) return false
        if (!rec.declined.includes(from)) rec.declined.push(from)
        rec.epoch += 1
        rec.started = false
        delete rec.stop // Stop syncing's stop was for that PC: the job starts afresh elsewhere
        dropPackage(rec)
        write(b, { kind: 'moved', job: rec.job, epoch: rec.epoch, from })
        await again()
      } else if ((rec.state === 'cancelling' || rec.state === 'lost') && option === 'wait') {
        rec.waitChosen = true
        save('jobs')
        dirty.add(b.syncId)
      } else if (rec.back?.state === 'kept' && option === 'bring') {
        const back = rec.back
        back.state = 'brought'
        back.at = d.now() // the day sync's folder still keeps them for the merge counts from now (keepsChanges)
        save('jobs')
        dirty.add(b.syncId)
        try {
          // `back.commit` is the commit this PC built itself (unpack): nothing the other PC wrote about its own
          // commit is in it or in this request.
          await d.run.request(projectId, bringInRequest({ pc: nameOf(b, rec.on), files: back.files, repo: d.files.repoOf(rec.syncId), ref: back.ref, commit: back.commit, base: back.base }))
        } catch (e) {
          back.state = 'kept'
          save('jobs')
          d.log(`sync: asking for the changes to be brought in failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
        }
      } else return false
      await flush()
      return true
    }
  }

  // The other PC's jobs in this project (ORCH-38, list_other_pc_threads / get_other_pc_thread): each PC this project is
  // synced with is asked, read-only, and the answers come back within `timeoutMs` (about 10 s) whatever happens: a PC
  // that is offline, hasn't been heard from or doesn't answer in time is named with a plain state. The question is
  // posted and its answer taken as it arrives (poll); nothing here holds the engine's line while it waits.
  async function peerThreads(projectId: string, q: { what: 'list'; filter?: string } | { what: 'get'; id: string; pc?: string }, o: { timeoutMs?: number } = {}): Promise<PeerThreadsResult> {
    const timeoutMs = o.timeoutMs ?? PEER_TIMEOUT_MS
    const startedAt = Date.now()
    const left = (): number => Math.max(0, timeoutMs - (Date.now() - startedAt))
    const bounded = <T>(p: Promise<T>, late: T): Promise<T> =>
      new Promise<T>((resolve) => {
        const t = setTimeout(() => resolve(late), left())
        t.unref?.()
        p.then(
          (v) => (clearTimeout(t), resolve(v)),
          () => (clearTimeout(t), resolve(late))
        )
      })
    if (!d.projects.get(projectId)) return { state: 'not-a-project', pcs: [] }
    if (!synced(byProject(projectId))) return { state: 'not-synced', pcs: [] }
    if (d.linkOff?.() || stopped) return { state: 'link-off', pcs: [] }
    if (!me && !(await bounded(lock(init), false))) return { state: 'not-running', pcs: [] }
    if (!linkPeers.size) await bounded(lock(refreshPeers), false)
    const b = byProject(projectId)
    if (!synced(b)) return { state: 'not-synced', pcs: [] }
    let pcs = onPeers(b)
    if (q.what === 'get' && q.pc) {
      const named = pcs.filter((pc) => nameOf(b, pc).toLowerCase() === q.pc!.trim().toLowerCase())
      if (named.length) pcs = named
    }
    const one = async (pc: string): Promise<PeerReply> => {
      const name = nameOf(b, pc)
      if (!linkPeers.get(pc)?.linked) return { pc: name, state: 'offline' }
      if (d.now() - b.peers[pc].helloAt >= SYNC_LIMITS.helloStaleMs) return { pc: name, state: 'not-running' }
      const qid = d.newId()
      const got = new Promise<PeerReply>((resolve) => {
        jobAsks.set(qid, { pc, done: (m) => resolve({ pc: name, state: m.state, ...(m.state === 'answered' ? { text: m.text, isError: m.isError } : {}) }) })
      })
      try {
        const body = { k: 'jobs.ask', syncId: b.syncId, q: qid, what: q.what, filter: q.what === 'list' ? (q.filter ?? '') : '', id: q.what === 'get' ? q.id : '' }
        if (!(await bounded(post(pc, body, ['jobs.ask', qid]), false))) return { pc: name, state: left() > 0 ? 'offline' : 'no-answer' }
        return await bounded(got, { pc: name, state: 'no-answer' })
      } finally {
        jobAsks.delete(qid)
      }
    }
    return { state: 'ok', pcs: await Promise.all(pcs.map(one)) }
  }

  // ---- The project's own git, kept in step (syncGitStepCore.ts, docs/sync-with.md section 11) ----

  if (d.step && d.files.stepPack && d.files.stepTake) {
    const files = { stepPack: d.files.stepPack, stepTake: d.files.stepTake }
    const step = d.step
    gitStep = createGitStep({
      git: step.git,
      files,
      send: (pc, m, idParts) => post(pc, m as unknown as Record<string, unknown>, idParts),
      link: d.link,
      project: (syncId) => {
        const b = bySync(syncId)
        const p = b ? d.projects.get(b.projectId) : null
        return b && p ? { projectId: b.projectId, folder: p.folder } : null
      },
      syncOf: (projectId) => {
        const b = byProject(projectId)
        return synced(b) ? b.syncId : null
      },
      peers: (syncId) => {
        const b = bySync(syncId)
        return b ? onPeers(b) : []
      },
      peer: (syncId, pc) => {
        const p = bySync(syncId)?.peers[pc]
        return p && p.state === 'on' ? { branch: p.branch ?? '', head: p.head, at: p.helloAt, why: p.gitWhy ?? '' } : null
      },
      nameOf: (syncId, pc) => nameOf(bySync(syncId), pc),
      // Linked now, and its Evani.App said hello lately.
      online: (pc) => !!linkPeers.get(pc)?.linked && bindings.some((b) => isOn(b, pc) && d.now() - b.peers[pc].helloAt < SYNC_LIMITS.helloStaleMs),
      busy: (projectId) => {
        try {
          return d.run.busy(projectId) || d.run.waiting(projectId) > 0
        } catch {
          return true
        }
      },
      rulesTravel: () => step.rulesTravel?.() === true,
      hello: () =>
        void lock(async () => {
          if (!stopped && (await init())) await sayHello()
        }).catch((e) => note(e, 'telling the other PCs this PC’s saved version')),
      now: d.now,
      newId: d.newId,
      log: d.log,
      changed: (projectId) => {
        try {
          d.changed(projectId)
        } catch {}
      },
      waitMs: step.waitMs,
      packageMs
    })
  }

  // The cards of a project, for a chat that has just opened.
  function cards(projectId: string): SyncJobCard[] {
    const b = byProject(projectId)
    if (!b || !me) return []
    return d.logs
      .jobs(b.syncId)
      .slice(-MAX_CARDS)
      .map((j) => cardOf(b, j))
      .filter((c): c is SyncJobCard => !!c)
  }

  return {
    prompt,
    sent,
    turnEnd,
    activity,
    view,
    bind,
    unbind,
    setRunOn,
    answer,
    cards,
    projectRemoved,
    tick,
    poll,
    isSynced: (projectId: string): boolean => synced(byProject(projectId)),
    peerThreads,
    stopTyped,
    // "Use Remote Computer's Resources" turned off (linkResourcesCore.ts): the jobs typed here that another PC has are
    // asked to park, and where they stand while they come back.
    parkRemote,
    parkStatus,
    setJobMode,
    // CEO mode carried over (fresh review SF-4): a request of this PC's chat that is a job typed in CEO mode on the
    // owner's other PC (same Evani account), still running here. Its helpers' cards are decided by CEO mode's rules.
    ceoJob: (submissionId: string): boolean => {
      const job = submissionJob(submissionId)
      const h = job ? hosts.get(job) : undefined
      return !!h && !h.local && !!h.ceo && !h.stopped && (h.state === 'handed' || h.state === 'finished') && isOn(bySync(h.syncId), h.from)
    },
    // The chat's own turn is such a job's now (its orchestrator's cards).
    ceoTurn: (projectId: string): boolean => [...hosts.values()].some((h) => h.projectId === projectId && !h.local && !!h.ceo && !h.stopped && h.state === 'handed' && h.started && !h.turnEnded && isOn(bySync(h.syncId), h.from)),
    // A request of this PC's chat that is a job typed on another PC and run here in a work folder of its own (the
    // merge gate: nothing of it is merged into this PC's project; review 4, SF-7). null: not one.
    jobFromOtherPc: (submissionId: string): { work: string; branch: string } | null => {
      const job = submissionJob(submissionId)
      const h = job ? hosts.get(job) : undefined
      return h && !h.local && h.work ? { work: h.work, branch: h.branch } : null
    },
    // The same job's own work folder while it still runs here, in this project (the data guard lets that job's helpers
    // write in it, and nowhere else in Evani.App's data folder: dataGuardCore.ts). null once it has finished, was
    // stopped or parked, or when the request isn't such a job of this project.
    jobWorkingHere: (projectId: string, submissionId: string): { work: string; job: string } | null => {
      const job = submissionJob(submissionId)
      const h = job ? hosts.get(job) : undefined
      return h && h.job === job && h.projectId === projectId && !h.local && h.work && h.state === 'handed' && !h.stopped && !h.parked ? { work: h.work, job: h.job } : null
    },
    problem: (): SyncProblem | null => problem,
    // What this PC knows of each PC it is synced with in any project: its last hello, version and health note
    // (shared/pcHealth.ts), by Evani.Link device id. The Evani.Link box shows it under that PC.
    peerHealth: (): Record<string, PeerHealthFacts> => {
      const out: Record<string, PeerHealthFacts> = {}
      const ids = new Set(bindings.flatMap((b) => Object.keys(b.peers)))
      for (const pc of ids) {
        const p = healthRec(pc)
        if (p) out[pc] = { helloAt: p.helloAt, version: p.version, running: !!p.helloAt && d.now() - p.helloAt < SYNC_LIMITS.helloStaleMs, health: p.health ? parseHealth(p.health, d.now()) : null }
      }
      return out
    },
    // Moving a running job (docs/job-handoff.md): the facts the icon's rule needs about each PC this project is synced
    // with (shared/jobHandoff.ts handoffTargets decides), and a handoff message to one of them.
    handoffPeers: (projectId: string): HandoffPeerFacts[] => {
      const b = byProject(projectId)
      if (!b || !me) return []
      return onPeers(b).map((pc) => {
        const p = b.peers[pc]
        return { pc, name: p.name, linked: !!linkPeers.get(pc)?.linked, synced: true, helloAt: p.helloAt, version: p.version, account: p.account, takes: p.takes, open: p.open, jobsHere: p.jobsOff !== true }
      })
    },
    handoffSend: async (pc: string, projectId: string, body: object): Promise<void> => {
      const b = byProject(projectId)
      if (!b || !isOn(b, pc)) throw new Error('that PC isn’t synced with this project')
      const m = body as Record<string, unknown>
      if (!(await post(pc, { k: 'handoff', syncId: b.syncId, body }, ['handoff', String(m.t), String(m.id), String(m.epoch), d.newId()]))) throw new Error('Evani.Link couldn’t send it')
    },
    // The account's block state (docs/as-account-blocks.md): this PC, the PCs synced with it in any project that are linked and
    // signed in to the same Evani account, and a `blocks` message to one of them (through any project synced with it).
    blocksMe: (): { id: string; name: string } => ({ id: me?.id ?? '', name: me?.name ?? '' }),
    blocksPeers: (): { pc: string; name: string }[] => {
      const mine = d.app().account
      const out = new Map<string, string>()
      if (!me || !mine) return []
      for (const b of bindings) for (const pc of onPeers(b)) if (b.peers[pc].account === mine && linkPeers.get(pc)?.linked && !out.has(pc)) out.set(pc, b.peers[pc].name)
      return [...out].map(([pc, name]) => ({ pc, name }))
    },
    blocksSend: async (pc: string, body: object): Promise<boolean> => {
      const b = bindings.find((x) => isOn(x, pc))
      if (!b) return false
      return post(pc, { k: 'blocks', syncId: b.syncId, body }, ['blocks', String((body as Record<string, unknown>).t), d.newId()])
    },
    // The project's mail domains and sign-ins (SAFE-45, mailSyncCore.ts): this PC's id, the PCs a project is synced with
    // now (both said yes), linked and signed in to the same Evani account, the projects synced with any PC, and a `mail`
    // message to one of those PCs, only for that project's own sync.
    mailMe: (): string => me?.id ?? '',
    mailPeers: (projectId: string): { pc: string; name: string }[] => {
      const b = byProject(projectId)
      const mine = d.app().account
      if (!b || !me || !mine || !d.projects.get(projectId)) return []
      return onPeers(b)
        .filter((pc) => b.peers[pc].account === mine && !!linkPeers.get(pc)?.linked)
        .map((pc) => ({ pc, name: nameOf(b, pc) }))
    },
    // The PCs a project is synced with now, linked or not (an agreement about its mail is kept only while it is).
    mailBound: (projectId: string): string[] => {
      const b = byProject(projectId)
      return b && !b.gone ? onPeers(b) : []
    },
    mailProjects: (): string[] => bindings.filter((b) => !b.gone && onPeers(b).length > 0).map((b) => b.projectId),
    mailSend: async (pc: string, projectId: string, body: object): Promise<boolean> => {
      const b = byProject(projectId)
      const mine = d.app().account
      if (!b || !isOn(b, pc) || !mine || b.peers[pc].account !== mine) return false
      return post(pc, { k: 'mail', syncId: b.syncId, body }, ['mail', String((body as Record<string, unknown>).t), d.newId()])
    },
    // The engine's own Evani.Link and file packer, for the handoff's package (the same route a placed job's files take).
    handoffLink: (): SyncLink => d.link,
    // A moving job's working changes in one folder (the project's, or a helper's own copy), as one screened commit against
    // what `pc` holds: the same packer, screening and trust rule as a placed job's files (SAFE-41, syncTrusts).
    handoffPack: async (projectId: string, pc: string, folder: string, job: string): Promise<PackResult> => {
      const b = byProject(projectId)
      const peer = b?.peers[pc]
      if (!b || !peer || !isOn(b, pc)) return { kind: 'failed', why: 'that PC isn’t synced with this project' }
      try {
        const facts = await d.files.facts(folder)
        const recent = peer.holds ? [...peer.recent] : []
        const base = facts.git && recent.length ? await d.files.commonBase(b.syncId, folder, recent) : ''
        return await fileWork(() => d.files.pack({ syncId: b.syncId, folder, base, approved: [], transferApproved: true, trusted: syncTrusts(b, projectId, pc), note: syncNote('files', job), budgetMs: packageMs }))
      } catch (e) {
        return { kind: 'failed', why: failWords(e) }
      }
    },
    // And on the PC it moves to: that commit opened in a work folder of the job's own (never this PC's project folder).
    handoffUnpack: async (from: string, projectId: string, bundle: string, files: { fileId: string; commit: string; base: string }, job: string): Promise<UnpackResult> => {
      const b = byProject(projectId)
      const proj = d.projects.get(projectId)
      if (!b || !proj || !isOn(b, from) || !jobTypedOn(job, from)) return { kind: 'refused', why: 'not from a PC this project is synced with' }
      try {
        const facts = await factsOf(projectId)
        return await fileWork(() => d.files.unpack({ syncId: b.syncId, folder: facts.git ? proj.folder : null, own: proj.folder, bundle, fileId: files.fileId, commit: files.commit, base: files.base, approved: [], transferApproved: true, job, work: true, budgetMs: packageMs }))
      } catch (e) {
        return { kind: 'refused', why: failWords(e) }
      }
    },
    myApp: () => ({ version: d.app().version, account: d.app().account }),
    // Moving a job to a linked PC this project isn't synced with yet (docs/job-handoff.md section 1a): the PCs Evani.Link
    // has ready, with where this project's sync with each stands, and the ordinary Sync with… set-up for one of them
    // (this PC's own box first, then the other PC's; that PC makes the project when it has none).
    handoffLinked: (projectId: string): { pc: string; name: string; state: PeerState | 'none' }[] =>
      [...linkPeers.values()].filter((p) => p.linked).map((p) => ({ pc: p.id, name: p.name, state: byProject(projectId)?.peers[p.id]?.state ?? 'none' })),
    handoffBind: async (projectId: string, pc: string): Promise<void> => {
      await bind(projectId, numberOf(pc))
    },
    // A running job moved to another PC (docs/job-handoff.md section 4): from then on it is a job of this PC's own, placed
    // on `pc` and started there, so its answers, its helpers, its end and its changes come back as for any job placed
    // there ("Changes from <PC>"). Its new job id names this PC (it belongs to the PC it moved from). null: not synced.
    movedOut: (projectId: string, pc: string, text: string): Promise<string | null> =>
      lock(async () => {
        const b = byProject(projectId)
        if (!b || !me || !isOn(b, pc) || stopped) return null
        const job = jobIdFor(me.id, d.newId())
        const rec: JobRec = { job, syncId: b.syncId, projectId, text: cleanText(text, SYNC_LIMITS.promptChars) || 'A job moved from this PC', pictures: 0, logged: false, card: true, runOn: pc, stay: '', at: d.now(), epoch: 1, state: 'placed', on: pc, why: 'moved', offeredAt: d.now(), heldKey: '', heldAt: 0, declined: [], started: true, forceHere: false, waitChosen: false, awaySince: 0, files: null, filesSent: true, filesChoice: '', approved: [], transferApproved: false, ask: null, back: null }
        jobs.set(job, rec)
        save('jobs')
        write(b, { kind: 'placed', job, epoch: 1, on: pc, why: 'moved' })
        logPrompt(rec)
        await flush()
        return job
      }),
    // On the PC it moved to: that job, hosted here in its own work folder (never this PC's project folder), started by
    // the handoff. false: not from a PC this project is synced with, or not a job that PC typed.
    movedIn: (from: string, projectId: string, job: string, text: string, work: { work: string; branch: string; commit: string } | null): Promise<boolean> =>
      lock(async () => {
        const b = byProject(projectId)
        if (!b || !isOn(b, from) || !jobTypedOn(job, from) || stopped) return false
        if (hosts.has(job)) return hosts.get(job)!.from === from
        const h: HostRec = { job, syncId: b.syncId, projectId, from, epoch: 1, seenEpoch: 1, cancelled: [], state: 'handed', answer: 'accepted', why: '', text: cleanText(text, SYNC_LIMITS.promptChars), local: false, loose: false, at: d.now(), files: null, work: work?.work ?? '', branch: work?.branch ?? '', commit: work?.commit ?? '', started: false, turnEnded: false, outcome: 'ok', replies: [], threads: {}, back: null, moved: true }
        hosts.set(job, h)
        save('hosts')
        return true
      }),
    // The jobs switch (linkJobsGate.ts): the PCs its default lets in: a project is synced with them now (both said
    // yes), they are paired through Evani.Link, and their last hello named the same Evani account as this PC. And the
    // names of those whose own switch is off for this PC.
    syncedPeers: (): string[] => {
      const account = d.app().account
      if (!account) return []
      return [...new Set(bindings.flatMap((b) => onPeers(b).filter((pc) => b.peers[pc].account === account)))].filter((pc) => linkPeers.has(pc))
    },
    sameAccount: (pc: string): boolean => {
      const account = d.app().account
      return !!account && bindings.some((b) => b.peers[pc]?.account === account)
    },
    jobsRefusedBy: (): string[] => [...new Set(bindings.flatMap((b) => onPeers(b).filter((pc) => b.peers[pc].jobsOff === true).map((pc) => b.peers[pc].name)))],
    // This PC's switch changed: every PC it is synced with hears it now, not at the next hello.
    helloNow: (): Promise<void> =>
      lock(async () => {
        if (!stopped && (await init())) await sayHello()
      }).catch((e) => note(e, 'telling the other PCs about the jobs switch')),
    // Before a publish or push step in this project (syncPublishGuard.ts): every PC it is synced with asked afresh, and
    // its saved work brought in when that is safe. ok false: the step waits; `reason` tells the job why and what to do.
    beforePublish: async (projectId: string): Promise<{ ok: true; note: string } | { ok: false; reason: string }> => (gitStep && synced(byProject(projectId)) ? gitStep.beforePublish(projectId) : { ok: true, note: '' }),
    // Everything under way has run to its end (tests).
    idle: async (): Promise<void> => {
      for (let quiet = 0; quiet < 6; ) {
        const busy = aside.size > 0
        await askDrain
        await chain
        await Promise.all([...aside])
        if (gitStep) await gitStep.idle()
        quiet = busy || aside.size ? 0 : quiet + 1
      }
    },
    stop: (): void => {
      stopped = true
      gitStep?.stop()
    },
    // For tests and the wiring's own checks: copies, never the live records.
    peek: () => ({ me, problem, bindings: structuredClone(bindings), jobs: structuredClone([...jobs.values()]), hosts: structuredClone([...hosts.values()]), cursor })
  }
}

export type SyncEngine = ReturnType<typeof createSyncEngine>
