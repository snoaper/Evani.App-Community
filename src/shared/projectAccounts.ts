// The chat header's "Run this project on" menu (renderer AccountControl.tsx): every
// account, Claude and OpenAI alike, and which models the chat box offers for it.
//
// What each kind of account means for a project:
//   Claude   the whole project runs there: its chat (the orchestrator) and its workers.
//            Choosing another one moves the conversation (accounts.ts switchProjectAccount).
//   OpenAI   the chat and workers can run on its ChatGPT sign-in. chatAccount selects
//            the orchestrator; accountId/sessionId retain the earlier Claude session.
//            workerAccount can also select workers independently (main/workerAccount.ts),
//            on any model that account's Codex offers (Astra, the coding one, is the default;
//            shared/providers.ts codexWorkerModels), and only on a ChatGPT sign-in (an API-key
//            account can't run workers).
//   Your own (a local or custom model provider, shared/modelProviders.ts): either the whole
//            project (Project.chatProvider: the chat and the workers inside it talk to that
//            address) or its workers only (Project.workerAccount = the provider's id, each in a
//            Claude Code session of its own pointed at it). A "chat only" model (no tool calls)
//            is listed but can't be chosen.
// Saved on the project as workerAccount / workerModel (shared/types.ts Project); a worker's
// own choice in Threads still comes first (shared/workerAccount.ts resolveWorkerAccount).
//
// Pure: no Electron, no files. The renderer, main and tests/projectAccounts.test.mjs load it.

import type { AccountInfo, Project } from './types'
import { accountEntries } from './aiAccounts'
import { availableModels, currentToggles, modelChoices } from './modelToggles'
import { codexCapacity } from './codexUsage'
import { codexWorkerModels, defaultCodexModel, isCodexModelId, type CodexModel, type ProviderAccountInfo } from './providers'
import { isModelProviderId, providerDetail, providerModelFor, providerUnusable, type ModelProviderView, type ProviderBadgeLabel } from './modelProviders'
import { cloudModelAccountViews } from './cloudModelAccounts'
import { pickRunAccount, byWeeklyReset, type AccountReading } from './accountPolicy'

export interface ProjectAccountChoice {
  cloudModel?: string
  cloudAccount?: string
  id: string
  label: string
  provider: 'claude' | 'openai' | 'custom'
  badge?: ProviderBadgeLabel // custom: "Local" (this PC or the home network) or "Custom"
  chatOnly?: boolean // custom: the model can't make tool calls
  detail: string // the line under its name: "me@x.com · max", "Codex · ChatGPT Plus · workers only"
  usable: boolean // it can be chosen now
  reason?: string // why not, in plain words (shown greyed under its name)
  chat: boolean // the project's chat runs here
  workers: boolean // the project's workers run here
  tested?: boolean // OpenAI: it has passed a check (no "Untested" mark)
  bundle?: { accounts: number; target?: string } // Automatic: one entry per provider; target = the account choosing it uses
}

type OpenAiLike = Pick<ProviderAccountInfo, 'id' | 'label' | 'provider' | 'method' | 'status' | 'models' | 'usage' | 'state' | 'checkedAt'>

// Why an OpenAI account can't run this project's workers now, or null when it can.
// credits: 'owner' for the work the owner allowed on credits (generate_image pictures; shared/codexUsage.ts codexCapacity).
export function openAiUnusable(a: Pick<OpenAiLike, 'method' | 'status' | 'models'> & Pick<Partial<OpenAiLike>, 'usage'>, requireUsage = false, now = Date.now(), credits: boolean | 'owner' = true): string | null {
  if (a.status === 'signed-out') return 'Not signed in. Sign in again under Settings › Accounts.'
  if (a.status === 'bad-key') return 'Its key isn’t accepted. Fix it under Settings › Accounts.'
  if (a.status === 'signing-in') return 'Still signing in…'
  if (a.status === 'unreachable') return 'OpenAI could not be reached. Check the account again.'
  if (requireUsage && a.status !== 'connected') return 'This OpenAI account is not ready. Check it again under Settings › Accounts.'
  if (a.method !== 'subscription') return 'Uses an API key: workers need a ChatGPT sign-in.'
  if (a.models?.length && !codexWorkerModels(a.models).length) return 'Offers no Codex models, so it can’t run workers.'
  if (a.usage || requireUsage) {
    const capacity = codexCapacity(a.usage, now, credits)
    if (capacity.state === 'unavailable' || capacity.state === 'unknown') return capacity.reason ?? 'Codex usage could not be confirmed.'
  }
  return null
}

const CLAUDE_STATUS: Record<AccountInfo['status'], string> = {
  'signed-in': '',
  'signed-out': 'Not signed in',
  checking: 'Checking…',
  'signing-in': 'Signing in…',
  unknown: 'Status unknown'
}

// The OpenAI account the project's workers run on, when it's still in Evani.App.
export function workerAccountOf<T extends Pick<OpenAiLike, 'id'>>(project: Pick<Project, 'workerAccount'> | null | undefined, openai: readonly T[]): T | undefined {
  const id = project?.workerAccount
  return id ? openai.find((a) => a.id === id) : undefined
}

// The model provider of your own the project's chat runs on, when it's still saved.
export function chatProviderOf<T extends Pick<ModelProviderView, 'id'> & Partial<Pick<ModelProviderView, 'aliases'>>>(project: Pick<Project, 'chatProvider'> | null | undefined, custom: readonly T[]): T | undefined {
  const id = project?.chatProvider
  return id ? custom.find((p) => p.id === id || p.aliases?.includes(id)) : undefined
}

// The model provider of your own the project's workers run on (only), when it's still saved.
export function workerProviderOf<T extends Pick<ModelProviderView, 'id'> & Partial<Pick<ModelProviderView, 'aliases'>>>(project: Pick<Project, 'workerAccount'> | null | undefined, custom: readonly T[]): T | undefined {
  const id = project?.workerAccount
  return id && isModelProviderId(id) ? custom.find((p) => p.id === id || p.aliases?.includes(id)) : undefined
}

// Every account for the menu: the Claude ones first (as Settings › Accounts lists them), then
// the OpenAI ones, then your own model providers (`custom`). `current` is the project's Claude
// account now (accountStore projectAccount).
export function projectAccountChoices(
  project: Pick<Project, 'workerAccount' | 'workerModel' | 'chatProvider' | 'chatProviderModel' | 'chatAccount'> & Partial<Pick<Project, 'workerClaudeAccount'>>,
  current: string | undefined,
  claude: readonly Pick<AccountInfo, 'id' | 'label' | 'email' | 'plan' | 'status'>[],
  openai: readonly OpenAiLike[],
  custom: readonly ModelProviderView[] = []
): ProjectAccountChoice[] {
  const chatOn = chatProviderOf(project, custom)?.id
  const workersOn = workerAccountOf(project, openai)?.id ?? workerProviderOf(project, custom)?.id
  // The workers on another Claude account than the chat (the Move popover's "Workers only").
  const claudeWorkers = !workersOn && !chatOn && !project.chatAccount && project.workerClaudeAccount && project.workerClaudeAccount !== current && claude.some((a) => a.id === project.workerClaudeAccount) ? project.workerClaudeAccount : undefined
  const entries = accountEntries(claude, openai)
  const out: ProjectAccountChoice[] = entries.flatMap((entry): ProjectAccountChoice[] => {
    if (entry.provider !== 'claude') return []
    const a = entry.account
    const signedOut = a.status === 'signed-out'
    const chat = a.id === current && !chatOn && !project.chatAccount
    const workersHere = claudeWorkers ? a.id === claudeWorkers : chat && !workersOn
    return [{
      id: a.id,
      label: a.label,
      provider: 'claude',
      detail: [chat && (workersOn || claudeWorkers) ? 'Chat runs here' : !chat && workersHere ? 'Workers run here' : '', a.email, a.plan, signedOut ? '' : CLAUDE_STATUS[a.status]].filter(Boolean).join(' · '),
      usable: !signedOut,
      ...(signedOut ? { reason: 'Not signed in. Sign it in under Settings › Accounts.' } : {}),
      chat,
      workers: workersHere
    }]
  })
  for (const entry of entries) {
    if (entry.provider !== 'openai') continue
    const a = entry.account
    if (a.provider !== 'openai') continue
    const why = openAiUnusable(a)
    const workers = a.id === workersOn
    out.push({
      id: a.id,
      label: a.label,
      provider: 'openai',
      detail: ['Codex', a.usage?.plan, a.id === project.chatAccount ? 'chat and workers run here' : workers ? 'workers run here' : 'chat and workers'].filter(Boolean).join(' · '),
      usable: !why,
      ...(why ? { reason: why } : {}),
      chat: a.id === project.chatAccount,
      workers,
      tested: a.state === 'connected' && !!a.checkedAt
    })
  }
  for (const p of cloudModelAccountViews(custom)) {
    const why = providerUnusable(p)
    const chat = p.id === chatOn || !!p.cloudParentId && p.cloudParentId === chatOn && p.models.includes(project.chatProviderModel || '')
    const workers = p.id === workersOn || !!p.cloudParentId && p.cloudParentId === workersOn && p.models.includes(project.workerModel || '') || (chat && !workersOn)
    const model = p.cloudParentId ? p.models[0] : chat ? providerModelFor(p, project.chatProviderModel) : p.id === workersOn ? providerModelFor(p, project.workerModel) : undefined
    out.push({
      id: p.id,
      label: p.name,
      provider: 'custom',
      ...(p.cloudParentId ? { cloudModel: model, cloudAccount: p.cloudParentId } : {}),
      badge: p.badge,
      ...(p.chatOnly ? { chatOnly: true } : {}),
      detail: [p.cloudParentId ? `Evani Cloud · ${p.modelModes?.[model!] === 'manual' ? 'Manual' : 'Auto'} · orchestrator and workers` : providerDetail(p, model), chat ? (workers ? 'chat and workers run here' : 'chat runs here') : workers ? 'workers run here' : ''].filter(Boolean).join(' · '),
      usable: !why,
      ...(why ? { reason: why } : {}),
      chat,
      workers,
      tested: !!p.check?.answered
    })
  }
  return out
}

// ---- Automatic account mode: one entry per provider ----
// In Automatic (Settings › Accounts) the menu shows one "Claude" and one "OpenAI" entry instead
// of each account: Evani.App moves the project between the accounts of that provider by itself
// (shared/accountPolicy.ts). Evani Cloud and your own models stay listed one by one. Choosing a
// bundle runs the existing choice on `bundle.target`: the member the chat is on, else the
// project's current Claude account (or the first usable one), else the OpenAI account with the
// most Codex room. Nothing new is saved: the project keeps pointing at a real account.

export const BUNDLE_LABEL = { claude: 'Claude', openai: 'OpenAI' } as const

export function bundleAccountChoices(
  choices: readonly ProjectAccountChoice[],
  openai: readonly Pick<OpenAiLike, 'id' | 'usage'>[] = [],
  current?: string
): ProjectAccountChoice[] {
  const room = (id: string): number => {
    const ws = openai.find((a) => a.id === id)?.usage?.windows ?? []
    const used = ws.filter((w) => Number.isFinite(w.percent)).map((w) => w.percent)
    return used.length ? 100 - Math.max(...used) : 50
  }
  const weeklyReading = (id: string): AccountReading => {
    const week = openai.find(a => a.id === id)?.usage?.windows.find(w => w.windowMins === 10080)
    return { id, status: 'signed-in', weeklyResetsAt: week?.resetsAt ? Date.parse(week.resetsAt) : undefined }
  }
  const bundle = (kind: 'claude' | 'openai'): ProjectAccountChoice => {
    const members = choices.filter((c) => c.provider === kind)
    const usable = members.filter((c) => c.usable)
    const on = members.find((c) => c.chat) ?? members.find((c) => c.workers)
    const target = usable.find((c) => c.chat)?.id
      ?? (kind === 'claude'
        ? (usable.find((c) => c.id === current) ?? usable[0])?.id
        : [...usable].sort((a, b) => byWeeklyReset(weeklyReading(a.id), weeklyReading(b.id)) || room(b.id) - room(a.id))[0]?.id)
      ?? on?.id // retain the displayed current account on a disabled bundle row
    const n = members.length
    // The account count is the row's badge (AccountControl.tsx), so it isn't repeated here.
    return {
      id: `bundle:${kind}`,
      label: BUNDLE_LABEL[kind],
      provider: kind,
      detail: on
        ? `Now on ${on.label}${n > 1 ? ' · moves between them by itself' : ''}`
        : kind === 'openai' ? 'Codex · chat and workers' : 'Chat and workers',
      usable: usable.length > 0,
      ...(usable.length ? {} : { reason: members[0]?.reason ?? 'No account can be used now.' }),
      chat: members.some((c) => c.chat),
      workers: members.some((c) => c.workers),
      ...(kind === 'openai' ? { tested: members.some((c) => c.tested) } : {}),
      bundle: { accounts: n, ...(target ? { target } : {}) }
    }
  }
  const out: ProjectAccountChoice[] = []
  const seen = new Set<string>()
  for (const c of choices) {
    if (c.provider === 'custom') { out.push(c); continue }
    if (seen.has(c.provider)) continue
    seen.add(c.provider)
    out.push(bundle(c.provider))
  }
  return out
}

// ---- The request card's Account dropdown (PromptEngineerCard.tsx, main/promptEngineer.ts) ----

// The card's list, built from the same bundles as "Run this project on": Manual lists every
// account; Automatic one entry per provider plus each Evani Cloud model, in the picker's order.
// A project kept on one account ("Keep this project on …") shows that account in its provider's
// place, so the card starts there; the other provider stays one bundle.
export function cardAccountChoices(
  choices: readonly ProjectAccountChoice[],
  opts: { automatic: boolean; openai?: readonly Pick<OpenAiLike, 'id' | 'usage'>[]; current?: string; pin?: string }
): ProjectAccountChoice[] {
  if (!opts.automatic) return [...choices]
  const kept = opts.pin ? choices.find((c) => c.id === opts.pin && c.provider !== 'custom') : undefined
  return bundleAccountChoices(choices, opts.openai, opts.current).map((c) => (kept && c.bundle && c.provider === kept.provider ? kept : c))
}

// A bundle's name on the card: the picker's name and its account-count badge, "Claude (3 accounts)".
export function cardAccountLabel(c: Pick<ProjectAccountChoice, 'label' | 'bundle'>): string {
  return c.bundle ? `${c.label} (${c.bundle.accounts} ${c.bundle.accounts === 1 ? 'account' : 'accounts'})` : c.label
}

// The card entry an account id falls under: itself when listed, else its provider's bundle.
export function cardAccountEntry(list: readonly ProjectAccountChoice[], id: string | null | undefined, choices: readonly ProjectAccountChoice[]): ProjectAccountChoice | undefined {
  if (!id) return undefined
  const own = list.find((c) => c.id === id)
  if (own) return own
  const provider = choices.find((c) => c.id === id)?.provider
  return provider && provider !== 'custom' ? list.find((c) => c.bundle && c.provider === provider) : undefined
}

// What the card saves as its account answer for an entry (undefined: left as recommended, so no
// "Usage account" line and the job uses the project's Automatic rotation). A bundle stands for
// its provider: the recommended one adds nothing; another one names the account the picker would
// move to (its target). A single account is saved as itself.
// `claude`: the Claude accounts' readings. The worker start can't take "Claude, any account" from
// a project running elsewhere (its Automatic routing keeps to the orchestrator's provider), so the
// Claude entry then names the account Automatic would run on right now (accountPolicy.ts
// pickRunAccount, the chooser behind the project's rotation), not merely the project's own one.
export function cardAccountAnswer(
  entry: ProjectAccountChoice | undefined,
  recommendedEntry: string | undefined,
  recommended: string | undefined,
  claude?: { readings: AccountReading[]; current?: string; now: number }
): string | undefined {
  if (!entry || entry.id === recommendedEntry) return undefined
  const best = entry.bundle && entry.provider === 'claude' && claude?.readings.length ? pickRunAccount(claude.readings, { mode: 'automatic', current: claude.current, now: claude.now }) : undefined
  const id = entry.bundle ? (best && 'id' in best ? best.id : entry.bundle.target) : entry.id
  return id && id !== recommended ? id : undefined
}

const OPENAI_AS_WORKER_STATUS: Record<string, string> = { connected: 'signed-in', 'signing-in': 'signing-in', checking: 'checking', 'signed-out': 'signed-out', 'bad-key': 'signed-out' }

// An OpenAI account as the usage-account line and worker start read accounts
// (shared/workerAccount.ts WorkerAccountOption), like main/workerAccount.ts does.
export function openAiAccountOption(a: Pick<OpenAiLike, 'id' | 'label' | 'status'>): { id: string; label: string; status: string } {
  return { id: a.id, label: a.label, status: OPENAI_AS_WORKER_STATUS[a.status] ?? 'unknown' }
}

// The OpenAI account the card's dropdown has picked, when it can run workers; else undefined
// (a Claude account, an unknown id, or an OpenAI account that is signed out, key-only...).
export function pickedOpenAi<T extends Pick<OpenAiLike, 'id' | 'method' | 'status' | 'models'>>(id: string | null | undefined, openai: readonly T[]): T | undefined {
  const a = id ? openai.find((x) => x.id === id) : undefined
  return a && !openAiUnusable(a) ? a : undefined
}

// The Codex model the card's worker choice (and the brief) names for an OpenAI account: the
// card's pick when the account offers it, else the project's saved one, else the account's
// newest. Undefined when the account's models aren't known yet.
export function cardCodexModel(account: Pick<OpenAiLike, 'models'>, picked: string | null | undefined, projectModel?: string | null): string | undefined {
  const models = workerModelChoices(account)
  const hit = picked ? models.find((m) => m.id.toLowerCase() === picked.toLowerCase()) : undefined
  return hit?.id ?? workerModelFor(models, projectModel)
}

// ---- The models the chat box offers for the project's workers ----

// The Codex models workers may use on this account: every model it offers, newest first.
export function workerModelChoices(account: Pick<OpenAiLike, 'models'> | null | undefined, saved?: string | null): CodexModel[] {
  return modelChoices(codexWorkerModels(account?.models), saved)
}

// The model the project's workers use: the saved one when this account offers it, else the
// account's default for workers (its newest Astra model, as main/codexRunCore.ts pickCodexModel).
// Undefined: the account's models aren't known yet.
export function workerModelFor(models: readonly CodexModel[], saved: string | null | undefined): string | undefined {
  const want = String(saved ?? '').toLowerCase()
  const hit = want ? availableModels(models).find((m) => m.id.toLowerCase() === want) : undefined
  return hit?.id ?? defaultCodexModel(availableModels(models))?.id
}

// What the project saves when you choose where its workers run (null: back on its Claude
// account). Switching keeps the model only when the new account offers it; otherwise the
// account's default is used (nothing saved). A model is never kept when the models aren't known.
export function workerSettingFor(
  accountId: string | null,
  savedModel: string | null | undefined,
  models: readonly CodexModel[]
): { workerAccount?: string; workerModel?: string } {
  if (!accountId) return {}
  const want = String(savedModel ?? '').toLowerCase()
  const keep = want ? availableModels(codexWorkerModels(models)).find((m) => m.id.toLowerCase() === want) : undefined
  return { workerAccount: accountId, ...(keep ? { workerModel: keep.id } : {}) }
}

// Why a model can't be saved for the project's workers, or null when it can. When the account's
// models aren't known yet, any well-formed model id is taken (Codex checks it when a worker starts).
export function workerModelProblem(model: string, models: readonly CodexModel[], accountLabel: string): string | null {
  if (!isCodexModelId(model)) return 'That isn’t a Codex model name.'
  if (currentToggles().offModels.includes(model)) return `${model} is switched off in Settings > Chat & agents > Models.`
  if (models.length && !codexWorkerModels(models).some((m) => m.id.toLowerCase() === model.toLowerCase())) return `${accountLabel} doesn’t offer ${model}.`
  return null
}
