// One ordered, engine-neutral account view. Keep the original records for routing
// and provider-specific controls; never pretend a Codex account has Claude metrics.
import type { AccountInfo, Project } from './types'
import type { ProjectUsage } from './usageCost'
import type { ProviderAccountInfo } from './providers'

export type AiAccount =
  | { id: string; label: string; provider: 'claude'; account: AccountInfo; capabilities: AccountCapabilities }
  | { id: string; label: string; provider: 'openai'; account: ProviderAccountInfo; capabilities: AccountCapabilities }

export interface AccountCapabilities {
  workers: boolean
  usageValue: boolean
  signIn: boolean
  remove: boolean
}

// Shared composition for callers with minimal public records (project pickers,
// model settings, main-process routing). Types preserve each provider's fields.
export function accountEntries<C extends { id: string }, O extends { id: string }>(claude: readonly C[], openai: readonly O[]): ({ provider: 'claude'; account: C } | { provider: 'openai'; account: O })[] {
  return [...claude.map((account) => ({ provider: 'claude' as const, account })), ...openai.map((account) => ({ provider: 'openai' as const, account }))]
}

export function aiAccounts(claude: readonly AccountInfo[], openai: readonly ProviderAccountInfo[]): AiAccount[] {
  return accountEntries(claude, openai).map((entry): AiAccount => entry.provider === 'claude'
    ? { id: entry.account.id, label: entry.account.label, ...entry,
      capabilities: { workers: true, usageValue: true, signIn: !entry.account.isDefault, remove: !entry.account.isDefault } }
    : { id: entry.account.id, label: entry.account.label, ...entry,
      capabilities: { workers: entry.account.method === 'subscription', usageValue: false, signIn: entry.account.method === 'subscription', remove: true } })
}

// Legacy worker controls expect AccountInfo. This is a display/routing adapter,
// never a saved Claude account (no fabricated folder, email or subscription price).
export function accountOption(view: AiAccount): AccountInfo {
  if (view.provider === 'claude') return view.account
  const a = view.account
  return { id: a.id, label: a.label, isDefault: false,
    plan: a.usage?.plan ?? a.plan,
    status: !view.capabilities.workers || a.status === 'bad-key' || a.status === 'signed-out' ? 'signed-out'
      : a.status === 'connected' ? 'signed-in' : a.status === 'signing-in' ? 'signing-in' : a.status === 'checking' ? 'checking' : 'unknown'
  } as AccountInfo
}

export function selectedAiAccount(accounts: readonly AiAccount[], selected: string): AiAccount | undefined {
  return accounts.find((a) => a.id === selected) ?? accounts.find((a) => a.provider === 'claude' && a.account.isDefault) ?? accounts[0]
}

export const CODEX_VALUE_UNAVAILABLE = 'Usage value history is not available for OpenAI accounts: Evani.App does not yet collect Codex token history and matching plan readings. Current plan limits are shown under Usage and Settings > Accounts.'
export const CODEX_COST_UNAVAILABLE = 'Codex cost and per-worker plan estimates are not available yet. Figures here cover recorded Claude usage and do not include Codex work. Current OpenAI plan limits are under Usage and Settings > Accounts.'

export function unavailableProjectUsage(project: Pick<Project, 'chatAccount'>): ProjectUsage | null {
  if (!project.chatAccount) return null
  return { orchestrator: null, conversation: null, agents: {}, calibration: { session: null, week: null, readings: 0, note: '' }, unavailable: 'Codex conversation and per-worker usage estimates are not available yet. Current plan limits are under Usage.' }
}
