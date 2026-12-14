// "Pending action": the Threads tab's section (it used to be called Needs help) for threads that
// are waiting on something before they can go on. Every thread in it says, in one plain sentence
// in its own voice, exactly what it is waiting for: "I'm waiting for a restart.", "I'm waiting for
// another thread to finish: “Fix the login”.", "I'm waiting for your answer to my question: …".
//
//   PENDING_LABEL                  the section's name
//   BlockedReason                  a kind plus the sentence; saved on a blocked end (WorkerEnd.blocked)
//   reasonText(kind, o)            the sentence for a kind
//   blockedFromHold(text)          best guess of a reason from the old plain `reason` text of a blocked
//                                  end (older saved threads, or a hold with no explicit kind); an
//                                  unrecognisable one reads "Reason not recorded."
//   pendingReasonFor(run, ctx)     the reason a thread shows now, from everything known about it
//   groupReasons(...)              the reasons for a whole request that sits in the section
//
// Pure: no Electron (tests/pendingAction.test.mjs). The renderer and the main process both use it.

import type { AgentRun } from './types'
import { blockedStep, classifyBlock, plainWhy, type PendingKind } from './stepBlock'
import { unmetTicks } from './doneCheck'
import { heldWait, waitLine } from './jobWaits'
import { IN_LINE_LABEL, SENT_BACK_LABEL, inLineReason, sentBackReason } from './mergeLine'

// The labels of a plan's open steps (the same rule as workerEnd.ts unfinishedPlan, kept here so this
// file imports nothing from workerEnd.ts, which imports its types).
const unfinishedPlan = (plan: AgentRun['plan']): string[] =>
  (plan?.milestones ?? []).filter((m) => ['todo', 'active', 'blocked'].includes(m.state)).map((m) => m.label)

export const PENDING_LABEL = 'Pending action'

export type PendingReasonKind =
  | 'restart' // Restart & update (or Evani.App's own pause) holds it
  | 'dependency' // it waits for another thread to finish
  | 'answer' // a question of its own waits for your answer
  | 'permission' // a permission request waits for your OK
  | 'blocked-write' // a change outside the project folder waits for your OK
  | 'declined' // you said no to a step; it will not retry by itself
  | 'decision' // a block only you can decide
  | 'access' // a sign-in or access it does not have
  | 'outward' // sending, paying, publishing, deploying: waits for your OK
  | 'resume' // stopped or paused: waits for your Resume
  | 'other-task' // another task is the active one
  | 'archived' // archived: restore it first
  | 'unbound' // not tied to its original request, so it can't be restarted by itself
  | 'other-account' // belongs to another account or project
  | 'storage' // the automatic recovery record could not be saved
  | 'dispatch' // its recovery message could not be sent
  | 'usage' // waiting for usage to come back
  | 'orchestrator' // the orchestrator is checking on it
  | 'blocked' // a blocked step the orchestrator could not sort out
  | 'cancelled' // stopped before it finished
  | 'failed' // stopped part-way
  | 'unfinished' // ended with plan steps open
  | 'partial' // its report says part of the work is not done
  | 'changes' // sent back for changes not made yet
  | 'review' // its review did not pass
  | 'delivery' // finished, but nothing confirmed it
  | 'delivery-blocked' // delivered, but the request's delivery could not be confirmed
  | 'review-not-run' // the review you turned on never ran
  | 'request-failed' // the request itself could not start
  | 'history-missing' // a helper's record is gone although it is newer than the history the project clears out
  | 'history-cleared' // its helpers' records were cleared out with older history (their saved reports say what they did)
  | 'helpers-elsewhere' // its helper's work is filed under another request's row (it carried on a thread started there)
  | 'no-helpers' // no helper was ever started for the request
  | 'delivered' // it delivered; only its row-mates keep the row here, nothing waits on it
  | 'other' // something else, in the thread's own words
  | 'wait' // Stage 5 S1 (jobs.waits on): a recorded wait, "Waiting for <what>" (src/shared/jobWaits.ts)
  | 'unknown' // nothing recorded

export interface BlockedReason {
  kind: PendingReasonKind
  text: string // one plain first-person sentence
}

export const REASON_NOT_RECORDED = 'Reason not recorded.'

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}
const sentence = (s: string): string => s.replace(/[.\s]+$/, '') + '.'
const quote = (s: string, n: number): string => `“${clip(s, n).replace(/[“”]/g, '"')}”`

export interface ReasonOptions {
  titles?: readonly string[] // dependency: the titles of the threads it waits on (when known)
  count?: number // dependency: how many threads (when the titles are not known); history-cleared: how many helpers
  text?: string // a question, the step's own words, the open steps, … (kind-specific)
  step?: string // blocked: the step's label
  steps?: number // unfinished: how many steps are open
  tries?: number // blocked/failed: orchestrator tries that did not help
  qq?: string // review-not-run: the shared review's state (stale, issues, pending; src/shared/promptStages.ts)
  reported?: 'all' | 'some' | 'none' // history-cleared: how many of the cleared helpers' reports the request kept
  closed?: boolean // no-helpers: the conversation closed before the orchestrator's reply finished
}

// Words for the threads a dependency wait names: “A”, “A” and “B”, “A” and 2 more.
function titleList(titles: readonly string[]): string {
  const t = titles.map((x) => clip(x, 60)).filter(Boolean)
  if (!t.length) return ''
  if (t.length === 1) return quote(t[0], 60)
  if (t.length === 2) return `${quote(t[0], 60)} and ${quote(t[1], 60)}`
  return `${quote(t[0], 60)} and ${t.length - 1} more`
}

// The sentence for a kind. Always specific: it says what is waited for, never "needs help".
export function reasonText(kind: PendingReasonKind, o: ReasonOptions = {}): string {
  const plain = plainWhy(o.text)
  const tried = o.tries ? ` The orchestrator tried ${o.tries === 1 ? 'once' : `${o.tries} times`} and couldn't sort it out.` : ''
  switch (kind) {
    case 'restart':
      return "I'm waiting for a restart."
    case 'dependency': {
      const list = titleList(o.titles ?? [])
      const n = o.titles?.length || o.count || 1
      if (list) return n === 1 ? `I'm waiting for another thread to finish: ${list}.` : `I'm waiting for ${o.titles!.length} other threads to finish: ${list}.`
      return n > 1 ? `I'm waiting for ${n} other threads to finish.` : "I'm waiting for another thread to finish."
    }
    case 'answer':
      return o.text ? `I'm waiting for your answer to my question: ${quote(o.text, 110)}.`.replace(/\.\.$/, '.') : "I'm waiting for your answer to my question."
    case 'permission':
      return "I'm waiting for your permission for a step I want to take."
    case 'blocked-write':
      return "I'm waiting for your OK to change something outside the project folder."
    case 'declined':
      return "You said no to a step I wanted to take, so I'm waiting for you to tell me what to do instead."
    case 'decision':
      return sentence(`I'm waiting for a decision only you can make${plain ? `: ${plain}` : ''}`)
    case 'access':
      return "I'm waiting for you to sign in or give me an access I don't have."
    case 'outward':
      return sentence(`I'm waiting for your OK before I send, publish or change something outside this computer${plain ? `: ${plain}` : ''}`)
    case 'resume':
      return "I was stopped or paused, so I'm waiting for you to resume me."
    case 'other-task':
      return "Another task is the active one in the orchestrator's chat, and picking me up there could file my work under it, so I'm waiting for you to resume me."
    case 'archived':
      return "I was archived, so I'm waiting for you to restore me."
    case 'unbound':
      return "I can't be picked back up by myself because I'm not tied to my original request, so I'm waiting for you to resume that request."
    case 'other-account':
      return "I belong to a different account or project, so I'm waiting for you to resume me there."
    case 'storage':
      return "Evani.App couldn't save my recovery safely, so I'm waiting until that is fixed before I try again."
    case 'dispatch':
      return sentence(`My recovery couldn't be sent${plain ? ` (${plain})` : ''}, so I'm waiting for you to try again`)
    case 'usage':
      return "I'm waiting for usage to come back."
    case 'orchestrator':
      return "I'm waiting for the orchestrator to check on me."
    case 'blocked':
      return sentence(`I'm blocked${o.step ? ` on my step "${clip(o.step, 48)}"` : ''}${plain ? `: ${plain}` : ''}${tried}`)
    case 'cancelled':
      return "I was stopped before I finished, so I'm waiting for you to tell me whether to carry on."
    case 'failed':
      return sentence(`I stopped part-way${plain ? ` (${plain})` : ''}, so I'm waiting for you to try again or tell me what to do instead`)
    case 'unfinished': {
      const n = o.steps ?? 0
      return sentence(`I ended with ${n || 'some'} plan step${n === 1 ? '' : 's'} still open${o.text ? `: ${clip(o.text, 120)}` : ''}, so I'm waiting for you to tell me to finish ${n === 1 ? 'it' : 'them'}`)
    }
    case 'partial':
      return sentence(`My report says part of the work isn't done${o.text ? `: ${clip(o.text, 120)}` : ''}, so I'm waiting for you to look and decide`)
    case 'changes':
      return "I was sent back for changes that aren't made yet, so I'm waiting for you to say what to change."
    case 'review':
      return "My review didn't pass, so I'm waiting for you to look at the open points."
    case 'delivery':
      return "I finished, but nothing confirmed that my work is done, so I'm waiting for you to check it."
    case 'delivery-blocked':
      return "My work reads as delivered, but its delivery could not be confirmed, so I'm waiting for you to check it."
    case 'review-not-run':
      // The Retry on the request's row starts it again (qqAutoReviewCore.ts retry). Stale: it ran, then
      // what it read changed, and the re-check Evani.App starts by itself couldn't run.
      if (o.qq === 'stale') return sentence(`My work changed after its review, and its re-check couldn't run${plain ? ` (${plain})` : ''}, so I'm waiting for you to press Retry`)
      if (o.qq === 'issues') return sentence(`My review found things to fix that are still open${plain ? ` (${plain})` : ''}, so I'm waiting for you to press Retry`)
      if (plain) return sentence(`My work is done, but the review you turned on couldn't run (${plain}), so I'm waiting for you to press Retry`)
      return "My work is done, but the review you turned on never ran, so I'm waiting for you to press Retry."
    case 'request-failed':
      return "This request could not start, so I'm waiting for you to send it again."
    // Each says what went wrong and one next step (owner's choice, 2026-11-11), never the old "I can't find the history
    // of some of my helpers" / "None of my helpers delivered a result" (twelve rows sat in Pending action with only that).
    case 'history-missing':
      return "A helper's record is missing even though it is newer than the history Evani.App clears out. Next step: ask the orchestrator to check this request, and send it again if the work isn't done."
    case 'history-cleared':
      if (o.reported === 'all' && o.count === 1) return 'My helper finished and sent its report, but its record was later cleared out with older history. Next step: check the work is in place, then archive this row.'
      if (o.reported === 'all') return 'My helpers finished and sent their reports, but their records were later cleared out with older history. Next step: check the work is in place, then archive this row.'
      if (o.reported === 'some') return 'Some of my helpers sent reports before their records were cleared out with older history; the others left none. Next step: check which parts were done, then archive this row or send the rest again.'
      return "My helper's record was cleared out with older history, and no report from it was kept. Next step: check whether the work was done, and send the request again if not."
    case 'helpers-elsewhere':
      return "My helper's work is shown under another request's row, because it carried on a thread started there. Next step: look at that row, and archive this one if it covers the work."
    case 'no-helpers':
      if (o.closed) return "I never got a helper: the conversation closed before the orchestrator started one. Next step: send this request again if it's still needed."
      return "I never got a helper: the orchestrator finished its reply without starting one. Next step: ask the orchestrator to start one, or archive this row if it's no longer needed."
    case 'delivered':
      return "I delivered my work, so nothing is waiting on me; this row is in Pending action for another reason. Next step: read the row's own note, which says what it needs."
    case 'other':
      return sentence(`I can't carry on by myself${plain ? `: ${plain}` : ''}${tried}`)
    default:
      return REASON_NOT_RECORDED
  }
}

export const reasonOf = (kind: PendingReasonKind, o: ReasonOptions = {}): BlockedReason => ({ kind, text: reasonText(kind, o) })

// The kind a stepBlock BlockKind / PendingKind maps to.
const FROM_BLOCK: Record<string, PendingReasonKind> = { decision: 'decision', access: 'access', outward: 'outward', human: 'resume', recoverable: 'blocked' }
const FROM_PENDING: Record<PendingKind, PendingReasonKind> = { question: 'answer', permission: 'permission', 'blocked-write': 'blocked-write', declined: 'declined', resume: 'resume' }
export const reasonForBlockKind = (kind: string, o: ReasonOptions = {}): BlockedReason => reasonOf(FROM_BLOCK[kind] ?? 'blocked', o)
export const reasonForPending = (kind: PendingKind, o: ReasonOptions = {}): BlockedReason => reasonOf(FROM_PENDING[kind] ?? 'resume', o)

// A best guess from the plain text of a blocked end (WorkerEnd.reason): the holds the main process
// writes (src/main/workerResume.ts recoveryHold, humanPrerequisite, transientHold) and anything else.
// Used for older saved threads, and as the fallback for a hold with no explicit kind.
export function blockedFromHold(raw: string | undefined | null): BlockedReason {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return { kind: 'unknown', text: REASON_NOT_RECORDED }
  let m: RegExpMatchArray | null
  if ((m = text.match(/^Waiting for the existing action:\s*(.*)$/i))) return reasonOf('answer', { text: m[1] })
  if (/^Waiting for the existing permission/i.test(text)) return reasonOf('blocked-write')
  if (/^Permission was declined/i.test(text)) return reasonOf('declined')
  if (/^A different task is active/i.test(text)) return reasonOf('other-task')
  if (/^This task was archived/i.test(text)) return reasonOf('archived')
  if (/^This saved worker has no verified original task binding/i.test(text)) return reasonOf('unbound')
  if (/^The original task belongs to a different account or project/i.test(text)) return reasonOf('other-account')
  if (/^This task is stopped or paused/i.test(text)) return reasonOf('resume')
  if (/^Automatic recovery (?:storage is unavailable|could not be saved)/i.test(text)) return reasonOf('storage')
  if (/^Recovery was not dispatched:?\s*(.*)$/i.test(text)) return reasonOf('dispatch', { text: text.replace(/^Recovery was not dispatched:?\s*/i, '') })
  if (/^Evani\.App's own pause holds it|\bupdate\b.*\brestart|\brestart(?:ing)?\b.*\bupdate\b/i.test(text)) return reasonOf('restart')
  if (/usage pause|usage ran out|usage limit/i.test(text)) return reasonOf('usage')
  // Anything else: the block's own words, classified by what they say.
  const c = classifyBlock(text)
  if (c.genuine) return reasonForBlockKind(c.kind, { text })
  return reasonOf('other', { text })
}

// A saved blocked end, old or new: its recorded reason, or a best guess from its plain text.
export function blockedReasonOf(end: { reason?: string; blocked?: BlockedReason } | undefined): BlockedReason {
  if (end?.blocked?.kind && end.blocked.text) return end.blocked
  return blockedFromHold(end?.reason)
}

// ---- What a thread shows ----

export interface ReasonContext {
  // promptGroups.ts childProgress's label for it ("blocked", "failed or interrupted", …).
  label?: string
  titles?: readonly string[] // the threads it waits on (dependencyWait.ts waitOf), when known
  restart?: boolean // Restart & update (or Evani.App's own pause) holds it
  report?: string // its report, for "partly delivered"
  failing?: boolean // "delivery unconfirmed": its checks still fail
}

type ReasonRun = Pick<AgentRun, 'plan' | 'summary' | 'check' | 'end' | 'recovery' | 'waitingFor' | 'help'> & Partial<Pick<AgentRun, 'wait' | 'archived' | 'resolved' | 'mergeLine'>>

// The reason a thread in (or heading for) Pending action shows now. Never blank: when nothing is
// known it says so ("Reason not recorded.").
export function pendingReasonFor(run: ReasonRun, ctx: ReasonContext = {}): BlockedReason {
  // Stage 5 S1: a recorded wait says what it waits for, never "blocked" or a count of tries.
  const held = heldWait(run)
  if (held) return { kind: 'wait', text: `${waitLine(held.for)}.` }
  if (ctx.restart) return reasonOf('restart')
  const waits = ctx.titles?.length || run.waitingFor || run.end?.phase === 'waiting'
  if (waits) return reasonOf('dependency', { titles: ctx.titles ?? [], count: run.waitingFor?.ids.length })
  const label = ctx.label ?? ''
  const tries = run.recovery && run.recovery.attempts > 0 ? run.recovery.attempts : 0
  // A saved blocked end (structured, or older: a best guess from its text), unless a blocked step explains more.
  const step = blockedStep(run.plan)
  if (label === 'blocked' || (!label && (step || run.end?.failure === 'blocked'))) {
    // Something real of yours waits (a question, a permission): the card says which.
    const card = run.recovery?.card
    if (card?.waitsOn) return reasonForPending(card.waitsOn, { text: /“([^”]+)”/.exec(card.stuck)?.[1] })
    if (step) {
      const raw = step.why || run.end?.reason || ''
      const c = classifyBlock(raw)
      return c.genuine ? reasonForBlockKind(c.kind, { text: raw, step: step.label }) : reasonOf('blocked', { text: raw, step: step.label, tries })
    }
    if (run.end?.failure === 'blocked') return blockedReasonOf(run.end)
    return reasonOf('blocked', { text: run.end?.reason, tries })
  }
  switch (label) {
    case 'cancelled':
      return reasonOf('cancelled')
    case 'waiting for other work':
      return reasonOf('dependency', { titles: ctx.titles ?? [] })
    case 'being checked':
    case 'orchestrator checking':
      return reasonOf('orchestrator')
    case 'failed or interrupted':
      return run.end?.failure === 'blocked' ? blockedReasonOf(run.end) : reasonOf('failed', { text: run.end?.reason, tries })
    case 'unfinished': {
      const open = unfinishedPlan(run.plan)
      return reasonOf('unfinished', { steps: open.length, text: open.join('; ') })
    }
    case 'partly delivered': {
      const miss = unmetTicks(ctx.report ?? run.summary, run.check)[0]
      return reasonOf('partial', { text: miss?.text })
    }
    case 'needs changes':
      return reasonOf('changes')
    case 'review incomplete':
      return reasonOf('review')
    case 'delivery unconfirmed':
      return ctx.failing
        ? { kind: 'delivery', text: "I finished, but my checks still fail after I was asked to fix them, so I'm waiting for you to look and decide." }
        : reasonOf('delivery')
    case 'delivery blocked':
      return reasonOf('delivery-blocked')
    case 'shared review not run':
      return reasonOf('review-not-run')
    case 'delivered':
      return reasonOf('delivered')
    // The merge line (src/shared/mergeLine.ts): its branch waits its turn, or came back with the line's reason.
    case IN_LINE_LABEL:
      return { kind: 'wait', text: run.mergeLine ? inLineReason(run.mergeLine) : 'Its branch waits its turn in the merge line.' }
    case SENT_BACK_LABEL:
      return { kind: 'other', text: sentBackReason(run.mergeLine ?? {}) }
    case '':
      break
    default:
      // Another label (older or newer wording): say it plainly, not as a bare "needs help".
      return reasonOf('other', { text: label })
  }
  if (run.end?.failure === 'blocked') return blockedReasonOf(run.end)
  if (run.end?.reason) return reasonOf('failed', { text: run.end.reason, tries })
  return { kind: 'unknown', text: REASON_NOT_RECORDED }
}

// ---- A whole request in the section ----

export interface GroupReasonFacts {
  failed: boolean // the request itself could not start
  missing: number // helpers whose history is gone
  // Of those gone helpers (missing, or aged out of the saved list), the ones whose records were cleared out with older
  // history (the request is older than the history still kept), and how many of them left a report on the request.
  cleared?: { total: number; reported: number }
  elsewhere?: number // listed helpers whose work is filed under another request's row
  closed?: boolean // the conversation closed before the orchestrator's reply finished
  childCount: number // helpers the request has
  childReasons: readonly BlockedReason[] // the reasons of its helpers that sit in Pending action
  blockers?: readonly string[] // the shared delivery stage's own blockers
  reviewNotRun?: boolean // the shared review you turned on never ran
  qq?: string // its state (stale, issues, pending)
  qqBlocked?: string // why Evani.App couldn't start it by itself, in plain words (qqAutoReviewCore.ts)
}

// The reasons a request row gives: its helpers' (each helper's row also shows its own), plus the
// request's own when nothing below says it (a request that could not start, lost history, no
// helper, a shared stage still open).
export function groupReasons(f: GroupReasonFacts): BlockedReason[] {
  const out: BlockedReason[] = []
  if (f.failed) out.push(reasonOf('request-failed'))
  const cleared = f.cleared?.total ?? 0
  if (cleared) out.push(reasonOf('history-cleared', { count: cleared, reported: f.cleared!.reported >= cleared ? 'all' : f.cleared!.reported > 0 ? 'some' : 'none' }))
  if (f.missing > cleared) out.push(reasonOf('history-missing'))
  if (!f.childCount && !f.failed && !cleared && f.missing <= cleared) out.push(f.elsewhere ? reasonOf('helpers-elsewhere') : reasonOf('no-helpers', { closed: f.closed }))
  if (!out.length && !f.childReasons.length) {
    const b = (f.blockers ?? []).filter(Boolean)
    if (f.reviewNotRun) out.push(reasonOf('review-not-run', { qq: f.qq, text: f.qqBlocked }))
    else out.push(b.length ? { kind: 'delivery-blocked', text: sentence(`I'm waiting on the request's shared steps: ${clip(b.join('; '), 160)}`) } : reasonOf('delivery-blocked'))
  }
  return out
}

// Unique sentences, in order (several helpers can wait for the same thing).
export const distinctReasons = (list: readonly BlockedReason[]): BlockedReason[] => {
  const seen = new Set<string>()
  return list.filter((r) => (seen.has(r.text) ? false : (seen.add(r.text), true)))
}

// A task row drawn inside its request's card (a request with one task) shows no line the card above it already shows: the
// card's own Pending action line says it once (2026-11-22, a customer's Threads tab: every "…so I'm waiting for you…"
// line showed twice, once from the request's row and once from its only task's row).
export function repeatsGroupReason(text: string | undefined, group: { section: string; reasons: readonly { text: string }[] } | undefined): boolean {
  const t = (text ?? '').trim()
  return !!t && !!group && group.section === 'failed' && group.reasons.some((r) => r.text.trim() === t)
}
