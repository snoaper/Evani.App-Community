// CEO mode (OWN-13, src/shared/ceoMode.ts), wired to the app: the money block's facts and its refusals
// (moneyGuard.ts), the spend request card (src/shared/spendRequest.ts) and its answer, and the append-only CEO log
// (<data>/logs/ceo-decisions.jsonl, written only by the main process, outside every agent's reach: the data guard
// keeps agents out of Evani.App's data folder). Imported once by index.ts.

import { appendCeoLog, readCeoLogTail } from './ceoLog'
import { getState } from './store'
import { chromeTargetUrl } from './chrome'
import { seedSpendStreaks, setMoneyGuardWiring } from './moneyGuard'
import { pageState } from './browser'
import { desktopStepFacts } from './desktopControl'
import { onAttentionAnswer, raiseAttention } from './askUserControl'
import { queue } from './queueControl'
import * as chat from './chat'
import { findProject } from './store'
import { ownerHoldsKnown } from './ownerHolds'
import { jobCeo, jobPermissionMark } from './jobPermissionRuns'
import { askFirstRun } from './askFirstRuns'
import { allowedVibedeckTools } from './orchestrator'
import { syncCeoFor } from './syncJobLookup'
import { getActivity } from './activity'
import { publishFreeFor } from './publishSwitch'
import type { CeoLogLine } from '../shared/ceoMode'
import type { SpendStep } from '../shared/moneyGuard'
import { SPEND_BEST_EFFORT, SPEND_OPTION_DESCRIPTIONS, SPEND_OPTIONS, spendAnswerText, spendKey, spendWords, type SpendCard } from '../shared/spendRequest'

// What the money block refused, kept per agent for its open guard card (newest last, at most 10).
const blockedFor = new Map<string, SpendCard['blocked']>()

function raiseGuardCard(projectId: string, agentId: string, step: SpendStep, attempts: number): void {
  const key = spendKey(projectId, agentId, 'guard')
  const seen = [...(blockedFor.get(key) ?? []), { layer: step.layer, why: step.why, detail: step.detail, at: Date.now() }].slice(-10)
  blockedFor.set(key, seen)
  const card: SpendCard = { what: step.why.replace(/^it /, 'something that '), steps: ['Read what it tried below, and buy it yourself only if you want it.', 'Then answer this card.'], from: 'guard', blocked: seen }
  const words = spendWords(card)
  raiseAttention({
    source: 'spend',
    key,
    projectId,
    agentId,
    original: {
      question: words.question,
      reason: words.reason,
      impact: words.impact,
      options: [...SPEND_OPTIONS],
      optionDescriptions: [...SPEND_OPTION_DESCRIPTIONS],
      situation: `CEO mode is on, and a ${agentId === 'orchestrator' ? 'step of the orchestrator' : 'helper’s step'} would have spent money${attempts > 1 ? ` (${attempts} tries in a row)` : ''}.`,
      subject: 'A purchase CEO mode stopped',
      details: words.details
    },
    choicesOnly: true,
    spend: card
  })
}

setMoneyGuardWiring({
  projects: () => getState().projects,
  // Each job keeps the mode it was requested in (OWN-13): a helper's job requested in CEO mode keeps its money lock after
  // the project's switch goes off (jobPermissionRuns.ts).
  // A job typed in CEO mode on his other PC (syncJobLookup.ts) gets the lock too, as its cards get CEO mode's decisions.
  jobCeo: (projectId, runId) => (syncCeoFor(projectId, runId, (id) => getActivity(projectId).runs.find((r) => r.id === id)?.submittedRequest?.submissionId) ? 'on' : jobCeo(projectId, runId)),
  // The mode each job was requested in, for helpers inside the orchestrator's own session too (OWN-13; the third
  // review's M1): the session's first hook asks about a step its job's mode would ask about (src/shared/jobModeAsk.ts).
  jobMode: (projectId, runId) => ({ mark: jobPermissionMark(projectId, runId), askFirst: askFirstRun(projectId, runId) }),
  allowedTools: () => allowedVibedeckTools(),
  chromeUrl: chromeTargetUrl,
  // The Browser tab's page and a desktop step's window and elements: acting on a billing, cart or checkout page, or
  // pressing a pay button in an app, is refused too (M4, S2).
  browserTabUrl: (projectId) => pageState(projectId).url || undefined,
  desktop: (input) => desktopStepFacts(input),
  refused: (projectId, agentId, step, attempts, tool) => {
    appendCeoLog({
      at: Date.now(), projectId, agentId, card: spendKey(projectId, agentId, 'guard'), outcome: 'blocked', by: 'ceo', cardType: 'spend',
      question: `A step that would spend money (${tool})`, options: [], choice: 'Refused', reason: '', risk: 'spend',
      facts: [`layer: ${step.layer}`, `why: ${step.why}`, `saw: ${step.detail}`, `refused in a row: ${attempts}`], undo: 'Nothing was done.'
    })
    // A second AI session started outside Evani.App's hooks is refused but buys nothing: no "A purchase CEO mode
    // stopped" card for it (the fourth review's S1); the log line above records it.
    if (step.layer !== 'agent') raiseGuardCard(projectId, agentId, step, attempts)
  },
  // A step that pushes to GitHub or changes a git remote asks (a visible card only his own click answers, REPO-02): the
  // log says it was held for him, never decided.
  pushAsked: (projectId, agentId, step, tool) => {
    appendCeoLog({
      at: Date.now(), projectId, agentId, card: `push:${projectId}:${agentId}`, outcome: 'held', by: 'ceo', cardType: 'permission',
      question: `A step that would push to GitHub or change a git remote (${tool})`, options: [], choice: 'Waits for the owner', reason: '', risk: 'push',
      facts: [`layer: ${step.layer}`, `why: ${step.why}`, `saw: ${step.detail}`], undo: 'Nothing was done until he answers the card.'
    })
  },
  // His kept holds, for publishing held work (M5); null until they are known (M4), so publishing waits for him.
  ownerHolds: (projectId) => ownerHoldsKnown(projectId),
  // His publish switch, with nothing of his held (ASK-25): a connector's or custom tab's publish follows it (ceoOutward.ts).
  publishFree: (projectId) => publishFreeFor(projectId),
  // The custom tab action layer runs CEO mode's own check of every custom_tab_call (customTabs.ts actions(): its `ceo`
  // is always wired, and its card for an action that stays his is only his click): the hook leaves the call to it, so
  // he gets one card, not two (the sixth review's S6).
  tabActionsChecked: () => true,
  // A step CEO mode let through that the guards read as an outside action (see OWN-13): the owner's design (2026-11-19) lets it go ahead, and the log says what was done and why.
  went: (projectId, agentId, step, tool, reason) => {
    // A write to a host CEO mode doesn't know is flagged plainly in its own words (the orchestrator's brief, 19 Nov).
    const unknownHost = step.kind === 'unknown-host'
    appendCeoLog({
      at: Date.now(), projectId, agentId, card: `step:${projectId}:${agentId}`, outcome: 'went', by: 'ceo', cardType: 'permission',
      // Written when CEO mode's own check lets it through; Evani.App's later checks (the safety list, the key and data
      // guards) may still stop it, so the line says what CEO mode decided, not that it ran (the eighth review's SF3).
      question: unknownHost ? `Outward write to an unknown host (${tool})` : `A step that acts outside Evani.App for you (${tool})`, options: [], choice: 'Let through by CEO mode (its later checks still apply)', reason,
      risk: step.kind === 'push' ? 'push' : step.kind === 'send' ? 'messages' : step.kind === 'signin' ? 'credentials' : step.kind === 'delete' ? 'delete' : 'outside',
      facts: [...(unknownHost ? ['flag: outward write to an unknown host'] : []), `kind: ${step.kind}`, `why: ${step.why}`, `saw: ${step.detail}`, 'checked before the safety list and the key and data guards'],
      undo: step.kind === 'push' ? 'Revert the pushed commits, or push the earlier commit back.' : step.kind === 'send' ? "Can't be undone once sent." : step.kind === 'delete' ? "Can't be undone, unless what was deleted went to the Recycle Bin or a backup." : 'Undo it where it was done, if that service allows it.'
    })
  },
  // A step that would publish while he holds something asks (ownerSteps.ts ceoHoldStepOf): the log says it was held
  // for him, never decided.
  ownerAsked: (projectId, agentId, step, tool) => {
    appendCeoLog({
      at: Date.now(), projectId, agentId, card: `owner-step:${projectId}:${agentId}`, outcome: 'held', by: 'ceo', cardType: 'permission',
      question: `A step that stays the owner's (${tool})`, options: [], choice: 'Waits for the owner', reason: step.why,
      risk: step.kind === 'send' ? 'messages' : step.kind === 'signin' ? 'credentials' : step.kind === 'delete' ? 'delete' : step.kind === 'outside' ? 'outside' : 'publish',
      facts: [`kind: ${step.kind}`, `why: ${step.why}`, `saw: ${step.detail}`], undo: 'Nothing was done until he answers the card.'
    })
  }
})

// The breaker's count survives a restart: the last half hour's refusals from the CEO log (N1).
seedSpendStreaks(readCeoLogTail(), Date.now())

// The owner's answer on a spend request: to whoever was stopped, as his own answer. Nothing is ever paid from here.
onAttentionAnswer('spend', async (r) => {
  blockedFor.delete(r.key ?? '')
  const text = spendAnswerText(r.spend, r.state === 'answered' ? (r.answer ?? '') : '')
  const byOwner = r.state === 'answered' && !r.auto && (!r.decidedBy || r.decidedBy === 'user')
  if (r.agentId === 'orchestrator') {
    if (!chat.chatStatus(r.projectId).open) await chat.openChat(findProject(r.projectId))
    queue.send(r.projectId, text, [], 'steer', byOwner ? { byYou: true, owner: 'card' } : { as: { auto: true } })
    return 'orchestrator'
  }
  await queue.sendToThread(r.projectId, r.agentId, text, 'steer', [], false, byOwner ? 'card' : undefined)
  return 'thread'
})

export const SPEND_NOTE = SPEND_BEST_EFFORT
