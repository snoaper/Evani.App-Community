// The one card desk's rules (Stage 6 T3, docs/refactor/stage6-tools.md 2.8). Pure: no Electron; the wiring is cardDesk.ts.
//
// Every card any AI raises (Claude, OpenAI/Codex, Evani Cloud, a model of the owner's own; orchestrator or helper)
// goes through one desk. These are its rules:
//   1. the mode rules, moved out of the chat's card callback (chat.ts askTool) into one function every engine's
//      card uses: Bypass, the safety list's ask, the key card's own rule, one card per step, folder grants and
//      retry grants, in today's order (modeRules);
//   2. what a card is about: its job and its action (scopeOf), and whether that action spends money or
//      publishes (outwardOf);
//   3. one job asks once: while a job's card is open, its next asks join that card as a line of what the job will
//      do, and one answer settles them all; an action the owner already answered for this job isn't asked again,
//      and an action whose outcome is recorded done is never raised again (JobCardBook);
//   4. a card never recommends against the owner's own request (deskSuggestion);
//   5. while the owner is away, only money and publishing wait for them; everything else is decided by the rules
//      and recorded on the job's timeline (awayWaitsForOwner);
//   6. no hand-back: a step that needs the owner's OK waits on its card on every engine; a call that runs out of
//      time leaves the task waiting for the owner, and the answer carries it on (the words below).
// T4 (the owner's typed word) plugs in before rule 3 ("owner's word first"); nothing here makes or reads grants.

import type { FlagMode } from '../shared/featureFlags'
import type { PermissionSuggestion } from '../shared/cardSuggest'
import type { SafetyCategory } from '../shared/safety'
import { gateOf } from '../shared/bypassGate'
import { siteDomainOf } from '../shared/siteDomain'

// ---- The switch: the stage's switch caps the step's (as the chain's: gateChainCore.ts chainMode) ----

const RANK: Record<FlagMode, number> = { off: 0, shadow: 1, on: 2 }
export function deskMode(stage: FlagMode, step: FlagMode): FlagMode {
  return RANK[stage] < RANK[step] ? stage : step
}

// ---- 1. The mode rules (today's order in chat.ts askTool, unchanged) ----

export type SeenStep = { kind: 'answered'; allow: boolean; message?: string } | { kind: 'join'; itemId: string } | { kind: 'new' }

export interface ModeFacts {
  forced: boolean // the OpenAI chat's own step: always its card
  keyAsk: boolean // the key card's own rule: only the owner's click (no shortcut below answers it)
  safetyListAsked: boolean // Evani.App's safety list asked about this step: always its card
  bypass: () => boolean // Bypass would let this step through (bypass.ts bypassAnswer)
  seen: () => SeenStep // one card per step (permissionDedupeCore.ts)
  editGrant: () => string | null // a folder the owner allowed edits in covers this edit (editGrant.ts): that folder
  retryGrant: () => boolean // a retry of a deploy step allowed a little earlier in this thread (retryGrantCore.ts), used
  sharedRead?: () => boolean // a read proven to stay inside an open collaboration's shared folder (TOOL-22, collabReadCore.ts)
}

export type ModeAnswer =
  | { kind: 'allow'; by: 'bypass' | 'retry-grant' | 'shared-read' }
  | { kind: 'allow'; by: 'edit-grant'; folder: string }
  | { kind: 'answered'; allow: boolean; message?: string }
  | { kind: 'join'; itemId: string }
  | { kind: 'card' }

/** The mode rules for one step, in today's order; the thunks run only when their rule is reached (some use a grant). */
export function modeRules(f: ModeFacts): ModeAnswer {
  if (!f.forced && !f.keyAsk && !f.safetyListAsked && f.bypass()) return { kind: 'allow', by: 'bypass' }
  const seen = f.seen()
  if (seen.kind === 'answered') return { kind: 'answered', allow: seen.allow, ...(seen.message !== undefined ? { message: seen.message } : {}) }
  if (seen.kind === 'join') return { kind: 'join', itemId: seen.itemId }
  // After the rules that are only the owner's click: a key card or a safety-list ask keeps its card even in the shared folder.
  if (!f.forced && !f.keyAsk && !f.safetyListAsked && f.sharedRead?.()) return { kind: 'allow', by: 'shared-read' }
  const folder = f.editGrant()
  if (folder !== null) return { kind: 'allow', by: 'edit-grant', folder }
  if (f.retryGrant()) return { kind: 'allow', by: 'retry-grant' }
  return { kind: 'card' }
}

// ---- 2. What a card is about ----

export type Outward = 'money' | 'publish'

// Evani.App's own tools that spend or publish, by bare name (the one tool list's outward class). Sending
// mail, moving a provider or restarting are outward too, but the owner's rule names only money and publishing.
const MONEY_TOOLS: ReadonlySet<string> = new Set(['request_model_use', 'cloud_media_start', 'buy_credits'])
const PUBLISH_TOOLS: ReadonlySet<string> = new Set(['evani_publish', 'evani_publish_version', 'Artifact'])

/** The bare tool name: `mcp__vibedeck__evani_publish`, `mcp__evani__evani_publish` → `evani_publish`. */
export function bareTool(tool: string): string {
  const m = /^mcp__[^_]+(?:_[^_]+)*?__(.+)$/.exec(tool)
  return m ? m[1] : tool
}

/** Whether a step spends money or publishes something live (the Bypass gate's own reading of it, and the outward tools). */
export function outwardOf(tool: string, input: unknown, projectPath = ''): Outward | null {
  const name = bareTool(tool)
  if (MONEY_TOOLS.has(name)) return 'money'
  if (PUBLISH_TOOLS.has(name)) return 'publish'
  try {
    const v = gateOf(tool, input, projectPath)
    if (v.kind === 'spend') return 'money'
    if (v.kind === 'publish-live') return 'publish'
  } catch {
    // An unreadable step is not outward by this rule; its own checks still apply.
  }
  return null
}

const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'shell', 'local_shell', 'exec_command', 'shell_command'])
const EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch'])
// Fields that only describe a step for the owner: the same step with other words is the same step.
const WORDS_ONLY: ReadonlySet<string> = new Set(['description', 'reason', 'why', 'note', 'title'])

function stable(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null)
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).filter((k) => !WORDS_ONLY.has(k)).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`
}
const squash = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()

// A web step's site (ASK-28): its own address (WebFetch, Chrome's navigate) or the page it acts on (`url`, a Chrome
// tab's address). Null when there is none or it has no domain (local and IP addresses keep their old key).
function webSiteOf(input: unknown, url?: string | null): string | null {
  const own = input && typeof input === 'object' ? (input as Record<string, unknown>).url : undefined
  const raw = (url || (typeof own === 'string' ? own : '')).trim()
  return raw ? siteDomainOf(raw) : null
}
const SITE_MARK = ':site:'

/**
 * The action a card asks about, for "one job asks once". A step that spends, publishes, can't be undone or works
 * outside the project is that exact step (its command, or its tool and target); ordinary in-project work (reading,
 * editing, running the project's commands) is its kind, so a job asks once for its own kind of work. Reading the web
 * is its kind on one website (ASK-28): a job asks once per domain, and another domain asks again.
 */
export function actionKeyOf(tool: string, input: unknown, o: { category: SafetyCategory; outward: Outward | null; url?: string | null }): string {
  const name = bareTool(tool)
  const exact = o.outward || o.category === 'irreversible' || o.category === 'outside'
  const family = SHELL_TOOLS.has(name) ? 'shell' : EDIT_TOOLS.has(name) ? 'edit' : tool.startsWith('mcp__claude-in-chrome__') ? 'chrome' : name
  if (!exact) {
    const site = o.category === 'web' ? webSiteOf(input, o.url) : null
    return site ? `${o.category}:${family}${SITE_MARK}${site}` : `${o.category}:${family}`
  }
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const target = SHELL_TOOLS.has(name) ? squash(String(i.command ?? i.cmd ?? '')) : stable(i)
  return `${o.outward ?? o.category}:${family}:${target}`
}

// ---- 3. One job asks once; no duplicate card for a recorded outcome ----

export type AnsweredBy = 'user' | 'rules'
export interface JobCardEntry {
  project: string
  job: string
  action: string
  label: string // the card's own question, as shown
  at: number // when it was asked first
  answer?: { allow: boolean; at: number; by: AnsweredBy; message?: string }
  once?: true // a typed approval is consumed by its first dispatch
  done?: number // the allowed step ran (its outcome is recorded): never raised again
  open?: string // the card that asks it now (its item id)
}

// Version 1 recorded typed approvals and reusable card answers identically.
// On upgrade, an unfinished affirmative record cannot prove repeat consent.
export function restoredCardEntries(raw: { v?: number; entries?: JobCardEntry[] } | null): JobCardEntry[] {
  if (!Array.isArray(raw?.entries)) return []
  if (raw.v === 2) return raw.entries
  return raw.entries.map(e => e?.answer?.allow && !e.done ? { ...e, once: true } : e)
}

export type JobLookup =
  | { kind: 'done'; at: number; label: string }
  | { kind: 'answered'; allow: boolean; at: number; by: AnsweredBy; message?: string; label: string }
  | { kind: 'join'; itemId: string }
  | { kind: 'new' }

// How long the desk remembers a job's answers: a day (a job that runs longer asks again, the safe way).
export const JOB_MEMORY_MS = 24 * 60 * 60_000
const K = (project: string, job: string, action: string) => `${project}\u0000${job}\u0000${action}`

export class JobCardBook {
  private byKey = new Map<string, JobCardEntry>()
  private lines = new Map<string, string[]>() // an open card's lines: what the job will do, in order
  constructor(entries: readonly JobCardEntry[] = []) {
    for (const e of entries) if (e && typeof e.project === 'string' && typeof e.job === 'string' && typeof e.action === 'string') this.byKey.set(K(e.project, e.job, e.action), { ...e })
  }

  /** What the desk already knows about this job's action: done, answered, an open card of the job's to join, or new. */
  lookup(project: string, job: string, action: string, now: number): JobLookup {
    // A web answer kept before ASK-28 (for the job's whole kind of web step) still stands for its day.
    const legacyAt = action.indexOf(SITE_MARK)
    const legacy = legacyAt > 0 ? this.byKey.get(K(project, job, action.slice(0, legacyAt))) : undefined
    const e = this.byKey.get(K(project, job, action)) ?? (legacy?.answer && !legacy.done ? legacy : undefined)
    if (e && now - e.at <= JOB_MEMORY_MS) {
      if (e.done) return { kind: 'done', at: e.done, label: e.label }
      if (e.answer && !e.once) return { kind: 'answered', ...e.answer, label: e.label }
      if (e.open) return { kind: 'join', itemId: e.open }
    }
    // Another of this job's cards is open: this step is one more line on it.
    for (const x of this.byKey.values()) if (x.project === project && x.job === job && x.open && !x.answer && now - x.at <= JOB_MEMORY_MS) return { kind: 'join', itemId: x.open }
    return { kind: 'new' }
  }

  /** A new card was raised for this job's action. */
  opened(project: string, job: string, action: string, itemId: string, label: string, now: number): void {
    this.byKey.set(K(project, job, action), { project, job, action, label, at: now, open: itemId })
    this.lines.set(itemId, [label])
  }

  /** Track the outcome so a successful action stays done, without caching an
   * allowance for a second attempt, including one made before the first ends. */
  ownerDispatch(project: string, job: string, action: string, label: string, at: number): void {
    this.byKey.set(K(project, job, action), { project, job, action, label, at, once: true, answer: { by: 'user', allow: true, at } })
  }

  /** This job's action joined the open card `itemId`: its line is added (once); the card's lines, in order. */
  joined(project: string, job: string, action: string, itemId: string, label: string, now: number): string[] {
    const k = K(project, job, action)
    if (!this.byKey.get(k)?.open) this.byKey.set(k, { project, job, action, label, at: now, open: itemId })
    const lines = this.lines.get(itemId) ?? []
    if (!lines.includes(label)) lines.push(label)
    this.lines.set(itemId, lines)
    return [...lines]
  }

  linesOf(itemId: string): string[] {
    return [...(this.lines.get(itemId) ?? [])]
  }

  /** The card `itemId` was answered: every action on it takes the answer. Only the owner's own No stands for the job. */
  answered(itemId: string, allow: boolean, by: AnsweredBy | 'app', now: number, message?: string): JobCardEntry[] {
    const out: JobCardEntry[] = []
    for (const [k, e] of this.byKey) {
      if (e.open !== itemId) continue
      // A No that wasn't the owner's (a pause, a stopped turn, an away refusal) doesn't stand: the next ask is a card.
      if (!allow && by !== 'user') this.byKey.delete(k)
      else {
        e.answer = { allow, at: now, by: by === 'app' ? 'rules' : by, ...(message ? { message } : {}) }
        e.open = undefined
        out.push({ ...e })
      }
    }
    this.lines.delete(itemId)
    return out
  }

  /** The card `itemId` no longer waits (its step is gone, nothing answered it): its actions are forgotten. */
  dropped(itemId: string): void {
    for (const [k, e] of this.byKey) if (e.open === itemId) this.byKey.delete(k)
    this.lines.delete(itemId)
  }

  /** An allowed step ran: its outcome is recorded, so its card is never raised again for this job. */
  done(project: string, job: string, action: string, now: number): boolean {
    const e = this.byKey.get(K(project, job, action))
    if (!e?.answer?.allow) return false
    e.done = now
    return true
  }

  /** The entries to save (open cards are saved too; a restart keeps them as the task's wait), the old ones gone. */
  entries(now: number): JobCardEntry[] {
    for (const [k, e] of this.byKey) if (now - e.at > JOB_MEMORY_MS) this.byKey.delete(k)
    return [...this.byKey.values()].map((e) => ({ ...e }))
  }

  /** A job's own entries (its timeline). */
  ofJob(project: string, job: string): JobCardEntry[] {
    return [...this.byKey.values()].filter((e) => e.project === project && e.job === job).map((e) => ({ ...e }))
  }
}

// ---- 4. A card never recommends against the owner's own request ----

/**
 * The suggestion a desk card shows. A card is raised by a job the owner asked for, so it never recommends Don't allow
 * (the owner's evidence, 2026-10-28: "your recommendation is to decline it. That's a bit contradictory"): a Decline
 * suggestion is dropped and the card shows no recommendation; a key card keeps its own rule (KEYS-010).
 */
export function deskSuggestion(s: PermissionSuggestion | undefined, o: { key: boolean }): PermissionSuggestion | undefined {
  if (!s || o.key) return s
  return s.pick === 'decline' ? undefined : s
}

/**
 * The suggestion on every card in a project's chat (not only the desk's): a card there is raised by work the owner
 * asked for, so it never recommends Don't allow for it (the owner, 2026-10-29: "why am i seeing these", two cards for a
 * helper's code edit and test run that recommended Decline). A routine step (reading, editing, the project's own
 * commands; in the project or one of its work folders, safety.ts) recommends Allow with a plain reason. A step that
 * spends, publishes, can't be undone, installs or reaches outside still asks as before, with no Decline: it shows no
 * recommendation instead. A key card keeps its own rule (KEYS-010).
 */
export function ownRequestSuggestion(
  s: PermissionSuggestion | undefined,
  o: { key: boolean; outward: boolean; category: SafetyCategory; installs?: boolean; allowWhy: string }
): PermissionSuggestion | undefined {
  if (o.key) return s
  const routine = !o.outward && !o.installs && (o.category === 'read' || o.category === 'edit' || o.category === 'command')
  if (routine) return !s || s.pick === 'decline' ? { pick: 'allow', why: o.allowWhy } : s
  return deskSuggestion(s, { key: false })
}

// ---- 5. While the owner is away ----

/**
 * "Only money and publishing unless within the initial prompt the user already expressively gave the permission"
 * (the owner, 2026-10-28): a card that spends or publishes waits for the owner, unless the owner's own message
 * already gave it (T4's grant); every other card is decided by the rules after the away wait.
 */
export function awayWaitsForOwner(outward: Outward | null, granted = false): boolean {
  return !!outward && !granted
}
export const AWAY_RULE_WHY = 'only spending money and publishing wait for you while you’re away; this step does neither'

// ---- 6. The words ----

const hhmm = (at: number) => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The one card's text when the job asks for more than one thing: what it will do, one line each. */
export function jobCardDetail(detail: string, lines: readonly string[]): string {
  if (lines.length < 2) return detail
  return `${detail ? `${detail}\n\n` : ''}This job asks once for all of it:\n${lines.map((l) => `• ${l}`).join('\n')}`
}
export const JOB_ALLOWED_NOTE = (label: string, at: number) => `Went ahead without asking again: you allowed “${label}” for this job at ${hhmm(at)}.`
export const JOB_DECLINED = (at: number, message?: string) =>
  `The owner said no to this for this job at ${hhmm(at)}${message ? ` (${message.replace(/\.$/, '')})` : ''}, so it was not run and they weren’t asked again. Finish without it, or say in your report what it needs.`
export const ALREADY_DONE = (label: string, at: number) =>
  `“${label}” was already done in this job at ${hhmm(at)}, so it was not run again and no new card was raised. Never repeat it; if it truly has to run again, say so in your report.`
// Past the engine's wait (an hour for OpenAI shell steps): the card stays up and the task waits for the owner.
export const STILL_WAITING =
  'This step is waiting for the owner’s answer on its card, so it hasn’t run yet. It isn’t refused and nothing is handed back: carry on with anything else in the task. When they answer, Evani.App tells you, and the same step then goes ahead without another card.'
export const ANSWERED_LATER = (label: string, allow: boolean, message?: string) =>
  allow
    ? `[From Evani.App] The owner allowed “${label}” on its card. Run that step now: it goes ahead without another card.`
    : `[From Evani.App] The owner said no to “${label}” on its card${message ? ` (${message.replace(/\.$/, '')})` : ''}. Don’t run it; finish the rest without it.`
export const AWAY_DECIDED = 'Decided by Evani.App’s rules while you were away (only spending money and publishing wait for you).'

// ---- 7. The shadow: what the desk would do beside today's path (no card changed) ----

export type TodayCard = 'hand-back' | 'card' | 'allowed'
export type DeskWould = 'card' | 'join' | 'answered' | 'done' | 'allowed'
export interface DeskNote {
  engine: string
  role: string
  tool: string
  today: TodayCard
  desk: DeskWould
}
/** A difference worth a shadow line (names only), or null when the desk would do the same. */
export function deskDifference(n: DeskNote): DeskNote | null {
  if (n.today === 'card' && n.desk === 'card') return null
  if (n.today === 'allowed' && (n.desk === 'allowed' || n.desk === 'answered')) return null
  return n
}
