// QQ review's reviewers as Confirm & start sees them (src/shared/qqReviewKinds.ts): the trusted boundary where the
// owner's ticks and picks on the card become the task's record. A pick that can't be used stops the Confirm with a
// plain reason, and the card stays open. Only this click issues them (QQ-02, QQ-07). Its world comes from the caller
// (promptEngineer.ts, qqLoopControl.ts), which already reads the accounts: nothing here loads them by itself.

import type { QQTask } from '../shared/qqLoop'
import type { EngineerAnswers, QQTaskPicks } from '../shared/promptEngineer'
import { WORKER_AUTO } from '../shared/promptEngineer'
import { qqPicksOf, qqReviewerChoices, qqVisualWork, qqReviewSettingsOf, type QQBuilderIdentity, type QQReviewerChoice, type QQReviewSettings } from '../shared/qqReviewKinds'
import { currentList, modelAllowed } from '../shared/modelToggles'
import { builtinCatalog } from '../shared/modelCatalog'
import { userRoster, workerByName, workerPolicyOf, workerRunOf } from '../shared/workers'
import type { Project } from '../shared/types'
import type { QQInput } from '../shared/qqLoop'

// `claude`: best the accounts list the window gets (accounts.ts listAccounts), with each one's sign-in problem (`signIn`),
// so Confirm & start judges a reviewer exactly as the card did.
export interface QQChoiceWorld {
  claude: () => readonly { id: string; label?: string; status?: string; signIn?: unknown; email?: string; method?: string; paidKey?: boolean }[]
  openai: () => readonly { id: string; label?: string; status?: string; method?: string; models?: readonly { id: string; name?: string }[] }[]
}

export function qqChoicesFrom(w: QQChoiceWorld): QQReviewerChoice[] {
  return qqReviewerChoices({
    claude: w.claude().map((a) => ({ id: a.id, label: a.label || a.id, status: a.status, ...(a.signIn ? { signIn: a.signIn } : {}), ...(a.email ? { email: a.email } : {}), ...(a.method ? { method: a.method } : {}), ...(a.paidKey ? { paidKey: true } : {}) })),
    openai: w.openai().map((a) => ({ id: a.id, label: a.label, status: a.status, method: a.method, models: a.models })),
    // The model list main installs (modelCatalog.ts), read through the shared switches.
    claudeModels: (currentList() ?? builtinCatalog()).models,
    allowed: (id) => modelAllowed(id, true) // the owner's own pick may be a model set to Manual; never one switched off
  })
}

// Who the card says will build it: the picked worker on the picked account (a worker left to the orchestrator isn't known yet: every round checks again).
function cardBuilder(project: Project, account: string, openai: boolean, answers: EngineerAnswers): QQBuilderIdentity {
  if (openai) return { engine: 'codex', account, ...(answers.codexModel ? { model: answers.codexModel } : {}) }
  const worker = answers.worker && answers.worker !== WORKER_AUTO ? workerByName(answers.worker) : undefined
  const roster = worker ? undefined : userRoster(workerPolicyOf(project))
  return { engine: 'claude', account, ...(worker ? { model: workerRunOf(worker).model } : roster?.length === 1 ? { model: workerRunOf(roster[0]).model } : {}) }
}

export function qqPicksOfCard(o: { project: Project; account: string; settings: { qqReview?: QQReviewSettings }; ownModel: boolean; world: QQChoiceWorld }, answers: EngineerAnswers, input: QQInput & { visualCheck?: boolean }, codeOn: boolean): QQTaskPicks {
  return qqPicksOf({
    answers,
    settings: qqReviewSettingsOf(o.settings),
    codeOn,
    isWork: !input.intent || input.intent === 'work',
    visualWork: qqVisualWork(input),
    ownModel: o.ownModel,
    choices: () => qqChoicesFrom(o.world),
    builder: () => cardBuilder(o.project, o.account, o.world.openai().some((a) => a.id === o.account), answers)
  })
}

export const withQQPicks = (task: QQTask, picks: QQTaskPicks): QQTask => {
  const { code: _code, codeReviewer: _reviewer, visual: _visual, negotiate: _negotiate, mode: _mode, visualTopic: _topic, ...rest } = task
  return { ...rest, ...picks }
}
