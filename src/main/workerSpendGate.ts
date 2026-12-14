// The one money check every worker start goes through before anything runs (the rules: src/shared/workerSpend.ts;
// ASK-27, TOOL-24, SAFE-14, ORCH-12). workerAccount.ts calls it where an OpenAI (Codex) worker really starts
// (runCodexWorker: run_worker, run_worker_on_account, a redirected Agent call, a tab's helper, an edit's replacement, a
// fresh carry-on, a resumed helper after a pause, a usage move or the owner's own message) and where a Claude worker's
// account is final (runWorkerNow, after placement). It reads the owner's own answers and request, raises ONE card per
// piece of work and account, and answers go or a plain refusal. It never spends, buys, tops up or retries anything.

import { askRequests, raiseAttention } from './askUserControl'
import { submittedRequestForJob } from './completionRequestBridge'
import {
  answeredByOwner,
  workerCreditsCard,
  workerCreditsKey,
  workerSpendConsent,
  workerSpendRefusal,
  type SpendConsentBy
} from '../shared/workerSpend'

const log = (line: string) => console.log(`[worker spend] ${line}`)

export type SpendCheck = { go: true; by?: SpendConsentBy } | { go: false; text: string }

// A start that would run on an OpenAI account's credits (its plan allowance used up): the owner's recorded Yes for this
// work and account, else his one card and a plain refusal. `job`: the job it is filed under (one card per job), else its task.
export function openAiCreditsCheck(o: { projectId: string; job?: string; task: string; account: string; accountLabel: string; model?: string }): SpendCheck {
  const key = workerCreditsKey(o.projectId, o.account, o.job, o.task)
  let asks: ReturnType<typeof askRequests> = []
  try { asks = askRequests() } catch { asks = [] }
  const card = asks.find((r) => r.key === key)
  // His own answers on agents' questions in this project (ask_user cards carry no key); never an away or EVANI AI one.
  const ownerAnswers = asks
    .filter((r) => r.projectId === o.projectId && !r.key && answeredByOwner(r))
    .map((r) => ({ question: r.original?.question || r.question || '', answer: String(r.answer ?? ''), at: r.answeredAt ?? r.updatedAt ?? 0 }))
  let ownerRequest: string | undefined
  try { ownerRequest = submittedRequestForJob(o.projectId, o.job, true)?.text } catch { ownerRequest = undefined }
  const consent = workerSpendConsent({ ...(card ? { card } : {}), ownerAnswers, ...(ownerRequest ? { ownerRequest } : {}), now: Date.now() })
  if (consent.go) {
    log(`"${o.task.slice(0, 80)}" may spend ${o.accountLabel}'s OpenAI credits: the owner's own Yes (${consent.by})`)
    return { go: true, by: consent.by }
  }
  if (consent.state === 'ask') {
    try { raiseAttention(workerCreditsCard({ key, projectId: o.projectId, task: o.task, accountLabel: o.accountLabel, ...(o.model ? { model: o.model } : {}) })) } catch { /* the refusal stands without its card */ }
  }
  log(`"${o.task.slice(0, 80)}" refused on ${o.accountLabel}'s OpenAI credits (${consent.state}): no Yes from the owner on record`)
  return { go: false, text: workerSpendRefusal(consent.state, o.task, o.accountLabel) }
}
