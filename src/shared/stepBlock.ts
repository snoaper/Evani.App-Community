// A worker marked a plan step blocked (plan_update's `why`; src/main/planControl.ts raises it
// before the plan is saved). Is that a block only you can clear, or one the orchestrator should
// try to fix first (src/main/threadRecoveryCore.ts stepBlocked)?
//   genuine      a decision only you can make, a missing sign-in or access, an outward action
//                (sending, paying, publishing, pushing, deploying), or a question or permission
//                already waiting on you: shown as blocked at once, with the help card
//   recoverable  anything else (a missing file, a failed command, a tool error, a step that can
//                be re-run, a step held for later): the orchestrator gets up to two tries first,
//                and meanwhile the step shows "being fixed", never blocked.
// Pure, no Electron, no model calls (tests/stepBlock.test.mjs). The renderer uses it too.

import type { AgentRun } from './types'
import type { MilestonePlan } from './milestones'

export type BlockKind = 'decision' | 'access' | 'outward' | 'human' | 'recoverable'

export interface BlockClass {
  kind: BlockKind
  genuine: boolean
}

// Something real waiting on you for a thread (src/main/workerResume.ts pendingFor): a question it
// asked you, a permission request, a change outside the project folder that was held for your OK,
// a permission you refused (it never retries that by itself), or a job stopped or paused by you that
// needs your Resume. Only these make a card say a thread waits on you; Evani.App's own pauses
// (Restart & update, the usage pause) never do: that work carries on by itself.
export type PendingKind = 'question' | 'permission' | 'blocked-write' | 'declined' | 'resume'
export interface PendingItem {
  kind: PendingKind
  text: string // the question or request in its own words (a question is written for you; the rest goes under Details)
  askId?: string // its card in the chat (question, permission, blocked write): the help card's Answer opens it
  how?: 'stop' | 'pause' // resume: the owner's own Stop or his own Pause (its button: Reply, or Resume)
}

// Who a job's pause belongs to (ORCH-36): unset or 'owner' is his own Pause. 'app' is Evani.App's own.
export type PauseOwner = 'owner' | 'orchestrator' | 'handoff' | 'app'
interface HoldFacts {
  end?: { kind: 'stopped' | 'failed'; by?: 'user' | 'orchestrator' | 'app'; restored?: boolean }
  paused?: boolean // run.paused, or the tool gate holds its steps for a job pause
  pauseBy?: PauseOwner | null // who paused it; unknown counts as the owner (his pause is never lifted by Evani.App)
}
// The owner's own Stop (ORCH-30) or his own Pause (ORCH-36), still in force: only his reply or Resume carries it on, so
// only this makes a thread wait on him for a resume. An end saved before `by` existed counts as his (as ownerStopHolds).
export function ownerResumeDue(f: HoldFacts): boolean {
  if (f.end?.kind === 'stopped' && !f.end.restored && (f.end.by ?? 'user') === 'user') return true
  return !!f.paused && (f.pauseBy ?? 'owner') === 'owner'
}
// Stopped or paused by Evani.App itself or by the orchestrator (a tab taking its helper over, a session closing, the
// orchestrator's own thread_pause): nothing waits on the owner. Its orchestrator gets it (its normal help path), never
// a box for the owner (the owner's words, 2026-11-22: "If there is something for me to do ... it needs to remain for me.
// ... If the question is no longer there, then that must mean that the work can continue.").
export function othersHold(f: HoldFacts): boolean {
  if (ownerResumeDue(f)) return false
  return (f.end?.kind === 'stopped' && !f.end.restored) || !!f.paused
}

// A pending request card (src/shared/askUser.ts AskRequest: an ask_user question, a permission
// prompt, a held write) as the item a help card names, with its id for the Answer button.
export function pendingFromRequest(r: { id: string; source?: string; original: { question: string } }): PendingItem {
  const s = r.source ?? 'ask'
  const kind: PendingKind = s === 'ask' || s === 'question' ? 'question' : s === 'blocked' ? 'blocked-write' : 'permission'
  return { kind, text: r.original.question.slice(0, 400), askId: r.id }
}

// The first blocked step of a plan (index from 1), or null.
export function blockedStep(plan: MilestonePlan | undefined): { index: number; label: string; why: string } | null {
  const i = plan?.milestones?.findIndex((m) => m.state === 'blocked') ?? -1
  if (!plan || i < 0) return null
  const m = plan.milestones[i]
  return { index: i + 1, label: m.label, why: m.why ?? '' }
}

// "Don't send", "never publish", "without pushing": a rule the worker keeps, not what it waits for.
const NEGATED = /\b(?:don'?t|do not|never|not|no|without|avoid)\b/i
const WAITS = String.raw`\b(?:needs?|needed|need to|requires?|required|before|until|waiting (?:for|on)|awaiting|wait(?:s|ing)? for|ok to|okay to|approval to|permission to|go-ahead to|allowed to)\b`
const OUTWARD = String.raw`\b(?:send(?:ing)?|sent|e-?mail(?:ing)?|post(?:ing)?|reply to|pay(?:ing|ment)?|purchas(?:e|ing)|buy(?:ing)?|charge|publish(?:ing)?|push(?:ing)?|deploy(?:ing|ment)?|go live|upload(?:ing)?|submit(?:ting)? to)\b`
const OUTWARD_RE = new RegExp(`${WAITS}([^.;:!?]{0,60}?)${OUTWARD}`, 'gi')
const DECISION_RE =
  /\b(?:decision|decide|choice|choose|approval|approve|sign-?off|go-ahead|confirm(?:ation)?)\b[^.;!?]{0,40}\b(?:you|user|chris|owner|human)\b|\b(?:you|the user|user|chris|owner|human)\b[^.;!?]{0,30}\b(?:decid|choose|approv|confirm|sign off|pick)\w*|\bonly (?:you|the user|chris|a human) can\b|\b(?:needs?|waiting (?:for|on)|awaiting|until)\b[^.;!?]{0,20}\b(?:your|the user'?s|chris'?s?|owner'?s) (?:decision|choice|call|approval|answer|ok|go-ahead)\b/i
const ACCESS_RE =
  /\b(?:log ?in|sign(?:ed)?[- ]?in|signed out|password|credentials?|api[- ]?key|access token|auth(?:entication|orization)? (?:failed|required|expired)|2fa|two[- ]factor|not signed in|unauthori[sz]ed|forbidden|access (?:denied|is needed|needed)|no access|permission denied|needs? (?:access|permission))\b/i

function outwardWait(text: string): boolean {
  for (const m of text.matchAll(OUTWARD_RE)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 16), m.index ?? 0)
    if (!NEGATED.test(m[1] ?? '') && !NEGATED.test(before)) return true
  }
  return false
}

// humanAsk: something real already waiting on you for this thread (a question, a permission, a
// held change, your own stop or pause: src/main/workerResume.ts pendingFor), or null. Never
// Evani.App's own pauses: those wait without a card.
export function classifyBlock(why: string | undefined, o: { humanAsk?: string | null } = {}): BlockClass {
  if (o.humanAsk) return { kind: 'human', genuine: true }
  const text = String(why ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return { kind: 'recoverable', genuine: false }
  if (ACCESS_RE.test(text)) return { kind: 'access', genuine: true }
  if (outwardWait(text)) return { kind: 'outward', genuine: true }
  if (DECISION_RE.test(text)) return { kind: 'decision', genuine: true }
  return { kind: 'recoverable', genuine: false }
}

// The worker's reason in plain words for a card: no paths, code, ids or error text. '' when
// nothing plain is left (the raw reason goes under the card's Details instead).
export function plainWhy(why: string | undefined, max = 140): string {
  let t = String(why ?? '')
  t = t.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ')
  t = t.replace(/^\s*on hold\s*[:,-]\s*/i, '')
  // Error text: "Error: ...", "ENOENT ...", stack lines.
  t = t.replace(/\b(?:[A-Z][A-Za-z]*Error|Error|E[A-Z]{3,})\b:?[^.;]*/g, ' ').replace(/\bat \S+ \(.*?\)/g, ' ')
  // Paths and file names, links, ids.
  t = t.replace(/(?:[A-Za-z]:)?[\\/][^\s,;)]+/g, ' ').replace(/\b[\w.-]+\.(?:tsx?|m?js|json|md|py|rs|html?|css|ya?ml|txt|log|ps1|sh)\b/gi, ' ')
  t = t.replace(/\bhttps?:\S+/gi, ' ').replace(/\b(?=[0-9a-f-]*\d)[0-9a-f]{10,}(?:-[0-9a-f]+)*\b/gi, ' ').replace(/\b[a-z]+_[a-z_]+\b/g, ' ')
  t = t.replace(/\s+([,.;:])/g, '$1').replace(/\(\s*\)/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[,.;:\-\s]+|[,;:\-\s]+$/g, '')
  if (t.length < 4) return ''
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

const sentence = (s: string): string => s.replace(/[.\s]+$/, '') + '.'

const quote = (s: string, n: number): string => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

// What a thread waits on you for, in plain words: the card names the exact item (or says it needs
// a resume). A question is quoted (it was written for you); a permission or a held change is named
// by kind, its own words go under Details.
export function pendingWords(p: PendingItem): { stuck: string; help: string } {
  switch (p.kind) {
    case 'question':
      return { stuck: sentence(`It is waiting for your answer to its question: “${quote(p.text, 110).replace(/[“”]/g, '"')}”`), help: 'Press Answer question to open it; it carries on once you answer.' }
    case 'permission':
      return { stuck: 'It is waiting for your permission for a step it wants to take.', help: 'Press Open request to see what it asks; it carries on once you allow or refuse it.' }
    case 'blocked-write':
      return { stuck: 'It is waiting for your OK to change something outside the project folder.', help: 'Press Open request to see the change; it carries on once you allow or refuse it.' }
    case 'declined':
      return { stuck: 'You said no to a step it wanted to take, so it will not try that again by itself.', help: 'Reply with how it should go on instead.' }
    default:
      // Only the owner's own Stop or Pause (ownerResumeDue): one stopped or paused by Evani.App or the orchestrator goes to
      // the orchestrator and never asks him (workerResume.ts pendingFor).
      if (p.how === 'pause') return { stuck: 'You paused it, so it is waiting for you to resume it.', help: 'Press Resume and it carries on where it left off.' }
      return { stuck: 'You stopped it, so it is waiting for you before it carries on.', help: 'Write to it below to pick it back up where it left off, or archive it if it is no longer needed.' }
  }
}

// The help card's two sentences for a blocked step, by kind. `tried`: " and the orchestrator
// couldn't sort it out after 2 tries" (or ''). `pending`: what a 'human' block waits on (it is
// named; without one, a 'human' card only ever says it needs a resume).
export function blockWords(kind: BlockKind, why: string, tried: string, pending?: PendingItem | null): { stuck: string; help: string } {
  const plain = plainWhy(why)
  if (kind === 'human') return pendingWords(pending ?? { kind: 'resume', text: '' })
  switch (kind) {
    case 'decision':
      return { stuck: sentence(`It needs a decision only you can make${plain ? `: ${plain}` : ''}`), help: 'Reply with your decision, and it carries on from there.' }
    case 'access':
      return { stuck: 'It needs a sign-in or access it does not have.', help: 'Sign in or give it the access it needs, then reply so it carries on.' }
    case 'outward':
      return { stuck: sentence(`It is ready to do something that goes out from this computer, which only you can allow${plain ? `: ${plain}` : ''}`), help: 'Check it, then reply to say whether it may go ahead.' }
    default:
      return { stuck: sentence(`It can't carry on by itself${plain ? `: ${plain}` : ''}${tried}`), help: 'Tell it how to go on, or make the decision it is waiting for.' }
  }
}

// The orchestrator is on the thread's blocked step right now: the bar shows it "being fixed"
// (src/shared/milestones.ts PlanContext.fixing), never the red blocked mark.
export function beingFixed(run: Pick<AgentRun, 'plan' | 'recovery' | 'end'> | undefined): boolean {
  if (!run || !blockedStep(run.plan)) return false
  const s = run.recovery?.state
  return s === 'waiting' || s === 'trying' || (run.end?.phase === 'resuming' && !!run.end.asking)
}
