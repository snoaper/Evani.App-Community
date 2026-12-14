// The owner's grants (Stage 6 T4, docs/refactor/stage6-tools.md 6.1 and 6.2): what the owner's own typed messages
// approved, kept per project, and the check a step makes against them before its card is raised. Pure: no Electron;
// the wiring (the switch, the intake, the timeline, the saved file) is ownerGrants.ts.
//
// A grant is made ONLY by the owner-message intake (ownerGrants.ts noteOwnerMessage and noteCardAnswer), which only
// Evani.App's own window, a thread's box, the owner's answer on a card and the paired phone feed. There is no tool for
// it: agents never cite, create or see grants. A step matches a grant in force when: same project; the step's job is
// one of the grant's jobs; same action; the target equal after normalising (or the grant's "this job" and the step is
// that job's own); the amount within the grant's. No match, or any doubt: the card shows, as today.

import type { FlagMode } from '../shared/featureFlags'
import type { OwnerVia } from '../shared/ownerWord'
import { targetCovers, type GrantTarget, type GrantUses, type OwnerAction, type ReadGrant, type StepClaim } from '../shared/ownerGrant'
import { registryEntry } from '../shared/toolRegistry'
import { gateOf } from '../shared/bypassGate'
import { bareTool } from './cardDeskCore'
import { BUNDLE_EXTRAS, BUNDLE_FALLBACK_KEY, KEEP_BUNDLE, PICK_SUFFIX } from './bundleFallbackCore'

// ---- What a needs-you card claims (the library's Publish card, a mail card): the action its Yes would do ----

export interface CardFacts {
  source: string
  key?: string
  agentId?: string
  original: { question: string; reason?: string; context?: string; options?: readonly string[] }
  evani?: { title?: string; folder?: string; fingerprint?: string; build?: { blocked?: boolean } }
}
/**
 * The action and target a card's Yes would do, and the tool it stands for, or null (then nothing settles it by word).
 * `choice`: the card's own Yes by its label, when it isn't the one plain Yes affirmativeOption finds ("Show", the
 * heavy-load card's "Yes please, pause … and restart later"). `asAgent`: whose step it is, when the card belongs to
 * the project rather than a thread (the heavy-load card: the project chat's word covers it).
 */
export function claimOfCard(c: CardFacts): { claim: StepClaim; tool: string; choice?: string; asAgent?: string } | null {
  if (c.source === 'evani' && c.evani) {
    // A build that isn't ready has no Publish to press: nothing settles it.
    if (c.evani.build?.blocked || c.evani.fingerprint === '') return null
    return { claim: { action: 'publish', target: `${c.evani.title ?? ''} ${c.evani.folder ?? ''}`.trim() }, tool: 'evani_publish' }
  }
  // A hidden tab's Show, an optional tab's Install: "show the Website tab", "install the Motion tab".
  if (c.source === 'tabaccess') {
    const label = /\bthe (.+?) tab\b/.exec(c.original.question)?.[1]
    const choice = (c.original.options ?? []).find((o) => o === 'Show' || o === 'Install')
    return label && choice ? { claim: { action: 'show-tab', target: label }, tool: 'request_tab', choice } : null
  }
  // A website in the Browser tab: "allow example.com".
  if (c.source === 'browsersite') {
    const site = /\buse (\S+)(?: \(not secure\))? in this project's Browser tab\b/.exec(c.original.question)?.[1]
    const choice = (c.original.options ?? []).find((o) => /^allow\b/i.test(o))
    return site && choice ? { claim: { action: 'allow-site', target: site }, tool: 'browser_page', choice } : null
  }
  // The heavy-load card's pause (the orchestrator then decides what to pause): "pause some jobs to reduce the load".
  if (c.source === 'resource') {
    const choice = (c.original.options ?? []).find((o) => /^yes\b/i.test(o) && /\bpause\b/i.test(o))
    return choice ? { claim: { action: 'reduce-load', target: '' }, tool: 'resource pause', choice, asAgent: 'orchestrator' } : null
  }
  // A project waiting for the test device another project holds: "take the phone".
  if (c.source === 'device') {
    const choice = (c.original.options ?? []).find((o) => /^yes\b.*\btake\b/i.test(o))
    return choice ? { claim: { action: 'take-device', target: `${c.original.question} ${c.original.context ?? ''}`.trim() }, tool: 'device take', choice } : null
  }
  // An X post Claude drafted: "post it" approves it (its Approve), as the owner's own click would.
  if (c.source === 'xpost') return { claim: { action: 'post', target: `${c.original.question} ${c.original.context ?? ''}`.trim() }, tool: 'x_post' }
  const mail = /^mailassist:(send|delete|trash):/.exec(c.key ?? '')
  if (c.source === 'mail' && mail) {
    const words = `${c.original.question} ${c.original.context ?? ''} ${c.original.reason ?? ''}`
    return mail[1] === 'send' ? { claim: { action: 'send', target: words }, tool: 'mail_send' } : { claim: { action: 'delete', target: words }, tool: mail[1] === 'trash' ? 'mail_trash' : 'mail_delete_permanently' }
  }
  return null
}

/**
 * The choices on a card the owner's word can pick, each with what it would do: the card's one plain Yes (the library's
 * Publish, a mail card's Send it) or, on the bundle card, the account each "move to" choice names (ACCOUNTS-012: "move
 * this project to OpenAI" picks the OpenAI choice, never Keep or the extras). Empty: nothing to pick by word.
 */
export function choicesOfCard(c: CardFacts, yes: number | null): Array<{ option: number; claim: StepClaim; tool: string; asAgent?: string }> {
  const one = claimOfCard(c)
  if (one) {
    const { choice, ...rest } = one
    const option = choice !== undefined ? (c.original.options ?? []).indexOf(choice) : yes
    return option === null || option < 0 ? [] : [{ option, ...rest }]
  }
  const key = c.key ?? ''
  if (c.source === 'report' && key.startsWith(BUNDLE_FALLBACK_KEY) && !key.endsWith(PICK_SUFFIX)) {
    const others = new Set<string>([KEEP_BUNDLE, ...Object.values(BUNDLE_EXTRAS).map((x) => x.label)])
    return (c.original.options ?? []).map((label, option) => ({ label, option })).filter((o) => !others.has(o.label)).map((o) => ({ option: o.option, claim: { action: 'move-provider' as const, target: o.label }, tool: 'bundle move' }))
  }
  return []
}

// ---- What a step claims (6.2: from the registry entry's outward description of the call) ----

const SHELL: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'shell', 'local_shell', 'exec_command', 'shell_command'])
// A package install, by a package manager (never an installer program: those are the owner's own click).
const INSTALL_CMD = /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add)\b|\bpip3?\s+install\b|\buv\s+(?:pip\s+install|add)\b|\b(?:winget|choco|scoop|cargo|brew)\s+install\b|\bapt(?:-get)?\s+install\b|\bInstall-(?:Module|Package)\b/i
// Deleting files or branches.
const DELETE_CMD = /(?:^|[\s;&|(])(?:rm|rmdir|rd|del|erase)\s|\bRemove-Item\b|\bgit\s+clean\b|\bgit\s+branch\s+-D\b|\bgit\s+worktree\s+remove\b/i
const textOfValue = (v: unknown): string => {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string' || typeof v === 'number') return String(v)
  if (Array.isArray(v)) return v.map(textOfValue).join(' ')
  if (typeof v === 'object') return Object.values(v as Record<string, unknown>).map(textOfValue).join(' ')
  return ''
}

/**
 * The action and target a step asks for, or null when it isn't one the owner's word can approve (then its card is as
 * today). Evani.App's outward and secret tools by their registry entry; the library's download by its own verb; a shell
 * step only when it publishes live or spends money (the Bypass gate's own reading of it). Nothing else.
 */
export function claimOf(tool: string, input: unknown, projectPath = ''): StepClaim | null {
  const name = bareTool(String(tool ?? ''))
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  if (name === 'evani_download') return { action: 'download', target: textOfValue(i.item_id ?? i.id ?? i.name) }
  const entry = registryEntry('vibedeck', name) ?? (name === 'Artifact' ? registryEntry('native', name) : undefined)
  if (entry?.outward && (entry.class === 'outward' || entry.class === 'secret')) {
    const field = entry.outward.target
    const target = field === 'this-job' ? '' : field === 'options' ? textOfValue((Array.isArray(i.options) ? i.options : []).map((o) => (o && typeof o === 'object' ? (o as Record<string, unknown>).model_id ?? (o as Record<string, unknown>).modelId : o))) : textOfValue(i[field])
    const credits = typeof i.estimate === 'number' ? i.estimate : undefined
    return { action: entry.outward.action, target, ...(credits !== undefined ? { credits } : {}) }
  }
  if (SHELL.has(name)) {
    try {
      const v = gateOf(tool, input, projectPath)
      const command = textOfValue(i.command ?? i.cmd)
      const words = `${command} ${textOfValue(i.description)}`.trim()
      if (v.kind === 'publish-live') return { action: 'publish', target: words }
      if (v.kind === 'spend') return { action: 'pay', target: words }
      // Outside Bypass a delete or a package install still asks (the safety list): "delete the old builds", "install
      // three.js" is its approval (the owner, 2026-10-30: every card for an action they asked for). Running Evani.App's
      // updater or an installer by hand is never one (the reader gives no grant for those words: ownerGrant.ts SAFETY_NET).
      if (INSTALL_CMD.test(command)) return { action: 'install', target: words }
      if (DELETE_CMD.test(command)) return { action: 'delete', target: words }
    } catch {
      // An unreadable step claims nothing: its card shows.
    }
  }
  return null
}

/**
 * The owner's word's mode: its own switch (on by default), turned off when the stage's switch (tools.sharedSet) is off.
 * Unlike the stage's other steps it isn't capped at the stage's shadow: the owner asked for it to drive (2026-10-30).
 */
export function ownerWordModeOf(stage: FlagMode, step: FlagMode): FlagMode {
  return stage === 'off' ? 'off' : step
}

export interface OwnerGrant {
  id: string
  messageId: string
  at: number
  via: OwnerVia
  projectId: string
  jobIds: string[] // the request it was sent as, and the job it was about (and the orchestrator's own, for the chat)
  firstPromptOf?: string // the job this message started: permission given in it holds for that whole job
  action: OwnerAction
  target: GrantTarget
  amount?: { credits: number }
  uses: GrantUses
  expires: number // the job's end, or 24 h, whichever comes first
  words: string // the owner's sentence
  used?: Array<{ at: number; tool: string; job: string }>
  spent?: number // a one-step grant that approved its step
  held?: { at: number; words: string } // a newer owner message said wait or stop: no longer in force
}

export const GRANT_LIFE_MS = 24 * 60 * 60_000
// A one-step approval ("publish it") is for the work in hand: the next matching step within a few hours, then it lapses
// and the card shows again (the owner, 2026-10-30: "the next matching publish step within a sensible window").
export const ONCE_LIFE_MS = 6 * 60 * 60_000

/**
 * The step's job as the check sees it: its own job key, the other keys the same helper's work is filed under, and when
 * the helper started (cardDesk.ts stepJobOf). A bare string is the job key alone.
 */
export interface StepJob {
  job: string
  also?: readonly string[]
  startedAt?: number
}
const stepJob = (j: string | StepJob): StepJob => (typeof j === 'string' ? { job: j } : j)

/** Whether a grant holds for every step of `job` (keys, real input, a model, the job's first prompt) or one step. */
export const usesFor = (g: Pick<OwnerGrant, 'uses' | 'firstPromptOf'>, job: string): GrantUses => (g.uses === 'job' || (!!g.firstPromptOf && g.firstPromptOf === job) ? 'job' : 'once')

/**
 * Whether the step's job is one the grant was given for: one of its jobs by key; or, for a message in the project chat
 * (its jobs include the orchestrator's), a helper the orchestrator started after it, which is that message's work ("Publish
 * it" in the chat, then a helper started to get it ready and publish). A thread's message stays with that thread's job.
 */
export function grantJobCovers(g: Pick<OwnerGrant, 'jobIds' | 'at' | 'via'>, step: string | StepJob): boolean {
  return jobMatch(g, step) !== null
}
/** How the step's job matched: by one of the grant's job keys, or as a helper started after it (then one step only). */
export function jobMatch(g: Pick<OwnerGrant, 'jobIds' | 'at' | 'via'>, step: string | StepJob): 'key' | 'started-after' | null {
  const s = stepJob(step)
  if (g.jobIds.includes(s.job) || (s.also ?? []).some((k) => g.jobIds.includes(k))) return 'key'
  return g.via !== 'thread' && g.jobIds.includes('orchestrator') && s.job !== 'orchestrator' && typeof s.startedAt === 'number' && s.startedAt >= g.at ? 'started-after' : null
}
/**
 * Whether the grant holds for every step of this step's job or one step: as usesFor, except that a helper matched only
 * because it started after the message gets one step (the owner, 2026-10-30: "use it once").
 */
export function usesForStep(g: OwnerGrant, step: string | StepJob): GrantUses {
  const s = stepJob(step)
  if (jobMatch(g, s) === 'started-after' && !JOB_WIDE_ACTIONS.has(g.action)) return 'once'
  return usesFor(g, s.job)
}
// The actions whose approval always holds for the job (a key, the real mouse, desktop apps, a model, the phone):
// ownerGrant.ts JOB_WIDE. A helper the orchestrator started after "use computer use to …" keeps it for its whole run.
const JOB_WIDE_ACTIONS: ReadonlySet<OwnerAction> = new Set(['use-key', 'real-input', 'desktop-app', 'use-paid-model', 'phone-approval'])

/** Whether `g` is in force for this step (see the head of this file). */
export function grantCovers(g: OwnerGrant, projectId: string, step: string | StepJob, claim: StepClaim, now: number): boolean {
  if (g.projectId !== projectId || now >= g.expires || now < g.at) return false
  if (g.held) return false
  if (g.action !== claim.action) return false
  if (!jobMatch(g, step)) return false
  if (g.spent && usesForStep(g, step) === 'once') return false
  if (!targetCovers(g.target, claim.target, claim.action)) return false
  if (g.amount) {
    if (typeof claim.credits !== 'number' || !Number.isFinite(claim.credits) || claim.credits > g.amount.credits) return false
  }
  return true
}

export class GrantBook {
  private list: OwnerGrant[] = []
  constructor(entries: readonly OwnerGrant[] = []) {
    for (const e of entries) if (e && typeof e.id === 'string' && typeof e.projectId === 'string' && Array.isArray(e.jobIds) && typeof e.action === 'string') this.list.push({ ...e, jobIds: [...e.jobIds] })
  }

  /** Records the grants one owner message gave (the intake's only way in). */
  add(read: readonly ReadGrant[], o: { projectId: string; messageId: string; via: OwnerVia; jobIds: readonly string[]; firstPromptOf?: string; at: number; newId(): string }): OwnerGrant[] {
    const jobIds = [...new Set(o.jobIds.filter((j) => typeof j === 'string' && j.length > 0))]
    if (!jobIds.length) return []
    const made = read.map((r) => ({
      id: o.newId(),
      messageId: o.messageId,
      at: o.at,
      via: o.via,
      projectId: o.projectId,
      jobIds,
      ...(o.firstPromptOf ? { firstPromptOf: o.firstPromptOf } : {}),
      action: r.action,
      target: r.target,
      ...(r.amount ? { amount: r.amount } : {}),
      uses: r.uses,
      expires: o.at + (r.uses === 'once' && !o.firstPromptOf ? ONCE_LIFE_MS : GRANT_LIFE_MS),
      words: r.words
    }))
    this.list.push(...made)
    if (this.list.length > 500) this.list.splice(0, this.list.length - 500)
    return made.map((g) => ({ ...g }))
  }

  /**
   * The newest grant in force for this step, or null (then the card shows). `among`: only these grants (a new message's).
   * `accept`: only grants it accepts (desktop control: a browser or money app only by its own name).
   */
  match(projectId: string, job: string | StepJob, claim: StepClaim, now: number, among?: ReadonlySet<string>, accept?: (g: OwnerGrant) => boolean): OwnerGrant | null {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const g = this.list[i]
      if (among && !among.has(g.id)) continue
      if (accept && !accept({ ...g })) continue
      if (grantCovers(g, projectId, job, claim, now)) return { ...g }
    }
    return null
  }

  /**
   * A newer owner message said wait or stop: the project's grants given before it that are still in force (for these
   * actions, or every action) stop counting, so the next such step shows its card. Returns the grants it held.
   */
  hold(projectId: string, o: { at: number; words: string; actions?: readonly OwnerAction[] | null }): OwnerGrant[] {
    const out: OwnerGrant[] = []
    for (const g of this.list) {
      if (g.projectId !== projectId || g.held || g.at > o.at || o.at >= g.expires) continue
      if (g.spent && g.uses === 'once' && !g.firstPromptOf) continue
      if (o.actions && o.actions.length && !o.actions.includes(g.action)) continue
      g.held = { at: o.at, words: o.words.slice(0, 160) }
      out.push({ ...g })
    }
    return out
  }

  /** A step went ahead on grant `id`: a one-step grant is spent; a job-wide one keeps going. */
  use(id: string, tool: string, job: string | StepJob, now: number): void {
    const g = this.list.find((x) => x.id === id)
    if (!g) return
    ;(g.used ??= []).push({ at: now, tool, job: stepJob(job).job })
    if (g.used.length > 50) g.used.splice(0, g.used.length - 50)
    if (usesForStep(g, job) === 'once') g.spent = now
  }

  /** One grant by id (a copy), or undefined. */
  get(id: string): OwnerGrant | undefined {
    const g = this.list.find((x) => x.id === id)
    return g ? { ...g } : undefined
  }

  /** Takes a grant out (an owner's click whose card never came: nothing is left over for a later card). */
  remove(id: string): void {
    this.list = this.list.filter((x) => x.id !== id)
  }

  /** The grants a project's job holds now (its timeline, the tests). */
  ofJob(projectId: string, job: string, now: number): OwnerGrant[] {
    return this.list.filter((g) => g.projectId === projectId && g.jobIds.includes(job) && now < g.expires).map((g) => ({ ...g }))
  }

  /** The entries to save, the old ones gone. */
  entries(now: number): OwnerGrant[] {
    this.list = this.list.filter((g) => now < g.expires)
    return this.list.map((g) => ({ ...g }))
  }
}
