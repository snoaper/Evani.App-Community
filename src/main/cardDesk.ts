// The one card desk, wired to the app (Stage 6 T3, docs/refactor/stage6-tools.md 2.8; the rules: cardDeskCore.ts).
//
// Every card from every engine and role comes here:
//   - Claude Code sessions (Claude, Evani Cloud, models of the owner's own; orchestrator, in-session and own-session
//     helpers): their card callback (chat.ts askTool) applies the desk's rules before it raises a card;
//   - OpenAI (Codex) helpers' Evani tool calls (codexSharedTools.ts) and the OpenAI orchestrator's steps reach the
//     same card through deskCard (chat.ts registers the raiser, which opens the project's chat quietly when it isn't
//     open, so a card never needs a running chat);
//   - OpenAI helpers' shell commands and patches (the Codex guard, gateChain.ts codexWorkerPre): a step a check asks
//     about waits on the same card (up to an hour, as the OpenAI chat's own steps do), never handed back.
// The card itself (its words, its look, the "needs you" item, the sidebar tag, the notification, the phone) is
// today's (chat.ts, attention.ts); the desk decides where it goes and whether it is needed at all.
//
// Switches (live, every card): tools.sharedSet and tools.cardDesk (featureFlags.ts), both shadow by default. Off:
// today's cards only. Shadow: today's cards; the desk works out what it would do and notes a difference in
// logs/tools-shadow.jsonl (names only). On: the desk drives; today's hand-backs stay in the code, unused (T13).

import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { FlagMode } from '../shared/featureFlags'
import type { SafetyCategory } from '../shared/safety'
import { stepCategory } from '../shared/safety'
import { threadOf } from '../shared/threadChain'
import { switchMode } from './featureFlags'
import { getActivity, onHookEvent } from './activity'
import { findProject } from './store'
import { noteDeskDifference } from '../shared/toolsShadow'
import { chromeTargetUrl } from './chrome'
import {
  ANSWERED_LATER, JobCardBook, actionKeyOf, deskDifference, deskMode, outwardOf,
  restoredCardEntries, type AnsweredBy, type DeskWould, type JobCardEntry, type Outward, type TodayCard
} from './cardDeskCore'

const log = (line: string) => console.log(`[card desk] ${line}`)

// ---- The switch ----

let override: FlagMode | null = null
/** Tests: the desk's mode without the switches' files (null: read the switches). */
export function setCardDeskModeOverride(mode: FlagMode | null): void {
  override = mode
}
export function cardDeskMode(): FlagMode {
  if (override) return override
  try {
    return deskMode(switchMode('tools.sharedSet'), switchMode('tools.cardDesk'))
  } catch {
    return 'off'
  }
}
export const deskDrives = (): boolean => cardDeskMode() === 'on'
export const deskShadows = (): boolean => cardDeskMode() === 'shadow'

// An OpenAI helper's step waits on its card this long (the OpenAI chat's own steps already do: codexGuard.ts);
// past it the step is told it waits for the owner, and the card stays up as the task's wait.
export const DESK_WAIT_MS = 3_600_000

// ---- What a card is about: its job and its action ----

/** The job a step belongs to: the helper's job from its start (S3), else its request, else its thread; the orchestrator's own. */
export function jobOf(projectId: string, agentId: string | undefined): string {
  if (!agentId || agentId === 'orchestrator') return 'orchestrator'
  try {
    const runs = getActivity(projectId).runs
    const run = runs.find((r) => r.id === agentId)
    if (run?.start?.jobKey) return run.start.jobKey
    const sub = run?.submittedRequest?.submissionId
    if (sub) return `req:${sub}`
    return `thread:${threadOf(runs, agentId)?.id ?? agentId}`
  } catch {
    return `thread:${agentId}`
  }
}

/**
 * The owner's word (ownerGrants.ts): the job a step belongs to, the other keys that same helper's work is filed under
 * (its request and the request it was started for, when its job key is a thread's), and when it started. A helper the
 * orchestrator starts after the owner said "publish it" in the project chat is that publish's work.
 */
export function stepJobOf(projectId: string, agentId: string | undefined): { job: string; also: string[]; startedAt?: number } {
  const job = jobOf(projectId, agentId)
  if (!agentId || agentId === 'orchestrator') return { job, also: [] }
  try {
    const run = getActivity(projectId).runs.find((r) => r.id === agentId)
    const also = [run?.submittedRequest?.submissionId, run?.start?.request?.submissionId].filter((s): s is string => typeof s === 'string' && s.length > 0).map((s) => `req:${s}`)
    return { job, also: [...new Set(also)].filter((k) => k !== job), ...(typeof run?.startedAt === 'number' ? { startedAt: run.startedAt } : {}) }
  } catch {
    return { job, also: [] }
  }
}

export interface CardScope {
  job: string
  action: string
  outward: Outward | null
  category: SafetyCategory
}
export function scopeOf(projectId: string, agentId: string | undefined, tool: string, input: unknown, projectPath: string): CardScope {
  const category = stepCategory(tool, input, projectPath).category
  const outward = outwardOf(tool, input, projectPath)
  // A Chrome step's page (its tab's address): the job asks once per website (ASK-28).
  let url: string | undefined
  if (tool.startsWith('mcp__claude-in-chrome__')) {
    try {
      url = chromeTargetUrl(tool, input)
    } catch {
      url = undefined
    }
  }
  return { job: jobOf(projectId, agentId), action: actionKeyOf(tool, input, { category, outward, url }), outward, category }
}

// ---- The job's answers, saved (a restart keeps them: TOOLS-102) ----

let storeFile: string | null | undefined
/** Tests: where the job's answers are saved (null: nowhere). */
export function setDeskStoreFile(file: string | null): void {
  storeFile = file
}
function theFile(): string | null {
  if (storeFile !== undefined) return storeFile
  try {
    return path.join(app.getPath('userData'), 'cards', 'desk-jobs.json')
  } catch {
    return null
  }
}
function loadEntries(): JobCardEntry[] {
  const f = theFile()
  if (!f) return []
  try {
    return restoredCardEntries(JSON.parse(fs.readFileSync(f, 'utf8')))
  } catch {
    return []
  }
}
export let jobBook = new JobCardBook(loadEntries())
/** Tests: a fresh book (and the file it saves to). */
export function resetJobBook(entries: JobCardEntry[] = []): void {
  jobBook = new JobCardBook(entries)
}
let saveTimer: ReturnType<typeof setTimeout> | null = null
export function saveJobBook(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    const f = theFile()
    if (!f) return
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      const tmp = `${f}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ v: 2, entries: jobBook.entries(Date.now()) }))
      fs.renameSync(tmp, f)
    } catch (e) {
      log(`couldn't save the job's answers: ${(e as Error).message}`)
    }
  }, 250)
  saveTimer.unref?.()
}

/** An allowed step ran (its tool call finished without an error): its card is never raised again for this job. */
export function stepRan(projectId: string, agentId: string | undefined, tool: string, input: unknown): void {
  if (!deskDrives() && !deskShadows()) return
  try {
    const p = findProject(projectId)
    const s = scopeOf(projectId, agentId, tool, input, p.path)
    if (s.outward && jobBook.done(projectId, s.job, s.action, Date.now())) saveJobBook()
  } catch {
    // Bookkeeping never changes a step.
  }
}

// A Claude Code session's step that ran (its PostToolUse: only after a success) is recorded the same way.
onHookEvent((project, event, _activity, input) => {
  if (event === 'PostToolUse' && typeof input?.tool_name === 'string') stepRan(project.id, input.agent_id, input.tool_name, input.tool_input)
})

// ---- The one entry for engines that don't come through the project's chat session ----

export interface DeskAskOptions {
  agentID: string
  toolUseID: string
  signal: AbortSignal
}
export type DeskAnswer = { behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }
type Raiser = (projectId: string, tool: string, input: Record<string, unknown>, o: DeskAskOptions) => Promise<DeskAnswer>
let raiser: Raiser | null = null
/** chat.ts: the card itself (the chat's card callback, opening the project's chat quietly when it isn't open). */
export function setDeskRaiser(fn: Raiser | null): void {
  raiser = fn
}

/**
 * The card for a step from an engine with no chat session of its own (an OpenAI helper's Evani tool call or shell
 * step): while the desk drives, always a card (never null, never a hand-back); otherwise null, and the caller keeps
 * today's path.
 */
export function deskCard(projectId: string, tool: string, input: Record<string, unknown>, o: DeskAskOptions): Promise<DeskAnswer> | null {
  if (!deskDrives() || !raiser) return null
  return raiser(projectId, tool, input, o)
}

/**
 * An OpenAI helper's shell step that a check asked about: the same card, waiting for the answer (up to DESK_WAIT_MS:
 * past it, the step is told it waits for the owner and the card stays up). Null while the desk doesn't drive.
 */
export function codexStepCard(projectId: string, runId: string): ((step: { tool_name: string; tool_input: unknown; tool_use_id?: string }, signal?: AbortSignal) => Promise<DeskAnswer | 'waiting'>) | null {
  if (!deskDrives()) return null
  return async (step, signal) => {
    const ac = new AbortController()
    const stop = () => ac.abort()
    signal?.addEventListener('abort', stop, { once: true })
    const input = (step.tool_input && typeof step.tool_input === 'object' ? step.tool_input : {}) as Record<string, unknown>
    const asked = deskCard(projectId, step.tool_name, input, { agentID: runId, toolUseID: step.tool_use_id || `codex-step-${runId}-${Date.now()}`, signal: ac.signal })
    if (!asked) return { behavior: 'deny', message: 'Evani.App couldn’t show the card for this step right now, so it was not run.' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<'waiting'>((resolve) => {
      timer = setTimeout(() => resolve('waiting'), waitLimit())
      timer.unref?.()
    })
    try {
      const out = await Promise.race([asked, waited])
      // Past the wait: the engine's call ends, the card stays as the task's wait (the answer carries it on later).
      if (out === 'waiting') ac.abort()
      return out
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
    }
  }
}
let waitOverride: number | null = null
/** Tests: a shorter wait for an OpenAI helper's card. */
export function setDeskWaitOverride(ms: number | null): void {
  waitOverride = ms
}
const waitLimit = () => waitOverride ?? DESK_WAIT_MS - 30_000

// ---- An answer that comes after the step's call ended (a timeout, a pause, a restart) ----

type CarryOn = (projectId: string, agentId: string, text: string) => Promise<void> | void
let carryOn: CarryOn | null = null
/** Tests: where an answer that came after its call goes (default: a message to the helper's thread). */
export function setDeskCarryOn(fn: CarryOn | null): void {
  carryOn = fn
}
async function sendToThread(projectId: string, agentId: string, text: string): Promise<void> {
  if (carryOn) return void (await carryOn(projectId, agentId, text))
  const { queue } = await import('./queueControl')
  await queue.sendToThread(projectId, agentId, text, 'steer')
}

/**
 * The owner answered a card whose step's call had already ended: the answer stands for the job (the same step goes
 * ahead with no new card, or is refused with the owner's No) and the task is carried on with a message. False when
 * nothing waits on it any more (the helper's thread is gone or archived): then the card says "No longer waiting".
 */
export function answeredAfterCall(projectId: string, agentId: string, label: string, allow: boolean, message?: string): boolean {
  if (!agentId || agentId === 'orchestrator') return false
  let alive = false
  try {
    const run = getActivity(projectId).runs.find((r) => r.id === agentId)
    alive = !!run && !run.archived
  } catch {
    alive = false
  }
  if (!alive) return false
  void Promise.resolve(sendToThread(projectId, agentId, ANSWERED_LATER(label, allow, message))).catch((e) => log(`couldn't carry ${agentId} on after its card: ${(e as Error).message}`))
  return true
}

/** A card answered: every step on it takes the answer, saved. */
export function recordAnswer(itemId: string, allow: boolean, by: AnsweredBy | 'app', message?: string): void {
  if (jobBook.answered(itemId, allow, by, Date.now(), message).length) saveJobBook()
}

// ---- The shadow ----

export function noteDesk(engine: string, role: string, tool: string, today: TodayCard, desk: DeskWould): void {
  if (!deskShadows()) return
  const d = deskDifference({ engine, role, tool, today, desk })
  if (d) noteDeskDifference({ at: new Date().toISOString(), kind: 'desk', ...d })
}
