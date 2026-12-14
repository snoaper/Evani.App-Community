// The ask_user card gate: a new card from an agent must pass the card contract
// (src/shared/cardContract.ts askCardProblems) before the user sees it.
//
//   - First the card is tidied (cardContract.ts tidyAskArgs): a short fact after the question
//     ("... now? It uses about $4.") moves into the reason instead of failing the card.
//   - Its first failure (per project and agent) is refused: "No card was created." and the
//     problems in plain words, so the agent fixes them and calls ask_user again.
//   - Its MAX_REFUSALS-th failure (the second unclear card) is not refused: ASK-18 (the owner, 2026-11-12),
//     Evani.App repairs that same call's card itself (src/shared/cardRepair.ts repairAskCard): the agent's own
//     question and choices made plain, or a Yes and a No on its question with the safest one recommended, the
//     step named from its request or plan (planOf) when its question can't be used, and its own words under
//     Details. The owner sees that real decision, never a card asking what to do about an unclear card; it is
//     still only theirs to answer, and an approval still waits for their pick.
//   - ASK-17 (the owner, 2026-11-10): a helper's question goes to the project's orchestrator first. The result also
//     carries `orchestrator`: the request text (the helper's own words, marked as data) and whether it is an approval.
//     askUserControl.ts passes it to the orchestrator first (askOrchestratorCore.ts askUnclear) and shows
//     `lastResort` (the same repaired card) only when nobody took it in time.
//     The orchestrator's own unclear cards have no one above them: the repaired card at once.
//   - A card that passes resets the count, and so does REFUSAL_RESET_MS without a failure.
//
// Not gated (askUserControl.ts skips them): the parent concept decision (prompt_stage) and the
// OpenAI orchestrator's own native questions, which come with their choices.
// Plain rules, no model, zero tokens. In memory only. tests/cardGate.test.mjs, tests/cardRepair.test.mjs.

import { isApprovalAsk, unclearRequestText, UNCLEAR_ORCHESTRATOR_WAIT_MS } from '../shared/unclearQuestion'
import { askCardProblems, isVisibleText, plainStep, problemsText, tidyAskArgs, type AskCardArgs } from '../shared/cardContract'
import { repairAskCard } from '../shared/cardRepair'

export const MAX_REFUSALS = 2
export const REFUSAL_RESET_MS = 30 * 60_000
const MAX_CONTEXT = 1500

export const FALLBACK_IMPACT = 'It waits for your answer before it takes that step.'

// The agent's own "if nobody answers" line when it is plain, else the default.
function impactOf(args: AskCardArgs): string {
  const own = words(args.impact_if_unanswered)
  return own.length >= 3 && own.length <= 300 && isVisibleText(own) ? own : FALLBACK_IMPACT
}

export type GateResult =
  | { kind: 'pass'; args: Record<string, unknown> } // the card as it is shown (tidied)
  | { kind: 'refuse'; text: string; problems: string[] }
  | {
      kind: 'fallback'
      args: Record<string, unknown>
      context: string
      note: string
      // A helper's question: the orchestrator gets it first (ASK-17); `lastResort` is the owner's card if nobody takes it.
      orchestrator?: { text: string; approval: boolean; lastResort: Record<string, unknown> }
    }

const words = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')

// What the agent asked, for the fixed card's Details.
export function askedWords(args: AskCardArgs, problems: readonly string[]): string {
  const options = Array.isArray(args.options) ? args.options.map(words) : []
  const effects = Array.isArray(args.option_descriptions) ? args.option_descriptions.map(words) : []
  const lines = [
    words(args.question) && `What it asked: ${words(args.question)}`,
    words(args.situation) && `Situation: ${words(args.situation)}`,
    words(args.reason) && `Why: ${words(args.reason)}`,
    ...options.map((o, i) => `Choice ${i + 1}: ${o}${effects[i] ? `: ${effects[i]}` : ''}`),
    problems.length ? `What was unclear: ${problemsText(problems)}` : ''
  ].filter(Boolean)
  const text = lines.join('\n')
  return text.length > MAX_CONTEXT ? `${text.slice(0, MAX_CONTEXT - 1)}…` : text
}

export function refusalText(problems: readonly string[], tries: number): string {
  return (
    `No card was created. Your card isn't clear enough for the user yet. Fix these and call ask_user again: ${problemsText(problems)} ` +
    `(Try ${tries} of ${MAX_REFUSALS}. If your next card is unclear too, Evani.App passes your question to your orchestrator first (ASK-17); ` +
    'it answers it, tells you to drop it, or asks the user one clear card. Do not leave the decision in your chat reply instead.)'
  )
}

// The orchestrator's own refusal: nobody is above it, so Evani.App repairs its next unclear card itself (ASK-18).
export function orchestratorRefusalText(problems: readonly string[], tries: number): string {
  return (
    `No card was created. Your card isn't clear enough for the user yet. Fix these and call ask_user again: ${problemsText(problems)} ` +
    `(Try ${tries} of ${MAX_REFUSALS}. If your next card is unclear too, Evani.App rewrites it from your own question as a plain card ` +
    '(your choices made plain, or a Yes and a No with the safest one recommended) and shows the user that (ASK-18). Do not leave the decision in your chat reply instead.)'
  )
}

export const LAST_RESORT_NOTE =
  "Your card still wasn't clear and your orchestrator didn't take your question in time, so Evani.App rewrote it from your own question as a plain card and showed the user that (ASK-18). " +
  'Their answer is to your question; a No means do not take that step.'

export const FALLBACK_NOTE =
  "Your card still wasn't clear, so Evani.App rewrote it from your own question as a plain card and showed the user that (ASK-18). " +
  'Their answer is to your question; a No means do not take that step.'

// `planOf`: the agent's plan milestones (its blocked or active step names the fixed card's Skip option).
export function createCardGate(d: { now(): number; planOf?(projectId: string, agentId: string): readonly { label?: string; state?: string }[] | undefined }) {
  const fails = new Map<string, { count: number; at: number }>()
  const keyOf = (projectId: string, agentId: string) => `${projectId}\n${agentId}`

  return {
    // An ask_user call's arguments: shown as they are, refused with what to fix, or swapped for the fixed card.
    // `extra`: problems found by an earlier check of the same call (the orchestrator's Yes/No rule,
    // decisionRule.ts decisionCardProblem), so those refusals count toward the fixed card too.
    check(projectId: string, agentId: string, given: AskCardArgs & { wait?: unknown }, extra: readonly string[] = []): GateResult {
      const key = keyOf(projectId, agentId)
      const args = tidyAskArgs(given)
      const problems = [...extra.filter(Boolean), ...askCardProblems(args, { helper: agentId !== 'orchestrator' })]
      if (!problems.length) {
        fails.delete(key)
        return { kind: 'pass', args: args as Record<string, unknown> }
      }
      const now = d.now()
      const before = fails.get(key)
      const count = (before && now - before.at < REFUSAL_RESET_MS ? before.count : 0) + 1
      if (count < MAX_REFUSALS) {
        fails.set(key, { count, at: now })
        return { kind: 'refuse', text: agentId === 'orchestrator' ? orchestratorRefusalText(problems, count) : refusalText(problems, count), problems }
      }
      fails.delete(key)
      let plan: readonly { label?: string; state?: string }[] | undefined
      try {
        plan = d.planOf?.(projectId, agentId)
      } catch {
        plan = undefined // best effort: the card still shows, with the generic Skip
      }
      const step = plainStep({ action: args.action, question: args.question, plan })
      const helper = agentId !== 'orchestrator'
      // ASK-18: the owner sees the agent's own decision, repaired, never a card about the unclear card.
      const repaired = { ...repairAskCard(args, { who: helper ? 'helper' : 'orchestrator', step }), impact_if_unanswered: impactOf(args) }
      const wait = args.wait === true ? { wait: true } : {}
      const context = askedWords(args, problems)
      return {
        kind: 'fallback',
        args: { ...repaired, ...wait },
        context,
        note: FALLBACK_NOTE,
        ...(helper
          ? {
              orchestrator: {
                text: unclearRequestText({ asked: context, approval: isApprovalAsk(args), waitMs: UNCLEAR_ORCHESTRATOR_WAIT_MS }),
                approval: isApprovalAsk(args),
                lastResort: { ...repaired, ...wait }
              }
            }
          : {})
      }
    },

    refusals(projectId: string, agentId: string): number {
      return fails.get(keyOf(projectId, agentId))?.count ?? 0
    }
  }
}

export type CardGate = ReturnType<typeof createCardGate>
