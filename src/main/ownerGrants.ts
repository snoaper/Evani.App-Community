// The owner's typed word settles the card (Stage 6 T4, docs/refactor/stage6-tools.md section 6), wired to the app. The
// reader is src/shared/ownerGrant.ts; the grant book and a step's claim are ownerGrantsCore.ts.
//
// Two halves, and nothing in between:
//   1. THE INTAKE (noteOwnerMessage, noteCardAnswer): fed ONLY by the places Evani.App itself marks as the owner's:
//      chat.ts (a message sent with SendOptions.owner: the window's message box, a card's Comment, the paired phone),
//      queueControl.ts (a thread's box, owner-marked), askUserControl.ts (the owner's own answer on a card, on the PC or
//      the paired phone). Web pages, files, tool results, MCP output, mail, other agents' messages, orchestrator relays,
//      "decided while you were away" notices and Evani.App's own notices never reach it: they are never sent with the
//      owner mark (src/shared/ownerWord.ts neutralises look-alikes in everything else), and there is no tool for it.
//   2. THE CHECK (ownerWordFor): every outward and secret card asks it first, on every engine: the card desk's card
//      (chat.ts makeAskTool: every Allow card of Claude, OpenAI, Evani Cloud and local models), claude.ai pages
//      (publishGate), keys (key_get), paid models (request_model_use), real input, Restart & update and Pause all and
//      quit, mail. A match: the step goes ahead with no card ("Approved by your message at 14:02"), the job's timeline
//      records it, and a one-step grant is spent. No match, or any doubt: the card shows, as today.
// The safety net (running the updater or installers by hand, the switches' keys, signing) keeps the owner's own click
// (6.3); it isn't an action the reader knows, so no grant ever covers it. Evani.App's private data is refused whatever
// anyone says (dataGuard.ts, untouched).
//
// Switch (live, every check): tools.ownerWord (featureFlags.ts), on by default since 2026-10-30 (the owner: "I shouldn't
// have to press a card that says publish if I've just said publish it in a message"); tools.sharedSet, the stage's own
// switch, turns it off only when that is off (ownerGrantsCore.ts ownerWordModeOf). Off: every card shows; nothing is read.
// Shadow: every card shows; the owner's messages are read and kept, and where a grant would have settled a card a
// names-only line goes to logs/tools-shadow.jsonl. On: grants settle their cards; a newer "wait" or "stop" takes them back.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import type { FlagMode } from '../shared/featureFlags'
import { setOwnerWordSettles, type OwnerVia } from '../shared/ownerWord'
import { APPROVED_BY_MESSAGE, GRANT_HELD, GRANT_RECORDED, GRANT_USED, isApprovalWord, questionAsInstruction, readOwnerGrants, readOwnerHold, targetWords, type OwnerAction, type StepClaim } from '../shared/ownerGrant'
import { noteDeskDifference } from '../shared/toolsShadow'
import { switchMode } from './featureFlags'
import { jobOf, stepJobOf } from './cardDesk'
import { GrantBook, claimOf, ownerWordModeOf, type OwnerGrant } from './ownerGrantsCore'
import type { Job, JobEvent } from '../shared/jobCore'
import { bindPacketGrants } from './startPacketGrants'

const log = (line: string) => console.log(`[owner's word] ${line}`)

// ---- The switch ----

let override: FlagMode | null = null
/** Tests: the mode without the switches' files (null: read the switches). */
export function setOwnerWordModeOverride(mode: FlagMode | null): void {
  override = mode
}
export function ownerWordMode(): FlagMode {
  if (override) return override
  try {
    return ownerWordModeOf(switchMode('tools.sharedSet'), switchMode('tools.ownerWord'))
  } catch {
    return 'off'
  }
}
export const ownerWordDrives = (): boolean => ownerWordMode() === 'on'
// The rule every agent gets (ownerWord.ts OWNER_RULE) says the card is a formality until the owner's word drives.
setOwnerWordSettles(ownerWordDrives)

// ---- The grants, saved (a restart keeps them until they expire) ----

let storeFile: string | null | undefined
/** Tests: where the grants are saved (null: nowhere). */
export function setOwnerGrantsFile(file: string | null): void {
  storeFile = file
}
function theFile(): string | null {
  if (storeFile !== undefined) return storeFile
  try {
    return path.join(app.getPath('userData'), 'cards', 'owner-grants.json')
  } catch {
    return null
  }
}
function load(): OwnerGrant[] {
  const f = theFile()
  if (!f) return []
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'))
    return Array.isArray(raw?.grants) ? raw.grants : []
  } catch {
    return []
  }
}
let book: GrantBook | null = null
const theBook = (): GrantBook => (book ??= new GrantBook(load()))
/** Tests: a fresh book. */
export function resetOwnerGrants(entries: OwnerGrant[] = []): void {
  book = new GrantBook(entries)
}
/** Tests and the timeline: the grants a job holds now. */
export const ownerGrantsOf = (projectId: string, job: string): OwnerGrant[] => theBook().ofJob(projectId, job, Date.now())
// Stage 6 T7: a helper's start packet names what the owner already approved for its job, only while their word settles cards.
bindPacketGrants((projectId, job) => (ownerWordDrives() ? ownerGrantsOf(projectId, job).map((g) => `“${g.words}” (your message at ${new Date(g.at).toTimeString().slice(0, 5)})`) : []))
let saveTimer: ReturnType<typeof setTimeout> | null = null
function save(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    const f = theFile()
    if (!f) return
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      const tmp = `${f}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, grants: theBook().entries(Date.now()) }))
      fs.renameSync(tmp, f)
    } catch (e) {
      log(`couldn't save the owner's grants: ${(e as Error).message}`)
    }
  }, 250)
  saveTimer.unref?.()
}

// ---- The job's timeline (Stage 5's owner.instruction entry) ----

// The job record (Stage 5; jobShadow.ts), set at start-up by index.ts (importing it here would loop through chat.ts).
export interface OwnerWordJobRecord {
  jobs(projectId: string): readonly Job[] | null
  record(projectId: string, e: JobEvent): boolean
  /** True when `fn` was put off until the project's jobs are read in (jobShadow.ts jobRecordsLater). */
  later?(projectId: string, fn: () => void): boolean
}
let jobRecord: OwnerWordJobRecord | null = null
export function setOwnerWordJobRecord(r: OwnerWordJobRecord | null): void {
  jobRecord = r
}

// The job record's id for a desk job key (`req:<id>`, `thread:<root>`, a helper's) or a helper, when the record runs.
function recordJobOf(projectId: string, job: string, agentId?: string): { jobId: string; taskId?: string } | null {
  const jobs = jobRecord?.jobs(projectId)
  if (!jobs) return null
  if (agentId && agentId !== 'orchestrator') {
    for (const j of jobs) {
      const t = j.tasks.find((x) => x.agents.some((a) => a.id === agentId))
      if (t) return { jobId: j.id, taskId: t.id }
    }
  }
  const sub = job.startsWith('req:') ? job.slice(4) : ''
  for (const j of jobs) {
    if (j.legacy?.keys?.includes(job)) return { jobId: j.id }
    if (sub && j.requests.some((r) => (r as { submissionId?: string }).submissionId === sub)) return { jobId: j.id }
  }
  return null
}
type Timeline = (projectId: string, e: { job: string; agentId?: string; text: string; at: number; data: Record<string, unknown> }) => void
let timelineSink: Timeline | null = null
/** Tests: where the timeline lines go (null: the job record). */
export function setOwnerWordTimeline(fn: Timeline | null): void {
  timelineSink = fn
}
function timeline(projectId: string, e: { job: string; agentId?: string; text: string; at: number; data: Record<string, unknown> }): void {
  try {
    if (timelineSink) return timelineSink(projectId, e)
    // The project's jobs not read in yet (start-up): the line goes on once they are, never loading them here.
    if (!jobRecord?.jobs(projectId) && jobRecord?.later?.(projectId, () => timeline(projectId, e))) return
    const where = recordJobOf(projectId, e.job, e.agentId)
    if (!where) return
    jobRecord?.record(projectId, { kind: 'owner.instruction', at: e.at, by: 'owner', jobId: where.jobId, ...(where.taskId ? { taskId: where.taskId } : {}), text: e.text.slice(0, 300), data: e.data })
  } catch (err) {
    log(`couldn't record it on the job's timeline: ${(err as Error).message}`)
  }
}

// ---- Cards already open when the owner's message arrives ----

// "A card already open for the same action and target is settled 'by your message at 14:02'" (6.2). Each card kind
// that can wait registers where its open cards are; settle() answers one as the owner's Allow.
export interface OpenCard {
  agentId: string
  tool: string
  input: unknown
  projectPath?: string
  claim?: StepClaim // a needs-you card's own Yes (askUserControl.ts), when the tool and input don't say it
  settle(line: string): void
}
type OpenCards = (projectId: string) => OpenCard[]
const openSources: OpenCards[] = []
export function onOpenCards(fn: OpenCards): void {
  openSources.push(fn)
}

// ---- 1. The intake: only the owner's own words ----

export interface OwnerMessageFacts {
  via: OwnerVia
  agentId?: string // the thread it was typed to, or the helper whose card was answered (absent: the project chat)
  submissionId?: string // the request it was sent as (the project chat)
  currentRequest?: string // the request being worked on when it was sent
  messageId?: string
  answer?: boolean // the owner's answer on a card: its "Not now" answers that card, it takes nothing else back
}

/** The jobs a message is about: a thread's own job, or (the project chat) the orchestrator, its request and the one in hand. */
function jobsOf(projectId: string, f: OwnerMessageFacts): { jobIds: string[]; firstPromptOf?: string } {
  if (f.agentId && f.agentId !== 'orchestrator') return { jobIds: [jobOf(projectId, f.agentId)] }
  const own = f.submissionId ? `req:${f.submissionId}` : undefined
  const jobIds = ['orchestrator', ...(own ? [own] : []), ...(f.currentRequest ? [`req:${f.currentRequest}`] : [])]
  // The message a job was started from: what it gave holds for that whole job (the owner: "unless within the initial
  // prompt the user already expressively gave the permission").
  return { jobIds, ...(own && f.via !== 'card' ? { firstPromptOf: own } : {}) }
}

/**
 * An owner-marked message (only ever called by Evani.App's own owner paths: see the head of this file): its approvals
 * are recorded as grants on the job it belongs to. Off: nothing. Shadow: kept, for the shadow's notes. On: also put on
 * the job's timeline, and any open card it names is settled.
 */
export function noteOwnerMessage(projectId: string, text: string, f: OwnerMessageFacts): OwnerGrant[] {
  const mode = ownerWordMode()
  if (mode === 'off') return []
  try {
    const { jobIds, firstPromptOf } = jobsOf(projectId, f)
    const at = Date.now()
    // "Wait", "stop", "don't publish yet": what the owner approved before this message stops counting first.
    const hold = f.answer ? null : readOwnerHold(text)
    if (hold) {
      const held = theBook().hold(projectId, { at, words: hold.words, actions: hold.actions })
      if (held.length) {
        save()
        log(`${held.length} earlier approval(s) in ${projectId} taken back by the owner's message`)
        if (mode === 'on') for (const g of held) timeline(projectId, { job: g.jobIds.find((j) => j !== 'orchestrator') ?? g.jobIds[0], text: GRANT_HELD(g, hold.words, at), at, data: { grantId: g.id, action: g.action, held: true } })
      }
    }
    const read = readOwnerGrants(text, { firstPrompt: !!firstPromptOf && f.via !== 'thread' })
    if (!read.length) return []
    const made = theBook().add(read, { projectId, messageId: f.messageId ?? randomUUID(), via: f.via, jobIds, ...(firstPromptOf ? { firstPromptOf } : {}), at, newId: randomUUID })
    save()
    if (mode !== 'on') return made
    for (const g of made) timeline(projectId, { job: g.jobIds.find((j) => j !== 'orchestrator') ?? g.jobIds[0], ...(f.agentId ? { agentId: f.agentId } : {}), text: GRANT_RECORDED(g, at), at, data: { grantId: g.id, action: g.action, via: g.via } })
    settleOpen(projectId, new Set(made.map((g) => g.id)))
    return made
  } catch (e) {
    log(`couldn't read the owner's message: ${(e as Error).message}`)
    return []
  }
}

/**
 * The owner's own answer on a card (askUserCore.ts: decidedBy 'user', on the PC or the paired phone; never an away
 * decision). Its words are read like a message; a bare yes ("Yes", "Approve", "OK") on a card whose question names one
 * action is the owner's yes to exactly that question (CHAT-008: no card after a yes).
 */
export function noteCardAnswer(projectId: string, agentId: string, question: string, answer: string, o: { via: 'card' | 'phone'; currentRequest?: string; cardId?: string }): OwnerGrant[] {
  const facts: OwnerMessageFacts = { via: o.via, answer: true, ...(agentId && agentId !== 'orchestrator' ? { agentId } : {}), ...(o.currentRequest ? { currentRequest: o.currentRequest } : {}), ...(o.cardId ? { messageId: o.cardId } : {}) }
  const own = noteOwnerMessage(projectId, answer, facts)
  if (own.length || !isApprovalWord(answer)) return own
  const asked = questionAsInstruction(question)
  return asked ? noteOwnerMessage(projectId, asked, facts) : []
}

/**
 * The owner's own click on a button that does one card's Yes (the Evani.dev tab's Publish: it builds the game, then the
 * publish card for that game's folder comes up): a one-step grant for exactly that action and target on the button's own
 * job, so that card is settled by the click instead of asking a second time. Only Evani.App's own handler of the owner's
 * click calls it (evaniPlatform.ts, the tab's Publish), never an agent; only while the owner's word drives. Its id (to
 * withdraw whatever is left once the card was raised or never came), or null.
 */
export function noteOwnerClick(projectId: string, agentId: string, g: { action: OwnerAction; target: string; words: string }): string | null {
  if (ownerWordMode() !== 'on') return null
  try {
    const words = targetWords(g.target)
    if (!words.length) return null
    const at = Date.now()
    const [made] = theBook().add([{ action: g.action, target: { kind: 'named', text: g.target, words }, uses: 'once', words: g.words }], { projectId, messageId: randomUUID(), via: 'card', jobIds: [jobOf(projectId, agentId)], at, newId: randomUUID })
    return made?.id ?? null
  } catch (e) {
    log(`couldn't record the owner's click: ${(e as Error).message}`)
    return null
  }
}
/** Whether the click's grant approved its step. */
export const ownerGrantSpent = (id: string): boolean => !!theBook().get(id)?.spent
/** What is left of the click's grant goes (its card came and was settled, or never came). */
export function withdrawOwnerGrant(id: string): void {
  theBook().remove(id)
  save()
}

// ---- 2. The check, at every outward and secret card ----

export interface OwnerSettle {
  grant: OwnerGrant
  line: string // "Approved by your message at 14:02."
}

/**
 * The owner's grant in force for this step, if any: on, it is used (a one-step grant is spent) and recorded on the
 * job's timeline; shadow, a names-only line notes the card it would have settled and null is returned (the card shows);
 * off, null. `claim`: the step's action and target when the caller knows them better than the step itself (real input).
 */
export function ownerWordFor(projectId: string, agentId: string | undefined, tool: string, input: unknown, o: { claim?: StepClaim; projectPath?: string; accept?: (g: OwnerGrant) => boolean } = {}): OwnerSettle | null {
  const mode = ownerWordMode()
  if (mode === 'off') return null
  try {
    const claim = o.claim ?? claimOf(tool, input, o.projectPath)
    if (!claim) return null
    const step = stepJobOf(projectId, agentId)
    const job = step.job
    const now = Date.now()
    const g = theBook().match(projectId, step, claim, now, undefined, o.accept)
    if (!g) return null
    if (mode !== 'on') {
      noteDeskDifference({ at: new Date(now).toISOString(), kind: 'desk', engine: 'any', role: agentId && agentId !== 'orchestrator' ? 'helper' : 'orchestrator', tool: String(tool), today: 'card', desk: 'settled by the owner’s message' })
      return null
    }
    theBook().use(g.id, String(tool), step, now)
    save()
    timeline(projectId, { job, ...(agentId ? { agentId } : {}), text: GRANT_USED(claim.action, String(tool).replace(/^mcp__[^_]+(?:_[^_]+)*?__/, ''), g.at, g.words), at: now, data: { grantId: g.id, action: claim.action, tool: String(tool) } })
    log(`${tool} in ${projectId} (${job}) went ahead on the owner's message at ${new Date(g.at).toISOString()}`)
    return { grant: g, line: APPROVED_BY_MESSAGE(g.at) }
  } catch (e) {
    log(`couldn't check the owner's grants (the card shows): ${(e as Error).message}`)
    return null
  }
}

/**
 * Whether the owner's own message asked for this step (any of `claims`), without using a grant: a card that still shows
 * (the switch in shadow, a browser named only as "computer use") then never recommends saying no to it. Off: false.
 */
export function ownerAskedFor(projectId: string, agentId: string | undefined, claims: readonly StepClaim[]): boolean {
  if (ownerWordMode() === 'off') return false
  try {
    const step = stepJobOf(projectId, agentId)
    const now = Date.now()
    return claims.some((claim) => !!theBook().match(projectId, step, claim, now))
  } catch {
    return false
  }
}

/** The line alone (the gates that only need to know whether to skip their card). */
export const ownerWordLine = (projectId: string, agentId: string | undefined, tool: string, input: unknown, o: { claim?: StepClaim; projectPath?: string; accept?: (g: OwnerGrant) => boolean } = {}): string | null =>
  ownerWordFor(projectId, agentId, tool, input, o)?.line ?? null

// Cards already open that the new grants name: settled as the owner's Allow (only while on).
function settleOpen(projectId: string, among: ReadonlySet<string>): void {
  for (const source of openSources) {
    let cards: OpenCard[] = []
    try {
      cards = source(projectId)
    } catch {
      continue
    }
    for (const c of cards) {
      try {
        const claim = c.claim ?? claimOf(c.tool, c.input, c.projectPath)
        if (!claim) continue
        const step = stepJobOf(projectId, c.agentId)
        const job = step.job
        const now = Date.now()
        const g = theBook().match(projectId, step, claim, now, among)
        if (!g) continue
        theBook().use(g.id, c.tool, step, now)
        timeline(projectId, { job, agentId: c.agentId, text: GRANT_USED(claim.action, c.tool.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, ''), g.at, g.words), at: now, data: { grantId: g.id, action: claim.action, tool: c.tool, card: 'settled' } })
        c.settle(APPROVED_BY_MESSAGE(g.at))
      } catch (e) {
        log(`couldn't settle an open card by the owner's message: ${(e as Error).message}`)
      }
    }
  }
  save()
}
